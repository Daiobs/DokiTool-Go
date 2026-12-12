import test from 'node:test';
import assert from 'node:assert/strict';

const origin = 'https://snap.example.test';
const build = 'downloads-20261030.2';
const request = { id: 'task0000000000001', url: 'https://cdn.test/private.mp4?signature=secret', routes: [], filename: '作品.mp4', startedAt: 990_000 };
const state = (status = 'downloading', patch = {}) => ({
  id: request.id, url: request.url, filename: request.filename, transport: 'browser_streaming', status,
  loaded: 10 * 1024 ** 2, total: 100 * 1024 ** 2, speed: 2 * 1024 ** 2,
  elapsed: 15, transferElapsed: 5, averageSpeed: 2 * 1024 ** 2, ...patch,
});
const flush = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };
let isolateSeq = 0;

async function harness(t, respond, options = {}) {
  // Load a fresh isolated module graph via the native TS loader so session/bridge refactors are exercised directly.
  const iso = `isolate=${++isolateSeq}`;
  const streamingMod = await import(`../src/downloads/streaming.ts?${iso}`);
  let api = streamingMod;
  if (options.withManager) {
    const managerMod = await import(`../src/downloads/manager.ts?${iso}`);
    api = { ...api, createDownloadManager: managerMod.createDownloadManager };
  }
  if (options.withStore) {
    const [mediaDl, videoSel, videoStore, piniaMod] = await Promise.all([
      import(`../src/composables/useMediaDownload.ts?${iso}`),
      import(`../src/composables/useVideoSelection.ts?${iso}`),
      import(`../src/stores/video.ts?${iso}`),
      import('pinia'),
    ]);
    api = {
      ...streamingMod,
      useMediaDownload: mediaDl.useMediaDownload,
      useVideoSelection: videoSel.useVideoSelection,
      useVideoStore: videoStore.useVideoStore,
      createPinia: piniaMod.createPinia,
    };
  }
  const originals = new Map(), storage = new Map(), messages = [], frames = [], timers = new Map(), stateListeners = new Set();
  let listener, nextTimer = 0, updates = 0, registrations = 0, now = 1_000_000;
  const originalDate = Date;
  const setGlobal = (name, value) => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  t.after(() => { for (const [name, descriptor] of originals) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]; });
  const worker = {
    scriptURL: origin + '/downloads/worker.js', state: 'activated',
    addEventListener(type, handler) { if (type === 'statechange') stateListeners.add(handler); },
    removeEventListener(type, handler) { if (type === 'statechange') stateListeners.delete(handler); },
    postMessage(message, [port]) {
      messages.push(message);
      const reply = respond ? respond(message, port) : message.action === 'ping' ? { protocol: 1, workerBuild: build } : undefined;
      if (reply !== undefined) port.postMessage(reply);
    },
  };
  const registration = { active: worker, scope: origin + '/downloads/', update: async () => { updates++; } };
  setGlobal('navigator', { serviceWorker: {
    getRegistration: async () => registration,
    register: async () => { registrations++; return registration; },
    addEventListener: (_, handler) => { listener = handler; },
  } });
  setGlobal('location', new URL(origin)); setGlobal('isSecureContext', true);
  setGlobal('Date', class extends originalDate { static now() { return now; } });
  setGlobal('crypto', { randomUUID: () => '12345678-1234-1234-1234-123456789abc' });
  setGlobal('sessionStorage', { getItem: name => storage.get(name), setItem: (name, value) => storage.set(name, value) });
  setGlobal('MessageChannel', class {
    constructor() {
      let closed = false;
      this.port1 = { onmessage: null, close() { closed = true; } };
      this.port2 = { postMessage: data => queueMicrotask(() => { if (!closed) this.port1.onmessage?.({ data }); }) };
    }
  });
  const loadBridge = (frame, { controller = registration.active, marker = true, href = new URL(frame.src, origin).href } = {}) => {
    frame.contentWindow = { location: new URL(href), navigator: { serviceWorker: { controller } } };
    frame.contentDocument = { getElementById: id => marker && id === 'dokitool-download-bridge' ? {} : null };
    frame.dispatch('load');
  };
  setGlobal('document', {
    createElement() {
      const handlers = new Map();
      return {
        isConnected: false,
        addEventListener: (type, handler) => handlers.set(type, handler),
        removeEventListener: (type, handler) => { if (handlers.get(type) === handler) handlers.delete(type); },
        dispatch(type) { handlers.get(type)?.(); },
        remove() { this.removed = true; this.isConnected = false; },
      };
    },
    body: { appendChild(frame) {
      frame.isConnected = true; frames.push(frame);
      if (frame.src === '/downloads/bridge.html' && options.autoLoadBridge !== false) queueMicrotask(() => loadBridge(frame));
    } },
  });
  for (const name of ['setTimeout', 'setInterval']) setGlobal(name, (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; });
  for (const name of ['clearTimeout', 'clearInterval']) setGlobal(name, id => timers.delete(id));
  return {
    api, worker, registration, messages, frames, storage, timers, loadBridge, setGlobal,
    get bridges() { return frames.filter(frame => frame.src === '/downloads/bridge.html'); },
    get attachments() { return frames.filter(frame => frame.src?.startsWith('/downloads/file/')); },
    get updates() { return updates; }, advance: ms => { now += ms; },
    get registrations() { return registrations; },
    get stateListeners() { return stateListeners.size; },
    transition: next => { worker.state = next; for (const handler of [...stateListeners]) handler(); },
    update: (snapshot, source = worker) => listener({ source, data: { channel: 'dokitool-download', protocol: 1, snapshot } }),
    poll: async () => { [...timers.values()].find(timer => timer.delay === 5000).callback(); await flush(); },
    tick: delay => { for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.callback(); } },
  };
}

test('temporary observation failure preserves progress, identity and the running task', async t => {
  let queryFails = true;
  const h = await harness(t, message => {
    if (message.action === 'ping') return { protocol: 1, workerBuild: build };
    if (message.action === 'start') return { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` };
    if (message.action === 'query') return queryFails ? { error: 'temporary failure' } : { snapshots: [state('downloading', { loaded: 20 * 1024 ** 2 })] };
  });
  const observed = [];
  let settled = false;
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  void task.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  await h.poll();
  const unknown = observed.at(-1);
  assert.equal(unknown.status, 'downloading'); assert.equal(unknown.observation, 'unknown');
  assert.equal(unknown.loaded, 10 * 1024 ** 2); assert.equal(unknown.total, 100 * 1024 ** 2);
  assert.equal(unknown.elapsed, 15); assert.equal(unknown.transferElapsed, 5); assert.equal(unknown.speed, 0);
  assert.equal(unknown.averageSpeed, 2 * 1024 ** 2); assert.equal(unknown.workerBuild, build);
  assert.equal(h.api.hasStreamingTask(request.id), true); assert.equal(settled, false);
  assert.equal(h.attachments.length, 1); assert.equal(h.attachments[0].removed, undefined);
  assert.equal(h.bridges.length, 1); assert.equal(h.bridges[0].removed, undefined);
  queryFails = false;
  await h.poll();
  assert.equal(observed.at(-1).observation, undefined); assert.equal(observed.at(-1).loaded, 20 * 1024 ** 2);
  h.update(state('completed', { loaded: 100 * 1024 ** 2 }));
  assert.equal((await task).status, 'completed');
  assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
});

test('refresh query failure keeps a saved progress checkpoint without retaining source URLs', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build } : { error: 'temporarily offline' });
  const { url, routes, ...last } = state();
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
  const restored = await h.api.reconnectStreaming(() => {});
  assert.equal(restored[0].status, 'downloading'); assert.equal(restored[0].observation, 'unknown');
  assert.equal(restored[0].loaded, 10 * 1024 ** 2); assert.equal(restored[0].url, '');
  assert.equal(h.api.hasStreamingTask(request.id), true);
  assert.equal(h.attachments.length, 0); assert.ok(!h.messages.some(message => message.action === 'start'));
  assert.equal(h.bridges.length, 1); assert.equal(h.bridges[0].removed, undefined);
});

test('unknown START remains pending rather than reporting a false interruption', async t => {
  const h = await harness(t);
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  [...h.timers.values()].find(timer => timer.delay === 8000).callback();
  await assert.rejects(task, error => error.name === 'StreamingStateUnknownError' && !error.safeToFallback);
  assert.equal(observed.at(-1).status, 'queued'); assert.equal(observed.at(-1).observation, 'unknown');
  assert.equal(observed.at(-1).elapsed, 10); assert.equal(h.api.hasStreamingTask(request.id), true);
  h.tick(4000);
  assert.equal(h.bridges[0].removed, undefined, 'an uncertain START may already own a running transfer');
  h.update(state('cancelled'));
  assert.equal(observed.at(-1).status, 'cancelled'); assert.equal(h.api.hasStreamingTask(request.id), false);
  h.tick(4000);
  assert.equal(h.bridges[0].removed, true);
});

test('an unconfirmed cancellation retains progress and can accept a later confirmation', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : message.action === 'query' ? { snapshots: [state()] } : undefined);
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now() }]));
  const observed = [];
  await h.api.reconnectStreaming(snapshot => observed.push(snapshot));
  const cancellation = h.api.cancelStreaming(request.id);
  await flush();
  [...h.timers.values()].find(timer => timer.delay === 8000).callback();
  await assert.rejects(cancellation, /状态未知/);
  assert.equal(observed.at(-1).status, 'downloading'); assert.equal(observed.at(-1).observation, 'unknown');
  assert.equal(observed.at(-1).loaded, 10 * 1024 ** 2); assert.equal(h.api.hasStreamingTask(request.id), true);
  h.update(state('cancelled'));
  assert.equal(observed.at(-1).status, 'cancelled'); assert.equal(h.api.hasStreamingTask(request.id), false);
});

test('update checks use the controlled owner and never send forced activation messages', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: 'previous-build' }
    : message.action === 'start' ? { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` }
      : message.action === 'query' ? { snapshots: [state()] } : undefined);
  let checked = 0, waitingMessages = 0;
  h.registration.update = () => { checked++; return new Promise(() => {}); };
  h.registration.waiting = { postMessage() { waitingMessages++; } };
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  assert.equal(h.attachments.length, 1); assert.equal(h.bridges.length, 1);
  assert.equal(checked, 1); assert.equal(waitingMessages, 0);
  assert.equal(observed.at(-1).workerBuild, 'previous-build');
  await h.poll();
  assert.equal(checked, 1); assert.equal(waitingMessages, 0);
  h.update(state('completed'));
  await task;
});

test('offline update checks and legacy workers remain usable and identify their version', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1 }
    : message.action === 'start' ? { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` } : undefined);
  h.registration.update = async () => { throw new Error('offline'); };
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush(); h.update(state('completed'));
  assert.equal((await task).workerBuild, 'legacy');
  const saved = h.storage.get('dokitool-downloads-v1');
  assert.ok(!saved.includes('cdn.test')); assert.ok(!saved.includes('signature'));
});

for (const oldPing of ['reply', 'timeout']) test(`an activating update is reselected when the old worker ping ${oldPing === 'reply' ? 'returns' : 'times out'}`, async t => {
  let h;
  const replacementMessages = [];
  const replacement = {
    scriptURL: origin + '/downloads/worker.js', state: 'activated',
    postMessage(message, [port]) {
      replacementMessages.push(message);
      port.postMessage(message.action === 'ping' ? { protocol: 1, workerBuild: build }
        : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` });
    },
  };
  h = await harness(t, message => {
    assert.equal(message.action, 'ping', 'START must not reach a retired worker');
    h.worker.state = 'redundant';
    h.registration.active = replacement;
    if (oldPing === 'reply') return { protocol: 1, workerBuild: 'previous-build' };
  });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  if (oldPing === 'timeout') {
    [...h.timers.values()].find(timer => timer.delay === 8000).callback();
    await flush();
  }
  assert.equal(h.attachments.length, 1);
  assert.equal(replacementMessages.filter(message => message.action === 'ping').length, 1);
  assert.equal(replacementMessages.filter(message => message.action === 'start').length, 1);
  assert.equal(observed.at(-1).workerBuild, build);
  h.update(state('completed'), replacement);
  assert.equal((await task).status, 'completed');
});

