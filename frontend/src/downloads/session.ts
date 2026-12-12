import { StreamingUnavailableError, type DownloadSnapshot } from "./types";
import { connectBridge } from "./bridge";

export const PROTOCOL = 1;
const SCOPE = "/downloads/";
export interface WorkerReply {
  protocol?: number;
  workerBuild?: string;
  workerInstance?: string;
  capabilities?: { admission?: boolean; recovery?: boolean; tbvideo?: boolean };
  snapshot?: DownloadSnapshot;
  snapshots?: DownloadSnapshot[];
  unavailable?: { id: string; ownerGone: boolean }[];
  downloadUrl?: string;
}
export interface WorkerSession { worker: ServiceWorker; build: string; instance?: string; admission: boolean; tbvideo?: boolean }
/** An explicit refusal is distinct from a lost reply after START. */
export class WorkerRequestError extends Error {}
const sessions = new WeakMap<ServiceWorker, WorkerSession>();
const UPDATE_CHECK_COOLDOWN_MS = 10 * 60_000;
const checkedUpdates = new Map<string, number>();
let connection: Promise<WorkerSession | null> | undefined;
let connectionFresh = false;
let discovery: Promise<ServiceWorkerRegistration | undefined> | undefined;

/** Record an observed live execution instance without mutating older task sessions. */
export function syncSessionInstance(worker: ServiceWorker, instance: string): void {
  if (!instance || worker.state !== "activated") return;
  const existing = sessions.get(worker);
  if (existing && existing.instance !== instance) {
    sessions.set(worker, { ...existing, instance });
  }
}

export function rpc(worker: ServiceWorker, message: object): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const finish = () => { clearTimeout(timer); channel.port1.close(); };
    const timer = setTimeout(() => {
      finish(); reject(new Error("下载服务应答超时，状态未知；请勿重复启动，刷新后检查任务"));
    }, 8000);
    channel.port1.onmessage = event => {
      finish();
      event.data?.error ? reject(new WorkerRequestError(event.data.error)) : resolve(event.data);
    };
    try { worker.postMessage({ protocol: PROTOCOL, ...message }, [channel.port2]); }
    catch (error) { finish(); reject(error); }
  });
}

function supported(): boolean {
  try {
    return typeof navigator !== "undefined" && globalThis.isSecureContext && "serviceWorker" in navigator
      && !!navigator.serviceWorker
      && typeof MessageChannel !== "undefined" && !!globalThis.crypto?.randomUUID;
  } catch {
    return false;
  }
}

function isServiceWorkerPolicyDenied(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return (
    name === "SecurityError" ||
    name === "InvalidStateError" ||
    name === "NotSupportedError"
  );
}

function bounded<T>(request: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("下载服务查询或注册超时")), 8000);
    request.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

function registration(): Promise<ServiceWorkerRegistration | undefined> {
  discovery ??= bounded(Promise.resolve().then(() => navigator.serviceWorker.getRegistration(SCOPE)))
    .then(value => value && new URL(value.scope).pathname === SCOPE ? value : undefined)
    .finally(() => { discovery = undefined; });
  return discovery;
}

/** Terminal-history cleanup does not create a worker, bind a task, or retain a bridge. */
export async function existingWorker(): Promise<ServiceWorker | null> {
  if (!supported()) return null;
  try {
    return (await registration())?.active || null;
  } catch (error) {
    if (isServiceWorkerPolicyDenied(error)) return null;
    throw error;
  }
}

const ACTIVATION_TIMEOUT_MS = 8000;
const WAITING_NUDGE_TIMEOUT_MS = 2500;

function nudgeWaitingWorker(reg: ServiceWorkerRegistration | undefined): void {
  if (!reg || reg.active || !reg.waiting) return;
  try {
    reg.waiting.postMessage({ protocol: PROTOCOL, action: "skip-waiting" });
  } catch {
    /* Best-effort wakeup; activation timeout self-heal handles unresponsive waiting workers. */
  }
}

function activated(
  worker: ServiceWorker,
  reg?: ServiceWorkerRegistration,
  timeoutMs = ACTIVATION_TIMEOUT_MS,
): Promise<ServiceWorker> {
  if (worker.state === "activated") return Promise.resolve(worker);
  if (reg?.active?.state === "activated") return Promise.resolve(reg.active);
  return new Promise((resolve, reject) => {
    let tracked = worker;
    let nudged = false;
    const detach = () => tracked.removeEventListener("statechange", changed);
    const finish = () => { clearTimeout(timer); detach(); };
    const changed = () => {
      if (tracked.state === "activated") { finish(); resolve(tracked); }
      else if (reg?.active?.state === "activated") { finish(); resolve(reg.active); }
      else if (tracked.state === "redundant") {
        const replacement = [reg?.active, reg?.waiting, reg?.installing].find(
          (candidate): candidate is ServiceWorker =>
            Boolean(candidate && candidate !== tracked && candidate.state !== "redundant"),
        );
        if (replacement) {
          detach();
          tracked = replacement;
          nudged = false;
          tracked.addEventListener("statechange", changed);
          changed();
          return;
        }
        finish();
        reject(new Error("下载服务安装失败"));
      }
      else if (tracked.state === "installed" && !nudged) { nudged = true; nudgeWaitingWorker(reg); }
    };
    const timer = setTimeout(() => {
      finish();
      reject(new StreamingUnavailableError("下载服务激活超时"));
    }, timeoutMs);
    tracked.addEventListener("statechange", changed);
    changed();
  });
}

