import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as native from '../src/downloads/native.ts';
import * as blob from '../src/downloads/blob.ts';
import * as segments from '../src/utils/segmentDownload.ts';

let clicks, saved, revoked, frames;
const original = { fetch: globalThis.fetch, document: globalThis.document, location: globalThis.location, createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
const request = (changes = {}) => ({ id: 'test-task', url: 'https://cdn.test/video', routes: [], filename: '作品_P1.mp4', ...changes });
const media = (bytes = [1, 2, 3, 4], headers = {}) => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length), ...headers } });
const signal = () => new AbortController().signal;

before(() => {
  globalThis.document = { body: { appendChild(element) { if (element.tag === 'iframe') frames.push(element); } }, createElement: tag => ({ tag, setAttribute(name, value) { this[name] = value; }, click() { clicks.push({ url: this.href, filename: this.download, target: this.target }); }, remove() { this.removed = true; } }) };
  globalThis.location = { href: 'https://snap.dokitool.com/' };
  URL.createObjectURL = value => { saved.push(value); return `blob:test-${saved.length}`; };
  URL.revokeObjectURL = value => revoked.push(value);
});
beforeEach(() => { clicks = []; saved = []; revoked = []; frames = []; globalThis.fetch = async () => media(); });
after(() => {
  Object.assign(globalThis, { fetch: original.fetch, document: original.document, location: original.location });
  URL.createObjectURL = original.createObjectURL; URL.revokeObjectURL = original.revokeObjectURL;
});

test('native probe uses the real GET attachment headers, cancels body and accepts UTF-8 filenames', async () => {
  let options, cancelled = false, calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; options = init;
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: {
      'content-type': 'video/mp4', 'content-disposition': "attachment; filename=video.mp4; filename*=UTF-8''%E4%BD%9C%E5%93%81.mp4",
    } });
  };
  assert.deepEqual(await native.probeNative(request(), signal()), { url: request().url, filename: '作品.mp4' });
  assert.equal(options.method, 'GET'); assert.equal(options.credentials, 'omit');
  assert.equal(calls, 1); assert.equal(cancelled, true); assert.equal(options.signal.aborted, true);
  assert.equal(clicks.length, 0);
});

test('unexposed attachment, inline playback and mismatched filename/type are not native eligible', async () => {
  for (const headers of [
    {},
    { 'content-disposition': 'inline; filename=video.mp4' },
    { 'content-disposition': 'attachment' },
    { 'content-disposition': 'attachment; filename=video.webm' },
    { 'content-disposition': 'attachment; filename=video.mp4', 'content-type': 'application/octet-stream' },
    { 'content-disposition': 'attachment; filename=video.mp4', 'content-type': 'text/html' },
  ]) {
    globalThis.fetch = async () => media([1, 2], headers);
    assert.equal(await native.probeNative(request(), signal()), null, JSON.stringify(headers));
  }
});

test('unsafe and malformed attachment names are rejected instead of silently renamed', async () => {
  for (const disposition of [
    'attachment; filename="../video.mp4"',
    'attachment; filename="CON.mp4"',
    'attachment; filename=".video.mp4"',
    'attachment; filename="video.mp4 "',
    'attachment; filename="safe.mp4"extra.exe',
    'attachment; filename="safe.mp4"; filename="different.mp4"',
    "attachment; filename*=UTF-8''%GG.mp4",
    "attachment; filename*=UTF-8''%E2%80%AEgpj.mp4",
  ]) {
    globalThis.fetch = async () => media([1], { 'content-disposition': disposition });
    assert.equal(await native.probeNative(request(), signal()), null, disposition);
  }
});

test('CORS probe failure is unknown eligibility, while user cancellation remains cancellation', async () => {
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  assert.equal(await native.probeNative(request(), signal()), null);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(native.probeNative(request(), controller.signal), { name: 'AbortError' });
});

test('automatic native handoff isolates the source; manual sources use a new tab', () => {
  native.handoffNative('https://cdn.test/file.mp4', 'upstream.mp4');
  assert.equal(clicks.length, 0); assert.equal(frames.length, 1);
  assert.equal(frames[0].src, 'https://cdn.test/file.mp4'); assert.equal(frames[0].hidden, true);
  assert.equal(frames[0].sandbox, 'allow-downloads');
  assert.equal(frames[0].referrerPolicy, 'no-referrer'); assert.equal(frames[0].removed, undefined);
  native.openSource('https://cdn.test/file.mp4', 'upstream.mp4');
  assert.deepEqual(clicks[0], { url: 'https://cdn.test/file.mp4', filename: 'upstream.mp4', target: '_blank' });
  for (const url of ['javascript:alert(1)', '//other.test/file.mp4', 'https://cdn.test/list.m3u8', 'https://u:p@cdn.test/file.mp4']) {
    assert.throws(() => native.openSource(url, 'test.mp4'));
  }
});