test('query miss is observation uncertainty, never proof that the transfer failed', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build } : { snapshots: [] });
  const { url, routes, ...last } = state();
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
  const [missing] = await h.api.reconnectStreaming(() => {});
  assert.equal(missing.status, 'downloading'); assert.equal(missing.observation, 'unknown');
  assert.equal(missing.loaded, 10 * 1024 ** 2); assert.equal(h.api.hasStreamingTask(request.id), true);
  assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
});

for (const restoring of [false, true]) {
  const entry = restoring ? 'refresh recovery' : 'new download';

  test(`${entry} waits for an activating worker before loading the bridge or sending RPC`, async t => {
    const h = await harness(t, message => {
      if (message.action === 'ping') return { protocol: 1, workerBuild: build };
      if (message.action === 'start') return { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` };
      if (message.action === 'query') return { snapshots: [state()] };
    });
    h.worker.state = 'activating';
    if (restoring) {
      const { url, routes, ...last } = state();
      h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
    }
    const pending = restoring ? h.api.reconnectStreaming(() => {})
      : h.api.downloadStreaming(request, new AbortController().signal, () => {});
    await flush();
    assert.equal(h.frames.length, 0); assert.equal(h.messages.length, 0);
    assert.equal(h.updates, 0); assert.equal(h.registrations, 0); assert.equal(h.stateListeners, 1);

    h.transition('activated'); await flush();
    assert.equal(h.bridges.length, 1); assert.equal(h.stateListeners, 0); assert.equal(h.registrations, 0);
    if (restoring) {
      assert.equal((await pending)[0].status, 'downloading');
      assert.equal(h.messages.filter(message => message.action === 'query').length, 1);
      assert.equal(h.messages.some(message => message.action === 'start'), false);
      assert.equal(h.attachments.length, 0);
      h.update(state('completed'));
    } else {
      assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
      assert.equal(h.attachments.length, 1);
      h.update(state('completed')); await pending;
    }
  });

  test(`${entry} never loads a bridge or starts media when activation becomes redundant`, async t => {
    const h = await harness(t);
    h.worker.state = 'activating';
    if (restoring) {
      const { url, routes, ...last } = state();
      h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
    }
    const pending = restoring ? h.api.reconnectStreaming(() => {})
      : h.api.downloadStreaming(request, new AbortController().signal, () => {});
    const rejected = restoring ? null
      : assert.rejects(pending, error => error.name !== 'StreamingUnavailableError' && !error.safeToFallback);
    await flush();
    assert.equal(h.frames.length, 0); assert.equal(h.messages.length, 0); assert.equal(h.stateListeners, 1);

    h.transition('redundant');
    if (restoring) {
      const [restored] = await pending;
      assert.equal(restored.status, 'downloading'); assert.equal(restored.observation, 'unknown');
      assert.equal(restored.loaded, 10 * 1024 ** 2);
    } else {
      await rejected;
      assert.equal(h.api.hasStreamingTask(request.id), false);
    }
    assert.equal(h.frames.length, 0); assert.equal(h.messages.length, 0);
    assert.equal(h.updates, 0); assert.equal(h.registrations, 0); assert.equal(h.stateListeners, 0);
  });
}

test('START and update checks wait for a controlled bridge, rather than a mere iframe element', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` }, { autoLoadBridge: false });
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush();
  assert.equal(h.bridges.length, 1);
  assert.equal(h.messages.length, 0);
  assert.equal(h.updates, 0);
  assert.equal(h.attachments.length, 0);
  h.loadBridge(h.bridges[0]); await flush();
  assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
  assert.equal(h.attachments.length, 1);
  h.update(state('completed')); await task;
});

test('bridge loading failure remains an operational failure and never permits Blob fallback', async t => {
  const h = await harness(t, undefined, { autoLoadBridge: false });
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush(); h.bridges[0].dispatch('error');
  await assert.rejects(task, error => error.name !== 'StreamingUnavailableError' && !error.safeToFallback);
  assert.equal(h.messages.some(message => message.action === 'start'), false);
  assert.equal(h.api.hasStreamingTask(request.id), false);
  h.tick(4000);
  assert.equal(h.bridges[0].removed, true);
});

test('aborting during bridge preparation never starts a transfer and releases its lease', async t => {
  const h = await harness(t, undefined, { autoLoadBridge: false });
  const controller = new AbortController();
  const task = h.api.downloadStreaming(request, controller.signal, () => {});
  await flush(); controller.abort(); h.loadBridge(h.bridges[0]);
  await assert.rejects(task, error => error.name === 'AbortError');
  assert.equal(h.messages.some(message => message.action === 'start'), false);
  assert.equal(h.api.hasStreamingTask(request.id), false);
  h.tick(4000);
  assert.equal(h.bridges[0].removed, true);
});

test('finishing one of two downloads does not release the other download bridge', async t => {
  const other = { ...request, id: 'task0000000000002', filename: '另一作品.mp4' };
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : message.action === 'start' ? { snapshot: state('downloading', { id: message.request.id, filename: message.request.filename }), downloadUrl: `/downloads/file/${message.request.id}/${message.token}` }
      : undefined);
  const first = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  const second = h.api.downloadStreaming(other, new AbortController().signal, () => {});
  await flush();
  assert.equal(h.bridges.length, 1); assert.equal(h.attachments.length, 2);
  assert.equal(h.messages.filter(message => message.action === 'ping').length, 1, 'concurrent starts share one capability handshake');
  h.update(state('completed')); await first; h.tick(4000);
  assert.equal(h.bridges[0].removed, undefined);
  assert.equal(h.api.hasStreamingTask(other.id), true);
  assert.equal(h.attachments.find(frame => frame.src.includes(other.id)).removed, undefined);
  h.update(state('completed', { id: other.id, filename: other.filename })); await second;
  assert.equal(h.bridges[0].removed, undefined);
  h.tick(4000);
  assert.equal(h.bridges[0].removed, true);
});

test('refresh protects the existing task before querying it and never starts another download', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : { snapshots: [state()] }, { autoLoadBridge: false });
  const { url, routes, ...last } = state();
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
  const restoration = h.api.reconnectStreaming(() => {});
  await flush();
  assert.equal(h.bridges.length, 1); assert.equal(h.messages.length, 0);
  h.loadBridge(h.bridges[0]);
  const [restored] = await restoration;
  assert.equal(restored.id, request.id); assert.equal(restored.loaded, last.loaded);
  assert.equal(h.attachments.length, 0);
  assert.equal(h.messages.some(message => message.action === 'start'), false);
  const query = h.messages.find(message => message.action === 'query');
  assert.deepEqual(query.tasks, [{ id: request.id, token: 'a'.repeat(32) }]);
});

test('restoring only completed records does not pin an old Worker or check for updates', async t => {
  const h = await harness(t);
  const { url, ...result } = state('completed');
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), result }]));
  const [restored] = await h.api.reconnectStreaming(() => {});
  assert.equal(restored.status, 'completed');
  assert.equal(h.frames.length, 0); assert.equal(h.messages.length, 0); assert.equal(h.updates, 0);
});

test('query, cancellation and terminal cleanup retain the original task owner after registration changes', async t => {
  const h = await harness(t, message => {
    if (message.action === 'ping') return { protocol: 1, workerBuild: build };
    if (message.action === 'start') return { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` };
    if (message.action === 'query') return { snapshots: [state('downloading', { loaded: 20 * 1024 ** 2 })] };
    if (message.action === 'cancel') return { snapshot: state('cancelled') };
    if (message.action === 'forget') return { forgotten: true };
  });
  const observed = [], replacementMessages = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  const cancelled = assert.rejects(task, error => error.name === 'AbortError');
  await flush();
  h.registration.active = { scriptURL: origin + '/downloads/worker.js', state: 'activated', postMessage: message => replacementMessages.push(message) };
  await h.poll();
  assert.equal(observed.at(-1).loaded, 20 * 1024 ** 2);
  await h.api.cancelStreaming(request.id); await cancelled;
  await h.api.forgetStreaming(request.id);
  assert.deepEqual(replacementMessages, []);
  for (const action of ['query', 'cancel', 'forget']) assert.ok(h.messages.some(message => message.action === action));
});

test('a redundant owner permits result lookup only, never replacement START or false failure', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` });
  const observed = [], replacementMessages = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  const interrupted = assert.rejects(task, error => error.name === 'StreamingStateUnknownError');
  await flush();
  h.worker.state = 'redundant';
  h.registration.active = { scriptURL: origin + '/downloads/worker.js', state: 'activated', postMessage(message, [port]) {
    replacementMessages.push(message); port.postMessage(message.action === 'ping' ? { protocol: 1, workerBuild: 'next-build' } : { snapshots: [], unavailable: [{ id: request.id, ownerGone: true }] });
  } };
  await h.poll(); h.advance(60_001); await h.poll(); await interrupted;
  assert.equal(observed.at(-1).status, 'downloading'); assert.equal(observed.at(-1).recoveryExpired, true);
  assert.equal(observed.at(-1).loaded, 10 * 1024 ** 2);
  assert.equal(h.api.hasStreamingTask(request.id), false);
  assert.ok(replacementMessages.every(message => ['ping', 'query'].includes(message.action)));
  assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
});

test('progress from a different build cannot complete an owned task', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  h.update(state('completed', { workerBuild: 'next-build' }), { scriptURL: origin + '/downloads/worker.js' });
  assert.equal(observed.at(-1).status, 'downloading'); assert.equal(h.api.hasStreamingTask(request.id), true);
  h.update(state('completed', { workerBuild: build })); await task;
});

test('a distinct bridge controller only validates control while parent Worker handles RPC and progress', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : message.action === 'start' ? { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` }
      : message.action === 'forget' ? { forgotten: true } : undefined, { autoLoadBridge: false });
  let childCalls = 0;
  const childController = {
    state: 'activated', scriptURL: h.worker.scriptURL,
    postMessage() { childCalls++; throw new Error('RPC must belong to the parent page'); },
  };
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush(); h.loadBridge(h.bridges[0], { controller: childController }); await flush();
  assert.notEqual(childController, h.worker);
  assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
  h.update(state('completed'));
  assert.equal((await task).workerBuild, build);
  assert.equal(observed.at(-1).status, 'completed');
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
  await h.api.forgetStreaming(request.id);
  assert.equal(h.messages.filter(message => message.action === 'forget').length, 1);
  assert.equal(childCalls, 0, 'releasing the child realm cannot invalidate the task owner used for cleanup');
  assert.deepEqual(JSON.parse(h.storage.get('dokitool-downloads-v1')), []);
});

test('a different parent Worker cannot publish completion even when its script and build match', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  h.update(state('completed', { workerBuild: build }), { scriptURL: h.worker.scriptURL, state: 'activated' });
  assert.equal(observed.at(-1).status, 'downloading'); assert.equal(h.api.hasStreamingTask(request.id), true);
  h.update(state('completed', { workerBuild: build })); await task;
});

for (const retirement of ['before cleanup', 'during cleanup', 'reply timeout']) test(`terminal records can be cleared when the owner is unavailable (${retirement})`, async t => {
  let h;
  h = await harness(t, message => {
    if (message.action === 'ping') return { protocol: 1, workerBuild: build };
    if (message.action === 'start') return { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` };
    if (message.action === 'forget' && retirement === 'during cleanup') {
      h.worker.state = 'redundant';
      return { error: 'owner retired before cleanup finished' };
    }
  });
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush(); h.update(state('completed')); await task; h.tick(4000);
  const replacementMessages = [];
  h.registration.active = { scriptURL: h.worker.scriptURL, state: 'activated', postMessage: message => replacementMessages.push(message) };
  if (retirement === 'before cleanup') h.worker.state = 'redundant';
  const cleanup = h.api.forgetStreaming(request.id);
  await flush();
  if (retirement === 'reply timeout') h.tick(8000);
  await cleanup;
  assert.deepEqual(JSON.parse(h.storage.get('dokitool-downloads-v1')), []);
  assert.deepEqual(replacementMessages, [], 'cleanup cannot be rebound to the replacement Worker');
  assert.equal(h.bridges.length, 1); assert.equal(h.bridges[0].removed, true);
});

test('a pending saved record cannot be forgotten before restoration confirms it stopped', async t => {
  const h = await harness(t);
  const record = { id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now() };
  h.storage.set('dokitool-downloads-v1', JSON.stringify([record]));
  await assert.rejects(h.api.forgetStreaming(request.id), /先确认下载已停止/);
  assert.deepEqual(JSON.parse(h.storage.get('dokitool-downloads-v1')), [record]);
  assert.equal(h.frames.length, 0); assert.equal(h.messages.length, 0);
});

