import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { build as bundle } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { fakeIndexedDB } from './helpers/download-idb.mjs';

const source = (await bundle({ entryPoints: [fileURLToPath(new URL('../public/downloads/worker.js', import.meta.url))], bundle: true, write: false, format: 'iife' })).outputFiles[0].text;
const origin = 'https://snap.example.test';
const token = 'a'.repeat(32);
const id = number => `task000000000000${number}`;
const bytes = [new Uint8Array([0, 0, 0, 8]), new Uint8Array([102, 116, 121, 112])];

function harness(fetcher, indexedDB, workerOrigin = origin) {
  const events = new Map(), timers = new Map(), updates = [], lifetime = [], clientLookups = [], deferredReplies = [];
  let nextTimer = 0;
  let now = 1_000_000;
  const clients = new Map([
    ['page', { id: 'page', url: workerOrigin + '/', postMessage: value => updates.push(value.snapshot) }],
    ['reloaded', { id: 'reloaded', url: workerOrigin + '/', postMessage: value => updates.push(value.snapshot) }],
    ['foreign', { id: 'foreign', url: 'https://foreign.test/', postMessage() {} }],
  ]);
  const context = vm.createContext({
    self: { location: new URL(workerOrigin), clients: { get: async key => { clientLookups.push(key); return clients.get(key); } }, addEventListener: (key, handler) => events.set(key, handler) },
    fetch: fetcher, URL, Response, Blob, ReadableStream, AbortController, DOMException, TextDecoder,
    crypto: { randomUUID }, indexedDB,
    Date: class extends Date { static now() { return now; } },
    performance: { now: () => now },
    setTimeout(callback, delay) { const handle = ++nextTimer; timers.set(handle, { callback, delay }); return handle; },
    clearTimeout: handle => timers.delete(handle),
  });
  vm.runInContext(source, context);
  const send = (message, client = 'page', deferReply = false) => new Promise(resolve => {
    events.get('message')({ data: { protocol: 1, ...message }, source: { id: client }, ports: [{ postMessage: value => deferReply ? deferredReplies.push(() => resolve(value)) : resolve(value) }], waitUntil: promise => lifetime.push(promise) });
  });
  const start = async (number, routes = [], extra = {}) => send({ action: 'start', token, request: { id: id(number), filename: '作品_P1.mp4', url: 'https://cdn.test/primary.mp4', routes, ...extra } });
  const admit = async number => send({ action: 'start', admission: true, token, request: { id: id(number), filename: '作品_P1.mp4', url: 'https://cdn.test/primary.mp4' } });
  const download = async (number, suppliedToken = token, signal) => {
    let response;
    events.get('fetch')({ request: new Request(`${workerOrigin}/downloads/file/${id(number)}/${suppliedToken}`, { signal }), respondWith: value => { response = value; }, waitUntil: promise => lifetime.push(promise) });
    return await response;
  };
  const query = async (number, client = 'page') => (await send({ action: 'query', tasks: [{ id: id(number), token }] }, client)).snapshots[0];
  const cancel = number => send({ action: 'cancel', id: id(number), token });
  return { start, admit, send, download, query, cancel, timers, updates, clientLookups,
    tick: delay => { for (const [key, timer] of [...timers]) if (timer.delay === delay) { timers.delete(key); timer.callback(); } },
    get transferTimers() { return [...timers.values()].filter(timer => timer.delay < 600_000); },
    closeClient: key => clients.delete(key), releaseReplies: () => deferredReplies.splice(0).forEach(reply => reply()),
    eventsSettled: () => Promise.all(lifetime), advance: ms => { now += ms; }, async close() {
    for (let number = 1; number <= 5; number++) await cancel(number);
    await Promise.all(lifetime);
  } };
}

function media(parts = bytes, length = 8, onPull = () => {}) {
  let index = 0;
  return new Response(new ReadableStream({ pull(controller) { onPull(); index < parts.length ? controller.enqueue(parts[index++]) : controller.close(); } }, { highWaterMark: 0 }), {
    headers: { 'content-type': 'video/mp4', 'content-length': String(length) },
  });
}

test('durable terminal survives a lost notification and a same-build execution restart', async t => {
  const db = fakeIndexedDB(); let fetches = 0;
  const first = harness(async () => { fetches++; return media(); }, db); t.after(() => first.close());
  const before = await first.send({ action: 'ping' });
  await first.start(1); first.closeClient('page');
  assert.equal((await (await first.download(1)).arrayBuffer()).byteLength, 8);
  const result = await first.query(1, 'reloaded');
  assert.equal(result.status, 'completed');
  assert.equal(db.records.get(id(1)).snapshot.status, 'completed');
  assert.ok(!JSON.stringify([...db.records.values()]).includes('cdn.test'), 'durable records contain no source URLs or media bytes');
  const second = harness(async () => { throw new Error('recovery must not fetch media'); }, db); t.after(() => second.close());
  const after = await second.send({ action: 'ping' });
  assert.equal(after.workerBuild, before.workerBuild); assert.notEqual(after.workerInstance, before.workerInstance);
  const restored = await second.query(1);
  assert.equal(restored.status, 'completed'); assert.equal(restored.workerInstance, before.workerInstance);
  assert.equal(restored.revision, result.revision); assert.equal(restored.url, ''); assert.equal(fetches, 1);
  assert.equal(first.updates.some(value => value.status === 'completed'), false, 'the test deliberately loses the terminal notification');
});

test('terminal timing locates source and consumer waits by byte range and survives a Worker restart', async t => {
  const db = fakeIndexedDB();
  const delays = [73, 3000, 0, 765]; // First block, two more reads, then EOF.
  const h = harness(async () => media([bytes[0], bytes[1], bytes[0]], 12, () => h.advance(delays.shift())), db);
  t.after(() => h.close());
  await h.admit(1);
  const reader = (await h.download(1)).body.getReader();
  await reader.read();
  await reader.read();
  h.advance(3400); // Browser holds the second chunk before asking for another.
  await reader.read();
  assert.equal((await reader.read()).done, true);
  const result = await h.query(1);
  assert.equal(result.status, 'completed');
  assert.equal(result.timing.firstBlockMs, 73);
  const observed = Array.from(result.timing.windows, w => [w.from, w.to, w.ms, w.readMs, w.demandMs]);
  assert.deepEqual(observed, [
    [0, 8, 3000, 3000, 0],
    [8, 12, 3400, 0, 3400],
    [12, 12, 765, 765, 0],
  ]);
  const restored = harness(() => assert.fail('restoring timings must not fetch the media'), db);
  t.after(() => restored.close());
  assert.deepEqual(structuredClone((await restored.query(1)).timing), structuredClone(result.timing));
});

test('cancelling a pending source read keeps its elapsed wait and the last delivered offset', async t => {
  let pulls = 0, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const h = harness(async () => new Response(new ReadableStream({
    pull(controller) { if (++pulls === 1) controller.enqueue(bytes[0]); else entered(); },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'video/mp4' } }));
  t.after(() => h.close());
  await h.admit(1);
  const reader = (await h.download(1)).body.getReader();
  await reader.read();
  const interrupted = assert.rejects(reader.read(), { name: 'AbortError' });
  await waiting;
  h.advance(2700);
  await h.cancel(1);
  await interrupted;
  const result = await h.query(1);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.loaded, 4);
  const last = result.timing.windows.at(-1);
  assert.equal(last.to, 4); assert.equal(last.readMs, 2700); assert.equal(last.demandMs, 0);
});

test('long timing history preserves byte coverage and total wait with bounded snapshot size', async t => {
  const count = 400;
  const h = harness(() => media(Array(count).fill(bytes[0]), count * 4));
  t.after(() => h.close());
  await h.admit(1);
  const reader = (await h.download(1)).body.getReader();
  for (let i = 0; i < count; i++) { h.advance(2100); await reader.read(); }
  assert.equal((await reader.read()).done, true);
  const { windows } = (await h.query(1)).timing;
  assert.ok(windows.length <= 129, 'history remains bounded after several compactions');
  let end = 0, demandMs = 0;
  for (const w of windows) {
    assert.equal(w.from, end); assert.ok(w.to >= w.from);
    end = w.to; demandMs += w.demandMs;
  }
  assert.equal(end, count * 4); assert.equal(demandMs, count * 2100);
});

test('same-build restart cannot adopt a durable active task or implicitly restart its stream', async t => {
  const db = fakeIndexedDB(); let fetches = 0;
  const first = harness(async () => { fetches++; return media(); }, db); t.after(() => first.close());
  const start = await first.start(1); const response = await first.download(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(db.records.get(id(1)).snapshot.status, 'downloading');
  const second = harness(async () => { fetches++; return media(); }, db); t.after(() => second.close());
  const reply = await second.send({ action: 'query', tasks: [{ id: id(1), token, workerInstance: start.snapshot.workerInstance }] });
  assert.equal(reply.snapshots.length, 0); assert.equal(reply.unavailable[0].ownerGone, true);
  assert.match((await second.start(1)).error, /不能重新启动/);
  assert.equal(fetches, 1); await response.body.cancel();
});

test('lifecycle persistence stays bounded and does not write once per chunk', async t => {
  const db = fakeIndexedDB(), chunks = Array.from({ length: 100 }, () => bytes[0]);
  const h = harness(async () => media(chunks, 400), db); t.after(() => h.close());
  await h.start(1); await (await h.download(1)).arrayBuffer(); await h.query(1);
  assert.ok(db.writes <= 5, `expected lifecycle-only writes, saw ${db.writes}`);
});

test('concurrent duplicate START stays idempotent across the asynchronous durable lookup', async t => {
  let fetches = 0;
  const h = harness(async () => { fetches++; return media(); }, fakeIndexedDB()); t.after(() => h.close());
  const replies = await Promise.all([h.admit(1), h.admit(1)]);
  assert.ok(replies.every(reply => !reply.error));
  await h.admit(2);
  assert.equal((await h.query(2)).delivery, 'ready', 'duplicate START must occupy only one of two admission slots');
  await (await h.download(1)).arrayBuffer();
  assert.equal(fetches, 1);
});

for (const failure of ['unavailable', 'openFails', 'writeFails', 'openHangs', 'writeHangs']) {
  test(`storage ${failure} never converts a complete transfer into failure`, async t => {
    const db = failure === 'unavailable' ? undefined : fakeIndexedDB({ [failure]: true });
    const h = harness(async () => media(), db); t.after(() => h.close());
    const starting = h.start(1);
    await new Promise(resolve => setImmediate(resolve)); h.tick(1500);
    await starting;
    const reading = (await h.download(1)).arrayBuffer();
    assert.equal((await reading).byteLength, 8);
    await new Promise(resolve => setImmediate(resolve)); h.tick(1500);
    const result = await h.query(1);
    assert.equal(result.status, 'completed'); assert.equal(result.loaded, 8);
  });
}

test('loaded equals total stays active until real EOF and normal stream close', async t => {
  const h = harness(async () => media(), fakeIndexedDB()); t.after(() => h.close());
  await h.start(1); const reader = (await h.download(1)).body.getReader();
  await reader.read(); await reader.read();
  const beforeEOF = await h.query(1);
  assert.equal(beforeEOF.loaded, beforeEOF.total); assert.equal(beforeEOF.status, 'downloading');
  assert.equal((await reader.read()).done, true);
  assert.equal((await h.query(1)).status, 'completed');
});

test('durable history retains 24h and latest 100 terminals without deleting active records', async t => {
  const db = fakeIndexedDB(), h = harness(async () => media(), db); t.after(() => h.close());
  await h.start(1);
  for (let number = 2; number <= 102; number++) { h.advance(1); await h.start(number); await h.cancel(number); }
  assert.ok(db.records.has(id(1))); assert.ok(!db.records.has(id(2))); assert.equal(db.records.size, 101);
  h.advance(24 * 60 * 60_000);
  assert.equal(await h.query(102), undefined); assert.equal((await h.query(1)).status, 'queued');
  await h.cancel(1);
  assert.equal(db.records.size, 1);
});

test('attachment and task names honor a known media format and never copy an arbitrary suffix', async t => {
  for (const [name, formatMime, sourceMime, expected, mime] of [
    ['已选.mov', 'video/quicktime', 'video/mp4', '已选.mov', 'video/quicktime'],
    ['已选.mp4', 'video/mp4', 'video/quicktime', '已选.mp4', 'video/mp4'],
    ['image.png', 'image/png', null, 'image.png', 'image/png'],
    ['unsafe.exe', 'application/x-msdownload', 'image/jpeg', 'unsafe.jpg', 'image/jpeg'],
    ['CON.x.unsafe', undefined, null, 'media.bin', 'application/octet-stream'],
    ['旧任务.mov', undefined, 'video/mp4', '旧任务.mp4', 'video/mp4'],
  ]) {
    const h = harness(async () => new Response(bytes[0], { headers: sourceMime ? { 'content-type': sourceMime } : {} }));
    t.after(() => h.close());
    await h.start(1, [], { filename: name, formatMime });
    const response = await h.download(1);
    assert.equal(response.headers.get('content-type'), mime);
    assert.equal(decodeURIComponent(response.headers.get('content-disposition').split("filename*=UTF-8''")[1]), expected);
    await response.arrayBuffer();
    assert.equal((await h.query(1)).filename, expected);
  }
  const wrongKind = harness(async () => new Response(bytes[0], { headers: { 'content-type': 'image/jpeg' } }));
  t.after(() => wrongKind.close());
  await wrongKind.start(1, [], { filename: '已选.mov', formatMime: 'video/quicktime' });
  assert.equal((await wrongKind.download(1)).status, 502);
  const task = await wrongKind.query(1);
  assert.equal(task.status, 'failed'); assert.match(task.error, /与已确认的文件格式不一致/);
});

test('streams with backpressure, UTF-8 filename and truthful completion', async t => {
  let pulls = 0;
  const h = harness(async () => media(bytes, 8, () => pulls++)); t.after(() => h.close());
  const reply = await h.start(1);
  assert.match(reply.downloadUrl, /downloads\/file\/task/);
  const response = await h.download(1);
  assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''%E4%BD%9C%E5%93%81_P1.mp4/);
  assert.equal(pulls, 1, 'only a bounded first chunk is read before the browser pulls');
  assert.equal([...h.timers.values()].filter(timer => timer.delay === 45_000).length, 0, 'backpressure must not start an upstream idle timeout');
  const reader = response.body.getReader();
  assert.deepEqual((await reader.read()).value, bytes[0]);
  assert.equal(pulls, 1);
  assert.deepEqual((await reader.read()).value, bytes[1]);
  assert.equal((await reader.read()).done, true);
  assert.equal((await h.query(1)).status, 'completed');
  assert.equal((await h.query(1)).loaded, 8);
});

