import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloadManager } from '../src/downloads/manager.ts';
import { StreamingPreStartError, StreamingUnavailableError } from '../src/downloads/types.ts';

const request = (id = 'one') => ({ id, url: 'https://media.test/video.mp4', routes: [], filename: '作品.mp4' });
const done = (input, transport = 'browser_streaming') => ({ ...input, transport, status: 'completed', loaded: 4, total: 4, speed: 0, elapsed: 1, averageSpeed: 4 });
function harness(overrides = {}) {
  const calls = [];
  const manager = createDownloadManager({
    probeNative: async () => { calls.push('probe'); return null; },
    handoffNative: () => calls.push('native'),
    downloadStreaming: async input => { calls.push('sw'); return done(input); },
    downloadBlob: async input => { calls.push('blob'); return done(input, 'browser_blob'); },
    ...overrides,
  });
  return { manager, calls };
}

test('streaming-first starts SW directly without firing a redundant pre-SW native GET probe', async () => {
  const { manager, calls } = harness({ probeNative: async () => { calls.push('probe'); return { url: request().url, filename: '附件.mp4' }; } });
  const result = await manager.run(request(), new AbortController().signal, () => {});
  assert.deepEqual(calls, ['sw']);
  assert.equal(result.transport, 'browser_streaming');
  assert.equal(result.status, 'completed');
});

test('a same-attempt complete-response probe hands off verified attachment directly without extra GET, and skips re-probe for inline media', async () => {
  for (const attachment of [null, { url: request().url, filename: '附件.mp4' }]) {
    const { manager, calls } = harness();
    const result = await manager.run({ ...request(), probe: { url: request().url, attachment } }, new AbortController().signal, () => {});
    assert.deepEqual(calls, attachment ? ['native'] : ['sw']);
    if (attachment) {
      assert.equal(result.transport, 'browser_native');
      assert.equal(result.status, 'handed-off');
      assert.equal(result.filename, '附件.mp4');
    }
  }
});

test('when SW is unavailable, a verified native attachment hands off before RAM-buffered Blob; matching null completeProbe skips redundant GET', async () => {
  const { manager: mAttach, calls: cAttach } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('unsupported'); },
    probeNative: async () => { cAttach.push('probe'); return { url: request().url, filename: '附件.mp4' }; },
  });
  const resAttach = await mAttach.run(request(), new AbortController().signal, () => {});
  assert.deepEqual(cAttach, ['probe', 'native']);
  assert.equal(resAttach.transport, 'browser_native');
  assert.equal(resAttach.status, 'handed-off');
  assert.equal(resAttach.filename, '附件.mp4');

  // Same-URL null completeProbe already proved non-attachment -> skip second probe before Blob
  const { manager: mCachedNull, calls: cCachedNull } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('unsupported'); },
  });
  const resCachedNull = await mCachedNull.run(
    { ...request(), probe: { url: request().url, attachment: null } },
    new AbortController().signal,
    () => {},
  );
  assert.deepEqual(cCachedNull, ['blob']);
  assert.equal(resCachedNull.transport, 'browser_blob');
});

test('metadata from a different URL never skips the real native fallback check when SW is unavailable', async () => {
  const { manager, calls } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('unsupported'); },
  });
  await manager.run({ ...request(), probe: { url: 'https://other.test/video.mp4', attachment: null } }, new AbortController().signal, () => {});
  assert.deepEqual(calls, ['probe', 'blob']);
});

test('the original click time reaches the transport and includes preparation in total elapsed time', async () => {
  const startedAt = Date.now() - 5000, updates = [];
  const { manager } = harness({ downloadStreaming: async input => {
    assert.equal(input.startedAt, startedAt); return done(input);
  } });
  await manager.run({ ...request(), startedAt }, new AbortController().signal, value => updates.push(value));
  assert.ok(updates[0].elapsed >= 5);
});

test('only explicit pre-start capability failure permits Blob', async () => {
  const { manager, calls } = harness({ downloadStreaming: async () => { throw new StreamingUnavailableError('unsupported'); } });
  assert.equal((await manager.run(request(), new AbortController().signal, () => {})).transport, 'browser_blob');
  assert.deepEqual(calls, ['probe', 'blob']);
});

test('CORS, source failures and lost START acknowledgements never start probeNative or Blob', async () => {
  for (const error of [new TypeError('Failed to fetch'), new Error('HTTP 403'), Object.assign(new Error('unknown START'), { name: 'StreamingStateUnknownError' })]) {
    const { manager, calls } = harness({
      downloadStreaming: async () => { throw error; },
      probeNative: async () => { calls.push('probe'); return { url: request().url, filename: '附件.mp4' }; },
    });
    let delegatedCalls = 0;
    await assert.rejects(
      manager.run(request(), new AbortController().signal, () => {}, {
        async onStreamingUnavailable() { delegatedCalls++; return true; },
      }),
      err => err === error,
    );
    assert.deepEqual(calls, []);
    assert.equal(delegatedCalls, 0);
  }
});