test('only a genuinely unsupported browser exposes the explicit Blob fallback error', async t => {
  const h = await harness(t);
  h.setGlobal('isSecureContext', false);
  await assert.rejects(h.api.downloadStreaming(request, new AbortController().signal, () => {}), error => error.name === 'StreamingUnavailableError' && error.safeToFallback === true);
  assert.equal(h.frames.length, 0); assert.equal(h.messages.length, 0);
  assert.equal(h.api.hasStreamingTask(request.id), false);
});

for (const failure of ['missing bridge document', 'bridge timeout', 'protocol mismatch']) {
  test(`${failure} is reported without claiming unsupported-browser fallback`, async t => {
    const h = await harness(t, message => message.action === 'ping' ? { protocol: 2, workerBuild: build } : undefined, { autoLoadBridge: false });
    const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
    const rejected = assert.rejects(task, error => error.name !== 'StreamingUnavailableError' && !error.safeToFallback);
    await flush();
    if (failure === 'missing bridge document') h.loadBridge(h.bridges[0], { marker: false });
    else if (failure === 'bridge timeout') h.tick(8000);
    else h.loadBridge(h.bridges[0]);
    await rejected;
    assert.equal(h.messages.some(message => message.action === 'start'), false);
    assert.equal(h.attachments.length, 0);
    assert.equal(h.api.hasStreamingTask(request.id), false);
  });
}

const admissionPing = { protocol: 1, workerBuild: 'downloads-admission', capabilities: { admission: true } };
const admittedState = (delivery, revision, patch = {}) => state(delivery === 'claimed' ? 'downloading' : 'queued', {
  delivery, revision, loaded: 0, workerBuild: admissionPing.workerBuild, ...patch,
});

test('a fixed recovery deadline survives empty queries and refresh, then manual query can restore terminal', async t => {
  let found = false;
  const instance = 'owner-instance';
  const h = await harness(t, message => message.action === 'ping' ? { ...admissionPing, workerInstance: instance }
    : { workerInstance: instance, snapshots: found ? [admittedState('claimed', 12, { status: 'completed', workerInstance: instance })] : [] });
  const { url, ...last } = admittedState('claimed', 10, { workerInstance: instance });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
  const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
  const deadline = observed.at(-1).recoveryDeadline;
  h.advance(35_000); await h.poll(); assert.equal(observed.at(-1).recoveryDeadline, deadline);
  h.advance(25_001); await h.poll();
  assert.equal(observed.at(-1).recoveryExpired, true);
  assert.match(observed.at(-1).error, /无法确认下载结果，请查看浏览器下载列表/);
  assert.equal([...h.timers.values()].some(timer => timer.delay === 5000), false);
  h.tick(4000); assert.notEqual(h.bridges[0].removed, true, 'query misses alone cannot release a possibly live owner');
  const count = h.messages.length;
  await h.api.reconnectStreaming(() => {});
  assert.equal(h.messages.length, count + 1, 'expired recovery permits one read-only result check');
  assert.equal(observed.at(-1).recoveryDeadline, deadline, 'the result check cannot renew the recovery window');
  assert.equal([...h.timers.values()].some(timer => timer.delay === 5000), false);
  await h.api.reconnectStreaming(() => {});
  assert.equal(h.messages.length, count + 1, 'repeated restoration in the same page cannot repeat the check');
  found = true; await h.api.queryStreaming(request.id);
  assert.equal(observed.at(-1).status, 'completed');
  assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
  assert.equal(h.attachments.length, 0);
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
});

for (const status of ['completed', 'failed', 'cancelled']) {
  test(`expired refresh reads a stored ${status} result once without restarting observation or delivery`, async t => {
    const instance = 'original-instance';
    const h = await harness(t, message => message.action === 'ping'
      ? { ...admissionPing, workerInstance: 'replacement-instance' }
      : { snapshots: [admittedState('claimed', 12, { status, workerInstance: instance, filename: '作品.mp4', error: status === 'failed' ? 'truncated' : undefined })] });
    const { url, ...last } = admittedState('claimed', 10, { workerInstance: instance, filename: '作品.bin' });
    const deadline = Date.now() - 1;
    h.storage.set('dokitool-downloads-v1', JSON.stringify([{
      id: request.id, token: 'a'.repeat(32), filename: last.filename, savedAt: Date.now(),
      recoveryDeadline: deadline, ownerGone: true, last,
    }]));
    const observed = [];
    const [restored] = await h.api.reconnectStreaming(value => observed.push(value));
    assert.equal(restored.status, status);
    assert.equal(observed.at(-1).filename, '作品.mp4');
    assert.equal(restored.observation, undefined);
    assert.equal(restored.recoveryDeadline, undefined);
    assert.equal(h.messages.filter(message => message.action === 'query').length, 1);
    assert.deepEqual(h.messages.find(message => message.action === 'query').tasks, [{ id: request.id, token: 'a'.repeat(32), workerInstance: instance }]);
    assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
    assert.equal(h.attachments.length, 0);
    assert.equal([...h.timers.values()].some(timer => timer.delay === 5000), false);
    await h.api.reconnectStreaming(() => {});
    assert.equal(h.messages.filter(message => message.action === 'query').length, 1);
    h.tick(4000); assert.equal(h.bridges[0].removed, true);
  });
}

for (const response of ['missing', 'active', 'wrong instance', 'old revision', 'wrong id', 'query error']) {
  test(`expired refresh keeps its original deadline when a result check returns ${response}`, async t => {
    const instance = 'original-instance';
    const candidate = admittedState('claimed', response === 'old revision' ? 9 : 12, {
      status: response === 'active' ? 'downloading' : 'completed',
      workerInstance: response === 'wrong instance' ? 'different-instance' : instance,
      ...(response === 'wrong id' ? { id: 'another0000000001' } : {}),
    });
    const h = await harness(t, message => message.action === 'ping'
      ? { ...admissionPing, workerInstance: instance }
      : response === 'query error' ? { error: 'temporary failure' }
        : { snapshots: response === 'missing' ? [] : [candidate] });
    const { url, ...last } = admittedState('claimed', 10, { workerInstance: instance });
    const deadline = Date.now() - 1;
    h.storage.set('dokitool-downloads-v1', JSON.stringify([{
      id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(),
      recoveryDeadline: deadline, cancelRequested: true, last,
    }]));
    const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
    assert.equal(h.messages.filter(message => message.action === 'query').length, 1);
    assert.equal(observed.at(-1).observation, 'unknown');
    assert.equal(observed.at(-1).recoveryExpired, true);
    assert.equal(observed.at(-1).recoveryDeadline, deadline);
    assert.equal(JSON.parse(h.storage.get('dokitool-downloads-v1'))[0].recoveryDeadline, deadline);
    assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
    assert.equal(h.attachments.length, 0);
    assert.equal([...h.timers.values()].some(timer => timer.delay === 5000), false);
    if (response === 'active') {
      h.update(admittedState('claimed', 13, { workerInstance: instance }));
      assert.equal(observed.at(-1).recoveryDeadline, deadline, 'subscribed progress must not reopen automatic observation');
      assert.equal([...h.timers.values()].some(timer => timer.delay === 5000), false);
      h.update(admittedState('claimed', 14, { status: 'completed', workerInstance: instance }));
      assert.equal(observed.at(-1).status, 'completed', 'a same-owner late terminal remains authoritative');
    }
    await h.api.reconnectStreaming(() => {});
    assert.equal(h.messages.filter(message => message.action === 'query').length, 1);
  });
}

test('old client-inferred interrupted is rechecked, but confirmed terminal summaries remain absorbing', async t => {
  const h = await harness(t, message => message.action === 'ping' ? admissionPing
    : { snapshots: [admittedState('claimed', 5, { workerInstance: 'old-instance', status: 'completed' })] });
  const { url, ...result } = admittedState('claimed', 900, { status: 'interrupted' });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), result }]));
  const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
  assert.equal(observed.at(-1).status, 'completed', 'legacy revision without an execution identity must not reject durable evidence');
  const queries = h.messages.length; await h.api.queryStreaming(request.id);
  assert.equal(h.messages.length, queries); h.update(admittedState('claimed', 901, { status: 'failed', workerInstance: 'old-instance' }));
  assert.equal(observed.at(-1).status, 'completed');
});

test('same-build restart reports old active ownership gone without adopting a new execution', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { ...admissionPing, workerInstance: 'new-instance' }
    : { snapshots: [], workerInstance: 'new-instance', unavailable: [{ id: request.id, ownerGone: true }] });
  const { url, ...last } = admittedState('claimed', 20, { workerInstance: 'old-instance' });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
  const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
  assert.equal(observed.at(-1).observation, 'unknown'); assert.equal(observed.at(-1).ownerGone, true);
  assert.equal(observed.at(-1).workerInstance, 'old-instance');
  h.update(admittedState('claimed', 100, { status: 'completed', workerInstance: 'new-instance' }));
  assert.notEqual(observed.at(-1).status, 'completed');
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
  h.advance(60_001); await h.poll(); assert.equal(observed.at(-1).recoveryExpired, true);
  assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
});

for (const alreadyExpired of [false, true]) {
  test(`legacy build-only recovery releases a replaced owner${alreadyExpired ? ' after a saved deadline' : ''} without inventing a result`, async t => {
    const h = await harness(t, message => message.action === 'ping'
      ? { protocol: 1, workerBuild: 'downloads-20261031.1', workerInstance: 'current-instance' }
      : message.action === 'forget' ? { forgotten: true }
        : { snapshots: [], unavailable: [{ id: request.id, ownerGone: false }] });
    const { url, ...last } = state('downloading', { workerBuild: 'downloads-20261030.4' });
    h.storage.set('dokitool-downloads-v1', JSON.stringify([{
      id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last,
      ...(alreadyExpired ? { recoveryDeadline: Date.now() - 1 } : {}),
    }]));
    const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
    assert.equal(observed.at(-1).status, 'downloading');
    assert.equal(observed.at(-1).observation, 'unknown');
    assert.equal(observed.at(-1).ownerGone, true, 'a verified replacement build cannot own the legacy in-memory transfer');
    assert.equal(h.api.hasStreamingTask(request.id), false);
    h.tick(4000); assert.equal(h.bridges[0].removed, true);
    if (!alreadyExpired) { h.advance(60_001); await h.poll(); }
    assert.equal(observed.at(-1).recoveryExpired, true);
    assert.match(observed.at(-1).error, /无法确认下载结果/);
    assert.equal([...h.timers.values()].some(timer => timer.delay === 5000), false);
    assert.equal(h.messages.filter(message => message.action === 'query').length, 1);
    await h.api.forgetStreaming(request.id);
    assert.deepEqual(JSON.parse(h.storage.get('dokitool-downloads-v1')), []);
    assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
    assert.equal(h.attachments.length, 0);
  });
}

test('legacy build replacement still queries for a trusted terminal instead of stopping at ownerGone', async t => {
  let found = false;
  const h = await harness(t, message => message.action === 'ping'
    ? { protocol: 1, workerBuild: 'downloads-20261031.1', workerInstance: 'current-instance' }
    : { snapshots: found ? [state('completed', { workerBuild: 'downloads-20261030.4', revision: 2 })] : [] });
  const { url, ...last } = state('downloading', { workerBuild: 'downloads-20261030.4', revision: 1 });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
  const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
  assert.equal(h.messages.filter(message => message.action === 'query').length, 1);
  assert.equal(observed.at(-1).ownerGone, true);
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
  h.advance(60_001); await h.poll();
  found = true; await h.api.queryStreaming(request.id);
  assert.equal(observed.at(-1).status, 'completed');
  assert.equal(observed.at(-1).observation, undefined);
  assert.equal(observed.at(-1).ownerGone, undefined);
  assert.equal(h.messages.filter(message => message.action === 'query').length, 2);
  assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
  assert.equal(h.attachments.length, 0);
});