test('setup events settle before a stream that remains active for six minutes', { timeout: 1500 }, async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  await h.start(1);
  await h.eventsSettled();
  assert.equal((await h.query(1)).status, 'queued');
  const response = await h.download(1);
  await h.eventsSettled();
  assert.equal(h.timers.size, 0, 'no setup deadline may remain on the active response');
  h.advance(6 * 60_000);
  assert.equal((await h.query(1)).status, 'downloading');
  assert.equal((await response.arrayBuffer()).byteLength, 8);
  const finished = await h.query(1);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.transferElapsed, 360);
});

test('requires a same-origin page and ownership token, including after refresh', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  assert.match((await h.send({ action: 'ping' }, 'foreign')).error, /校验/);
  await h.start(1);
  assert.equal((await h.download(1, 'b'.repeat(32))).status, 404);
  assert.match((await h.send({ action: 'cancel', id: id(1), token: 'b'.repeat(32) })).error, /无访问权限/);
  assert.equal((await h.query(1, 'reloaded')).status, 'queued');
  const cancelled = await h.send({ action: 'cancel', id: id(1), token }, 'reloaded');
  assert.equal(cancelled.snapshot.status, 'cancelled');
});

test('rejects truncated transfers and never splices a backup after delivery', async t => {
  const fetched = [];
  const h = harness(async url => { fetched.push(url); return media([bytes[0]], 8); }); t.after(() => h.close());
  await h.start(1, ['https://cdn.test/backup.mp4']);
  const response = await h.download(1);
  await assert.rejects(response.arrayBuffer(), /不完整/);
  assert.equal((await h.query(1)).status, 'failed');
  assert.equal(fetched.length, 1);
});

test('can replace a failed route before returning the attachment', async t => {
  const fetched = [];
  const h = harness(async url => { fetched.push(url); return fetched.length === 1 ? new Response('denied', { status: 403 }) : media(); }); t.after(() => h.close());
  await h.start(1, ['https://cdn.test/backup.mp4']);
  const response = await h.download(1);
  assert.equal((await response.arrayBuffer()).byteLength, 8);
  assert.equal((await h.query(1)).url, 'https://cdn.test/backup.mp4');
  assert.equal(fetched.length, 2);
});

test('a browser cancel releases the worker-owned transfer', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  await h.start(1);
  const response = await h.download(1);
  await response.body.cancel();
  assert.equal((await h.query(1)).status, 'cancelled');
  assert.equal((await h.download(1)).status, 404, 'the attachment URL cannot start a duplicate transfer');
});

for (const [entry, expected] of [
  ['rpc', '页面请求取消下载'],
  ['stream', '浏览器停止接收下载数据'],
  ['request', '浏览器中止下载请求'],
]) {
  test(`${entry} cancellation keeps its first fixed reason through later signals and durable recovery`, async t => {
    const db = fakeIndexedDB();
    const h = harness(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes[0]); },
    }), { headers: { 'content-type': 'video/mp4', 'content-length': '8' } }), db);
    t.after(() => h.close());
    await h.start(1);
    const controller = new AbortController();
    const reader = (await h.download(1, token, controller.signal)).body.getReader();
    await reader.read();
    const pending = reader.read().then(value => ({ value }), error => ({ error }));
    await new Promise(resolve => setImmediate(resolve));
    const privateReason = 'PRIVATE_CANCEL_REASON https://cdn.test/private?token=secret';
    if (entry === 'rpc') await h.cancel(1);
    else if (entry === 'stream') await reader.cancel(privateReason);
    else controller.abort(privateReason);
    const first = await h.query(1);
    assert.equal(first.status, 'cancelled');
    assert.equal(first.error, expected);
    assert.equal(first.loaded, 4);
    const readResult = await pending;
    if (entry === 'stream') assert.equal(readResult.value.done, true);
    else assert.equal(readResult.error.name, 'AbortError');

    // Upstream read rejection, request abort and repeated page cancellation must
    // preserve the original terminal snapshot, not replace its diagnostic.
    controller.abort(privateReason);
    assert.deepEqual((await h.cancel(1)).snapshot, first);
    assert.deepEqual(await h.query(1, 'reloaded'), first);
    assert.equal(db.records.get(id(1)).snapshot.error, expected);
    assert.ok(!JSON.stringify(db.records.get(id(1))).includes('PRIVATE_CANCEL_REASON'));
    const restarted = harness(async () => { throw new Error('recovery must not fetch media'); }, db);
    t.after(() => restarted.close());
    const restored = await restarted.query(1);
    assert.equal(restored.status, 'cancelled');
    assert.equal(restored.error, expected);
    assert.equal(restored.revision, first.revision);
  });
}

test('aborted attachment requests release occupied slots even without a stream cancel callback', async t => {
  const upstreamSignals = [];
  const h = harness(async (_url, options) => { upstreamSignals.push(options.signal); return media(); }); t.after(() => h.close());
  for (const number of [1, 2, 3]) await h.start(number);
  const controllers = [new AbortController(), new AbortController()];
  const first = await h.download(1, token, controllers[0].signal);
  const second = await h.download(2, token, controllers[1].signal);
  const thirdPromise = h.download(3);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await h.query(3)).status, 'queued');
  assert.equal(upstreamSignals.length, 2);
  controllers.forEach(controller => controller.abort());
  const third = await thirdPromise;
  assert.equal((await h.query(1)).status, 'cancelled');
  assert.equal((await h.query(2)).status, 'cancelled');
  assert.equal((await h.query(3)).status, 'downloading');
  assert.ok(upstreamSignals[0].aborted && upstreamSignals[1].aborted);
  assert.equal(upstreamSignals.length, 3);
  await assert.rejects(first.arrayBuffer(), /取消/);
  await assert.rejects(second.arrayBuffer(), /取消/);
  await third.body.cancel();
  assert.equal(h.transferTimers.length, 0);
});

test('a queued or already-aborted attachment never starts an upstream request', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  for (const number of [1, 2, 3, 4]) await h.start(number);
  const first = await h.download(1), second = await h.download(2);
  const queued = new AbortController();
  const third = h.download(3, token, queued.signal);
  queued.abort();
  assert.equal((await third).status, 502);
  const aborted = new AbortController(); aborted.abort();
  assert.equal((await h.download(4, token, aborted.signal)).status, 502);
  assert.equal((await h.query(3)).status, 'cancelled');
  assert.equal((await h.query(4)).status, 'cancelled');
  await first.body.cancel(); await second.body.cancel();
  assert.equal(fetched, 2);
});

test('backpressure is reported as stalled without cancelling a paused download', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  await h.start(1);
  const reader = (await h.download(1)).body.getReader();
  await reader.read();
  h.advance(20_000);
  const paused = await h.query(1);
  assert.equal(paused.status, 'downloading');
  assert.equal(paused.observation, 'stalled');
  assert.equal(paused.loaded, 4);
  assert.equal(paused.speed, 0);
  assert.equal(h.timers.size, 0, 'downstream backpressure must not start an upstream timeout');
  await reader.read();
  assert.equal((await h.query(1)).observation, undefined);
  assert.equal((await h.query(1)).status, 'downloading', 'known length alone is not proof of EOF');
  assert.equal((await reader.read()).done, true);
  assert.equal((await h.query(1)).status, 'completed');
});

test('at most two complete-file transfers run, queued tasks are cancellable', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  await h.start(1); await h.start(2); await h.start(3);
  const first = await h.download(1), second = await h.download(2);
  const thirdPromise = h.download(3);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetched, 2);
  assert.equal((await h.query(3)).status, 'queued');
  await first.arrayBuffer();
  const third = await thirdPromise;
  assert.equal(fetched, 3);
  await third.body.cancel(); await second.body.cancel();
});

test('queue expiry fails only the waiting task without fetching it or blocking later work', { timeout: 1500 }, async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  await h.start(1); await h.start(2); await h.start(3);
  const first = await h.download(1), second = await h.download(2);
  const waiting = h.download(3);
  await new Promise(resolve => setImmediate(resolve));
  const deadline = [...h.timers.values()].find(timer => timer.delay === 120_000);
  assert.ok(deadline);
  h.advance(120_000); deadline.callback();
  assert.equal((await waiting).status, 502);
  const expired = await h.query(3);
  assert.equal(expired.status, 'failed');
  assert.match(expired.error, /等待下载空位超过 2 分钟/);
  assert.equal(fetched, 2, 'an expired queued attachment must never fetch its source');
  assert.equal((await h.query(1)).status, 'downloading');
  assert.equal((await h.query(2)).status, 'downloading');
  assert.equal((await first.arrayBuffer()).byteLength, 8);
  await h.start(4);
  assert.equal((await (await h.download(4)).arrayBuffer()).byteLength, 8);
  assert.equal(fetched, 3, 'the expired task must not re-enter the released slot');
  assert.equal((await second.arrayBuffer()).byteLength, 8);
  assert.equal(h.transferTimers.length, 0);
});

test('one response deadline covers all preparation routes and aborts without another retry', { timeout: 1500 }, async t => {
  const attempts = [];
  const h = harness(async (url, options) => {
    attempts.push({ url, signal: options.signal });
    return url.endsWith('/next.mp4') ? media() : new Promise(() => {});
  }); t.after(() => h.close());
  await h.start(1, ['https://cdn.test/backup.mp4', 'https://cdn.test/last.mp4']);
  const preparing = h.download(1);
  await new Promise(resolve => setImmediate(resolve));
  const deadline = [...h.timers.values()].find(timer => timer.delay === 120_000);
  assert.ok(deadline);
  // Two source attempts time out individually; their retries must not reset the
  // overall header deadline to another two minutes.
  for (let attempt = 0; attempt < 2; attempt++) {
    h.advance(45_000);
    const idle = [...h.timers.values()].find(timer => timer.delay === 45_000);
    assert.ok(idle); idle.callback();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(attempts.length, 3);
  assert.ok(attempts[0].signal.aborted && attempts[1].signal.aborted);
  assert.equal([...h.timers.values()].find(timer => timer.delay === 120_000), deadline);
  h.advance(30_000); deadline.callback();
  assert.equal((await preparing).status, 502);
  const failed = await h.query(1);
  assert.equal(failed.status, 'failed', 'deadline expiry is not user cancellation');
  assert.match(failed.error, /下载准备超过 2 分钟（含排队）/);
  assert.equal(failed.elapsed, 120);
  assert.ok(attempts.every(attempt => attempt.signal.aborted));
  assert.equal(attempts.length, 3, 'expiry must not repeat a source or silently start another route');
  assert.equal(h.transferTimers.length, 0);
  await h.start(2, [], { url: 'https://cdn.test/next.mp4' });
  assert.equal((await (await h.download(2)).arrayBuffer()).byteLength, 8);
  assert.equal((await h.query(2)).status, 'completed', 'failed preparation releases its slot');
});

test('only pending upstream reads time out; a failed stream never starts another route', async t => {
  let read = 0, fetched = 0;
  const h = harness(async () => {
    fetched++;
    return new Response(new ReadableStream({ pull(controller) { if (!read++) controller.enqueue(bytes[0]); else return new Promise(() => {}); } }, { highWaterMark: 0 }), { headers: { 'content-type': 'video/mp4' } });
  }); t.after(() => h.close());
  await h.start(1, ['https://cdn.test/backup.mp4']);
  const reader = (await h.download(1)).body.getReader();
  await reader.read();
  const pending = reader.read();
  await new Promise(resolve => setImmediate(resolve));
  h.advance(20_000);
  assert.equal((await h.query(1)).observation, undefined, 'an upstream wait is not a downstream pause');
  const timer = [...h.timers.values()].find(timer => timer.delay === 45_000);
  assert.ok(timer); timer.callback();
  await assert.rejects(pending, /45 秒/);
  assert.equal((await h.query(1)).status, 'failed');
  assert.equal(fetched, 1);
});

test('expired claim and unknown task are not reported as completed', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  await h.start(1);
  [...h.timers.values()].find(timer => timer.delay === 60_000).callback();
  assert.equal((await h.query(1)).status, 'failed');
  assert.equal((await h.download(1)).status, 404);
  assert.equal((await h.send({ action: 'query', tasks: [{ id: id(5), token }] })).snapshots.length, 0);
});

test('partial responses never count as a complete file', async t => {
  const h = harness(async () => new Response(bytes[0], { status: 206, headers: { 'content-type': 'video/mp4', 'content-length': '4', 'content-range': 'bytes 0-3/8' } }));
  t.after(() => h.close());
  await h.start(1);
  assert.equal((await h.download(1)).status, 502);
  assert.equal((await h.query(1)).status, 'failed');
});

test('a CORS wire length cannot delimit decoded bytes when encoding is hidden', async t => {
  const h = harness(async () => {
    const response = media(bytes, 5);
    Object.defineProperty(response, 'type', { value: 'cors' });
    return response;
  });
  t.after(() => h.close());
  await h.start(1);
  const attachment = await h.download(1);
  assert.equal(attachment.headers.get('content-length'), null);
  assert.equal((await attachment.arrayBuffer()).byteLength, 8);
  const result = await h.query(1);
  assert.equal(result.status, 'completed');
  assert.equal(result.loaded, 8);
  assert.equal(result.total, 0);
});

test('a fallback only validates the size declared for its own source', async t => {
  const initial = 'https://cdn.test/primary.mp4', alternate = 'https://cdn.test/mirror.mp4';
  const h = harness(async url => {
    if (url === initial) return new Response(null, { status: 403 });
    const response = media(bytes, 5);
    Object.defineProperty(response, 'type', { value: 'cors' });
    return response;
  });
  t.after(() => h.close());
  await h.start(1, [alternate], { sourceSizes: { [initial]: 3, [alternate]: 8 } });
  const attachment = await h.download(1);
  assert.equal(attachment.headers.get('content-length'), '8');
  assert.equal((await attachment.arrayBuffer()).byteLength, 8);
  const result = await h.query(1);
  assert.equal(result.status, 'completed');
  assert.equal(result.url, alternate);
});