for (const message of ['下载连接页面无效（404）', '下载连接页面加载超时', '下载服务版本不兼容', '下载服务注册失败']) {
  test(`an operational SW failure cannot silently choose Blob: ${message}`, async () => {
    const failure = new Error(message), observed = [];
    const { manager, calls } = harness({ downloadStreaming: async () => { throw failure; } });
    await assert.rejects(manager.run(request(), new AbortController().signal, snapshot => observed.push(snapshot)), error => error === failure);
    assert.deepEqual(calls, []);
    assert.equal(observed.at(-1).status, 'failed');
    assert.equal(observed.at(-1).error, message);
    assert.equal(observed.some(snapshot => snapshot.transport === 'browser_blob'), false);
  });
}

test('two preparations run, cancelling a queued task never probes or transfers it', async () => {
  const started = [], release = [];
  const { manager } = harness({
    downloadStreaming: input => {
      started.push(input.id);
      return new Promise(resolve => release.push(() => resolve(done(input))));
    },
  });
  const first = manager.run(request('first'), new AbortController().signal, () => {});
  const second = manager.run(request('second'), new AbortController().signal, () => {});
  const controller = new AbortController();
  const third = manager.run(request('third'), controller.signal, () => {});
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(started, ['first', 'second']);
  controller.abort();
  await assert.rejects(third, { name: 'AbortError' });
  release.forEach(fn => fn());
  await Promise.all([first, second]);
  assert.deepEqual(started, ['first', 'second']);
});

test('cancellation during SW-unavailable native fallback probing cannot start a transfer afterwards', async () => {
  let finish, entered;
  const probing = new Promise(resolve => { entered = resolve; });
  const controller = new AbortController();
  const { manager, calls } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('unsupported'); },
    probeNative: () => { entered(); return new Promise(resolve => { finish = resolve; }); },
  });
  const running = manager.run(request(), controller.signal, () => {});
  await probing;
  controller.abort(); finish(null);
  await assert.rejects(running, { name: 'AbortError' });
  assert.deepEqual(calls, []);
});

test('unconfirmed cancellation retains unknown state rather than claiming cancelled', async () => {
  const controller = new AbortController(), states = [];
  const error = Object.assign(new Error('cancel reply lost'), { name: 'StreamingStateUnknownError' });
  const { manager, calls } = harness({ downloadStreaming: async (input, _signal, observe) => {
    observe({ ...done(input), status: 'interrupted' }); controller.abort(); throw error;
  } });
  await assert.rejects(manager.run(request(), controller.signal, state => states.push(state.status)), err => err === error);
  assert.equal(states.at(-1), 'interrupted');
  assert.ok(!calls.includes('blob'));
});

test('a confirmed transport cancellation retains its diagnostic after AbortError', async () => {
  const states = [], reason = 'worker confirmed cancellation';
  const { manager } = harness({ downloadStreaming: async (input, _signal, observe) => {
    observe({ ...done(input), status: 'cancelled', error: reason });
    throw new DOMException('Aborted', 'AbortError');
  } });
  await assert.rejects(manager.run(request(), new AbortController().signal, state => states.push(state)), { name: 'AbortError' });
  assert.equal(states.at(-1).status, 'cancelled');
  assert.equal(states.at(-1).error, reason);
});

test('cancellation never borrows a failure or an uncertain snapshot diagnostic', async () => {
  for (const previous of [{ status: 'failed' }, { status: 'downloading' }, { status: 'cancelled', observation: 'unknown' }]) {
    const states = [];
    const { manager } = harness({ downloadStreaming: async (input, _signal, observe) => {
      observe({ ...done(input), ...previous, error: 'not a confirmed cancellation reason' });
      throw new DOMException('Aborted', 'AbortError');
    } });
    await assert.rejects(manager.run(request(), new AbortController().signal, state => states.push(state)), { name: 'AbortError' });
    assert.equal(states.at(-1).error, undefined);
  }
});

test('Issue #48 [P0-1]: onStreamingUnavailable delegates to extension when handled and falls back to Blob otherwise', async () => {
  const { manager: m1, calls: c1 } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('下载服务激活超时'); },
  });
  let delegatedCalls = 0;
  const res1 = await m1.run(request(), new AbortController().signal, () => {}, {
    async onStreamingUnavailable() {
      delegatedCalls++;
      return true;
    },
  });
  assert.equal(delegatedCalls, 1);
  assert.equal(res1.status, 'handed-off');
  assert.deepEqual(c1, [], 'must not invoke probeNative or downloadBlob when external delegation handled it');

  const { manager: m2, calls: c2 } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('下载服务激活超时'); },
  });
  const res2 = await m2.run(request(), new AbortController().signal, () => {}, {
    async onStreamingUnavailable() { return false; },
  });
  assert.equal(res2.transport, 'browser_blob');
  assert.deepEqual(c2, ['probe', 'blob'], 'must fall back to downloadBlob when external delegation declined');
});