for (const alreadyRestored of [false, true]) test(`legacy build-only recovery clears through the real composable, Pinia store and streaming module${alreadyRestored ? ' after refreshing an expired record' : ''}`, async t => {
  const h = await harness(t, message => message.action === 'ping'
    ? { protocol: 1, workerBuild: 'downloads-20261031.1', workerInstance: 'current-instance' }
    : message.action === 'forget' ? { forgotten: true } : { snapshots: [] }, { withStore: true });
  const { url, ...last } = state('downloading', { workerBuild: 'downloads-20261030.4' });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{
    id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last,
    ...(alreadyRestored ? { recoveryDeadline: Date.now() - 1, ownerGone: true } : {}),
  }]));
  const store = h.api.useVideoStore(h.api.createPinia());
  const toasts = [];
  const ui = h.api.useMediaDownload({ videoStore: store, selection: h.api.useVideoSelection({ videoStore: store }), resolveItem: async item => item, showToast: (...args) => toasts.push(args) });
  await ui.restoreDownloads();
  assert.equal(store.downloads.length, 1);
  assert.equal(store.downloads[0].ownerGone, true);
  if (!alreadyRestored) { h.advance(60_001); await h.poll(); h.tick(4000); }
  assert.equal(store.downloads[0].recoveryExpired, true);
  await ui.handleClearCompleted(alreadyRestored ? 'all' : store.downloads[0].id);
  assert.deepEqual(toasts, []);
  assert.equal(h.messages.filter(message => message.action === 'forget').length, 1);
  assert.equal(store.downloads.length, 0);
  assert.deepEqual(JSON.parse(h.storage.get('dokitool-downloads-v1')), []);
  assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
});

for (const [savedBuild, activeBuild] of [
  ['downloads-20261030.4', 'downloads-20261030.4'],
  [undefined, 'downloads-20261031.1'],
  ['legacy', 'downloads-20261031.1'],
  ['downloads-20261030.4', undefined],
]) {
  test(`legacy query misses do not prove retirement when build evidence is ${savedBuild} / ${activeBuild}`, async t => {
    const h = await harness(t, message => message.action === 'ping'
      ? { protocol: 1, workerBuild: activeBuild, workerInstance: 'current-instance' } : { snapshots: [] });
    const { url, ...last } = state('downloading', { workerBuild: savedBuild });
    h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
    const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
    h.advance(60_001); await h.poll(); h.tick(4000);
    assert.equal(observed.at(-1).recoveryExpired, true);
    assert.equal(observed.at(-1).observation, 'unknown');
    assert.equal(observed.at(-1).ownerGone, undefined);
    assert.equal(h.api.hasStreamingTask(request.id), true);
    assert.notEqual(h.bridges[0].removed, true);
    await assert.rejects(h.api.forgetStreaming(request.id), /先确认下载已停止/);
    assert.equal(h.messages.some(message => ['start', 'cancel', 'forget'].includes(message.action)), false);
  });
}

test('uncertainty accepts the same execution authoritative failure and rejects older or conflicting terminals', async t => {
  const instance = 'original-instance';
  const h = await harness(t, message => message.action === 'ping' ? { ...admissionPing, workerInstance: instance } : { snapshots: [] });
  const { url, ...last } = admittedState('claimed', 10, { workerInstance: instance });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
  const observed = []; await h.api.reconnectStreaming(value => observed.push(value));
  h.update(admittedState('claimed', 9, { status: 'completed', workerInstance: instance }));
  assert.equal(observed.at(-1).observation, 'unknown');
  h.update(admittedState('claimed', 11, { status: 'failed', error: 'truncated', workerInstance: instance }));
  assert.equal(observed.at(-1).status, 'failed');
  h.update(admittedState('claimed', 12, { status: 'completed', workerInstance: instance }));
  assert.equal(observed.at(-1).status, 'failed', 'completed is not privileged over a confirmed failure');
});

test('admission waits without an attachment and opens exactly once when the Worker reports ready', async t => {
  const h = await harness(t, message => message.action === 'ping' ? admissionPing
    : message.action === 'start' ? { snapshot: admittedState('waiting', 1) } : undefined);
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  const start = h.messages.find(message => message.action === 'start');
  assert.equal(start.admission, true);
  assert.equal(h.api.hasStreamingTask(request.id), true);
  assert.equal(h.attachments.length, 0, 'a queued admission must not create a long-lived attachment fetch');
  assert.equal(observed.at(-1).delivery, 'waiting');

  h.update(admittedState('ready', 2)); await flush();
  assert.equal(h.attachments.length, 1);
  assert.equal(h.attachments[0].src, `/downloads/file/${request.id}/${start.token}`);
  h.update(admittedState('ready', 2));
  h.update(admittedState('claimed', 3, { loaded: 1024 }));
  h.update(admittedState('ready', 2)); await flush();
  assert.equal(h.attachments.length, 1);
  assert.equal(observed.at(-1).delivery, 'claimed');
  assert.equal(observed.at(-1).loaded, 1024);
  h.update(admittedState('claimed', 4, { status: 'completed', loaded: 100 * 1024 ** 2 }));
  assert.equal((await task).status, 'completed');
  assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
});

test('a legacy Worker without admission capability keeps its original downloadUrl flow', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: 'downloads-20261030.3' }
    : message.action === 'start' ? { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` } : undefined);
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush();
  assert.notEqual(h.messages.find(message => message.action === 'start').admission, true);
  assert.equal(h.attachments.length, 1);
  h.update(state('completed')); await task;
});

for (const delivery of ['waiting', 'ready', 'claimed']) {
  test(`refresh recovery of admission ${delivery} never sends another START`, async t => {
    const h = await harness(t, message => message.action === 'ping' ? admissionPing
      : message.action === 'query' ? { snapshots: [admittedState(delivery, 4)] } : undefined);
    const { url, ...last } = admittedState(delivery, 3);
    h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last }]));
    const [restored] = await h.api.reconnectStreaming(() => {});
    assert.equal(restored.id, request.id); assert.equal(restored.delivery, delivery);
    assert.equal(h.messages.some(message => message.action === 'start'), false);
    assert.equal(h.attachments.length, delivery === 'ready' ? 1 : 0);
    if (delivery === 'ready') assert.equal(h.attachments[0].src, `/downloads/file/${request.id}/${'a'.repeat(32)}`);
    h.update(admittedState('claimed', 5, { status: 'completed', loaded: 100 * 1024 ** 2 }));
  });
}

test('a lost admission START acknowledgement remains unknown and later readiness never duplicates START', async t => {
  let startPort;
  const h = await harness(t, (message, port) => {
    if (message.action === 'ping') return admissionPing;
    if (message.action === 'start') { startPort = port; return undefined; }
    if (message.action === 'query') return { snapshots: [admittedState('ready', 2)] };
  });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  const rejected = assert.rejects(task, error => error.name === 'StreamingStateUnknownError' && !error.safeToFallback);
  await flush(); h.tick(8000); await rejected;
  assert.equal(observed.at(-1).observation, 'unknown');
  assert.equal(h.attachments.length, 0); assert.equal(h.api.hasStreamingTask(request.id), true);
  await h.poll();
  assert.equal(h.attachments.length, 1); assert.equal(observed.at(-1).delivery, 'ready');
  startPort.postMessage({ snapshot: admittedState('waiting', 1) }); await flush();
  assert.equal(observed.at(-1).delivery, 'ready'); assert.equal(h.attachments.length, 1);
  assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
  h.update(admittedState('claimed', 3, { status: 'completed', loaded: 100 * 1024 ** 2 }));
});

test('revisions reject delayed query results and terminal state absorbs later snapshots', async t => {
  let queryPort;
  const h = await harness(t, (message, port) => {
    if (message.action === 'ping') return admissionPing;
    if (message.action === 'start') return { snapshot: admittedState('ready', 1) };
    if (message.action === 'query') { queryPort = port; return undefined; }
  });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  h.update(admittedState('claimed', 3, { loaded: 20 * 1024 ** 2 }));
  const poll = h.poll(); await flush();
  h.update(admittedState('claimed', 4, { loaded: 30 * 1024 ** 2 }));
  queryPort.postMessage({ snapshots: [admittedState('claimed', 2, { loaded: 10 * 1024 ** 2 })] }); await poll; await flush();
  assert.equal(observed.at(-1).revision, 4); assert.equal(observed.at(-1).loaded, 30 * 1024 ** 2);
  h.update(admittedState('claimed', 5, { status: 'completed', loaded: 100 * 1024 ** 2 })); await task;
  h.update(admittedState('claimed', 6, { loaded: 40 * 1024 ** 2 }));
  h.update(admittedState('claimed', 7, { status: 'failed', error: 'late stale failure' }));
  assert.equal(observed.at(-1).status, 'completed');
  assert.equal(observed.at(-1).loaded, 100 * 1024 ** 2);
  assert.equal(h.api.hasStreamingTask(request.id), false);
});

test('legacy snapshots without revisions cannot move bytes or lifecycle stages backwards', async t => {
  const h = await harness(t, message => message.action === 'ping' ? { protocol: 1, workerBuild: build }
    : message.action === 'start' ? { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` } : undefined);
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  await flush();
  h.update(state('downloading', { loaded: 30 * 1024 ** 2 }));
  h.update(state('downloading', { loaded: 5 * 1024 ** 2 }));
  h.update(state('preparing', { loaded: 30 * 1024 ** 2 }));
  assert.equal(observed.at(-1).loaded, 30 * 1024 ** 2);
  assert.equal(observed.at(-1).status, 'downloading');
  h.update(state('completed', { loaded: 100 * 1024 ** 2 })); await task;
  h.update(state('downloading', { loaded: 100 * 1024 ** 2 }));
  assert.equal(observed.at(-1).status, 'completed');
});

test('clearing restored terminal records can send token-authenticated forget to the active Worker', async t => {
  const h = await harness(t, message => message.action === 'ping' ? admissionPing
    : message.action === 'forget' ? { forgotten: true } : undefined);
  const { url, ...result } = admittedState('claimed', 5, { status: 'completed', loaded: 100 * 1024 ** 2 });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), result }]));
  await h.api.reconnectStreaming(() => {});
  assert.equal(h.messages.length, 0, 'restoring a terminal summary alone does not contact the Worker');
  await h.api.forgetStreaming(request.id);
  const forgotten = h.messages.find(message => message.action === 'forget');
  assert.ok(forgotten, 'clear must release retained terminal entries instead of only hiding local cards');
  assert.equal(forgotten.id, request.id); assert.equal(forgotten.token, 'a'.repeat(32));
  assert.equal(h.messages.some(message => ['start', 'cancel'].includes(message.action)), false);
  assert.equal(h.frames.length, 0, 'terminal-history cleanup must not retain a new bridge');
  assert.equal(h.updates, 0); assert.equal(h.registrations, 0);
  assert.deepEqual(JSON.parse(h.storage.get('dokitool-downloads-v1')), []);
});

test('an explicit START refusal fails cleanly instead of becoming an uncertain live task', async t => {
  const h = await harness(t, message => message.action === 'ping' ? admissionPing
    : message.action === 'start' ? { error: '下载任务过多，请清理后重试' } : undefined);
  const observed = [];
  await assert.rejects(h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot)), /下载任务过多/);
  assert.equal(observed.at(-1).status, 'failed'); assert.equal(observed.at(-1).observation, undefined);
  assert.equal(h.api.hasStreamingTask(request.id), false); assert.equal(h.attachments.length, 0);
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
});

test('cancelling an admitted waiting task never opens an attachment or restarts delivery', async t => {
  const h = await harness(t, message => message.action === 'ping' ? admissionPing
    : message.action === 'start' ? { snapshot: admittedState('waiting', 1) }
      : message.action === 'cancel' ? { snapshot: admittedState('waiting', 2, { status: 'cancelled' }) } : undefined);
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  const cancelled = assert.rejects(task, { name: 'AbortError' });
  await flush(); await h.api.cancelStreaming(request.id); await cancelled;
  h.update(admittedState('ready', 3)); await flush();
  assert.equal(h.attachments.length, 0); assert.equal(h.api.hasStreamingTask(request.id), false);
  assert.equal(h.messages.filter(message => message.action === 'start').length, 1);
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
});