test('even HTTP 200 with Content-Range is rejected', async t => {
  const h = harness(async () => new Response(bytes[0], { headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/8' } }));
  t.after(() => h.close());
  await h.start(1);
  assert.equal((await h.download(1)).status, 502);
  assert.equal((await h.query(1)).status, 'failed');
});

test('finished elapsed time and average speed remain stable across later queries', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  await h.start(1);
  const response = await h.download(1);
  h.advance(2000);
  await response.arrayBuffer();
  const finished = await h.query(1);
  h.advance(9000);
  const later = await h.query(1);
  assert.equal(finished.elapsed, 2); assert.equal(finished.averageSpeed, 4);
  assert.equal(later.elapsed, finished.elapsed); assert.equal(later.averageSpeed, finished.averageSpeed);
});

test('worker reports its build and separates total elapsed time from transfer speed', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  const ping = await h.send({ action: 'ping' });
  assert.equal(ping.workerBuild, 'downloads-20261212.1');
  assert.equal(ping.capabilities.admission, true);
  await h.start(1, [], { startedAt: 995_000 });
  assert.equal((await h.query(1)).elapsed, 5);
  assert.equal((await h.query(1)).transferElapsed, 0);
  const response = await h.download(1);
  assert.equal(response.headers.get('x-dokitool-worker-build'), ping.workerBuild);
  h.advance(2000);
  await response.arrayBuffer();
  const finished = await h.query(1);
  assert.equal(finished.elapsed, 7);
  assert.equal(finished.transferElapsed, 2);
  assert.equal(finished.averageSpeed, 4);
  assert.equal(finished.workerBuild, ping.workerBuild);
  h.advance(5000);
  assert.equal((await h.query(1)).transferElapsed, 2);
  assert.equal((await h.send({ action: 'query', tasks: [] })).workerBuild, ping.workerBuild);
});

test('short delivery bursts are smoothed without delaying reads and idle speed becomes zero', async t => {
  let pulls = 0;
  const h = harness(async () => media([bytes[0], new Uint8Array(40), bytes[1]], 48, () => pulls++));
  t.after(() => h.close());
  await h.start(1);
  const reader = (await h.download(1)).body.getReader();
  h.advance(1000);
  await reader.read();
  h.advance(300);
  await reader.read();
  const burst = await h.query(1);
  assert.equal(burst.loaded, 44);
  assert.equal(pulls, 2, 'progress smoothing does not schedule or delay upstream reads');
  assert.ok(burst.speed > 0 && burst.speed < 40 / 0.3, 'a short burst is averaged over recent delivery history');
  h.advance(4000);
  assert.equal((await h.query(1)).speed, 0);
  await reader.read();
  await reader.read();
});

test('admission is negotiated while legacy clients retain their attachment URL', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  const ping = await h.send({ action: 'ping' });
  assert.equal(ping.protocol, 1); assert.equal(ping.capabilities.admission, true);
  const modern = await h.admit(1), legacy = await h.start(2);
  assert.equal(modern.downloadUrl, undefined); assert.equal(modern.snapshot.delivery, 'ready');
  assert.match(legacy.downloadUrl, /\/downloads\/file\//); assert.equal(legacy.snapshot.delivery, undefined);
  assert.equal(fetched, 0, 'admission reserves capacity but never fetches source bytes');
  const first = await h.download(1), second = await h.download(2);
  assert.equal((await h.query(1)).delivery, 'claimed'); assert.equal(fetched, 2);
  await first.arrayBuffer(); await second.arrayBuffer();
});

test('admission can wait beyond five minutes without opening an attachment or starting a media GET', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  await h.admit(1); await h.admit(2);
  const first = await h.download(1), second = await h.download(2);
  const waiting = await h.admit(3);
  assert.equal(waiting.snapshot.delivery, 'waiting'); assert.equal(waiting.downloadUrl, undefined);
  assert.equal((await h.download(3)).status, 409, 'a premature attachment cannot claim an unadmitted task');
  assert.equal(h.timers.size, 0, 'only admitted, unclaimed tasks have a claim deadline');
  await h.eventsSettled();
  h.advance(6 * 60_000);
  assert.equal((await h.query(3)).delivery, 'waiting'); assert.equal(fetched, 2);
  await first.arrayBuffer();
  assert.equal((await h.query(3)).delivery, 'ready'); assert.equal(fetched, 2);
  assert.equal([...h.timers.values()].filter(timer => timer.delay === 60_000).length, 1);
  const third = await h.download(3);
  assert.equal(fetched, 3); assert.equal((await h.query(3)).delivery, 'claimed');
  await third.arrayBuffer(); await second.arrayBuffer();
});

test('cancelling waiting and ready admissions releases capacity without fetching media', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  await h.admit(1); await h.admit(2); await h.admit(3);
  assert.equal((await h.cancel(3)).snapshot.status, 'cancelled');
  assert.equal((await h.cancel(1)).snapshot.status, 'cancelled');
  assert.equal((await h.admit(4)).snapshot.delivery, 'ready');
  assert.equal((await h.query(3)).status, 'cancelled');
  assert.equal((await h.download(3)).status, 404);
  assert.equal(fetched, 0);
});

test('an admitted task abandoned before claim expires and admits the next waiter', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  await h.admit(1); await h.admit(2); await h.admit(3);
  const deadline = [...h.timers.values()].find(timer => timer.delay === 60_000);
  h.advance(60_000); deadline.callback();
  const abandoned = await h.query(1);
  assert.equal(abandoned.status, 'failed'); assert.match(abandoned.error, /浏览器未接收/);
  assert.equal((await h.query(3)).delivery, 'ready'); assert.equal(fetched, 0);
  assert.equal((await h.download(1)).status, 404);
});

test('ready publication may precede START acknowledgement and carries an earlier revision', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  const acknowledgement = h.send({ action: 'start', admission: true, token,
    request: { id: id(1), filename: '作品.mp4', url: 'https://cdn.test/primary.mp4' } }, 'page', true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.updates.length, 1); assert.equal(h.updates[0].delivery, 'ready');
  assert.equal(fetched, 0);
  h.releaseReplies();
  const reply = await acknowledgement;
  assert.equal(reply.snapshot.delivery, 'ready'); assert.ok(reply.snapshot.revision > h.updates[0].revision);
  assert.equal(reply.downloadUrl, undefined);
});

test('cancellation before the START acknowledgement leaves a newer terminal snapshot and no media request', async t => {
  let fetched = 0;
  const h = harness(async () => { fetched++; return media(); }); t.after(() => h.close());
  const acknowledgement = h.send({ action: 'start', admission: true, token,
    request: { id: id(1), filename: '作品.mp4', url: 'https://cdn.test/primary.mp4' } }, 'page', true);
  await new Promise(resolve => setImmediate(resolve));
  const cancelled = (await h.cancel(1)).snapshot;
  h.releaseReplies();
  const oldReply = await acknowledgement;
  assert.equal(cancelled.status, 'cancelled'); assert.ok(cancelled.revision > oldReply.snapshot.revision);
  assert.deepEqual(await h.query(1), cancelled);
  assert.equal((await h.download(1)).status, 404); assert.equal(fetched, 0);
  assert.equal((await h.admit(2)).snapshot.delivery, 'ready', 'cancellation released the reserved slot');
});

test('live revisions advance and terminal history keeps the exact final revision and timings', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  const start = await h.admit(1), queued = await h.query(1);
  assert.ok(queued.revision > start.snapshot.revision);
  const response = await h.download(1), active = await h.query(1);
  assert.ok(active.revision > queued.revision);
  h.advance(2000); await response.arrayBuffer();
  const finished = await h.query(1);
  assert.equal(finished.status, 'completed'); assert.ok(finished.revision > active.revision);
  h.advance(9000);
  const later = await h.query(1);
  assert.deepEqual(later, finished);
  assert.deepEqual((await h.cancel(1)).snapshot, finished);
  assert.deepEqual((await h.admit(1)).snapshot, finished);
});

test('terminal history does not consume pending capacity, keeps only 100 records and expires automatically', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  for (let number = 1; number <= 101; number++) {
    assert.equal((await h.start(number)).error, undefined);
    assert.equal((await h.cancel(number)).snapshot.status, 'cancelled');
  }
  assert.equal(await h.query(1), undefined, 'the oldest terminal record is evicted');
  assert.equal((await h.query(2)).status, 'cancelled');
  assert.equal((await h.query(101)).status, 'cancelled');
  assert.equal((await h.admit(102)).snapshot.delivery, 'ready', '100 historical records do not occupy active capacity');
  await h.cancel(102);
  assert.equal(h.timers.size, 1, 'history shares one expiration timer');
  h.advance(24 * 60 * 60_000);
  [...h.timers.values()][0].callback();
  assert.equal(h.timers.size, 0, 'expiration requires no subsequent page query');
  assert.equal(await h.query(102), undefined);
});

test('pending capacity is bounded independently from history and forget requires ownership and a terminal task', async t => {
  const h = harness(async () => media()); t.after(() => h.close());
  for (let number = 1; number <= 100; number++) assert.equal((await h.admit(number)).error, undefined);
  assert.match((await h.admit(101)).error, /任务过多/);
  assert.match((await h.send({ action: 'forget', id: id(1) })).error, /无效/);
  assert.match((await h.send({ action: 'forget', id: id(1), token: 'b'.repeat(32) })).error, /无访问权限/);
  assert.match((await h.send({ action: 'forget', id: id(1), token })).error, /先停止下载/);
  assert.equal((await h.query(1)).delivery, 'ready');
  await h.cancel(1);
  assert.match((await h.send({ action: 'forget', id: id(1), token: 'b'.repeat(32) })).error, /无访问权限/);
  assert.equal((await h.send({ action: 'forget', id: id(1), token })).forgotten, true);
  assert.equal(await h.query(1), undefined);
  assert.equal((await h.admit(101)).error, undefined);
});

test('progress removes subscribers whose browsing context has disappeared', async t => {
  const h = harness(async () => media([bytes[0], bytes[1], bytes[0]], 12)); t.after(() => h.close());
  await h.admit(1);
  const reader = (await h.download(1)).body.getReader();
  await h.query(1, 'reloaded'); h.closeClient('page');
  h.clientLookups.length = 0;
  h.advance(301); await reader.read(); await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.clientLookups.includes('page'));
  h.clientLookups.length = 0;
  h.advance(301); await reader.read(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.clientLookups.includes('page'), false);
  assert.ok(h.clientLookups.includes('reloaded'));
  await reader.cancel();
});

let clientIsolateSeq = 0;

async function clientHarness(t, respond) {
  const api = await import(`../src/downloads/streaming.ts?isolate=${++clientIsolateSeq}`);
  const originals = new Map(), storage = new Map(), messages = [], frames = [], timers = new Map();
  let listener, nextTimer = 0, registered = 0;
  const setGlobal = (name, value) => { originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); };
  t.after(() => { for (const [name, descriptor] of originals) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]; });
  const worker = {
    scriptURL: origin + '/downloads/worker.js', state: 'activated',
    postMessage(message, [port]) {
      messages.push(message);
      const reply = respond ? respond(message) : message.action === 'ping' ? { protocol: 1 } : undefined;
      if (reply !== undefined) port.postMessage(reply);
    },
  };
  const registration = { active: worker, scope: origin + '/downloads/' };
  const serviceWorker = { getRegistration: async () => registration, register: async () => { registered++; return registration; }, addEventListener: (_, handler) => { listener = handler; } };
  setGlobal('navigator', { serviceWorker }); setGlobal('location', new URL(origin)); setGlobal('isSecureContext', true);
  setGlobal('crypto', { randomUUID: () => '12345678-1234-1234-1234-123456789abc' });
  setGlobal('sessionStorage', { getItem: name => storage.get(name), setItem: (name, value) => storage.set(name, value) });
  setGlobal('MessageChannel', class {
    constructor() { this.port1 = { onmessage: null, close() {} }; this.port2 = { postMessage: data => queueMicrotask(() => this.port1.onmessage?.({ data })) }; }
  });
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
      if (frame.src !== '/downloads/bridge.html') return;
      frame.contentWindow = { location: new URL(frame.src, origin), navigator: { serviceWorker: { controller: worker } } };
      frame.contentDocument = { getElementById: name => name === 'dokitool-download-bridge' ? {} : null };
      queueMicrotask(() => frame.dispatch('load'));
    } },
  });
  setGlobal('setTimeout', (callback, delay) => { const handle = ++nextTimer; timers.set(handle, { callback, delay }); return handle; });
  setGlobal('clearTimeout', handle => timers.delete(handle));
  setGlobal('setInterval', (callback, delay) => { const handle = ++nextTimer; timers.set(handle, { callback, delay }); return handle; });
  setGlobal('clearInterval', handle => timers.delete(handle));
  return { api, worker, registration, serviceWorker, messages, frames, timers, storage, get registered() { return registered; },
    get attachments() { return frames.filter(frame => frame.src?.startsWith('/downloads/file/')); },
    get bridges() { return frames.filter(frame => frame.src === '/downloads/bridge.html'); },
    update: snapshot => listener({ source: worker, data: { channel: 'dokitool-download', protocol: 1, snapshot } }),
  };
}
const request = { id: id(1), url: 'https://cdn.test/primary.mp4', routes: [], filename: '作品_P1.mp4' };
const state = (status = 'queued') => ({ id: id(1), transport: 'browser_streaming', status, filename: request.filename, url: request.url, loaded: 0, total: 8, speed: 0, elapsed: 0, averageSpeed: 0 });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

test('client permits Blob fallback only when capability fails before START', async t => {
  const h = await clientHarness(t);
  globalThis.isSecureContext = false;
  await assert.rejects(h.api.downloadStreaming(request, new AbortController().signal, () => {}), error => error.name === 'StreamingUnavailableError' && error.safeToFallback === true);
  assert.equal(h.messages.length, 0);
});

test('START acknowledgement timeout is ambiguous and must never permit Blob fallback', async t => {
  const h = await clientHarness(t);
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush();
  assert.ok(h.messages.some(message => message.action === 'start'));
  const timeout = [...h.timers.values()].find(timer => timer.delay === 8000);
  assert.ok(timeout); timeout.callback();
  await assert.rejects(task, error => !error.safeToFallback && /状态未知/.test(error.message));
  assert.equal(h.attachments.length, 0);
  assert.equal(h.bridges[0].removed, undefined, 'an ambiguous START must keep its bridge');
  const saved = h.storage.get('dokitool-downloads-v1');
  assert.ok(saved.includes(request.id)); assert.ok(!saved.includes('cdn.test'));
});