test('same-origin native qualification and Blob retain access credentials; CDN requests omit them', async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, credentials: options.credentials }); return media(); };
  await native.probeNative(request({ url: '/api/media/weibo?ticket=signed' }), signal());
  await native.probeNative(request(), signal());
  await blob.downloadBlob(request({ url: '/api/media/weibo?ticket=signed' }), signal(), () => {});
  await blob.downloadBlob(request(), signal(), () => {});
  assert.deepEqual(calls.map(call => call.credentials), ['same-origin', 'omit', 'same-origin', 'omit']);
  assert.equal(calls[0].url, 'https://snap.dokitool.com/api/media/weibo?ticket=signed');
});

test('Blob receives the complete file before saving and uses the response media extension', async () => {
  const updates = [];
  globalThis.fetch = async () => media([5, 6, 7], { 'content-type': 'video/webm' });
  const result = await blob.downloadBlob(request(), signal(), value => updates.push(value));
  assert.equal(result.transport, 'browser_blob'); assert.equal(result.status, 'completed');
  assert.equal(result.filename, '作品_P1.webm'); assert.equal(result.total, 3);
  assert.deepEqual(new Uint8Array(await saved[0].arrayBuffer()), new Uint8Array([5, 6, 7]));
  assert.equal(clicks.length, 1); assert.equal(clicks[0].target, undefined);
  assert.equal(updates[0].status, 'queued'); assert.equal(updates.at(-1).loaded, 3);
  assert.equal(revoked.length, 0, 'Blob URL remains valid immediately after browser handoff');
});

test('Blob retains its type checks for unsupported media, unsafe generic files and mismatched media roles', async () => {
  for (const [filename, formatMime, type] of [
    ['image.png', undefined, 'image/svg+xml'],
    ['unsafe.exe', undefined, 'application/octet-stream'],
    ['original.mov', 'video/quicktime', 'image/jpeg'],
  ]) {
    globalThis.fetch = async () => media([1, 2], { 'content-type': type });
    await assert.rejects(blob.downloadBlob(request({ filename, formatMime }), signal(), () => {}), /媒体类型|音视频或图片/);
    assert.equal(clicks.length, 0);
  }
});

test('Blob accepts readable unknown-length media and resolves its size on completion', async () => {
  const updates = [];
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } });
  const result = await blob.downloadBlob(request(), signal(), value => updates.push(value));
  assert.equal(updates.find(update => update.status === 'downloading').total, 0);
  assert.equal(result.total, 3); assert.equal(result.loaded, 3); assert.equal(clicks.length, 1);
  assert.deepEqual(new Uint8Array(await saved[0].arrayBuffer()), new Uint8Array([1, 2, 3]));
});

test('Blob has no fixed 64 MiB cutoff while preserving exact saved length', async () => {
  const part = new Uint8Array(1024 * 1024), count = 65;
  let sent = 0;
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) { sent++ < count ? controller.enqueue(part) : controller.close(); },
  }), { headers: { 'content-type': 'video/mp4', 'content-length': String(part.length * count) } });
  const result = await blob.downloadBlob(request(), signal(), () => {});
  assert.equal(result.status, 'completed'); assert.equal(saved[0].size, part.length * count);
  assert.equal(result.loaded, part.length * count); assert.equal(clicks.length, 1);
});

test('Blob still rejects bytes exceeding a trustworthy Content-Length', async () => {
  globalThis.fetch = async () => media([1, 2, 3, 4], { 'content-length': '1' });
  await assert.rejects(blob.downloadBlob(request(), signal(), () => {}), /超过声明大小/);
  assert.equal(saved.length, 0); assert.equal(clicks.length, 0);
});

test('Blob treats encoded lengths as unknown rather than comparing decoded bytes to wire size', async () => {
  globalThis.fetch = async () => media([1, 2, 3, 4], { 'content-length': '2', 'content-encoding': 'gzip' });
  const result = await blob.downloadBlob(request(), signal(), () => {});
  assert.equal(result.loaded, 4); assert.equal(result.total, 4);
});