test('one old pending download survives a hundred newer terminal records and refresh only queries the pending task', async t => {
  const h = await harness(t, message => message.action === 'ping' ? admissionPing
    : message.action === 'query' ? { snapshots: [admittedState('claimed', 3, { loaded: 20 * 1024 ** 2 })] } : undefined);
  const { url, ...last } = admittedState('claimed', 2, { loaded: 10 * 1024 ** 2 });
  const oldPending = { id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now() - 25 * 60 * 60_000, last };
  const completed = Array.from({ length: 100 }, (_, index) => {
    const id = `completed${String(index).padStart(16, '0')}`;
    const { url: _url, ...result } = admittedState('claimed', 5, { id, status: 'completed', loaded: 100 * 1024 ** 2 });
    return { id, token: 'b'.repeat(32), filename: `已完成${index}.mp4`, savedAt: Date.now(), result };
  });
  h.storage.set('dokitool-downloads-v1', JSON.stringify([oldPending, ...completed]));
  const restored = await h.api.reconnectStreaming(() => {});
  assert.equal(restored.find(snapshot => snapshot.id === request.id)?.status, 'downloading');
  assert.equal(h.api.hasStreamingTask(request.id), true);
  const queries = h.messages.filter(message => message.action === 'query');
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].tasks, [{ id: request.id, token: oldPending.token }]);
  assert.equal(h.messages.filter(message => message.action === 'ping').length, 1);
  assert.equal(h.bridges.length, 1); assert.equal(h.bridges[0].removed, undefined);
  assert.equal(h.attachments.length, 0);
  assert.ok(JSON.parse(h.storage.get('dokitool-downloads-v1')).some(key => key.id === request.id), 'a checkpoint write must not evict the pending record');
  h.update(admittedState('claimed', 4, { status: 'completed', loaded: 100 * 1024 ** 2 }));
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
});

test('ten restored pending tasks share one handshake and one grouped query', async t => {
  const records = Array.from({ length: 10 }, (_, index) => ({
    id: `pending${String(index).padStart(16, '0')}`, token: `${index}`.repeat(32), filename: `等待${index}.mp4`,
  }));
  const h = await harness(t, message => message.action === 'ping' ? admissionPing
    : message.action === 'query' ? { snapshots: message.tasks.map(({ id }) => admittedState('waiting', 2, { id })) } : undefined);
  h.storage.set('dokitool-downloads-v1', JSON.stringify(records.map(key => ({ ...key, savedAt: Date.now() }))));
  const restored = await h.api.reconnectStreaming(() => {});
  assert.equal(restored.length, 10);
  assert.equal(h.messages.filter(message => message.action === 'ping').length, 1);
  const queries = h.messages.filter(message => message.action === 'query');
  assert.equal(queries.length, 1); assert.equal(queries[0].tasks.length, 10);
  assert.equal(h.bridges.length, 1); assert.equal(h.attachments.length, 0);
  assert.equal(h.messages.some(message => message.action === 'start'), false);
  records.forEach(({ id }) => h.update(admittedState('waiting', 3, { id, status: 'cancelled' })));
  h.tick(4000); assert.equal(h.bridges[0].removed, true);
});

test('a ready push cannot claim an admitted attachment while cancellation awaits acknowledgement', async t => {
  let cancelPort;
  const h = await harness(t, (message, port) => {
    if (message.action === 'ping') return admissionPing;
    if (message.action === 'start') return { snapshot: admittedState('waiting', 1) };
    if (message.action === 'cancel') { cancelPort = port; return undefined; }
  });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  const cancelled = assert.rejects(task, { name: 'AbortError' });
  await flush();
  const cancelling = h.api.cancelStreaming(request.id);
  const alsoCancelling = h.api.cancelStreaming(request.id);
  await flush();
  assert.equal(h.messages.filter(message => message.action === 'cancel').length, 1, 'one task shares an in-flight cancellation request');
  h.update(admittedState('ready', 2)); await flush();
  assert.equal(h.attachments.length, 0);
  assert.notEqual(observed.at(-1).status, 'cancelled', 'intent does not establish a confirmed terminal outcome');
  assert.equal(h.api.hasStreamingTask(request.id), true);
  assert.equal(JSON.parse(h.storage.get('dokitool-downloads-v1'))[0].cancelRequested, true);
  h.tick(4000); assert.equal(h.bridges[0].removed, undefined);
  cancelPort.postMessage({ snapshot: admittedState('waiting', 3, { status: 'cancelled' }) });
  await Promise.all([cancelling, alsoCancelling, cancelled]);
  assert.equal(observed.at(-1).status, 'cancelled'); assert.equal(h.attachments.length, 0);
});

test('AbortSignal cancellation suppresses ready delivery before its Worker reply arrives', async t => {
  let cancelPort;
  const h = await harness(t, (message, port) => {
    if (message.action === 'ping') return admissionPing;
    if (message.action === 'start') return { snapshot: admittedState('waiting', 1) };
    if (message.action === 'cancel') { cancelPort = port; return undefined; }
  });
  const controller = new AbortController(), observed = [];
  const task = h.api.downloadStreaming(request, controller.signal, snapshot => observed.push(snapshot));
  const cancelled = assert.rejects(task, { name: 'AbortError' });
  await flush(); controller.abort();
  h.update(admittedState('ready', 2)); await flush();
  assert.equal(h.attachments.length, 0); assert.equal(h.api.hasStreamingTask(request.id), true);
  assert.notEqual(observed.at(-1).status, 'cancelled');
  assert.equal(h.messages.filter(message => message.action === 'cancel').length, 1);
  assert.equal(JSON.parse(h.storage.get('dokitool-downloads-v1'))[0].cancelRequested, true);
  cancelPort.postMessage({ snapshot: admittedState('waiting', 3, { status: 'cancelled' }) });
  await cancelled;
  assert.equal(h.attachments.length, 0); assert.equal(observed.at(-1).status, 'cancelled');
});

test('refresh preserves unconfirmed cancellation intent and reissues cancel without claiming a ready attachment', async t => {
  let cancelPort;
  const h = await harness(t, (message, port) => {
    if (message.action === 'ping') return admissionPing;
    if (message.action === 'query') return { snapshots: [admittedState('ready', 2)] };
    if (message.action === 'cancel') { cancelPort = port; return undefined; }
  });
  const { url, ...last } = admittedState('waiting', 1);
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename, savedAt: Date.now(), last, cancelRequested: true }]));
  const observed = [];
  const restoration = h.api.reconnectStreaming(snapshot => observed.push(snapshot));
  await flush();
  assert.equal(h.attachments.length, 0);
  assert.equal(h.messages.some(message => message.action === 'start'), false);
  const cancellations = h.messages.filter(message => message.action === 'cancel');
  assert.equal(cancellations.length, 1);
  assert.equal(cancellations[0].id, request.id); assert.equal(cancellations[0].token, 'a'.repeat(32));
  assert.equal(observed.at(-1).observation, 'unknown', 'a ready query cannot confirm the outstanding cancellation');
  assert.notEqual(observed.at(-1).status, 'cancelled');
  assert.equal(h.api.hasStreamingTask(request.id), true);
  h.update(admittedState('ready', 3)); await flush();
  assert.equal(h.attachments.length, 0); assert.equal(observed.at(-1).observation, 'unknown', 'a later ready push cannot clear cancellation uncertainty');
  cancelPort.postMessage({ snapshot: admittedState('waiting', 4, { status: 'cancelled' }) });
  await restoration; await flush();
  assert.equal(observed.at(-1).status, 'cancelled'); assert.equal(observed.at(-1).observation, undefined);
  assert.equal(h.api.hasStreamingTask(request.id), false); assert.equal(h.attachments.length, 0);
});

test('Issue #48 [P0-1]: orphan waiting worker is nudged with skip-waiting and activates immediately', async t => {
  const h = await harness(t, message =>
    message.action === 'ping' ? { protocol: 1, workerBuild: build }
      : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` });
  const waitingMessages = [];
  const waitingListeners = new Set();
  const waitingWorker = {
    scriptURL: origin + '/downloads/worker.js',
    state: 'installed',
    addEventListener(type, fn) { if (type === 'statechange') waitingListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'statechange') waitingListeners.delete(fn); },
    postMessage(msg) {
      waitingMessages.push(msg);
      if (msg?.protocol === 1 && msg?.action === 'skip-waiting') {
        queueMicrotask(() => {
          waitingWorker.state = 'activated';
          h.registration.waiting = null;
          h.registration.active = h.worker;
          for (const fn of [...waitingListeners]) fn();
        });
      }
    },
  };
  h.registration.active = null;
  h.registration.waiting = waitingWorker;

  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush();
  assert.deepEqual(waitingMessages, [{ protocol: 1, action: 'skip-waiting' }]);
  assert.equal(h.messages.filter(m => m.action === 'start').length, 1);
  h.update(state('completed'));
  assert.equal((await task).status, 'completed');
});

test('Issue #48 [P0-1]: unresponsive waiting worker self-heals via single unregister + re-register, and double timeout throws StreamingUnavailableError', async t => {
  // 1. Stuck old waiting worker ignores skip-waiting -> 2500ms timeout triggers unregister + register -> activates cleanly!
  const h = await harness(t, message =>
    message.action === 'ping' ? { protocol: 1, workerBuild: build }
      : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` });
  let unregisterCalls = 0;
  let registerCalls = 0;
  const stuckWaiting = {
    scriptURL: origin + '/downloads/worker.js',
    state: 'installed',
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
  };
  const stuckReg = {
    active: null,
    installing: null,
    waiting: stuckWaiting,
    scope: origin + '/downloads/',
    unregister: async () => { unregisterCalls++; return true; },
    update: async () => {},
  };
  const freshReg = {
    active: h.worker,
    installing: null,
    waiting: null,
    scope: origin + '/downloads/',
    unregister: async () => true,
    update: async () => {},
  };
  const origSw = globalThis.navigator.serviceWorker;
  globalThis.navigator.serviceWorker = {
    ...origSw,
    getRegistration: async () => stuckReg,
    register: async () => {
      registerCalls++;
      h.registration.active = h.worker;
      return freshReg;
    },
  };
  const origLoadBridge = h.loadBridge;
  // Ensure auto-load bridge gets freshReg.active as controller
  h.registration.active = h.worker;
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush();
  assert.equal(unregisterCalls, 0);
  h.tick(2500);
  await flush();
  assert.equal(unregisterCalls, 1, 'must unregister deadlocked waiting registration once');
  assert.equal(registerCalls, 1, 'must re-register worker once after unregister');
  assert.equal(h.messages.filter(m => m.action === 'start').length, 1);
  h.update(state('completed'));
  assert.equal((await task).status, 'completed');
  void origLoadBridge;

  // 2. If re-registered worker ALSO fails to activate -> throws StreamingUnavailableError (permitting Blob/extension fallback)
  let unregisterCalls2 = 0;
  let registerCalls2 = 0;
  const stuckAgain = {
    active: null,
    installing: null,
    waiting: stuckWaiting,
    scope: origin + '/downloads/',
    unregister: async () => { unregisterCalls2++; return true; },
    update: async () => {},
  };
  globalThis.navigator.serviceWorker = {
    ...origSw,
    getRegistration: async () => stuckAgain,
    register: async () => { registerCalls2++; return stuckAgain; },
  };
  const failedTask = h.api.downloadStreaming(
    { ...request, id: 'task0000000000099' },
    new AbortController().signal,
    () => {},
  );
  const rejected = assert.rejects(
    failedTask,
    error => error.name === 'StreamingUnavailableError' && error.safeToFallback === true,
  );
  await flush();
  h.tick(2500);
  await flush();
  h.tick(8000);
  await rejected;
  assert.equal(unregisterCalls2, 1, 'must unregister at most once');
  assert.equal(registerCalls2, 1, 'must re-register at most once');
});

test('Issue #48 [B2-Polish-2]: activated() hands off to non-redundant replacement worker when tracked worker turns redundant', async t => {
  const h = await harness(t, message =>
    message.action === 'ping' ? { protocol: 1, workerBuild: build }
      : { snapshot: state(), downloadUrl: `/downloads/file/${request.id}/${message.token}` });
  const replacementListeners = new Set();
  const replacement = {
    scriptURL: origin + '/downloads/worker.js',
    state: 'activating',
    addEventListener(type, fn) { if (type === 'statechange') replacementListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'statechange') replacementListeners.delete(fn); },
    postMessage: (...args) => h.worker.postMessage(...args),
  };
  h.worker.state = 'activating';
  h.registration.active = null;
  h.registration.installing = h.worker;
  h.registration.waiting = replacement;

  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush();
  assert.equal(h.messages.length, 0);

  // Tracked worker turns redundant while replacement is non-redundant on reg -> must hand off without failing!
  h.transition('redundant');
  await flush();
  assert.equal(replacementListeners.size, 1, 'must attach statechange to replacement worker');

  replacement.state = 'activated';
  h.registration.waiting = null;
  h.registration.active = replacement;
  for (const fn of [...replacementListeners]) fn();
  await flush();

  assert.equal(h.messages.filter(m => m.action === 'start').length, 1);
  h.update(state('completed'), replacement);
  assert.equal((await task).status, 'completed');
});