test('client starts one attachment and persists completion without the signed source URL', async t => {
  const h = await clientHarness(t, message => message.action === 'ping' ? { protocol: 1 } : message.action === 'start' ? {
    snapshot: state(), downloadUrl: `/downloads/file/${message.request.id}/${message.token}`,
  } : undefined);
  const observed = [];
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot.status));
  await flush();
  assert.equal(h.attachments.length, 1);
  h.update({ ...state('completed'), loaded: 8 });
  assert.equal((await task).status, 'completed');
  assert.deepEqual(observed, ['queued', 'completed']);
  const saved = h.storage.get('dokitool-downloads-v1');
  assert.match(saved, /completed/); assert.ok(!saved.includes('cdn.test'));
});

test('refresh queries an existing task, does not start a download, and can cancel it', async t => {
  const h = await clientHarness(t, message => message.action === 'ping' ? { protocol: 1 } : message.action === 'query' ? {
    snapshots: [state('downloading')],
  } : message.action === 'cancel' ? { snapshot: state('cancelled') } : undefined);
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: id(1), token, filename: request.filename, savedAt: Date.now() }]));
  const observed = [];
  const restored = await h.api.reconnectStreaming(snapshot => observed.push(snapshot));
  assert.equal(restored[0].status, 'downloading');
  assert.equal(h.attachments.length, 0); assert.equal(h.registered, 0);
  assert.ok(!h.messages.some(message => message.action === 'start'));
  await h.api.cancelStreaming(id(1));
  assert.deepEqual(observed.map(snapshot => snapshot.status), ['downloading', 'downloading', 'cancelled']);
  assert.equal(observed[1].observation, 'unknown', 'cancel intent remains unconfirmed until the Worker replies');
  assert.equal(observed[2].observation, undefined);
});

test('missing worker task restores uncertainty, rather than restarting or claiming completion', async t => {
  const h = await clientHarness(t, message => message.action === 'ping' ? { protocol: 1 } : message.action === 'query' ? { snapshots: [] } : undefined);
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: id(1), token, filename: request.filename, savedAt: Date.now() }]));
  const observed = [];
  const restored = await h.api.reconnectStreaming(snapshot => observed.push(snapshot));
  assert.equal(restored[0].status, 'queued'); assert.equal(observed.length, 1);
  assert.equal(restored[0].observation, 'unknown');
  assert.equal(h.attachments.length, 0);
  assert.ok(!h.messages.some(message => message.action === 'start'));
});

test('cancel acknowledgement timeout does not claim the worker stopped', async t => {
  const h = await clientHarness(t, message => message.action === 'ping' ? { protocol: 1 }
    : message.action === 'query' ? { snapshots: [state('downloading')] } : undefined);
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: id(1), token, filename: request.filename, savedAt: Date.now() }]));
  const observed = [];
  await h.api.reconnectStreaming(snapshot => observed.push(snapshot));
  const cancellation = h.api.cancelStreaming(id(1));
  const rejected = assert.rejects(cancellation, /状态未知/);
  await flush();
  const timeout = [...h.timers.values()].find(timer => timer.delay === 8000);
  assert.ok(timeout); timeout.callback();
  await rejected;
  assert.equal(observed.at(-1).status, 'downloading'); assert.equal(observed.at(-1).observation, 'unknown');
  assert.equal(h.api.hasStreamingTask(id(1)), true);
});

test('reconnect query failure still exposes an unknown card and keeps observing', async t => {
  let queryFails = true;
  const h = await clientHarness(t, message => message.action === 'ping' ? { protocol: 1 } : message.action === 'query' ? queryFails ? { error: 'temporary communication failure' } : { snapshots: [state('completed')] } : undefined);
  h.storage.set('dokitool-downloads-v1', JSON.stringify([{ id: id(1), token, filename: request.filename, savedAt: Date.now() }]));
  const observed = [];
  const initial = await h.api.reconnectStreaming(snapshot => observed.push(snapshot.status));
  assert.equal(initial[0].status, 'queued');
  assert.equal(initial[0].observation, 'unknown');
  assert.equal(h.api.hasStreamingTask(id(1)), true);
  queryFails = false;
  [...h.timers.values()].find(timer => timer.delay === 5000).callback();
  await flush();
  assert.deepEqual(observed, ['queued', 'completed']);
  assert.equal(h.api.hasStreamingTask(id(1)), false);
});

test('a transient query timeout does not reject or detach a running stream', async t => {
  let queryFails = true;
  const h = await clientHarness(t, message => message.action === 'ping' ? { protocol: 1 } : message.action === 'start' ? {
    snapshot: state(), downloadUrl: `/downloads/file/${message.request.id}/${message.token}`,
  } : message.action === 'query' && !queryFails ? { snapshots: [state('downloading')] } : undefined);
  const observed = [];
  let settled = false;
  const task = h.api.downloadStreaming(request, new AbortController().signal, snapshot => observed.push(snapshot.status));
  void task.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  [...h.timers.values()].find(timer => timer.delay === 5000).callback();
  await flush();
  [...h.timers.values()].find(timer => timer.delay === 8000).callback();
  await flush();
  assert.equal(settled, false); assert.equal(observed.at(-1), 'queued');
  assert.equal(h.attachments[0].removed, undefined);
  assert.equal(h.bridges[0].removed, undefined);
  queryFails = false;
  h.update({ ...state('completed'), loaded: 8 });
  assert.equal((await task).status, 'completed');
  assert.equal(observed.at(-1), 'completed');
});

test('registration lookup timeout is bounded but does not silently permit Blob fallback', async t => {
  const h = await clientHarness(t);
  h.serviceWorker.getRegistration = () => new Promise(() => {});
  const task = h.api.downloadStreaming(request, new AbortController().signal, () => {});
  await flush();
  assert.equal(h.api.hasStreamingTask(request.id), false);
  [...h.timers.values()].find(timer => timer.delay === 8000).callback();
  await assert.rejects(task, error => /查询或注册超时/.test(error.message) && error.safeToFallback !== true);
  assert.equal(h.messages.length, 0);
});

test('live cancellation acknowledgement failure reports unknown, not cancelled', async t => {
  const h = await clientHarness(t, message => message.action === 'ping' ? { protocol: 1 } : message.action === 'start' ? {
    snapshot: state(), downloadUrl: `/downloads/file/${message.request.id}/${message.token}`,
  } : undefined);
  const observed = [], controller = new AbortController();
  const task = h.api.downloadStreaming(request, controller.signal, snapshot => observed.push(snapshot.status));
  await flush();
  controller.abort();
  await flush();
  [...h.timers.values()].find(timer => timer.delay === 8000).callback();
  await assert.rejects(task, error => error.name === 'StreamingStateUnknownError' && !error.safeToFallback);
  assert.equal(observed.at(-1), 'queued');
  assert.equal(h.api.hasStreamingTask(request.id), true);
  h.update(state('cancelled'));
  assert.equal(observed.at(-1), 'cancelled');
  assert.equal(h.api.hasStreamingTask(request.id), false);
});

const tbvideoUrl = "https://tbvideo.ixiaochuan.cn/zyvd/object";
const mp4Fixture = await readFile(new URL("./fixtures/download/one-frame.mp4", import.meta.url));
const digest = file => '"' + createHash("md5").update(file).digest("hex") + '"';
function tbvideoResponse(body, extraHeaders = {}, status = 206) {
  return new Response(body, { status, headers: {
    "Content-Type": "video/mp4", "Content-Length": String(mp4Fixture.length), ETag: digest(mp4Fixture), ...extraHeaders,
  } });
}

test('tbvideo waits for verified EOF before returning a named attachment, even with Content-Range hidden by CORS', async t => {
  let streamController, pending;
  const reading = new Promise(resolve => { pending = resolve; });
  const h = harness(async (url, options) => {
    assert.equal(url, tbvideoUrl);
    assert.equal(options.mode, 'cors'); assert.equal(options.redirect, 'error');
    assert.deepEqual({ ...options.headers }, { Range: "bytes=0-4194303" });
    return tbvideoResponse(new ReadableStream({
      start(controller) { streamController = controller; controller.enqueue(mp4Fixture.subarray(0, 10)); },
      pull() { pending(); },
    }));
  });
  t.after(() => h.close());
  await h.start(1, [], { url: tbvideoUrl, tbvideo: true });
  let returned = false;
  const attachment = h.download(1).then(response => { returned = true; return response; });
  await reading;
  assert.equal(returned, false);
  streamController.enqueue(mp4Fixture.subarray(10)); streamController.close();
  const saved = await attachment;
  assert.equal(saved.status, 200); assert.match(saved.headers.get('content-disposition'), /attachment;/);
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), mp4Fixture);
  const result = await h.query(1);
  assert.equal(result.status, 'completed'); assert.equal(result.loaded, mp4Fixture.length);
  assert.equal(result.tbvideoAttempted, true); assert.equal(result.url, '');
});

test('candidate failures release admission and fall back without an attachment or an original-host request', async t => {
  const corrupt = Buffer.from(mp4Fixture); corrupt[25] ^= 1;
  const cases = [
    () => { throw new TypeError("Failed to fetch"); },
    () => tbvideoResponse(mp4Fixture, {}, 200),
    () => tbvideoResponse(mp4Fixture, { "Content-Range": `bytes 1-${mp4Fixture.length}/${mp4Fixture.length + 1}` }),
    () => tbvideoResponse(mp4Fixture, { "Content-Length": "999999999" }),
    () => tbvideoResponse(mp4Fixture, { ETag: 'W/' + digest(mp4Fixture) }),
    () => tbvideoResponse(corrupt),
    () => tbvideoResponse(mp4Fixture.subarray(0, -1)),
    () => tbvideoResponse(new ReadableStream({ pull(controller) { controller.error(new Error('broken')); } })),
  ];
  for (const getResponse of cases) {
    let count = 0;
    const h = harness(async url => { count++; assert.equal(url, tbvideoUrl); return getResponse(); });
    t.after(() => h.close());
    await h.start(1, [], { url: tbvideoUrl, tbvideo: true });
    const fallback = await h.download(1);
    assert.equal(fallback.status, 204); assert.equal(fallback.body, null);
    assert.equal(fallback.headers.get('content-disposition'), null);
    const result = await h.query(1);
    assert.equal(result.status, 'manual'); assert.equal(result.tbvideoAttempted, true);
    assert.equal(result.error, undefined); assert.equal(count, 1);
  }
});

test('candidate tasks reject a different original host, signed query or redirect routes before networking', async t => {
  const h = harness(async () => { throw Error('unexpected network request'); });
  t.after(() => h.close());
  for (const url of ['https://web-v01.izuiyou.com/vid', tbvideoUrl + '?auth_key=test',
    'http://tbvideo.ixiaochuan.cn/v', 'https://s@tbvideo.ixiaochuan.cn/v', 'https://tbvideo.ixiaochuan.cn/']) {
    assert.ok((await h.start(1, [], { url, tbvideo: true })).error);
  }
  assert.ok((await h.start(1, ['https://web-v01.izuiyou.com/v'], { url: tbvideoUrl, tbvideo: true })).error);
  await h.start(1, [], { url: tbvideoUrl, tbvideo: true });
  h.tick(60_000);
  const result = await h.query(1);
  assert.equal(result.status, 'manual'); assert.equal(result.tbvideoAttempted, false);
});

test('multi-range delivery freezes total and object identity, with a metadata HEAD only for a hidden total', async t => {
  const limit = 4 * 1024 * 1024;
  // Include non-block-aligned reads so incremental MD5 spans many body chunks.
  const object = Buffer.alloc(limit + 59, 0x92);
  mp4Fixture.copy(object);
  const etag = digest(object);
  for (const mode of ['exposed', 'hidden', 'changed-total', 'changed-etag']) {
    const requests = [], hidden = mode === 'hidden';
    const h = harness(async (url, options) => {
      assert.equal(url, tbvideoUrl);
      if (options.method === 'HEAD') {
        requests.push('HEAD');
        return new Response(null, { headers: { 'Content-Length': String(object.length), ETag: etag } });
      }
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range);
      const start = Number(a), end = Number(b);
      requests.push(options.headers.Range);
      const chunk = object.subarray(start, end + 1);
      const changedTotal = mode === 'changed-total' && start > 0;
      const headers = { 'Content-Length': String(chunk.length),
        ETag: mode === 'changed-etag' && start ? '"00000000000000000000000000000000"' : etag };
      if (!hidden) headers['Content-Range'] = `bytes ${start}-${end}/${object.length + Number(changedTotal)}`;
      return new Response(new ReadableStream({ start(controller) {
        for (let at = 0; at < chunk.length; at += 65011) controller.enqueue(chunk.subarray(at, at + 65011));
        controller.close();
      } }), { status: 206, headers });
    });
    t.after(() => h.close());
    await h.start(1, [], { url: tbvideoUrl, tbvideo: true });
    const res = await h.download(1);
    assert.deepEqual(requests, [`bytes=0-${limit - 1}`, ...(hidden ? ['HEAD'] : []), `bytes=${limit}-${object.length - 1}`]);
    if (mode.startsWith('changed-')) {
      assert.equal(res.status, 204); assert.equal(res.headers.has('Content-Disposition'), false);
      assert.equal((await h.query(1)).status, 'manual');
    } else {
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), object);
      assert.equal((await h.query(1)).status, 'completed');
    }
  }
});

// The candidate buffers until verified. Preserve the existing two-minute
// preparation budget rather than silently turning it into an unlimited wait.
test('tbvideo preparation deadline cancels a pending read, returns no attachment and releases admission', async t => {
  let waiting, calls = 0, cancelled = 0;
  const entered = new Promise(resolve => { waiting = resolve; });
  const h = harness(async url => {
    calls++;
    if (url !== tbvideoUrl) return media();
    return tbvideoResponse(new ReadableStream({
      start(controller) { controller.enqueue(mp4Fixture.subarray(0, 10)); },
      pull() { waiting(); },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 }));
  });
  t.after(() => h.close());
  await h.start(1, [], { url: tbvideoUrl, tbvideo: true });
  const pending = h.download(1);
  await entered;
  h.tick(120_000);
  const response = await pending;
  assert.equal(response.status, 204);
  assert.equal(response.headers.has('content-disposition'), false);
  assert.equal(response.body, null);
  assert.equal((await h.query(1)).status, 'manual');
  assert.equal(cancelled, 1); assert.equal(calls, 1, 'deadline never retries or downloads the original host');
  await h.admit(2);
  assert.equal((await h.query(2)).delivery, 'ready');
  assert.equal((await (await h.download(2)).arrayBuffer()).byteLength, 8);
  assert.equal((await h.query(2)).status, 'completed');
});