test('Blob allocation failure is reported once without retrying and re-allocating every route', async () => {
  const RealBlob = globalThis.Blob;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return media(); };
  globalThis.Blob = class { constructor() { throw new RangeError('Blob allocation failed'); } };
  try {
    await assert.rejects(blob.downloadBlob(request({ routes: ['https://cdn.test/backup'] }), signal(), () => {}), /Blob allocation failed/);
    assert.equal(calls, 1); assert.equal(clicks.length, 0);
  } finally { globalThis.Blob = RealBlob; }
  assert.equal((await blob.downloadBlob(request(), signal(), () => {})).status, 'completed', 'allocation failure releases the serial queue');
});

test('failed Blob routes restart cleanly and never append bytes from another file', async () => {
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(url);
    return url.endsWith('/video') ? media([1, 2], { 'content-length': '4' }) : media([9, 8, 7]);
  };
  const result = await blob.downloadBlob(request({ routes: ['https://cdn.test/backup'] }), signal(), () => {});
  assert.equal(result.url, 'https://cdn.test/backup'); assert.equal(calls.length, 2);
  assert.deepEqual(new Uint8Array(await saved[0].arrayBuffer()), new Uint8Array([9, 8, 7]));
  assert.equal(clicks.length, 1);
});

test('Blob rejects error pages and incomplete files without saving', async () => {
  for (const response of [media([1], { 'content-type': 'text/html' }), media([...new TextEncoder().encode('<html>denied</html>')]), media([1], { 'content-length': '2' }), media([], { 'content-length': '1' }), media([1], { 'content-range': 'bytes 0-0/2' })]) {
    globalThis.fetch = async () => response;
    await assert.rejects(blob.downloadBlob(request(), signal(), () => {}));
    assert.equal(clicks.length, 0);
  }
});

test('declared complete files use native qualification without an extra format-reading probe', async () => {
  let calls = 0, cancelled = false, options;
  globalThis.fetch = async (_url, init) => {
    calls++; options = init;
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array([0, 0, 0, 8, 102, 116, 121, 112])); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'video/mp4', 'content-disposition': 'attachment; filename=video.mp4' } });
  };
  assert.deepEqual(await native.probeNative(request(),signal()),{url:request().url,filename:'video.mp4'});
  assert.equal(calls, 1); assert.equal(cancelled, true);
  assert.equal(options.headers?.Range, undefined); assert.equal(options.credentials, 'omit');
});

test('partial, failed and disguised error responses cannot supply reusable native eligibility', async () => {
  for (const response of [
    new Response(new Uint8Array([1]), { status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-0/2', 'content-disposition': 'attachment; filename=video.mp4' } }),
    media([1], { 'content-range': 'bytes 0-0/2' }),
    media([...new TextEncoder().encode('<html>denied</html>')]),
    new Response('denied', { status: 403 }),
  ]) {
    globalThis.fetch = async () => response;
    assert.equal(await native.probeNative(request(),signal()),null);
  }
});

test('explicit extensionless HLS stays in its manifest pipeline', async () => {
  globalThis.fetch = async () => new Response('#EXTM3U\n#EXTINF:1,\nfirst.ts\n#EXTINF:1,\nsecond.ts\n#EXT-X-ENDLIST', { headers: { 'content-type': 'application/octet-stream' } });
  assert.deepEqual(await segments.resolveHlsSegments(request().url,signal()), [
    { url: 'https://cdn.test/first.ts' }, { url: 'https://cdn.test/second.ts' },
  ]);
  assert.equal(clicks.length,0);
});

test('cancelling a body read aborts the transfer and never triggers a save', async () => {
  let reading;
  const started = new Promise(resolve => { reading = resolve; });
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({ pull() { reading(); }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'video/mp4', 'content-length': '4' } });
  const controller = new AbortController(); const updates = [];
  const done = blob.downloadBlob(request(), controller.signal, update => updates.push(update));
  await started; controller.abort();
  await assert.rejects(done, { name: 'AbortError' });
  assert.equal(cancelled, true); assert.equal(updates.at(-1).status, 'cancelled'); assert.equal(clicks.length, 0);
});

test('Blob downloads serialize, a cancelled waiter does not fetch or block the next task', async () => {
  let finishFirst, calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1 ? new Response(new ReadableStream({ start(controller) { finishFirst = () => { controller.enqueue(new Uint8Array([1])); controller.close(); }; } }), { headers: { 'content-type': 'video/mp4', 'content-length': '1' } }) : media();
  };
  const first = blob.downloadBlob(request({ id: 'first' }), signal(), () => {});
  const middleController = new AbortController();
  const middle = blob.downloadBlob(request({ id: 'middle' }), middleController.signal, () => {});
  const last = blob.downloadBlob(request({ id: 'last' }), signal(), () => {});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  middleController.abort(); await assert.rejects(middle, { name: 'AbortError' });
  finishFirst(); await first; await last;
  assert.equal(calls, 2); assert.equal(clicks.length, 2);
});