test('Issue #48 [B2-Polish-2]: tbvideo StreamingUnavailableError delegates to onStreamingUnavailable before falling back to manual', async () => {
  let delegated = 0;
  const { manager: m1, calls: c1 } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('下载服务激活超时'); },
  });
  const tbReq = { ...request('tb-1'), tbvideo: { fallbackUrl: 'https://tbvideo.ixiaochuan.cn/clip.mp4' } };
  const res1 = await m1.run(tbReq, new AbortController().signal, () => {}, {
    async onStreamingUnavailable() {
      delegated++;
      return true;
    },
  });
  assert.equal(delegated, 1);
  assert.equal(res1.status, 'handed-off');
  assert.deepEqual(c1, [], 'tbvideo must not probe native or run Blob when delegated to extension');

  const { manager: m2 } = harness({
    downloadStreaming: async () => { throw new StreamingUnavailableError('下载服务激活超时'); },
  });
  const res2 = await m2.run(tbReq, new AbortController().signal, () => {}, {
    async onStreamingUnavailable() { return false; },
  });
  assert.equal(res2.status, 'manual', 'declined tbvideo delegation must preserve manual fallback');
});

test('R193-01: StreamingPreStartError rescues eligible native attachments without silently choosing Blob or extension delegation', async () => {
  // 1. Eligible attachment -> hands off natively without calling onStreamingUnavailable or downloadBlob
  let delegatedCalls = 0;
  const { manager: mAttach, calls: cAttach } = harness({
    downloadStreaming: async () => { throw new StreamingPreStartError('下载连接页面加载失败'); },
    probeNative: async () => { cAttach.push('probe'); return { url: request().url, filename: '附件.mp4' }; },
  });
  const resAttach = await mAttach.run(request(), new AbortController().signal, () => {}, {
    async onStreamingUnavailable() { delegatedCalls++; return true; },
  });
  assert.deepEqual(cAttach, ['probe', 'native']);
  assert.equal(delegatedCalls, 0);
  assert.equal(resAttach.transport, 'browser_native');
  assert.equal(resAttach.status, 'handed-off');
  assert.equal(resAttach.filename, '附件.mp4');

  // 2. Non-attachment -> rethrows original operational error without falling back to RAM-buffered Blob
  const preStartErr = new StreamingPreStartError('下载服务查询或注册超时');
  const observed = [];
  const { manager: mInline, calls: cInline } = harness({
    downloadStreaming: async () => { throw preStartErr; },
  });
  await assert.rejects(
    mInline.run(request(), new AbortController().signal, snap => observed.push(snap)),
    err => err === preStartErr,
  );
  assert.deepEqual(cInline, ['probe']);
  assert.equal(observed.at(-1).status, 'failed');
  assert.equal(observed.at(-1).error, '下载服务查询或注册超时');
  assert.equal(observed.some(snap => snap.transport === 'browser_blob'), false);

  // 3. Matching null completeProbe -> skips duplicate probeNative and rethrows without Blob
  const cachedNullErr = new StreamingPreStartError('下载服务版本不兼容');
  const { manager: mCachedNull, calls: cCachedNull } = harness({
    downloadStreaming: async () => { throw cachedNullErr; },
  });
  await assert.rejects(
    mCachedNull.run(
      { ...request(), probe: { url: request().url, attachment: null } },
      new AbortController().signal,
      () => {},
    ),
    err => err === cachedNullErr,
  );
  assert.deepEqual(cCachedNull, []);

  // 4. Abort during pre-START native fallback probing -> cancels cleanly without handoff or Blob
  let finish, entered;
  const probing = new Promise(resolve => { entered = resolve; });
  const controller = new AbortController();
  const { manager: mAbort, calls: cAbort } = harness({
    downloadStreaming: async () => { throw new StreamingPreStartError('下载服务安装失败'); },
    probeNative: () => { entered(); return new Promise(resolve => { finish = resolve; }); },
  });
  const abortRun = mAbort.run(request(), controller.signal, () => {});
  await probing;
  controller.abort();
  finish({ url: request().url, filename: '附件.mp4' });
  await assert.rejects(abortRun, { name: 'AbortError' });
  assert.deepEqual(cAbort, []);

  // 5. tbvideo never probes native or runs Blob on StreamingPreStartError
  const tbReq = { ...request('tb-prestart'), tbvideo: true };
  let tbDelegated = 0;
  const { manager: mTb, calls: cTb } = harness({
    downloadStreaming: async () => { throw new StreamingPreStartError('下载连接页面加载失败'); },
    probeNative: async () => { cTb.push('probe'); return { url: tbReq.url, filename: '附件.mp4' }; },
  });
  const resTb = await mTb.run(tbReq, new AbortController().signal, () => {}, {
    async onStreamingUnavailable() { tbDelegated++; return true; },
  });
  assert.equal(resTb.status, 'manual');
  assert.deepEqual(cTb, []);
  assert.equal(tbDelegated, 0);
});