function makeRangePayload(size) {
  const buf = Buffer.allocUnsafe(size);
  // Start with a valid MP4 ftyp header so prefix sniffing passes.
  buf.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
  for (let i = 12; i < size; i++) buf[i] = (i * 31 + (i >>> 8) * 17 + 7) & 0xff;
  return buf;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeChunkedStream(buf, chunkSize, hooks = {}) {
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      if (offset >= buf.length) {
        controller.close();
        return;
      }
      if (hooks.onPull) await hooks.onPull(offset);
      const end = Math.min(buf.length, offset + chunkSize);
      const slice = buf.subarray(offset, end);
      offset = end;
      controller.enqueue(slice);
    },
    cancel(reason) {
      hooks.onCancel?.(offset, reason);
    },
  }, { highWaterMark: 0 });
}

test('multi-range sliding window delivers exact bytes out-of-order with bounded concurrency and window', async t => {
  const payload = makeRangePayload(12 * 1024 * 1024 + 137);
  const expectedDigest = sha256(payload);
  const etag = '"range-etag-v1"';
  const rangeCalls = [];
  let initialCancelledAt = -1;
  let inFlight = 0;
  let maxInFlight = 0;
  const pendingResolvers = new Map();

  const h = harness(async (url, options) => {
    assert.equal(url, 'https://cdn.test/primary.mp4');
    assert.equal(options.mode, 'cors');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.cache, 'no-store');
    const rangeHeader = options.headers?.Range;
    if (!rangeHeader) {
      // Deliver chunk 0 in 256 KiB slices (with one straddling offset to verify exact boundary slicing).
      return new Response(makeChunkedStream(payload, 300 * 1024, {
        onCancel(at) { initialCancelledAt = at; },
      }), {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(payload.length),
          'accept-ranges': 'Bytes',
          etag,
        },
      });
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    assert.ok(m, `unexpected Range header: ${rangeHeader}`);
    const start = Number(m[1]), end = Number(m[2]);
    rangeCalls.push({ start, end, signal: options.signal });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const slice = payload.subarray(start, end + 1);
    const body = new ReadableStream({
      async start(controller) {
        // Hold chunk 0 (starts at 512 KiB) until chunk 1 (1.5 MiB) is also in-flight to verify out-of-order completion.
        if (start === 512 * 1024) {
          await new Promise(resolve => { pendingResolvers.set(start, resolve); });
        } else if (start === 1536 * 1024) {
          pendingResolvers.get(512 * 1024)?.();
        }
        for (let at = 0; at < slice.length; at += 512 * 1024) {
          controller.enqueue(slice.subarray(at, Math.min(slice.length, at + 512 * 1024)));
        }
        controller.close();
        inFlight--;
      },
      cancel() { inFlight--; },
    });
    return new Response(body, {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(slice.length),
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        etag,
      },
    });
  });
  t.after(() => h.close());

  await h.admit(1);
  const response = await h.download(1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(payload.length));
  assert.equal(rangeCalls.length, 0, 'no Range probe before consumer pulls');

  const reader = response.body.getReader();
  // Pull first chunk -> starts probe and fills bounded window (max 4 chunks: 0.5M, 1.5M, 2.5M, 3.5M; must NOT schedule >= 4.5M yet!)
  const firstRead = await reader.read();
  assert.ok(!firstRead.done);
  // Wait a few microtasks/ticks so probe + initial bounded window dispatch.
  for (let i = 0; i < 15; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(rangeCalls.length >= 2 && rangeCalls.length <= 4,
    `bounded window must schedule at most 4 chunks before chunk 1 is delivered, saw ${rangeCalls.length}`);
  assert.ok(!rangeCalls.some(c => c.start >= 4608 * 1024),
    'chunks beyond MAX_WINDOW_CHUNKS=4 must not be scheduled while paused on chunk 0');

  // Drain the rest of the stream and verify byte-for-byte SHA-256 identity.
  const chunks = [Buffer.from(firstRead.value)];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(Buffer.from(next.value));
  }
  const actual = Buffer.concat(chunks);
  assert.equal(actual.length, payload.length);
  assert.equal(sha256(actual), expectedDigest);
  assert.ok(initialCancelledAt > 0 && initialCancelledAt <= 512 * 1024 + 300 * 1024,
    `initial 200 stream should cancel at 512 KiB boundary, cancelled at ${initialCancelledAt}`);
  assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `expected bounded concurrency 2..4, got ${maxInFlight}`);
  assert.equal(rangeCalls.length, 12, '12 MiB + 137 B after 512 KiB chunk 0 = 12 Range chunks (1 MiB each)');
  const finished = await h.query(1);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.loaded, payload.length);
  assert.equal(h.transferTimers.length, 0);
});

test('multi-range falls back silently to initial 200 stream when 206 is unsupported, mismatched, CORS-rejected or ETag changes', async t => {
  const payload = makeRangePayload(5 * 1024 * 1024 + 19);
  const expectedDigest = sha256(payload);
  const cases = [
    ['non-206', () => new Response(payload.subarray(512 * 1024), { status: 200, headers: { 'content-type': 'video/mp4' } })],
    ['cors-error', () => { throw new TypeError('Failed to fetch'); }],
    ['missing-content-range', () => new Response(payload.subarray(512 * 1024, 1536 * 1024), { status: 206, headers: { 'content-type': 'video/mp4' } })],
    ['mismatched-total', () => new Response(payload.subarray(512 * 1024, 1536 * 1024), {
      status: 206, headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${512 * 1024}-${1536 * 1024 - 1}/${payload.length + 1}` },
    })],
    ['changed-etag', () => new Response(payload.subarray(512 * 1024, 1536 * 1024), {
      status: 206, headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${512 * 1024}-${1536 * 1024 - 1}/${payload.length}`, etag: '"v2"' },
    })],
  ];

  for (const [name, makeRangeResponse] of cases) {
    let rangeCount = 0;
    const h = harness(async (_url, options) => {
      if (options.headers?.Range) {
        rangeCount++;
        return makeRangeResponse();
      }
      return new Response(makeChunkedStream(payload, 512 * 1024), {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(payload.length),
          'accept-ranges': 'bytes',
          etag: '"v1"',
        },
      });
    });
    t.after(() => h.close());
    await h.admit(1);
    const res = await h.download(1);
    const actual = Buffer.from(await res.arrayBuffer());
    assert.equal(actual.length, payload.length, `${name}: full length preserved`);
    assert.equal(sha256(actual), expectedDigest, `${name}: exact bytes from fallback 200 stream`);
    assert.equal(rangeCount, 1, `${name}: only single probe issued before fallback`);
    assert.equal((await h.query(1)).status, 'completed', `${name}: completed cleanly`);
  }

  // Same-origin relay URLs (credentials: same-origin) and explicit Accept-Ranges: none must never issue Range probes.
  for (const [name, url, headers] of [
    ['same-origin', `${origin}/api/media/weibo?ticket=abc`, { 'accept-ranges': 'bytes' }],
    ['accept-ranges-none', 'https://cdn.test/no-range.mp4', { 'accept-ranges': 'none' }],
  ]) {
    let rangeCount = 0;
    const h = harness(async (_url, options) => {
      if (options.headers?.Range) rangeCount++;
      return new Response(makeChunkedStream(payload, 1024 * 1024), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length), ...headers },
      });
    });
    t.after(() => h.close());
    await h.start(1, [], { url });
    const actual = Buffer.from(await (await h.download(1)).arrayBuffer());
    assert.equal(sha256(actual), expectedDigest, `${name}: exact bytes`);
    assert.equal(rangeCount, 0, `${name}: zero Range probes`);
  }
});

test('multi-range aborts all in-flight range fetches and releases slot cleanly on cancel', async t => {
  const payload = makeRangePayload(10 * 1024 * 1024);
  const rangeSignals = [];
  let initialAborted = false;
  let readersCancelled = 0;

  const h = harness(async (_url, options) => {
    const rangeHeader = options.headers?.Range;
    if (!rangeHeader) {
      options.signal.addEventListener('abort', () => { initialAborted = true; }, { once: true });
      return new Response(makeChunkedStream(payload, 512 * 1024), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length), 'accept-ranges': 'bytes' },
      });
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    const start = Number(m[1]), end = Number(m[2]);
    rangeSignals.push(options.signal);
    return new Response(new ReadableStream({
      pull() { return new Promise(() => {}); },
      cancel() { readersCancelled++; },
    }, { highWaterMark: 0 }), {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${payload.length}`,
      },
    });
  });
  t.after(() => h.close());

  await h.admit(1);
  const reader = (await h.download(1)).body.getReader();
  await reader.read();
  for (let i = 0; i < 15; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(rangeSignals.length >= 2, `expected concurrent Range workers in flight, saw ${rangeSignals.length}`);
  assert.ok(rangeSignals.every(s => !s.aborted));

  await h.cancel(1);
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await h.query(1)).status, 'cancelled');
  assert.equal(initialAborted, true, 'initial stream controller must abort');
  assert.ok(rangeSignals.every(s => s.aborted), 'every in-flight Range AbortSignal must abort immediately');
  assert.equal(readersCancelled, rangeSignals.length, 'every Range body reader must cancel');
  assert.equal(h.transferTimers.length, 0, 'no dangling transfer timers after cancel');
});

test('multi-range retries transient post-switch chunk error and fails closed on post-switch ETag mismatch', async t => {
  const payload = makeRangePayload(6 * 1024 * 1024);
  const expectedDigest = sha256(payload);
  let chunk2Attempts = 0;
  let releaseRetryChunk2;
  const retryChunk2Gate = new Promise(resolve => { releaseRetryChunk2 = resolve; });

  const hRetry = harness(async (_url, options) => {
    const rangeHeader = options.headers?.Range;
    if (!rangeHeader) {
      return new Response(makeChunkedStream(payload, 512 * 1024, {
        onCancel() { releaseRetryChunk2(); },
      }), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length), 'accept-ranges': 'bytes', etag: '"stable"' },
      });
    }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    const start = Number(a), end = Number(b);
    const slice = payload.subarray(start, end + 1);
    if (start === 1536 * 1024) {
      await retryChunk2Gate;
      if (++chunk2Attempts === 1) {
        // Simulate truncated transient drop after initial switch.
        return new Response(new ReadableStream({
          pull(controller) {
            controller.enqueue(slice.subarray(0, 1024));
            controller.close();
          },
        }), {
          status: 206,
          headers: { 'content-type': 'video/mp4', 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${payload.length}`, etag: '"stable"' },
        });
      }
    }
    return new Response(slice, {
      status: 206,
      headers: { 'content-type': 'video/mp4', 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${payload.length}`, etag: '"stable"' },
    });
  });
  t.after(() => hRetry.close());
  await hRetry.admit(1);
  const res = await hRetry.download(1);
  const actual = Buffer.from(await res.arrayBuffer());
  assert.equal(sha256(actual), expectedDigest);
  assert.equal((await hRetry.query(1)).status, 'completed');
  assert.equal(chunk2Attempts, 2, 'post-switch transient chunk drop must retry and succeed');

  // Post-switch ETag drift on chunk 1 (held until switch completes) must fail cleanly.
  let releaseChunk2;
  const chunk2Gate = new Promise(resolve => { releaseChunk2 = resolve; });
  const hDrift = harness(async (_url, options) => {
    const rangeHeader = options.headers?.Range;
    if (!rangeHeader) {
      return new Response(makeChunkedStream(payload, 512 * 1024, {
        onCancel() { releaseChunk2(); },
      }), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length), 'accept-ranges': 'bytes', etag: '"v1"' },
      });
    }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    const start = Number(a), end = Number(b);
    const slice = payload.subarray(start, end + 1);
    if (start === 1536 * 1024) await chunk2Gate;
    return new Response(slice, {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(slice.length),
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        etag: start === 1536 * 1024 ? '"v2"' : '"v1"',
      },
    });
  });
  t.after(() => hDrift.close());
  await hDrift.admit(1);
  const driftRes = await hDrift.download(1);
  await assert.rejects(driftRes.arrayBuffer(), /ETag/);
  assert.equal((await hDrift.query(1)).status, 'failed');
});

test('multi-range activates on real-browser CORS responses without Content-Encoding or Accept-Ranges and falls back safely on mismatch or none', async t => {
  const payload = makeRangePayload(6 * 1024 * 1024 + 55);
  const expectedDigest = sha256(payload);
  const makeCorsResponse = (body, init) => {
    const resp = new Response(body, init);
    Object.defineProperty(resp, 'type', { value: 'cors' });
    return resp;
  };

  // 1. Real-browser CORS response: no Content-Encoding, no Accept-Ranges, no sourceSizes -> activates multi-Range once 206 Content-Range matches Content-Length.
  const rangeCalls = [];
  let initialCancelledAt = -1;
  const hCors = harness(async (_url, options) => {
    const rangeHeader = options.headers?.Range;
    if (!rangeHeader) {
      return makeCorsResponse(makeChunkedStream(payload, 512 * 1024, {
        onCancel(at) { initialCancelledAt = at; },
      }), {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(payload.length),
        },
      });
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    assert.ok(m, `unexpected Range header: ${rangeHeader}`);
    const start = Number(m[1]), end = Number(m[2]);
    rangeCalls.push({ start, end });
    const slice = payload.subarray(start, end + 1);
    return makeCorsResponse(slice, {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(slice.length),
        'content-range': `bytes ${start}-${end}/${payload.length}`,
      },
    });
  });
  t.after(() => hCors.close());

  await hCors.admit(1);
  const corsRes = await hCors.download(1);
  // Pre-switch decodedLength contract must remain unchanged (no premature Content-Length header on unverified CORS wire length).
  assert.equal(corsRes.headers.get('content-length'), null);
  const corsBuf = Buffer.from(await corsRes.arrayBuffer());
  assert.equal(corsBuf.length, payload.length);
  assert.equal(sha256(corsBuf), expectedDigest);
  assert.equal(rangeCalls.length, 6, '6 MiB + 55 B after 512 KiB chunk 0 = 6 Range chunks (1 MiB each)');
  assert.ok(initialCancelledAt > 0 && initialCancelledAt <= 512 * 1024 + 512 * 1024,
    `initial CORS 200 stream should cancel at 512 KiB boundary, cancelled at ${initialCancelledAt}`);
  const corsSnap = await hCors.query(1);
  assert.equal(corsSnap.status, 'completed');
  assert.equal(corsSnap.loaded, payload.length);
  assert.equal(corsSnap.total, payload.length, 'task.state.total should promote after verified 206 switch');

  // 2. Hidden gzip on CORS 200: wire Content-Length (5 MiB) < actual decoded body (6 MiB + 55 B) and 206 Content-Range reports uncompressed total -> falls back cleanly without failing length check.
  const wireCompressedLen = 5 * 1024 * 1024;
  let mismatchProbes = 0;
  const hMismatch = harness(async (_url, options) => {
    if (options.headers?.Range) {
      mismatchProbes++;
      const start = 512 * 1024, end = 1536 * 1024 - 1;
      return makeCorsResponse(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${payload.length}`,
        },
      });
    }
    return makeCorsResponse(makeChunkedStream(payload, 512 * 1024), {
      status: 200,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(wireCompressedLen),
      },
    });
  });
  t.after(() => hMismatch.close());

  await hMismatch.admit(1);
  const mismatchRes = await hMismatch.download(1);
  assert.equal(mismatchRes.headers.get('content-length'), null);
  const mismatchBuf = Buffer.from(await mismatchRes.arrayBuffer());
  assert.equal(mismatchBuf.length, payload.length);
  assert.equal(sha256(mismatchBuf), expectedDigest);
  assert.equal(mismatchProbes, 1, 'single 206 probe should fail on total mismatch and fall back');
  const mismatchSnap = await hMismatch.query(1);
  assert.equal(mismatchSnap.status, 'completed');
  assert.equal(mismatchSnap.loaded, payload.length);
  assert.equal(mismatchSnap.total, 0, 'task.state.total must stay 0 on fallback to unverified CORS 200 stream');

  // 3. CORS 200 with explicit Accept-Ranges: none -> zero Range probes issued.
  let noneProbes = 0;
  const hNone = harness(async (_url, options) => {
    if (options.headers?.Range) noneProbes++;
    return makeCorsResponse(makeChunkedStream(payload, 1024 * 1024), {
      status: 200,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(payload.length),
        'accept-ranges': 'none',
      },
    });
  });
  t.after(() => hNone.close());

  await hNone.admit(1);
  const noneBuf = Buffer.from(await (await hNone.download(1)).arrayBuffer());
  assert.equal(sha256(noneBuf), expectedDigest);
  assert.equal(noneProbes, 0, 'explicit Accept-Ranges: none must never issue Range probes');
  const noneSnap = await hNone.query(1);
  assert.equal(noneSnap.status, 'completed');
  assert.equal(noneSnap.total, 0);
});