test('header and reader stalls time out independently, with at most three distinct routes', async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms, ...args) => realSetTimeout(callback, ms === 30000 ? 5 : ms, ...args);
  try {
    for (const stall of ['headers', 'body']) {
      const calls = [];
      globalThis.fetch = async url => {
        calls.push(url);
        return stall === 'headers' ? new Promise(() => {}) : new Response(new ReadableStream(), { headers: { 'content-type': 'video/mp4', 'content-length': '4' } });
      };
      await assert.rejects(blob.downloadBlob(request({ routes: [request().url, 'https://cdn.test/b', 'https://cdn.test/c', 'https://cdn.test/d'] }), signal(), () => {}), /30 秒没有返回数据/);
      assert.deepEqual(calls, [request().url, 'https://cdn.test/b', 'https://cdn.test/c']);
    }
    assert.equal(clicks.length, 0);
  } finally { globalThis.setTimeout = realSetTimeout; }
});

test('#91 PR1 item 4 & 6b: Blob and segment object URLs revoke at 45s (not 4s), and attachmentFormat preserves emoji code points', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const emojiName = `${'a'.repeat(119)}😀🎉.mp4`;
  const result = await blob.downloadBlob(request({ id: 'revoke-45s', filename: emojiName }), signal(), () => {});
  assert.equal(result.filename.isWellFormed(), true, 'filename must not contain lone surrogates');
  assert.ok(result.filename.includes('😀'), '120th code point emoji must survive intact');
  assert.equal(revoked.length, 0);
  t.mock.timers.tick(4000);
  assert.equal(revoked.length, 0, 'must NOT revoke object URL at 4s');
  t.mock.timers.tick(40999);
  assert.equal(revoked.length, 0, 'must NOT revoke object URL before 45s');
  t.mock.timers.tick(1);
  assert.equal(revoked.length, 1, 'revokes object URL at 45s');

  revoked.length = 0;
  await segments.mergeAndDownload(['https://cdn.test/seg-1.ts'], { filename: 'merged.mp4' });
  t.mock.timers.tick(44999);
  assert.equal(revoked.length, 0, 'segment merge must NOT revoke before 45s');
  t.mock.timers.tick(1);
  assert.equal(revoked.length, 1, 'segment merge revokes at 45s');
});