async function registerWorker(): Promise<ServiceWorkerRegistration> {
  try {
    return await bounded(
      Promise.resolve().then(() =>
        navigator.serviceWorker.register("/downloads/worker.js", {
          scope: SCOPE,
          type: "module",
          updateViaCache: "none",
        }),
      ),
    );
  } catch (error) {
    if (isServiceWorkerPolicyDenied(error)) {
      throw new StreamingUnavailableError("当前浏览器限制使用流式下载服务", { cause: error });
    }
    throw error;
  }
}

async function ensureActivatedRegistration(
  initialReg: ServiceWorkerRegistration,
  create: boolean,
): Promise<ServiceWorkerRegistration> {
  let reg = initialReg;
  let healed = false;
  while (true) {
    const pending = reg.active || reg.installing || reg.waiting;
    if (!pending) {
      if (create && !healed) {
        healed = true;
        try { await bounded(reg.unregister()); } catch { /* Best-effort reset of empty registration. */ }
        reg = await registerWorker();
        continue;
      }
      throw new StreamingUnavailableError("下载服务未激活");
    }
    const isOrphanWaiting = !reg.active && !!reg.waiting && pending === reg.waiting;
    const waitMs =
      create && !healed && isOrphanWaiting
        ? WAITING_NUDGE_TIMEOUT_MS
        : ACTIVATION_TIMEOUT_MS;
    try {
      await activated(pending, reg, waitMs);
      return reg;
    } catch (error) {
      if (
        create &&
        !healed &&
        !reg.active &&
        error instanceof StreamingUnavailableError
      ) {
        healed = true;
        try { await bounded(reg.unregister()); } catch { /* Best-effort reset of deadlocked waiting worker. */ }
        reg = await registerWorker();
        continue;
      }
      throw error;
    }
  }
}

async function connect(create: boolean): Promise<WorkerSession | null> {
  let reg: ServiceWorkerRegistration | undefined;
  try {
    reg = await registration();
  } catch (error) {
    if (isServiceWorkerPolicyDenied(error)) {
      if (create) throw new StreamingUnavailableError("当前浏览器限制使用流式下载服务", { cause: error });
      return null;
    }
    throw error;
  }
  if (!reg && create) reg = await registerWorker();
  if (!reg) return null;
  reg = await ensureActivatedRegistration(reg, create);
  for (let attempt = 0; ; attempt++) {
    let worker = reg.active;
    try {
      const controller = await connectBridge();
      // The frame protects lifetime; RPC uses the parent realm so replies and
      // subscriptions belong to the page. Cross-realm worker wrappers differ.
      worker = reg.active;
      if (!worker || worker.state !== "activated" || controller.state !== "activated") throw new Error("下载服务正在更新，请稍后重试");
      // A ServiceWorker object survives idle termination and same-version
      // re-execution with a brand-new `workerInstance`. Always refresh the
      // lightweight ping handshake before starting a new download so stale
      // execution IDs never reject the active worker's START/ready replies.
      let session = create ? undefined : sessions.get(worker);
      if (!session) {
        const reply = await rpc(worker, { action: "ping" });
        if (reply.protocol !== PROTOCOL) throw new Error("下载服务版本不兼容，请刷新页面后重试");
        if (worker.state !== "activated" || reg.active !== worker) throw new Error("下载服务正在更新，请稍后重试");
        session = { worker, build: reply.workerBuild || "legacy", instance: reply.workerInstance, admission: reply.capabilities?.admission === true, tbvideo: reply.capabilities?.tbvideo === true };
        sessions.set(worker, session);
      }
      const now = Date.now();
      const lastCheckedAt = checkedUpdates.get(reg.scope) ?? 0;
      if (now - lastCheckedAt >= UPDATE_CHECK_COOLDOWN_MS) {
        checkedUpdates.set(reg.scope, now);
        // Check only once a controlled document protects existing transfers (throttled per scope).
        try { void reg.update?.().catch(() => {}); } catch { /* An offline update does not break a download. */ }
      }
      return session;
    } catch (error) {
      // Before START there is no task owner yet. Complete a natural activation
      // race once; never switch an established task to another worker.
      if (attempt || worker?.state !== "redundant" || reg.active?.state !== "activated") throw error;
    }
  }
}

/** Concurrent starts and restored tasks share discovery and the capability handshake. */
export async function workerSession(create: boolean): Promise<WorkerSession | null> {
  if (!supported()) {
    if (create) throw new StreamingUnavailableError("当前浏览器不支持流式下载");
    return null;
  }
  while (connection) {
    const joinedFresh = connectionFresh;
    const session = await connection;
    if (!create) return session;
    if (session && joinedFresh) return session;
  }
  connectionFresh = create;
  connection = connect(create).finally(() => {
    connection = undefined;
    connectionFresh = false;
  });
  return connection;
}