test('P2: 2 MiB threshold activates multi-range on 2.5 MiB files, skips 1.5 MiB files, and ramps window immediately on 206 headers before probe body completes', async t => {
  // 1. 1.5 MiB (< 2 MiB threshold) stays pure single-stream with zero Range requests.
  const smallPayload = makeRangePayload(1536 * 1024);
  let smallRanges = 0;
  const hSmall = harness(async (_url, options) => {
    if (options.headers?.Range) smallRanges++;
    return new Response(makeChunkedStream(smallPayload, 256 * 1024), {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(smallPayload.length), 'accept-ranges': 'bytes' },
    });
  });
  t.after(() => hSmall.close());
  await hSmall.admit(1);
  const smallBuf = Buffer.from(await (await hSmall.download(1)).arrayBuffer());
  assert.equal(sha256(smallBuf), sha256(smallPayload));
  assert.equal(smallRanges, 0, '1.5 MiB file below 2 MiB threshold must not issue Range requests');

  // 2. 2.5 MiB (>= 2 MiB threshold) activates multi-Range with 512 KiB warmup + 2 x 1 MiB Range chunks.
  const midPayload = makeRangePayload(2560 * 1024);
  const midRanges = [];
  const hMid = harness(async (_url, options) => {
    const rangeHeader = options.headers?.Range;
    if (!rangeHeader) {
      return new Response(makeChunkedStream(midPayload, 256 * 1024), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(midPayload.length), 'accept-ranges': 'bytes' },
      });
    }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    const start = Number(a), end = Number(b);
    midRanges.push({ start, end });
    const slice = midPayload.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: { 'content-type': 'video/mp4', 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${midPayload.length}` },
    });
  });
  t.after(() => hMid.close());
  await hMid.admit(1);
  const midBuf = Buffer.from(await (await hMid.download(1)).arrayBuffer());
  assert.equal(sha256(midBuf), sha256(midPayload));
  assert.deepEqual(midRanges, [
    { start: 512 * 1024, end: 1536 * 1024 - 1 },
    { start: 1536 * 1024, end: 2560 * 1024 - 1 },
  ]);

  // 3. Probe 206 header validation ramps chunks 1..3 immediately while probe chunk 0 body is still blocked!
  const rampPayload = makeRangePayload(6 * 1024 * 1024);
  const dispatchedStarts = [];
  let releaseProbeBody;
  const probeBodyGate = new Promise(resolve => { releaseProbeBody = resolve; });
  const hRamp = harness(async (_url, options) => {
    const rangeHeader = options.headers?.Range;
    if (!rangeHeader) {
      return new Response(makeChunkedStream(rampPayload, 128 * 1024), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(rampPayload.length), 'accept-ranges': 'bytes' },
      });
    }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    const start = Number(a), end = Number(b);
    dispatchedStarts.push(start);
    const slice = rampPayload.subarray(start, end + 1);
    if (start === 512 * 1024) {
      return new Response(new ReadableStream({
        async start(controller) {
          await probeBodyGate;
          controller.enqueue(slice);
          controller.close();
        },
      }), {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${rampPayload.length}` },
      });
    }
    return new Response(slice, {
      status: 206,
      headers: { 'content-type': 'video/mp4', 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${rampPayload.length}` },
    });
  });
  t.after(() => hRamp.close());
  await hRamp.admit(1);
  const res = await hRamp.download(1);
  const reader = res.body.getReader();
  const firstRead = await reader.read();
  for (let i = 0; i < 15; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    dispatchedStarts,
    [512 * 1024, 1536 * 1024, 2560 * 1024, 3584 * 1024],
    'all 4 concurrent Range chunks must ramp immediately once probe 206 headers validate, before probe body delivers a single byte',
  );
  releaseProbeBody();
  const chunks = [Buffer.from(firstRead.value)];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(Buffer.from(next.value));
  }
  assert.equal(sha256(Buffer.concat(chunks)), sha256(rampPayload));
});

test('P2: safe idle hot-swap protects both open bridge.html lease and closed-tab background streams while hot-swapping when truly idle', async t => {
  function createChannelBus() {
    const channels = new Set();
    return class FakeBroadcastChannel {
      constructor(name) {
        this.name = name;
        this.listeners = new Set();
        channels.add(this);
      }
      addEventListener(type, fn) { if (type === 'message') this.listeners.add(fn); }
      removeEventListener(type, fn) { if (type === 'message') this.listeners.delete(fn); }
      postMessage(data) {
        for (const ch of [...channels]) {
          if (ch !== this && ch.name === this.name) {
            queueMicrotask(() => {
              for (const fn of [...ch.listeners]) fn({ data });
            });
          }
        }
      }
      close() { channels.delete(this); }
    };
  }

  function lifecycleHarness({ fetcher = async () => media(), bus, controlledClients = [], swState = 'installing' } = {}) {
    const events = new Map(), timers = new Map(), lifetime = [];
    let nextTimer = 0, now = 1_000_000;
    let skipWaitingCalls = 0, claimCalls = 0;
    let currentClients = controlledClients;
    const sw = { state: swState };
    const clientsMap = new Map([
      ['page', { id: 'page', url: origin + '/', postMessage() {} }],
    ]);
    const context = vm.createContext({
      self: {
        location: new URL(origin),
        serviceWorker: sw,
        skipWaiting: async () => { skipWaitingCalls++; },
        clients: {
          get: async key => clientsMap.get(key),
          matchAll: async () => currentClients,
          claim: async () => { claimCalls++; },
        },
        addEventListener: (key, handler) => events.set(key, handler),
      },
      ...(bus ? { BroadcastChannel: bus } : {}),
      fetch: fetcher, URL, Response, Blob, ReadableStream, AbortController, DOMException, TextDecoder,
      crypto: { randomUUID },
      Date: class extends Date { static now() { return now; } },
      performance: { now: () => now },
      setTimeout(callback, delay) { const handle = ++nextTimer; timers.set(handle, { callback, delay }); return handle; },
      clearTimeout: handle => timers.delete(handle),
    });
    vm.runInContext(source, context);
    const dispatchLifecycle = async (type) => {
      const promises = [];
      events.get(type)?.({ waitUntil: p => promises.push(p) });
      await Promise.all(promises);
    };
    const send = (message, client = 'page') => new Promise(resolve => {
      events.get('message')({ data: { protocol: 1, ...message }, source: { id: client }, ports: [{ postMessage: resolve }], waitUntil: p => lifetime.push(p) });
    });
    const tickAll = delay => { for (const [k, tm] of [...timers]) if (tm.delay === delay) { timers.delete(k); tm.callback(); } };
    return {
      sw, dispatchLifecycle, send, tickAll,
      setClients(next) { currentClients = next; },
      get skipWaitingCalls() { return skipWaitingCalls; },
      get claimCalls() { return claimCalls; },
      async close() { await Promise.all(lifetime); },
    };
  }

  const noBridgeClients = [{ url: origin + '/' }];
  const bridgeClient = [{ url: origin + '/downloads/bridge.html' }];

  // Case (a1): No bridge.html and no awake peer (sleeping old SW / first install) -> skipWaiting + clients.claim after 80ms probe.
  const idleNoPeer = lifecycleHarness({ bus: createChannelBus(), controlledClients: noBridgeClients });
  t.after(() => idleNoPeer.close());
  const installIdleNoPeer = idleNoPeer.dispatchLifecycle('install');
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  idleNoPeer.tickAll(80);
  await installIdleNoPeer;
  assert.equal(idleNoPeer.skipWaitingCalls, 1, 'no bridge.html + sleeping peer must skipWaiting');
  idleNoPeer.sw.state = 'activating';
  await idleNoPeer.dispatchLifecycle('activate');
  assert.equal(idleNoPeer.claimCalls, 1, 'activate without bridge.html must call clients.claim');

  // Case (a2): No bridge.html and awake idle peer (tasks.size === 0) -> skipWaiting + clients.claim.
  const busIdleNoBridge = createChannelBus();
  const awakeIdlePeer = lifecycleHarness({ bus: busIdleNoBridge, controlledClients: noBridgeClients, swState: 'activated' });
  t.after(() => awakeIdlePeer.close());
  const installingIdleNoBridge = lifecycleHarness({ bus: busIdleNoBridge, controlledClients: noBridgeClients, swState: 'installing' });
  t.after(() => installingIdleNoBridge.close());
  const installIdlePeerPromise = installingIdleNoBridge.dispatchLifecycle('install');
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  installingIdleNoBridge.tickAll(80);
  await installIdlePeerPromise;
  assert.equal(installingIdleNoBridge.skipWaitingCalls, 1, 'no bridge.html + awake idle peer (activeTasks=0) must skipWaiting');
  installingIdleNoBridge.sw.state = 'activating';
  await installingIdleNoBridge.dispatchLifecycle('activate');
  assert.equal(installingIdleNoBridge.claimCalls, 1);

  // Case (a3): bridge.html mounts DURING the 80ms probe window -> final re-check aborts skipWaiting and activate skips clients.claim.
  const raceBridge = lifecycleHarness({ bus: createChannelBus(), controlledClients: noBridgeClients });
  t.after(() => raceBridge.close());
  const installRacePromise = raceBridge.dispatchLifecycle('install');
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  raceBridge.setClients(bridgeClient);
  raceBridge.tickAll(80);
  await installRacePromise;
  assert.equal(raceBridge.skipWaitingCalls, 0, 'bridge.html mounted during 80ms probe must abort skipWaiting');
  raceBridge.sw.state = 'activating';
  await raceBridge.dispatchLifecycle('activate');
  assert.equal(raceBridge.claimCalls, 0, 'activate with open bridge.html must NOT call clients.claim');

  // Case (b): Closed-tab background download (no bridge.html, but awake old SW has tasks.size === 1) -> waits until task drains & worker-idle!
  const busBgBusy = createChannelBus();
  const bgActiveWorker = lifecycleHarness({ bus: busBgBusy, controlledClients: noBridgeClients, swState: 'activated' });
  t.after(() => bgActiveWorker.close());
  await bgActiveWorker.send({ action: 'start', token, request: { id: id(1), filename: 'background.mp4', url: 'https://cdn.test/bg.mp4' } });
  const waitingOverBg = lifecycleHarness({ bus: busBgBusy, controlledClients: noBridgeClients, swState: 'installing' });
  t.after(() => waitingOverBg.close());
  const installBgPromise = waitingOverBg.dispatchLifecycle('install');
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  await installBgPromise;
  waitingOverBg.sw.state = 'installed';
  assert.equal(waitingOverBg.skipWaitingCalls, 0, 'must NOT skipWaiting while old SW is streaming a closed-tab background download');
  // Once background download settles, old SW broadcasts worker-idle -> waiting SW re-verifies no busy peer/bridge and calls skipWaiting!
  await bgActiveWorker.send({ action: 'cancel', id: id(1), token });
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  waitingOverBg.tickAll(80);
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(waitingOverBg.skipWaitingCalls, 1, 'waiting SW must skipWaiting once closed-tab background task finishes and no bridge.html is open');

  // Case (c1): Open /downloads/bridge.html controlled by old SW (tasks.size === 0, handshake or 4000ms grace period) -> NEVER skipWaiting even though waiting SW sees [] for includeUncontrolled=false!
  const busBridgeIdle = createChannelBus();
  const activeBridgeIdle = lifecycleHarness({ bus: busBridgeIdle, controlledClients: bridgeClient, swState: 'activated' });
  t.after(() => activeBridgeIdle.close());
  const waitingBridgeIdle = lifecycleHarness({ bus: busBridgeIdle, controlledClients: noBridgeClients, swState: 'installing' });
  t.after(() => waitingBridgeIdle.close());
  const installBridgeIdlePromise = waitingBridgeIdle.dispatchLifecycle('install');
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  waitingBridgeIdle.tickAll(80);
  await installBridgeIdlePromise;
  assert.equal(waitingBridgeIdle.skipWaitingCalls, 0, 'must NOT skipWaiting while active peer controls /downloads/bridge.html even when tasks.size === 0');

  // Case (c2): Open /downloads/bridge.html controlled by old SW with tasks.size === 1 -> NEVER skipWaiting on install, worker-idle, OR direct skip-waiting while bridge.html remains mounted!
  const busBridgeBusy = createChannelBus();
  const activeBridgeBusy = lifecycleHarness({ bus: busBridgeBusy, controlledClients: bridgeClient, swState: 'activated' });
  t.after(() => activeBridgeBusy.close());
  await activeBridgeBusy.send({ action: 'start', token, request: { id: id(2), filename: 'active-bridge.mp4', url: 'https://cdn.test/a.mp4' } });
  const waitingBridgeBusy = lifecycleHarness({ bus: busBridgeBusy, controlledClients: noBridgeClients, swState: 'installing' });
  t.after(() => waitingBridgeBusy.close());
  const installBridgeBusyPromise = waitingBridgeBusy.dispatchLifecycle('install');
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  waitingBridgeBusy.tickAll(80);
  await installBridgeBusyPromise;
  waitingBridgeBusy.sw.state = 'installed';
  assert.equal(waitingBridgeBusy.skipWaitingCalls, 0, 'must NOT skipWaiting when bridge.html is open and tasks.size === 1');
  // Even after task finishes, active peer still controls bridge.html in its 4000ms post-completion grace lease -> STILL must NOT skipWaiting!
  await activeBridgeBusy.send({ action: 'cancel', id: id(2), token });
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  waitingBridgeBusy.tickAll(80);
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(waitingBridgeBusy.skipWaitingCalls, 0, 'must NOT skipWaiting on worker-idle while active peer still controls /downloads/bridge.html in 4000ms grace period');
  // Even an explicit skip-waiting message must refuse while active peer still controls bridge.html!
  const blockedSkipReply = await waitingBridgeBusy.send({ action: 'skip-waiting' });
  assert.equal(blockedSkipReply.skipped, false, 'direct skip-waiting must NOT evict an active peer holding bridge.html');
  assert.equal(waitingBridgeBusy.skipWaitingCalls, 0);
});

test('Issue #48 [P0-1]: worker uses includeUncontrolled=false for controlled-client check and honors authorized skip-waiting only when idle', async t => {
  const events = new Map(), timers = new Map(), lifetime = [];
  let nextTimer = 0, skipWaitingCalls = 0;
  const matchAllOptions = [];
  const sw = { state: 'installed' };
  const clientsMap = new Map([
    ['page', { id: 'page', url: origin + '/', postMessage() {} }],
    ['evil', { id: 'evil', url: 'https://evil.example/', postMessage() {} }],
  ]);
  const context = vm.createContext({
    self: {
      location: new URL(origin),
      serviceWorker: sw,
      skipWaiting: async () => { skipWaitingCalls++; },
      clients: {
        get: async key => clientsMap.get(key),
        matchAll: async opts => {
          matchAllOptions.push(opts);
          // Real browser returns [] for an installing/waiting worker when includeUncontrolled is false
          // even if an uncontrolled orphan /downloads/bridge.html exists.
          return opts?.includeUncontrolled ? [{ url: origin + '/downloads/bridge.html' }] : [];
        },
        claim: async () => {},
      },
      addEventListener: (key, handler) => events.set(key, handler),
    },
    fetch: async () => media(), URL, Response, Blob, ReadableStream, AbortController, DOMException, TextDecoder,
    crypto: { randomUUID },
    setTimeout(callback, delay) { const handle = ++nextTimer; timers.set(handle, { callback, delay }); return handle; },
    clearTimeout: handle => timers.delete(handle),
  });
  vm.runInContext(source, context);
  t.after(() => Promise.all(lifetime));

  // 1. Install with uncontrolled orphan bridge.html must pass includeUncontrolled: false and call skipWaiting!
  const installPromises = [];
  events.get('install')({ waitUntil: p => installPromises.push(p) });
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  for (const [k, tm] of [...timers]) { if (tm.delay === 80) { timers.delete(k); tm.callback(); } }
  await Promise.all(installPromises);
  assert.ok(matchAllOptions.length >= 1);
  assert.equal(matchAllOptions.every(opts => opts?.includeUncontrolled === false), true);
  assert.equal(skipWaitingCalls, 1, 'uncontrolled orphan bridge.html must NOT block install skipWaiting');

  // 2. Unauthorized origin or wrong protocol skip-waiting must be rejected without calling skipWaiting.
  const evilReply = await new Promise(resolve => {
    events.get('message')({
      data: { protocol: 1, action: 'skip-waiting' },
      source: { id: 'evil' },
      ports: [{ postMessage: resolve }],
      waitUntil: p => lifetime.push(p),
    });
  });
  assert.match(evilReply.error, /下载通信校验失败/);
  assert.equal(skipWaitingCalls, 1);

  // 3. Fire-and-forget same-origin skip-waiting (no MessageChannel port, as sent by session.ts) triggers skipWaiting when idle!
  events.get('message')({
    data: { protocol: 1, action: 'skip-waiting' },
    source: { id: 'page' },
    ports: [],
    waitUntil: p => lifetime.push(p),
  });
  await Promise.all(lifetime);
  assert.equal(skipWaitingCalls, 2, 'fire-and-forget authorized skip-waiting must invoke self.skipWaiting()');

  // 4. When tasks.size > 0, skip-waiting refuses to skip and reports skipped: false.
  await new Promise(resolve => {
    events.get('message')({
      data: { protocol: 1, action: 'start', token, request: { id: id(9), filename: 'busy.mp4', url: 'https://cdn.test/busy.mp4' } },
      source: { id: 'page' },
      ports: [{ postMessage: resolve }],
      waitUntil: p => lifetime.push(p),
    });
  });
  const busySkipReply = await new Promise(resolve => {
    events.get('message')({
      data: { protocol: 1, action: 'skip-waiting' },
      source: { id: 'page' },
      ports: [{ postMessage: resolve }],
      waitUntil: p => lifetime.push(p),
    });
  });
  assert.equal(busySkipReply.skipped, false);
  assert.equal(skipWaitingCalls, 2, 'must NOT skipWaiting while active tasks exist');
  await new Promise(resolve => {
    events.get('message')({
      data: { protocol: 1, action: 'cancel', id: id(9), token },
      source: { id: 'page' },
      ports: [{ postMessage: resolve }],
      waitUntil: p => lifetime.push(p),
    });
  });
});

test('P1-5: sourceUrl() hardens against private/reserved IPs, deformed IPv4, non-global IPv6, internal suffixes, and non-standard ports while preserving public sites, same-origin relay, and localhost test exemption', async t => {
  // 1. Production origin (https://snap.dokitool.com)
  const prod = harness(async () => media(), undefined, 'https://snap.dokitool.com');
  t.after(() => prod.close());
  let seq = 100;
  const tryUrl = async (h, url) => {
    const taskId = `ssrf000000000000${++seq}`;
    const reply = await h.send({
      action: 'start',
      token,
      request: { id: taskId, filename: 'clip.mp4', url },
    });
    if (!reply.error) {
      await h.send({ action: 'cancel', id: taskId, token });
    }
    return reply;
  };

  const prodAllowed = [
    'https://vimeo-cdn.example.com/clip.mp4',
    'http://public-tier2.example.org/video.mp4',
    'https://cdn.example.com:443/video.mp4',
    'http://cdn.example.com:80/video.mp4',
    'http://cdn.example.com:443/video.mp4',
    'https://cdn.example.com:80/video.mp4',
    '/api/media/weibo?ticket=signed.ticket',
    'https://snap.dokitool.com/api/media/weibo?ticket=signed.ticket',
    'https://1.1.1.1/video.mp4',
    'https://93.184.216.34/video.mp4',
    'https://100.63.255.255/video.mp4',
    'https://100.128.0.1/video.mp4',
    'https://172.15.255.255/video.mp4',
    'https://172.32.0.1/video.mp4',
    'https://198.17.255.255/video.mp4',
    'https://198.20.0.1/video.mp4',
    'https://223.255.255.254/video.mp4',
    'https://[2606:4700:4700::1111]/video.mp4',
    'https://[2001:4860:4860::8888]/video.mp4',
    'https://[2001:200::1]/video.mp4',
    'https://[3fff:1000::1]/video.mp4',
  ];
  for (const url of prodAllowed) {
    const reply = await tryUrl(prod, url);
    assert.equal(reply.error, undefined, `expected production SW to allow ${url}, got: ${reply.error}`);
  }

  const prodBlocked = [
    // Same-origin /downloads/* must stay blocked
    'https://snap.dokitool.com/downloads/worker.js',
    '/downloads/bridge.html',
    // Non-standard ports
    'https://cdn.example.com:8443/video.mp4',
    'http://cdn.example.com:8080/video.mp4',
    'https://snap.dokitool.com:9080/api/media/weibo?ticket=a',
    'http://1.1.1.1:6379/video.mp4',
    // IPv4 private / reserved / loopback / link-local / CGNAT / documentation / multicast
    'http://0.0.0.0/a.mp4',
    'http://0.1.2.3/a.mp4',
    'http://10.0.0.1/a.mp4',
    'http://10.255.255.254/a.mp4',
    'http://100.64.0.1/a.mp4',
    'http://100.127.255.254/a.mp4',
    'http://127.0.0.1/a.mp4',
    'http://127.255.255.254/a.mp4',
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1/a.mp4',
    'http://172.31.255.254/a.mp4',
    'http://192.0.0.1/a.mp4',
    'http://192.0.2.1/a.mp4',
    'http://192.168.0.1/a.mp4',
    'http://198.18.0.1/a.mp4',
    'http://198.19.255.254/a.mp4',
    'http://198.51.100.1/a.mp4',
    'http://203.0.113.1/a.mp4',
    'http://224.0.0.1/a.mp4',
    'http://240.0.0.1/a.mp4',
    'http://255.255.255.255/a.mp4',
    // Deformed IPv4 literals (decimal, hex, octal, shorthand, trailing dots)
    'http://2130706433/a.mp4',
    'http://0x7f000001/a.mp4',
    'http://0177.0.0.1/a.mp4',
    'http://127.1/a.mp4',
    'http://127.0.0.1./a.mp4',
    'http://127.0.0.1../a.mp4',
    'http://0x08080808/a.mp4',
    'http://134744072/a.mp4',
    'http://8.8/a.mp4',
    'http://0x7f.0.0.1../a.mp4',
    // IPv6 non-global-unicast & special-purpose ranges
    'http://[::]/a.mp4',
    'http://[::1]/a.mp4',
    'http://[fc00::1]/a.mp4',
    'http://[fd12:3456:789a::1]/a.mp4',
    'http://[fe80::1]/a.mp4',
    'http://[ff02::1]/a.mp4',
    'http://[::ffff:127.0.0.1]/a.mp4',
    'http://[::ffff:10.0.0.1]/a.mp4',
    'http://[::ffff:169.254.169.254]/a.mp4',
    'http://[::ffff:8.8.8.8]/a.mp4',
    'http://[64:ff9b::1]/a.mp4',
    'http://[2001::1]/a.mp4',
    'http://[2001:1ff::1]/a.mp4',
    'http://[2001:db8::1]/a.mp4',
    'http://[2002:7f00:1::1]/a.mp4',
    'http://[3fff::1]/a.mp4',
    'http://[3fff:fff::1]/a.mp4',
    // Reserved internal hostnames, suffixes, and single-label hostnames (case-insensitive & trailing dot)
    'http://localhost/a.mp4',
    'http://LOCALHOST./a.mp4',
    'http://api.localhost/a.mp4',
    'http://service.local/a.mp4',
    'http://nas.localdomain/a.mp4',
    'http://LOCALDOMAIN./a.mp4',
    'http://metadata.google.internal/a.mp4',
    'http://nas.LAN./a.mp4',
    'http://sso.corp/a.mp4',
    'http://router.home.arpa./a.mp4',
    'http://router/a.mp4',
    'http://wpad./a.mp4',
    'http://intranet./a.mp4',
    // Credentials / protocol / m3u8 remain blocked
    'https://user:pass@cdn.example.com/a.mp4',
    'ftp://cdn.example.com/a.mp4',
    'https://cdn.example.com/playlist.m3u8',
  ];
  for (const url of prodBlocked) {
    const reply = await tryUrl(prod, url);
    assert.match(reply.error || '', /资源地址不支持完整文件下载/, `expected production SW to reject ${url}`);
  }

  // 2. Local headless test exemption (127.0.0.1 and localhost origins ONLY)
  for (const localOrigin of ['http://127.0.0.1:41000', 'http://localhost:41000']) {
    const local = harness(async () => media(), undefined, localOrigin);
    t.after(() => local.close());
    for (const allowed of [
      'http://127.0.0.1:42000/fixture/plain-cors',
      'http://localhost:42000/fixture/plain-cors',
      `${localOrigin}/fixture/plain-basic`,
      'https://cdn.example.com/video.mp4',
    ]) {
      const reply = await tryUrl(local, allowed);
      assert.equal(reply.error, undefined, `expected local origin ${localOrigin} to allow ${allowed}, got: ${reply.error}`);
    }
    for (const blocked of [
      `${localOrigin}/downloads/worker.js`,
      'http://10.0.0.1/secret.mp4',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:42000/a.mp4',
      'http://sub.localhost:42000/a.mp4',
      'http://2130706433:42000/a.mp4',
      'http://router/a.mp4',
      'http://nas.localdomain/a.mp4',
      'https://cdn.example.com:8443/a.mp4',
    ]) {
      const reply = await tryUrl(local, blocked);
      assert.match(reply.error || '', /资源地址不支持完整文件下载/, `expected local origin ${localOrigin} to still reject ${blocked}`);
    }
  }
});

test('PR #39 F1+Low-11: prepare() and fetchChunk() allow valid public CDN 302 redirects and block malicious redirect landings with immediate body.cancel()', async t => {
  const withFinalUrl = (resp, finalUrl) => {
    Object.defineProperty(resp, 'url', { value: finalUrl, configurable: true });
    return resp;
  };
  const makeTrackedResponse = (body, init, finalUrl, onCancel) => {
    const stream = body instanceof ReadableStream ? body : new ReadableStream({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      },
      cancel() { onCancel?.(); },
    });
    return withFinalUrl(new Response(stream, init), finalUrl);
  };

  // 1. Valid public CDN 302 redirects (domain -> domain AND domain -> public IP) succeed in prepare() & fetchChunk().
  for (const finalCdnUrl of [
    'https://cdn2.example.com/resolved.mp4',
    'https://1.1.1.1/resolved.mp4',
  ]) {
    const payload = makeRangePayload(3 * 1024 * 1024);
    const expectedDigest = sha256(payload);
    let rangeReqs = 0;
    const h = harness(async (_url, options) => {
      const rangeHeader = options.headers?.Range;
      if (!rangeHeader) {
        return withFinalUrl(new Response(makeChunkedStream(payload, 512 * 1024), {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length), 'accept-ranges': 'bytes', etag: '"cdn-ok"' },
        }), finalCdnUrl);
      }
      rangeReqs++;
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      const start = Number(a), end = Number(b);
      const slice = payload.subarray(start, end + 1);
      return withFinalUrl(new Response(slice, {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${payload.length}`,
          etag: '"cdn-ok"',
        },
      }), finalCdnUrl);
    }, undefined, 'https://snap.dokitool.com');
    t.after(() => h.close());

    const startReply = await h.send({
      action: 'start',
      admission: true,
      token,
      request: { id: id(1), filename: 'cdn-redirect.mp4', url: 'https://cdn1.example.com/a.mp4' },
    });
    assert.equal(startReply.error, undefined);
    const downloadResp = await h.download(1);
    assert.equal(downloadResp.status, 200);
    const received = new Uint8Array(await downloadResp.arrayBuffer());
    assert.equal(received.length, payload.length);
    assert.equal(sha256(received), expectedDigest);
    assert.ok(rangeReqs >= 1, `expected Range chunk requests against public redirect ${finalCdnUrl}`);
    assert.equal((await h.query(1)).status, 'completed');
  }

  // 2. Malicious 302 redirect landings in prepare() MUST be rejected immediately and cancel response.body.
  const maliciousTargets = [
    'http://127.0.0.1/secret.mp4',
    'http://192.168.1.1/secret.mp4',
    'http://router/secret.mp4',
    'http://nas.localdomain/secret.mp4',
    'https://cdn2.example.com:8443/secret.mp4',
  ];
  for (const evilUrl of maliciousTargets) {
    let cancelled = 0;
    let fetchCalls = 0;
    const h = harness(async () => {
      fetchCalls++;
      return makeTrackedResponse(bytes[0], {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '4' },
      }, evilUrl, () => { cancelled++; });
    }, undefined, 'https://snap.dokitool.com');
    t.after(() => h.close());

    await h.send({
      action: 'start',
      admission: true,
      token,
      request: { id: id(2), filename: 'evil.mp4', url: 'https://cdn1.example.com/a.mp4' },
    });
    const resp = await h.download(2);
    assert.equal(resp.status, 502, `prepare() must reject malicious redirect to ${evilUrl}`);
    assert.equal(fetchCalls, 1, `prepare() must not retry rejected redirect to ${evilUrl}`);
    assert.equal(cancelled, 1, `prepare() must cancel response body for malicious redirect to ${evilUrl}`);
    const snap = await h.query(2);
    assert.equal(snap.status, 'failed');
    assert.match(snap.error, /资源地址不支持完整文件下载/);
  }

  // 3. Malicious 302 redirect landings in fetchChunk() (both during probe and post-switch) MUST cancel body immediately, never retry, and fail the task.
  for (const evilUrl of maliciousTargets) {
    for (const failOnPostSwitch of [false, true]) {
      const payload = makeRangePayload(3 * 1024 * 1024);
      let evilCancelled = 0;
      let evilAttempts = 0;
      const h = harness(async (_url, options) => {
        const rangeHeader = options.headers?.Range;
        if (!rangeHeader) {
          return withFinalUrl(new Response(makeChunkedStream(payload, 512 * 1024), {
            status: 200,
            headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length), 'accept-ranges': 'bytes', etag: '"ok"' },
          }), 'https://cdn2.example.com/a.mp4');
        }
        const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        const start = Number(a), end = Number(b);
        const slice = payload.subarray(start, end + 1);
        const isProbeChunk = start === 512 * 1024;
        const shouldRedirectEvil = failOnPostSwitch ? start === 1536 * 1024 : isProbeChunk;
        if (shouldRedirectEvil) {
          evilAttempts++;
          return makeTrackedResponse(slice, {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'content-length': String(slice.length),
              'content-range': `bytes ${start}-${end}/${payload.length}`,
              etag: '"ok"',
            },
          }, evilUrl, () => { evilCancelled++; });
        }
        return withFinalUrl(new Response(slice, {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
            etag: '"ok"',
          },
        }), 'https://cdn2.example.com/a.mp4');
      }, undefined, 'https://snap.dokitool.com');
      t.after(() => h.close());

      await h.send({
        action: 'start',
        admission: true,
        token,
        request: { id: id(3), filename: 'range-evil.mp4', url: 'https://cdn1.example.com/a.mp4' },
      });
      const resp = await h.download(3);
      await assert.rejects(() => resp.arrayBuffer(), /资源地址不支持完整文件下载|Error/, `stream must fail for ${evilUrl} (postSwitch=${failOnPostSwitch})`);
      const snap = await h.query(3);
      assert.equal(snap.status, 'failed', `task must terminate failed for ${evilUrl} (postSwitch=${failOnPostSwitch})`);
      assert.match(snap.error, /资源地址不支持完整文件下载/);
      assert.equal(evilAttempts, 1, `fetchChunk() must NOT retry malicious redirect to ${evilUrl} (postSwitch=${failOnPostSwitch})`);
      assert.equal(evilCancelled, 1, `fetchChunk() must cancel response body for malicious redirect to ${evilUrl} (postSwitch=${failOnPostSwitch})`);
    }
  }
});