test('v0.1.4 PR-3: persists ping workerInstance before START so lost START ACK + SW restart truthfully reports ownerGone', async t => {
  let currentInstance = 'sw-instance-alpha';
  const queryTasks = [];
  const h = await harness(t, message => {
    if (message.action === 'ping') return { ...admissionPing, workerInstance: currentInstance };
    if (message.action === 'start') return undefined; // simulate dropped START ACK
    if (message.action === 'query') {
      queryTasks.push(...(message.tasks || []));
      return {
        workerInstance: currentInstance,
        snapshots: [],
        unavailable: (message.tasks || [])
          .filter(item => item.workerInstance && item.workerInstance !== currentInstance)
          .map(item => ({ id: item.id, ownerGone: true })),
      };
    }
    return undefined;
  });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot));
  void task.catch(() => {});
  await flush();
  // Persisted record BEFORE START ACK completes must already record workerInstance
  const persisted = JSON.parse(h.storage.get('dokitool-downloads-v1') || '[]');
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].workerInstance, 'sw-instance-alpha');

  // Timeout the START RPC (8000ms) -> enters unknown recovery rather than falling back to Blob
  h.tick(8000);
  await flush();
  assert.equal(observed.at(-1)?.observation, 'unknown');

  // Now simulate SW restart with a new workerInstance -> next query carries saved workerInstance and proves previous owner is gone!
  currentInstance = 'sw-instance-beta';
  await h.poll();
  assert.equal(queryTasks.at(-1)?.workerInstance, 'sw-instance-alpha');
  const afterRestart = observed.at(-1);
  assert.equal(afterRestart?.ownerGone, true, 'SW restart after lost START ACK must set ownerGone: true');
  assert.equal(afterRestart?.observation, 'unknown');
});