test('R20-05: mobile Blob cumulative memory budget (180 MiB) prevents consecutive near-threshold OOM without prematurely revoking iOS Safari 45s save URLs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const listeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    dispatchEvent(type) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
    },
    configurable: true,
    writable: true,
  });

  // Flush any prior desktop test retained entries via simulated pagehide after first mobile bind.
  const oneMiB = new Uint8Array(1024 * 1024);
  const streamOfMiB = (mib, includeLength = true) => {
    let sent = 0;
    const headers = { 'content-type': 'video/mp4' };
    if (includeLength) headers['content-length'] = String(mib * oneMiB.length);
    return new Response(new ReadableStream({
      pull(controller) { sent++ < mib ? controller.enqueue(oneMiB) : controller.close(); },
    }), { headers });
  };

  try {
    // Flush any previous desktop test entries created under real timers before enabling mock timers.
    blob.revokeAllRetainedBlobs();
    revoked.length = 0;
    clicks.length = 0;
    assert.equal(blob.getRetainedBlobBytes(), 0, 'retained mobile budget starts clean at 0');

    // 1. Single file > 150 MiB is rejected pre-transfer on mobile.
    globalThis.fetch = async () => new Response(new ReadableStream({ pull(c) { c.close(); } }), {
      headers: { 'content-type': 'video/mp4', 'content-length': String(151 * 1024 * 1024) },
    });
    await assert.rejects(
      blob.downloadBlob(request({ id: 'mob-oversize' }), signal(), () => {}),
      (err) => err instanceof RangeError && /150 MB/.test(err.message),
    );
    assert.equal(clicks.length, 0);

    // 2. First 120 MiB download succeeds on mobile and retains its Blob URL for iOS Safari's 45s save window.
    globalThis.fetch = async () => streamOfMiB(120, true);
    const first = await blob.downloadBlob(request({ id: 'mob-120-a' }), signal(), () => {});
    assert.equal(first.status, 'completed');
    assert.equal(clicks.length, 1);
    assert.equal(blob.getRetainedBlobBytes(), 120 * 1024 * 1024);
    assert.equal(revoked.length, 0, 'first 120 MiB Blob URL MUST stay valid for iOS Safari save confirmation');

    // 3. Immediate second 120 MiB download (120 + 120 = 240 > 180 MiB budget) MUST be rejected pre-fetch
    //    WITHOUT prematurely revoking the first file's Blob URL!
    let secondBodyRead = false;
    let secondBodyCancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      pull() { secondBodyRead = true; },
      cancel() { secondBodyCancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'video/mp4', 'content-length': String(120 * 1024 * 1024) } });
    await assert.rejects(
      blob.downloadBlob(request({ id: 'mob-120-b' }), signal(), () => {}),
      (err) => err instanceof RangeError && /180 MB/.test(err.message),
    );
    assert.equal(secondBodyRead, false, 'cumulative budget check must reject before reading second body');
    assert.equal(secondBodyCancelled, true, 'rejected second response body must be cancelled cleanly');
    assert.equal(revoked.length, 0, 'rejecting second file must NEVER prematurely revoke first Blob URL');

    // 4. Unknown-length stream (no Content-Length) exceeding remaining 60 MiB headroom aborts mid-stream.
    globalThis.fetch = async () => streamOfMiB(70, false);
    await assert.rejects(
      blob.downloadBlob(request({ id: 'mob-chunked-70' }), signal(), () => {}),
      (err) => err instanceof RangeError && /180 MB/.test(err.message),
    );
    assert.equal(blob.getRetainedBlobBytes(), 120 * 1024 * 1024, 'aborted stream must not leak into retained budget');

    // 5. Cancelled transfer retains zero bytes, and a smaller 40 MiB download (120 + 40 = 160 <= 180 MiB) succeeds!
    globalThis.fetch = async () => streamOfMiB(40, true);
    const small = await blob.downloadBlob(request({ id: 'mob-40-ok' }), signal(), () => {});
    assert.equal(small.status, 'completed');
    assert.equal(blob.getRetainedBlobBytes(), 160 * 1024 * 1024);

    // 6. Backgrounding tab (visibilitychange) does NOT revoke; full 45s timer expiry frees budget cleanly.
    fakeWindow.dispatchEvent('visibilitychange');
    assert.equal(revoked.length, 0, 'visibilitychange must NOT prematurely break iOS Safari save sheet');
    t.mock.timers.tick(45_000);
    assert.equal(revoked.length, 2, 'both retained Blob URLs revoke cleanly at 45s');
    assert.equal(blob.getRetainedBlobBytes(), 0);

    // 7. After 45s expiry, another 120 MiB download succeeds; pagehide immediately frees retained Blob URLs.
    globalThis.fetch = async () => streamOfMiB(120, true);
    const afterWait = await blob.downloadBlob(request({ id: 'mob-120-after' }), signal(), () => {});
    assert.equal(afterWait.status, 'completed');
    assert.equal(blob.getRetainedBlobBytes(), 120 * 1024 * 1024);
    fakeWindow.dispatchEvent('pagehide');
    assert.equal(blob.getRetainedBlobBytes(), 0, 'pagehide must immediately revoke retained Blob URLs');
    assert.equal(revoked.length, 3);

    // 8. If openSource handoff throws, objectUrl is revoked immediately (never leaked for 45s).
    const origCreateElement = globalThis.document.createElement;
    globalThis.document.createElement = () => ({
      setAttribute() {},
      click() { throw new Error('handoff blocked'); },
      remove() {},
    });
    try {
      globalThis.fetch = async () => media([1, 2, 3, 4]);
      await assert.rejects(blob.downloadBlob(request({ id: 'mob-handoff-err' }), signal(), () => {}), /handoff blocked/);
      assert.equal(revoked.length, 4, 'failed openSource handoff must revoke objectUrl immediately');
      assert.equal(blob.getRetainedBlobBytes(), 0);
    } finally {
      globalThis.document.createElement = origCreateElement;
    }
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
    if (prevWinDesc) Object.defineProperty(globalThis, 'window', prevWinDesc);
    else delete globalThis.window;
  }
});