test('smallRouteFailover: pre-header blackhole (5s) and pre-commit trickle (1.5s) fail over cleanly while preserving 0-waste healthy & weak-network last-route safety', async t => {
  const s0 = 'https://cdn-primary.test/small.mp4';
  const s1 = 'https://cdn-backup.test/small.mp4';

  // 1. Pre-header blackhole on S0 switches to S1 at 5_000ms (not 45_000ms) and delivers exact S1 bytes
  {
    const s1Payload = new Uint8Array(80 * 1024).fill(0x5a);
    let s0Aborted = false;
    const seen = [];
    const h = harness(async (url, init) => {
      seen.push(url);
      if (url === s0) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            s0Aborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }
      return new Response(s1Payload, {
        headers: { 'content-type': 'video/mp4', 'content-length': String(s1Payload.length) },
      });
    });
    t.after(() => h.close());
    await h.start(1, [s1], { url: s0, smallRouteFailover: true });
    const dlPromise = h.download(1);
    await new Promise(r => setImmediate(r));
    assert.ok([...h.timers.values()].some(tm => tm.delay === 5000), 'non-last small route must arm 5000ms header timer');
    h.advance(5000);
    h.tick(5000);
    const resp = await dlPromise;
    assert.equal(resp.status, 200);
    const buf = new Uint8Array(await resp.arrayBuffer());
    assert.equal(buf.length, s1Payload.length);
    assert.equal(buf[0], 0x5a);
    assert.equal(s0Aborted, true, 'blackholed S0 fetch must be aborted on switch');
    assert.deepEqual(seen, [s0, s1]);
    const snap = await h.query(1);
    assert.equal(snap.status, 'completed');
    assert.equal(snap.url, s1);
  }

  // 2. Slow trickle on S0 (< 64 KiB in 1.5s) aborts S0 pre-commit and completes via S1 with exact bytes
  {
    const s1Payload = new Uint8Array(96 * 1024).fill(0x3c);
    let s0Cancelled = false;
    let s0Pulls = 0;
    const seen = [];
    const h = harness(async (url) => {
      seen.push(url);
      if (url === s0) {
        return new Response(new ReadableStream({
          pull(controller) {
            s0Pulls++;
            if (s0Pulls === 1) {
              controller.enqueue(new Uint8Array(16 * 1024).fill(0x11));
            }
            // Subsequent pulls stall past the 1500ms trickle deadline
          },
          cancel() { s0Cancelled = true; },
        }, { highWaterMark: 0 }), {
          headers: { 'content-type': 'video/mp4', 'content-length': String(s1Payload.length) },
        });
      }
      return new Response(s1Payload, {
        headers: { 'content-type': 'video/mp4', 'content-length': String(s1Payload.length) },
      });
    });
    t.after(() => h.close());
    await h.start(2, [s1], { url: s0, smallRouteFailover: true });
    const dlPromise = h.download(2);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.ok([...h.timers.values()].some(tm => tm.delay === 1500), 'non-last small route must arm 1500ms trickle timer');
    h.advance(1500);
    h.tick(1500);
    const resp = await dlPromise;
    assert.equal(resp.status, 200);
    const buf = new Uint8Array(await resp.arrayBuffer());
    assert.equal(buf.length, s1Payload.length);
    assert.equal(buf[0], 0x3c, 'delivered bytes must come strictly from S1 with zero S0 prefix contamination');
    assert.equal(s0Cancelled, true);
    assert.deepEqual(seen, [s0, s1]);
    assert.equal((await h.query(2)).url, s1);
  }

  // 3. Healthy S0 (multi-chunk >= 64 KiB and tiny < 64 KiB EOF) forwards buffered chunks verbatim with 0 backup hits
  for (const [taskNum, parts] of [
    [3, [new Uint8Array(24 * 1024).fill(1), new Uint8Array(40 * 1024).fill(2), new Uint8Array(16 * 1024).fill(3)]],
    [4, [new Uint8Array(12 * 1024).fill(7)]],
  ]) {
    const totalLen = parts.reduce((a, b) => a + b.length, 0);
    const seen = [];
    const h = harness(async (url) => {
      seen.push(url);
      let idx = 0;
      return new Response(new ReadableStream({
        pull(controller) { idx < parts.length ? controller.enqueue(parts[idx++]) : controller.close(); },
      }, { highWaterMark: 0 }), {
        headers: { 'content-type': 'video/mp4', 'content-length': String(totalLen) },
      });
    });
    t.after(() => h.close());
    await h.start(taskNum, [s1], { url: s0, smallRouteFailover: true });
    const resp = await h.download(taskNum);
    const buf = new Uint8Array(await resp.arrayBuffer());
    assert.equal(buf.length, totalLen);
    assert.equal(buf[0], parts[0][0]);
    assert.equal(buf[buf.length - 1], parts[parts.length - 1][0]);
    assert.deepEqual(seen, [s0], 'healthy S0 must never touch backup S1');
    assert.equal((await h.query(taskNum)).status, 'completed');
  }

  // 4. Counterfactual weak-network safety: single-route & last-route NEVER get 5s/1.5s aborts (keep full 45s)
  {
    let s1Pulls = 0;
    let releaseS1Tail;
    const h = harness(async (url) => {
      if (url === s0) return new Response('Forbidden', { status: 403 });
      return new Response(new ReadableStream({
        async pull(controller) {
          s1Pulls++;
          if (s1Pulls === 1) {
            controller.enqueue(new Uint8Array(8 * 1024).fill(0x22));
            return;
          }
          if (s1Pulls === 2) {
            await new Promise(r => { releaseS1Tail = r; });
            controller.enqueue(new Uint8Array(8 * 1024).fill(0x44));
            return;
          }
          controller.close();
        },
      }, { highWaterMark: 0 }), {
        headers: { 'content-type': 'video/mp4', 'content-length': String(16 * 1024) },
      });
    });
    t.after(() => h.close());
    await h.start(5, [s1], { url: s0, smallRouteFailover: true });
    const resp = await h.download(5);
    assert.equal(resp.status, 200, 'last route S1 must commit on first chunk without pre-commit trickle guard');
    const reader = resp.body.getReader();
    const c1 = await reader.read();
    assert.equal(c1.value.length, 8 * 1024);
    const c2Promise = reader.read();
    await new Promise(r => setImmediate(r));
    assert.ok([...h.timers.values()].some(tm => tm.delay === 45000), 'last route S1 must retain full 45000ms idle timer');
    assert.ok(![...h.timers.values()].some(tm => tm.delay === 1500 || tm.delay === 5000), 'last route S1 must NEVER arm short failover timers');
    h.advance(10000);
    releaseS1Tail();
    const c2 = await c2Promise;
    assert.equal(c2.value.length, 8 * 1024);
    assert.equal((await reader.read()).done, true);
    assert.equal((await h.query(5)).status, 'completed');
  }
});