test('R193-01: browser SW policy denial (SecurityError/InvalidStateError/NotSupportedError or getter throw) maps to StreamingUnavailableError and preserves full fallback chain', async t => {
  const cases = [
    {
      label: 'getRegistration rejects SecurityError',
      setup: () => {
        globalThis.navigator.serviceWorker.getRegistration = async () => {
          throw new DOMException('The operation is insecure.', 'SecurityError');
        };
      },
    },
    {
      label: 'register throws SecurityError synchronously',
      setup: () => {
        globalThis.navigator.serviceWorker.getRegistration = async () => undefined;
        globalThis.navigator.serviceWorker.register = () => {
          throw new DOMException('Permission denied', 'SecurityError');
        };
      },
    },
    {
      label: 'register rejects InvalidStateError',
      setup: () => {
        globalThis.navigator.serviceWorker.getRegistration = async () => undefined;
        globalThis.navigator.serviceWorker.register = async () => {
          throw new DOMException('Invalid state', 'InvalidStateError');
        };
      },
    },
    {
      label: 'register rejects NotSupportedError (module SW unsupported)',
      setup: () => {
        globalThis.navigator.serviceWorker.getRegistration = async () => undefined;
        globalThis.navigator.serviceWorker.register = async () => {
          throw new DOMException('Module worker unsupported', 'NotSupportedError');
        };
      },
    },
    {
      label: 'navigator.serviceWorker getter throws SecurityError',
      setup: h => {
        const nav = {};
        Object.defineProperty(nav, 'serviceWorker', {
          configurable: true,
          get() { throw new DOMException('Storage restricted', 'SecurityError'); },
        });
        h.setGlobal('navigator', nav);
      },
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const h = await harness(t, undefined, { withManager: true });
    tc.setup(h);
    const req = { ...request, id: `policy0000000000${i}` };

    // 1. Direct downloadStreaming exposes StreamingUnavailableError (safeToFallback === true) before START
    await assert.rejects(
      h.api.downloadStreaming(req, new AbortController().signal, () => {}),
      error => error.name === 'StreamingUnavailableError' && error.safeToFallback === true,
      tc.label,
    );
    assert.equal(h.api.hasStreamingTask(req.id), false, tc.label);
    assert.equal(h.messages.length, 0, tc.label);

    // 2. Through real createDownloadManager: eligible attachment hands off natively before Blob
    const attachCalls = [];
    const mAttach = h.api.createDownloadManager({
      downloadStreaming: h.api.downloadStreaming,
      probeNative: async () => { attachCalls.push('probe'); return { url: req.url, filename: '附件.mp4' }; },
      handoffNative: () => attachCalls.push('native'),
      downloadBlob: async input => { attachCalls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
    });
    const resAttach = await mAttach.run(req, new AbortController().signal, () => {});
    assert.equal(resAttach.transport, 'browser_native', tc.label);
    assert.equal(resAttach.status, 'handed-off', tc.label);
    assert.deepEqual(attachCalls, ['probe', 'native'], tc.label);

    // 3. Through real createDownloadManager: non-attachment falls back to Blob when extension declines
    const blobCalls = [];
    const mBlob = h.api.createDownloadManager({
      downloadStreaming: h.api.downloadStreaming,
      probeNative: async () => { blobCalls.push('probe'); return null; },
      handoffNative: () => blobCalls.push('native'),
      downloadBlob: async input => { blobCalls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
    });
    const resBlob = await mBlob.run(req, new AbortController().signal, () => {}, {
      async onStreamingUnavailable() { blobCalls.push('ext'); return false; },
    });
    assert.equal(resBlob.transport, 'browser_blob', tc.label);
    assert.deepEqual(blobCalls, ['ext', 'probe', 'blob'], tc.label);
  }
});

test('R193-01: operational pre-START SW failures rescue native attachments via real manager while preserving no-silent-Blob invariant', async t => {
  const scenarios = [
    {
      label: 'register rejects TypeError (worker script fetch failure)',
      messageMatch: /Failed to fetch worker script/,
      run: async (h, runFn) => {
        globalThis.navigator.serviceWorker.getRegistration = async () => undefined;
        globalThis.navigator.serviceWorker.register = async () => { throw new TypeError('Failed to fetch worker script'); };
        return runFn();
      },
    },
    {
      label: 'getRegistration lookup timeout',
      messageMatch: /查询或注册超时/,
      run: async (h, runFn) => {
        globalThis.navigator.serviceWorker.getRegistration = () => new Promise(() => {});
        const p = runFn();
        await flush();
        h.tick(8000);
        return p;
      },
    },
    {
      label: 'bridge iframe load error',
      messageMatch: /下载连接页面加载失败/,
      options: { autoLoadBridge: false },
      run: async (h, runFn) => {
        const p = runFn();
        await flush();
        h.bridges.at(-1).dispatch('error');
        return p;
      },
    },
    {
      label: 'activating worker turns redundant',
      messageMatch: /下载服务安装失败/,
      run: async (h, runFn) => {
        h.worker.state = 'activating';
        const p = runFn();
        await flush();
        h.transition('redundant');
        return p;
      },
    },
    {
      label: 'ping protocol mismatch',
      messageMatch: /版本不兼容/,
      respond: msg => (msg.action === 'ping' ? { protocol: 2, workerBuild: build } : undefined),
      run: async (_h, runFn) => runFn(),
    },
  ];

  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    // Subcase A: eligible attachment -> rescued by native handoff, 0 START, 0 Blob, 0 onStreamingUnavailable
    {
      const h = await harness(t, sc.respond, { ...sc.options, withManager: true });
      const req = { ...request, id: `prestarta0000000${i}` };
      const calls = [];
      let extCalls = 0;
      const manager = h.api.createDownloadManager({
        downloadStreaming: h.api.downloadStreaming,
        probeNative: async () => { calls.push('probe'); return { url: req.url, filename: '附件.mp4' }; },
        handoffNative: () => calls.push('native'),
        downloadBlob: async input => { calls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
      });
      const res = await sc.run(h, () =>
        manager.run(req, new AbortController().signal, () => {}, {
          async onStreamingUnavailable() { extCalls++; return true; },
        }),
      );
      assert.equal(res.transport, 'browser_native', sc.label);
      assert.equal(res.status, 'handed-off', sc.label);
      assert.deepEqual(calls, ['probe', 'native'], sc.label);
      assert.equal(extCalls, 0, sc.label);
      assert.equal(h.api.hasStreamingTask(req.id), false, sc.label);
      assert.equal(h.messages.some(m => m.action === 'start'), false, sc.label);
    }

    // Subcase B: non-attachment -> rethrows original operational SW error (safeToFallback !== true), 0 Blob
    {
      const h = await harness(t, sc.respond, { ...sc.options, withManager: true });
      const req = { ...request, id: `prestartb0000000${i}` };
      const calls = [];
      const manager = h.api.createDownloadManager({
        downloadStreaming: h.api.downloadStreaming,
        probeNative: async () => { calls.push('probe'); return null; },
        handoffNative: () => calls.push('native'),
        downloadBlob: async input => { calls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
      });
      await assert.rejects(
        sc.run(h, () => manager.run(req, new AbortController().signal, () => {})),
        err => err.name === 'StreamingPreStartError' && err.safeForNativeFallback === true && err.safeToFallback !== true && sc.messageMatch.test(err.message),
        sc.label,
      );
      assert.deepEqual(calls, ['probe'], sc.label);
      assert.equal(h.api.hasStreamingTask(req.id), false, sc.label);
    }

    // Subcase C: matching null completeProbe -> skips duplicate probeNative and rethrows without Blob
    {
      const h = await harness(t, sc.respond, { ...sc.options, withManager: true });
      const req = { ...request, id: `prestartc0000000${i}`, probe: { url: request.url, attachment: null } };
      const calls = [];
      const manager = h.api.createDownloadManager({
        downloadStreaming: h.api.downloadStreaming,
        probeNative: async () => { calls.push('probe'); return { url: req.url, filename: '附件.mp4' }; },
        handoffNative: () => calls.push('native'),
        downloadBlob: async input => { calls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
      });
      await assert.rejects(
        sc.run(h, () => manager.run(req, new AbortController().signal, () => {})),
        err => err.name === 'StreamingPreStartError' && err.safeToFallback !== true && sc.messageMatch.test(err.message),
        sc.label,
      );
      assert.deepEqual(calls, [], sc.label);
    }
  }
});

test('R193-01: post-START failures and pre-START aborts never invoke probeNative or Blob through real manager', async t => {
  // 1. Explicit START refusal (WorkerRequestError) -> 0 probeNative, 0 Blob
  {
    const h = await harness(t, msg =>
      msg.action === 'ping' ? admissionPing
        : msg.action === 'start' ? { error: '下载任务过多，请清理后重试' } : undefined, { withManager: true });
    const calls = [];
    const manager = h.api.createDownloadManager({
      downloadStreaming: h.api.downloadStreaming,
      probeNative: async () => { calls.push('probe'); return { url: request.url, filename: '附件.mp4' }; },
      handoffNative: () => calls.push('native'),
      downloadBlob: async input => { calls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
    });
    await assert.rejects(manager.run(request, new AbortController().signal, () => {}), /下载任务过多/);
    assert.deepEqual(calls, []);
  }

  // 2. Lost START ACK (StreamingStateUnknownError) -> 0 probeNative, 0 Blob
  {
    const h = await harness(t, msg => (msg.action === 'ping' ? admissionPing : undefined), { withManager: true });
    const calls = [];
    const manager = h.api.createDownloadManager({
      downloadStreaming: h.api.downloadStreaming,
      probeNative: async () => { calls.push('probe'); return { url: request.url, filename: '附件.mp4' }; },
      handoffNative: () => calls.push('native'),
      downloadBlob: async input => { calls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
    });
    const run = manager.run({ ...request, id: 'poststart00000002' }, new AbortController().signal, () => {});
    const rejected = assert.rejects(run, err => err.name === 'StreamingStateUnknownError');
    await flush();
    h.tick(8000);
    await rejected;
    assert.deepEqual(calls, []);
    assert.equal(h.api.hasStreamingTask('poststart00000002'), true);
  }

  // 3. Post-START mid-stream source failure -> 0 probeNative, 0 Blob
  {
    const req = { ...request, id: 'poststart00000003' };
    const h = await harness(t, msg =>
      msg.action === 'ping' ? admissionPing
        : msg.action === 'start' ? { snapshot: admittedState('claimed', 1, { id: req.id }) } : undefined, { withManager: true });
    const calls = [];
    const manager = h.api.createDownloadManager({
      downloadStreaming: h.api.downloadStreaming,
      probeNative: async () => { calls.push('probe'); return { url: req.url, filename: '附件.mp4' }; },
      handoffNative: () => calls.push('native'),
      downloadBlob: async input => { calls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
    });
    const run = manager.run(req, new AbortController().signal, () => {});
    const rejected = assert.rejects(run, /HTTP 403/);
    await flush();
    h.update(admittedState('claimed', 2, { id: req.id, status: 'failed', error: 'HTTP 403' }));
    await rejected;
    assert.deepEqual(calls, []);
  }

  // 4. User abort while pre-START register/bridge is pending AND then rejects -> AbortError, 0 probeNative, 0 Blob, 0 START
  {
    const h = await harness(t, undefined, { autoLoadBridge: false, withManager: true });
    const req = { ...request, id: 'prestartabort0001' };
    const calls = [];
    const controller = new AbortController();
    const manager = h.api.createDownloadManager({
      downloadStreaming: h.api.downloadStreaming,
      probeNative: async () => { calls.push('probe'); return { url: req.url, filename: '附件.mp4' }; },
      handoffNative: () => calls.push('native'),
      downloadBlob: async input => { calls.push('blob'); return { ...input, transport: 'browser_blob', status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 }; },
    });
    const run = manager.run(req, controller.signal, () => {});
    const rejected = assert.rejects(run, { name: 'AbortError' });
    await flush();
    controller.abort();
    h.bridges[0].dispatch('error');
    await rejected;
    assert.deepEqual(calls, []);
    assert.equal(h.messages.some(m => m.action === 'start'), false);
    assert.equal(h.api.hasStreamingTask(req.id), false);
  }
});

test('same-version SW execution restart refreshes ping and delivers 2 concurrent + 1 queued tasks through real manager', async t => {
  let currentInstance = 'sw-instance-alpha';
  let revisionSeq = 0;
  const h = await harness(t, message => {
    if (message.action === 'ping') return { ...admissionPing, workerInstance: currentInstance };
    if (message.action === 'start') {
      const id = message.request.id;
      const snap = admittedState('ready', ++revisionSeq, { id, filename: message.request.filename, workerInstance: currentInstance });
      return { snapshot: snap };
    }
    return undefined;
  }, { withManager: true });

  const manager = h.api.createDownloadManager({
    downloadStreaming: h.api.downloadStreaming,
    probeNative: async () => null,
    handoffNative: () => { throw new Error('unexpected native handoff'); },
    downloadBlob: async () => { throw new Error('must not bypass SW to Blob'); },
  });

  // 1. Two initial downloads succeed on sw-instance-alpha
  const req1 = { ...request, id: 'cont0000000000001', filename: 'img1.jpg' };
  const req2 = { ...request, id: 'cont0000000000002', filename: 'img2.jpg' };
  const p1 = manager.run(req1, new AbortController().signal, () => {});
  const p2 = manager.run(req2, new AbortController().signal, () => {});
  await flush();
  assert.equal(h.messages.filter(m => m.action === 'ping').length, 1, 'concurrent starts share 1 ping');
  h.update(admittedState('claimed', ++revisionSeq, { id: req1.id, filename: req1.filename, status: 'completed', loaded: 202546, total: 202546, workerInstance: currentInstance }));
  h.update(admittedState('claimed', ++revisionSeq, { id: req2.id, filename: req2.filename, status: 'completed', loaded: 202546, total: 202546, workerInstance: currentInstance }));
  assert.equal((await p1).status, 'completed');
  assert.equal((await p2).status, 'completed');
  h.tick(4000); // release bridge after grace window

  // 2. Same ServiceWorker JS object restarts execution with a brand-new workerInstance
  currentInstance = 'sw-instance-beta';
  const reqA = { ...request, id: 'cont0000000000003', filename: 'imgA.jpg' };
  const reqB = { ...request, id: 'cont0000000000004', filename: 'imgB.jpg' };
  const reqC = { ...request, id: 'cont0000000000005', filename: 'imgC.jpg' };
  const obsA = [], obsB = [], obsC = [];
  const pA = manager.run(reqA, new AbortController().signal, s => obsA.push(s));
  const pB = manager.run(reqB, new AbortController().signal, s => obsB.push(s));
  const pC = manager.run(reqC, new AbortController().signal, s => obsC.push(s));
  await flush();

  // Concurrent A and B share 1 fresh ping and both claim attachments on sw-instance-beta; C stays queued
  assert.equal(h.messages.filter(m => m.action === 'ping').length, 2, 'new download batch refreshes ping once');
  assert.equal(h.attachments.length, 4, 'A and B must open attachments on sw-instance-beta');
  assert.equal(obsA.at(-1)?.workerInstance, 'sw-instance-beta');
  assert.equal(obsB.at(-1)?.workerInstance, 'sw-instance-beta');
  assert.equal(obsC.at(-1)?.status, 'queued');

  // Complete A -> C leaves queue, opens attachment on sw-instance-beta, and completes!
  h.update(admittedState('claimed', ++revisionSeq, { id: reqA.id, filename: reqA.filename, status: 'completed', loaded: 202546, total: 202546, workerInstance: 'sw-instance-beta' }));
  assert.equal((await pA).status, 'completed');
  await flush();
  assert.equal(h.attachments.length, 5, 'C must leave queue and open attachment');
  assert.equal(obsC.at(-1)?.workerInstance, 'sw-instance-beta');

  h.update(admittedState('claimed', ++revisionSeq, { id: reqB.id, filename: reqB.filename, status: 'completed', loaded: 202546, total: 202546, workerInstance: 'sw-instance-beta' }));
  h.update(admittedState('claimed', ++revisionSeq, { id: reqC.id, filename: reqC.filename, status: 'completed', loaded: 202546, total: 202546, workerInstance: 'sw-instance-beta' }));
  assert.equal((await pB).status, 'completed');
  assert.equal((await pC).status, 'completed');
  assert.equal(h.messages.filter(m => m.action === 'start').length, 5, 'exactly one START per click');
});

test('TOCTOU restart between ping and START binds accepting execution instance and locks ownership afterward', async t => {
  const h = await harness(t, message => {
    if (message.action === 'ping') return { ...admissionPing, workerInstance: 'sw-instance-alpha' };
    if (message.action === 'start') {
      // Simulate worker restarting right between ping and START: beta actually accepts START
      return { snapshot: admittedState('ready', 2, { id: message.request.id, workerInstance: 'sw-instance-beta' }) };
    }
    return undefined;
  });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, s => observed.push(s));
  await flush();
  assert.equal(h.attachments.length, 1, 'beta ready reply must open attachment');
  assert.equal(observed.at(-1)?.workerInstance, 'sw-instance-beta');
  const persisted = JSON.parse(h.storage.get('dokitool-downloads-v1') || '[]');
  assert.equal(persisted[0]?.workerInstance, 'sw-instance-beta', 'newly bound workerInstance must persist immediately');

  // Once bound to beta, a spoofed/conflicting snapshot from gamma must be rejected!
  h.update(admittedState('claimed', 99, { status: 'completed', workerInstance: 'sw-instance-gamma' }));
  assert.notEqual(observed.at(-1)?.status, 'completed', 'different instance must never hijack confirmed task');

  // Authoritative completion from beta succeeds
  h.update(admittedState('claimed', 3, { status: 'completed', loaded: 1024, total: 1024, workerInstance: 'sw-instance-beta' }));
  const done = await task;
  assert.equal(done.status, 'completed');
  assert.equal(done.workerInstance, 'sw-instance-beta');
});

test('TOCTOU restart plus lost START ACK recovers via query once without duplicate START', async t => {
  const h = await harness(t, message => {
    if (message.action === 'ping') return { ...admissionPing, workerInstance: 'sw-instance-alpha' };
    if (message.action === 'start') return undefined; // ACK lost after beta created the task
    if (message.action === 'query') {
      return {
        workerInstance: 'sw-instance-beta',
        snapshots: [admittedState('ready', 2, { id: request.id, workerInstance: 'sw-instance-beta' })],
      };
    }
    return undefined;
  });
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, s => observed.push(s));
  const rejected = assert.rejects(task, err => err.name === 'StreamingStateUnknownError');
  await flush();
  h.tick(8000);
  await rejected;
  assert.equal(h.attachments.length, 0);

  // Query discovers beta actually admitted the task -> binds beta and claims exactly once
  await h.poll();
  assert.equal(h.attachments.length, 1);
  assert.equal(observed.at(-1)?.workerInstance, 'sw-instance-beta');
  assert.equal(observed.at(-1)?.observation, undefined);
  assert.equal(h.messages.filter(m => m.action === 'start').length, 1);
  h.update(admittedState('claimed', 3, { status: 'completed', workerInstance: 'sw-instance-beta' }));
  assert.equal(observed.at(-1)?.status, 'completed');
});

test('in-flight same-version worker termination releases manager slots promptly on ownerGone so queued 3rd task completes', async t => {
  let currentInstance = 'sw-instance-alpha';
  let rev = 0;
  const activeIds = new Set();
  const h = await harness(t, message => {
    if (message.action === 'ping') return { ...admissionPing, workerInstance: currentInstance };
    if (message.action === 'start') {
      activeIds.add(`${currentInstance}:${message.request.id}`);
      return { snapshot: admittedState('ready', ++rev, { id: message.request.id, filename: message.request.filename, workerInstance: currentInstance }) };
    }
    if (message.action === 'query') {
      const snapshots = [];
      const unavailable = [];
      for (const item of message.tasks || []) {
        if (activeIds.has(`${currentInstance}:${item.id}`)) {
          snapshots.push(admittedState('claimed', ++rev, { id: item.id, workerInstance: currentInstance }));
        } else {
          unavailable.push({ id: item.id, ownerGone: Boolean(item.workerInstance && item.workerInstance !== currentInstance) });
        }
      }
      return { workerInstance: currentInstance, snapshots, unavailable };
    }
    return undefined;
  }, { withManager: true });

  const manager = h.api.createDownloadManager({
    downloadStreaming: h.api.downloadStreaming,
    probeNative: async () => null,
    handoffNative: () => { throw new Error('unexpected native handoff'); },
    downloadBlob: async () => { throw new Error('in-flight termination must never launch duplicate Blob'); },
  });

  const req1 = { ...request, id: 'inflight000000001', filename: 'slow1.mp4' };
  const req2 = { ...request, id: 'inflight000000002', filename: 'slow2.mp4' };
  const req3 = { ...request, id: 'inflight000000003', filename: 'next3.jpg' };
  const obs1 = [], obs2 = [], obs3 = [];
  const p1 = manager.run(req1, new AbortController().signal, s => obs1.push(s));
  const p2 = manager.run(req2, new AbortController().signal, s => obs2.push(s));
  const p3 = manager.run(req3, new AbortController().signal, s => obs3.push(s));
  const p1Unknown = assert.rejects(p1, err => err.name === 'StreamingStateUnknownError');
  const p2Unknown = assert.rejects(p2, err => err.name === 'StreamingStateUnknownError');
  await flush();
  assert.equal(obs3.at(-1)?.status, 'queued');

  // Terminate SW mid-transfer: alpha dies, beta starts up
  currentInstance = 'sw-instance-beta';
  await h.poll();
  await Promise.all([p1Unknown, p2Unknown]);

  // Task 1 & 2 are honestly unknown + ownerGone (no fake completion, no duplicate START)
  assert.equal(obs1.at(-1)?.ownerGone, true);
  assert.equal(obs1.at(-1)?.observation, 'unknown');
  assert.equal(obs2.at(-1)?.ownerGone, true);
  assert.equal(obs2.at(-1)?.observation, 'unknown');
  // Conflicting completion from beta must NEVER hijack task 1
  h.update(admittedState('claimed', ++rev, { id: req1.id, status: 'completed', workerInstance: 'sw-instance-beta' }));
  assert.notEqual(obs1.at(-1)?.status, 'completed');

  // Task 3 immediately left queue, started on sw-instance-beta, and completes!
  await flush();
  assert.equal(obs3.at(-1)?.workerInstance, 'sw-instance-beta');
  h.update(admittedState('claimed', ++rev, { id: req3.id, filename: req3.filename, status: 'completed', loaded: 2048, total: 2048, workerInstance: 'sw-instance-beta' }));
  assert.equal((await p3).status, 'completed');
  assert.equal(h.messages.filter(m => m.action === 'start').length, 3, '0 duplicate STARTs for interrupted tasks');

  // Task 1 & 2 reach bounded recoveryExpired at 60s
  h.advance(60_001);
  await h.poll();
  assert.equal(obs1.at(-1)?.recoveryExpired, true);
  assert.equal(obs2.at(-1)?.recoveryExpired, true);
});

test('cancelStreaming fails closed when cancel reply is unconfirmed or from wrong workerInstance, and store.cancelDownload clears stale statusMessage', async t => {
  const h = await harness(t, message => {
    if (message.action === 'ping') return { ...admissionPing, workerInstance: 'sw-instance-alpha' };
    if (message.action === 'start') return { snapshot: admittedState('waiting', 1, { workerInstance: 'sw-instance-alpha' }) };
    if (message.action === 'cancel') return { snapshot: admittedState('waiting', 2, { status: 'cancelled', workerInstance: 'sw-instance-wrong' }) };
    return undefined;
  }, { withStore: true });

  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, s => observed.push(s));
  void task.catch(() => {});
  await flush();

  await assert.rejects(h.api.cancelStreaming(request.id), /无法确认取消结果/);
  assert.equal(observed.at(-1)?.observation, 'unknown');
  assert.notEqual(observed.at(-1)?.status, 'cancelled', 'mismatched workerInstance cancel reply must not mark cancelled');

  // Verify videoStore.cancelDownload clears stale statusMessage
  const store = h.api.useVideoStore(h.api.createPinia());
  const id = store.addDownload({ filename: 'test.jpg' });
  store.updateDownload(id, {
    status: 'queued',
    statusText: '排队中...',
    statusMessage: { key: 'status_queued' },
  });
  store.cancelDownload(id);
  const cancelled = store.downloads.find(d => d.id === id);
  assert.equal(cancelled?.status, 'cancelled');
  assert.equal(cancelled?.statusText, '已取消');
  assert.equal(cancelled?.statusMessage, null);
});

const storageKey = 'dokitool-downloads-v1';

// Capture what the first page really persists after sending START but before
// any ACK or push. Restore global descriptors before loading the next page.
async function beforeStartReply() {
  const cleanup = [];
  const page = await harness({ after: fn => cleanup.push(fn) }, message =>
    message.action === 'ping' ? { ...admissionPing, workerInstance: 'A' } : undefined);
  try {
    const task = page.api.downloadStreaming(request, new AbortController().signal, () => {});
    await flush();
    const saved = page.storage.get(storageKey);
    const [key] = JSON.parse(saved);
    const starts = page.messages.filter(message => message.action === 'start');
    assert.equal(starts.length, 1);
    assert.equal(key.token, starts[0].token);
    assert.equal(key.workerInstance, 'A');
    assert.equal(key.last ?? key.result, undefined);
    assert.equal(saved.includes(request.url), false);
    page.tick(8000);
    await assert.rejects(task, { name: 'StreamingStateUnknownError' });
    assert.equal(page.attachments.length, 0);
    return saved;
  } finally {
    for (const restore of cleanup.reverse()) restore();
  }
}

for (const delivery of ['ready', 'claimed']) {
  test('refresh before START confirmation binds only the queried owner once for ' + delivery, async t => {
    const saved = await beforeStartReply();
    let query;
    const h = await harness(t, (message, port) => {
      if (message.action === 'ping') return { ...admissionPing, workerInstance: 'B' };
      if (message.action === 'query') query = port;
    });
    h.storage.set(storageKey, saved);
    const observed = [];
    const restoring = h.api.reconnectStreaming(snapshot => observed.push(snapshot));
    await flush();
    assert.equal(h.messages.find(m => m.action === 'query').tasks[0].token, JSON.parse(saved)[0].token);
    h.update(admittedState('ready', 99, { workerInstance: 'A' }));
    assert.equal(h.attachments.length, 0, 'push before authenticated lookup cannot bind a restored task');
    const snapshot = admittedState(delivery, 4, { workerInstance: 'B' });
    query.postMessage({ workerInstance: 'B', snapshots: [snapshot] });
    const [restored] = await restoring;
    assert.equal(restored.workerInstance, 'B');
    assert.equal(restored.observation, undefined);
    assert.equal(JSON.parse(h.storage.get(storageKey))[0].last.workerInstance, 'B');
    h.update(snapshot);
    h.update(admittedState('claimed', 100, { status: 'completed', workerInstance: 'A' }));
    h.update(admittedState('claimed', 3, { status: 'failed', workerInstance: 'B' }));
    assert.equal(observed.at(-1).delivery, delivery);
    assert.equal(observed.at(-1).revision, 4);
    assert.equal(h.attachments.length, delivery === 'ready' ? 1 : 0);
    h.update(admittedState('claimed', 5, { status: 'completed', workerInstance: 'B' }));
    h.update(admittedState('ready', 6, { workerInstance: 'B' }));
    assert.equal(observed.at(-1).status, 'completed');
    assert.equal(h.attachments.length, delivery === 'ready' ? 1 : 0);
    assert.equal(h.messages.some(m => m.action === 'start'), false);
  });
}

test('unconfirmed refresh accepts a durable terminal from the accepting instance after expiry', async t => {
  const [key] = JSON.parse(await beforeStartReply());
  let result;
  const h = await harness(t, message => message.action === 'ping'
    ? { ...admissionPing, workerInstance: 'C' }
    : { workerInstance: 'C', snapshots: result ? [result] : [] });
  h.storage.set(storageKey, JSON.stringify([{ ...key, recoveryDeadline: Date.now() - 1, ownerGone: true }]));
  result = admittedState('claimed', 6, { workerInstance: 'B', status: 'completed' });
  const [snapshot] = await h.api.reconnectStreaming(() => {});
  assert.equal(snapshot.status, 'completed');
  assert.equal(snapshot.workerInstance, 'B');
  assert.equal(JSON.parse(h.storage.get(storageKey))[0].result.status, 'completed');
  assert.deepEqual(h.messages.map(m => m.action), ['ping', 'query']);
  assert.equal(h.attachments.length, 0);
});

for (const reason of ['ownerGone', 'expired']) {
  test('late ready after ' + reason + ' cannot reclaim a released slot or reopen observation', async t => {
    const h = await harness(t, message => message.action === 'ping'
      ? { ...admissionPing, workerInstance: 'A' }
      : { snapshots: [], unavailable: [{ id: request.id, ownerGone: reason === 'ownerGone' }] });
    const { url, ...last } = admittedState('waiting', 1, { workerInstance: 'A' });
    h.storage.set(storageKey, JSON.stringify([{ id: request.id, token: 'a'.repeat(32), filename: request.filename,
      workerInstance: 'A', savedAt: Date.now(), last }]));
    const observed = [];
    const [unknown] = await h.api.reconnectStreaming(snapshot => observed.push(snapshot));
    assert.equal(unknown.observation, 'unknown');
    if (reason === 'expired') h.advance(61_000);
    h.update(admittedState('ready', 2, { workerInstance: 'A' }));
    assert.equal(h.attachments.length, 0);
    assert.equal(JSON.parse(h.storage.get(storageKey))[0].recoveryDeadline, unknown.recoveryDeadline);
    h.update(admittedState('claimed', 3, { workerInstance: 'A', status: 'completed' }));
    assert.equal(observed.at(-1).status, 'completed');
    assert.equal(h.messages.some(m => m.action === 'start'), false);
  });
}

for (const checkpoint of ['pending', 'confirmed']) {
  test('refresh crossing the recovery deadline keeps a visible card and accepts only a later owner terminal: ' + checkpoint, async t => {
    const [key] = JSON.parse(await beforeStartReply());
    const { url, ...last } = admittedState('waiting', 2, { workerInstance: 'A' });
    let query;
    const h = await harness(t, (message, port) => {
      if (message.action === 'ping') return { ...admissionPing, workerInstance: 'A' };
      if (message.action === 'query') query = port;
    });
    const deadline = Date.now() + 50;
    h.storage.set(storageKey, JSON.stringify([{ ...key, recoveryDeadline: deadline,
      ...(checkpoint === 'confirmed' ? { pendingStart: undefined, last } : {}) }]));
    const observed = [];
    const restoring = h.api.reconnectStreaming(snapshot => observed.push(snapshot));
    await flush();
    h.advance(60);
    query.postMessage({ workerInstance: 'A', snapshots: [admittedState('ready', 3, { workerInstance: 'A' })] });
    await restoring;
    assert.equal(observed.at(-1)?.recoveryExpired, true, 'restoreDownloads only consumes the observer');
    assert.equal(observed.at(-1).recoveryDeadline, deadline);
    assert.equal(h.attachments.length, 0);
    assert.equal([...h.timers.values()].some(timer => timer.delay === 5000), false);
    h.update(admittedState('claimed', 4, { workerInstance: 'B', status: 'completed' }));
    h.update(admittedState('claimed', 1, { workerInstance: 'A', status: 'completed' }));
    assert.equal(observed.at(-1).observation, 'unknown');
    h.update(admittedState('claimed', 4, { workerInstance: 'A', status: 'failed' }));
    assert.equal(observed.at(-1).status, 'failed');
    assert.equal(h.attachments.length, 0);
    assert.deepEqual(h.messages.map(m => m.action), ['ping', 'query']);
  });
}

for (const expired of [false, true]) {
  test('a subscribed terminal overtaking the restoration reply wins before ready delivery, expired=' + expired, async t => {
    const [key] = JSON.parse(await beforeStartReply());
    let query;
    const h = await harness(t, (message, port) => {
      if (message.action === 'ping') return { ...admissionPing, workerInstance: 'B' };
      if (message.action === 'query') query = port;
    });
    h.storage.set(storageKey, JSON.stringify([{ ...key, ...(expired ? { recoveryDeadline: Date.now() - 1 } : {}) }]));
    const observed = [];
    const restoring = h.api.reconnectStreaming(snapshot => observed.push(snapshot));
    await flush();
    h.update(admittedState('claimed', 5, { workerInstance: 'B', status: 'failed' }));
    assert.notEqual(observed.at(-1)?.status, 'failed', 'a push cannot establish ownership');
    query.postMessage({ workerInstance: 'B', snapshots: [admittedState('ready', 4, { workerInstance: 'B' })] });
    const [snapshot] = await restoring;
    assert.equal(snapshot.status, 'failed');
    assert.equal(h.attachments.length, 0);
    assert.equal(h.messages.some(m => m.action === 'start'), false);
  });
}

test('a second saved task expiring during the first result lookup still notifies the UI', async t => {
  let query;
  const h = await harness(t, (message, port) => {
    if (message.action === 'ping') return admissionPing;
    if (message.action === 'query') query = port;
  });
  const ids = [request.id, 'task0000000000002'];
  h.storage.set(storageKey, JSON.stringify(ids.map((id, i) => ({
    id, token: String(i).repeat(32), filename: request.filename, savedAt: Date.now(),
    recoveryDeadline: Date.now() + (i ? 50 : -1),
  }))));
  const observed = new Set();
  const restoring = h.api.reconnectStreaming(snapshot => {
    if (snapshot.recoveryExpired) observed.add(snapshot.id);
  });
  await flush();
  h.advance(60);
  query.postMessage({ snapshots: [] });
  await restoring;
  assert.deepEqual([...observed], ids);
  assert.deepEqual(h.messages.map(m => m.action), ['ping', 'query']);
  assert.equal(h.attachments.length, 0);
});

test('a sibling completion cannot strand a task expiring just before the poll tick', async t => {
  const second = { ...request, id: 'task0000000000002' };
  const h = await harness(t, message => {
    if (message.action === 'ping') return admissionPing;
    if (message.action === 'start') return { snapshot: admittedState('waiting', 1, { id: message.request.id }) };
    if (message.action === 'query') return { snapshots: [] };
  });
  const observed = [];
  const firstTask = h.api.downloadStreaming(request, new AbortController().signal, value => observed.push(value));
  const rejected = assert.rejects(firstTask, { name: 'StreamingStateUnknownError' });
  const other = h.api.downloadStreaming(second, new AbortController().signal, () => {});
  await flush();
  await h.poll();
  h.update(admittedState('claimed', 2, { id: second.id }));
  h.advance(60_001);
  h.update(admittedState('claimed', 3, { id: second.id, status: 'completed' }));
  await other;
  h.tick(5000);
  assert.equal(observed.at(-1).recoveryExpired, true);
  await rejected;
  assert.equal(h.attachments.length, 0);
});