test('cancel and query arriving while START awaits IndexedDB serialize cleanly with zero media fetch', async t => {
  let releaseGet;
  const baseDb = fakeIndexedDB();
  const delayedDb = {
    open(name, version) {
      const req = baseDb.open(name, version);
      const origOnSuccess = req;
      const wrapped = {};
      Object.defineProperty(wrapped, 'onupgradeneeded', { set(fn) { req.onupgradeneeded = fn; } });
      Object.defineProperty(wrapped, 'onerror', { set(fn) { req.onerror = fn; } });
      Object.defineProperty(wrapped, 'onblocked', { set(fn) { req.onblocked = fn; } });
      Object.defineProperty(wrapped, 'onsuccess', {
        set(fn) {
          req.onsuccess = () => {
            const db = req.result;
            const origTx = db.transaction.bind(db);
            db.transaction = (storeName, mode) => {
              const tx = origTx(storeName, mode);
              const origOs = tx.objectStore.bind(tx);
              tx.objectStore = (sName) => {
                const os = origOs(sName);
                const origGet = os.get.bind(os);
                os.get = (key) => {
                  const getReq = origGet(key);
                  if (mode === 'readonly' && !releaseGet) {
                    const proxyReq = { result: undefined, onsuccess: null };
                    releaseGet = () => { proxyReq.result = getReq.result; proxyReq.onsuccess?.(); };
                    return proxyReq;
                  }
                  return getReq;
                };
                return os;
              };
              return tx;
            };
            wrapped.result = db;
            fn();
          };
        },
      });
      void origOnSuccess;
      return wrapped;
    },
  };

  let fetches = 0;
  const h = harness(async () => { fetches++; return media(); }, delayedDb);
  t.after(() => h.close());

  const startPromise = h.admit(1);
  await new Promise(r => setImmediate(r));
  assert.ok(releaseGet, 'start should be suspended awaiting store.get');

  // Cancel arrives while start is still awaiting IndexedDB!
  const cancelPromise = h.cancel(1);
  const queryPromise = h.query(1);
  await new Promise(r => setImmediate(r));

  releaseGet();
  const [startReply, cancelReply, queryReply] = await Promise.all([startPromise, cancelPromise, queryPromise]);
  assert.equal(startReply.error, undefined);
  assert.equal(cancelReply.error, undefined, 'cancel must not fail with task-not-found during START IDB read');
  assert.equal(cancelReply.snapshot?.status, 'cancelled');
  assert.equal(queryReply?.status, 'cancelled');
  assert.equal(fetches, 0, 'cancelled task must never fetch media');
});
