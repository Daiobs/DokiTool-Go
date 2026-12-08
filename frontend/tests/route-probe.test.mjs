import test from 'node:test';
import assert from 'node:assert/strict';
import * as routeProbe from '../src/downloads/routeProbe.ts';

function rangedStreamResponse(size, delayPerChunkMs = 0, chunkSize = 64 * 1024) {
  let sent = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (sent >= size) {
        controller.close();
        return;
      }
      if (delayPerChunkMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayPerChunkMs));
      }
      const n = Math.min(chunkSize, size - sent);
      const bytes = new Uint8Array(n);
      bytes[0] = 0x00;
      bytes[1] = 0x00;
      bytes[2] = 0x00;
      bytes[3] = 0x18;
      sent += n;
      controller.enqueue(bytes);
    },
  });
  return new Response(body, {
    status: 206,
    headers: {
      'content-type': 'video/mp4',
      'content-range': `bytes 0-${size - 1}/${size * 8}`,
      'content-length': String(size),
    },
  });
}

test('route probe picks the fastest CORS-readable source among up to 3 diversity-sampled allowed candidates and preserves backups', async () => {
  const sources = [
    { id: 's-slow', url: 'https://v13-cold.douyinvod.com/slow.mp4', browser_fetch: 'allowed' },
    { id: 's-mid-unprobed', url: 'https://v26-cold.douyinvod.com/unprobed.mp4', browser_fetch: 'allowed' },
    { id: 's-mid', url: 'https://v3-dy-o.zjcdn.com/mid.mp4', browser_fetch: 'allowed' },
    { id: 's-fast', url: 'https://v9-cold.douyinvod.com/fast.mp4', browser_fetch: 'allowed' },
    { id: 's-dispatch', url: 'https://www.douyin.com/aweme/v1/play/?video_id=1' },
  ];

  const seenRequests = [];
  const fetchImpl = async (url, init) => {
    seenRequests.push({ url, init });
    if (url.includes('v9-cold')) return rangedStreamResponse(512 * 1024, 1);
    if (url.includes('v3-dy-o')) return rangedStreamResponse(512 * 1024, 8);
    if (url.includes('v13-cold')) return rangedStreamResponse(512 * 1024, 22);
    throw new Error(`unexpected probe for ${url}`);
  };

  const result = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    { fetchImpl },
  );

  assert.equal(result.didProbe, true);
  assert.equal(seenRequests.length, 3, 'probes at most 3 diversity-sampled browser_fetch=allowed sources');
  assert.deepEqual(
    seenRequests.map(r => r.url),
    [
      'https://v13-cold.douyinvod.com/slow.mp4',
      'https://v3-dy-o.zjcdn.com/mid.mp4',
      'https://v9-cold.douyinvod.com/fast.mp4',
    ],
  );
  for (const req of seenRequests) {
    assert.equal(req.init.headers.Range, 'bytes=0-524287');
    assert.equal(req.init.mode, 'cors');
    assert.equal(req.init.credentials, 'omit');
    assert.equal(req.init.referrerPolicy, 'no-referrer');
  }
  assert.equal(result.primary.id, 's-fast');
  assert.equal(result.url, 'https://v9-cold.douyinvod.com/fast.mp4');
  assert.deepEqual(
    result.orderedSources.map(s => s.id),
    ['s-fast', 's-mid', 's-slow', 's-mid-unprobed', 's-dispatch'],
  );
  assert.deepEqual(result.routes, [
    'https://v9-cold.douyinvod.com/fast.mp4',
    'https://v3-dy-o.zjcdn.com/mid.mp4',
    'https://v13-cold.douyinvod.com/slow.mp4',
    'https://v26-cold.douyinvod.com/unprobed.mp4',
    'https://www.douyin.com/aweme/v1/play/?video_id=1',
  ]);
});

test('route probe skips uncountable/CORS-blocked/HTML/timeout sources and falls back cleanly if none succeed', async () => {
  const sources = [
    { id: 's-cors-fail', url: 'https://a.example.test/fail.mp4', browser_fetch: 'allowed' },
    { id: 's-html', url: 'https://b.example.test/error.mp4', browser_fetch: 'allowed' },
    { id: 's-good', url: 'https://c.example.test/good.mp4', browser_fetch: 'allowed' },
  ];

  const fetchImpl = async (url) => {
    if (url.includes('a.example.test')) throw new TypeError('Failed to fetch');
    if (url.includes('b.example.test')) {
      return new Response('<!doctype html><html>blocked</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return rangedStreamResponse(128 * 1024, 1);
  };

  const result = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    { fetchImpl, timeoutMs: 200 },
  );
  assert.equal(result.primary.id, 's-good');
  assert.deepEqual(result.orderedSources.map(s => s.id), ['s-good', 's-cors-fail', 's-html']);

  // When every probe fails or times out with 0 bytes, original order is preserved.
  const allDead = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    {
      timeoutMs: 40,
      fetchImpl: async (_url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    },
  );
  assert.equal(allDead.didProbe, true);
  assert.equal(allDead.primary.id, 's-cors-fail');
  assert.deepEqual(allDead.orderedSources.map(s => s.id), ['s-cors-fail', 's-html', 's-good']);
});

test('route probe issues zero network requests for single-source or non-allowed sources and honors user cancellation', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return rangedStreamResponse(1024);
  };

  // Single allowed source -> no probe needed.
  const single = await routeProbe.probeAndOrderSources(
    [{ id: 's-only', url: 'https://v26-cold.douyinvod.com/only.mp4', browser_fetch: 'allowed' }],
    {},
    new AbortController().signal,
    { fetchImpl },
  );
  assert.equal(single.didProbe, false);
  assert.equal(calls, 0);

  // Multiple unknown sources -> no probe sent.
  const unknown = await routeProbe.probeAndOrderSources(
    [
      { id: 's-1', url: 'https://cdn1.example.test/a.mp4' },
      { id: 's-2', url: 'https://cdn2.example.test/a.mp4', browser_fetch: 'unknown' },
      { id: 's-3', url: 'https://cdn3.example.test/a.mp4', browser_fetch: 'blocked' },
    ],
    {},
    new AbortController().signal,
    { fetchImpl },
  );
  assert.equal(unknown.didProbe, false);
  assert.equal(calls, 0);

  // Sole allowed source already at index 0 + unmeasurable fallback -> no redundant probe.
  const alreadyFirst = await routeProbe.probeAndOrderSources(
    [
      { id: 's-allowed', url: 'https://v5-hl-mly-ov.zjcdn.com/a.mp4', browser_fetch: 'allowed' },
      { id: 's-dispatch', url: 'https://www.douyin.com/aweme/v1/play/?video_id=1' },
    ],
    {},
    new AbortController().signal,
    { fetchImpl },
  );
  assert.equal(alreadyFirst.didProbe, false);
  assert.equal(calls, 0);

  // User AbortController cancels in-flight probes immediately.
  const userController = new AbortController();
  const pending = routeProbe.probeAndOrderSources(
    [
      { id: 's-a', url: 'https://v13-cold.douyinvod.com/a.mp4', browser_fetch: 'allowed' },
      { id: 's-b', url: 'https://v26-cold.douyinvod.com/b.mp4', browser_fetch: 'allowed' },
    ],
    {},
    userController.signal,
    {
      timeoutMs: 3000,
      fetchImpl: async (_url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    },
  );
  setTimeout(() => userController.abort(), 15);
  await assert.rejects(pending, err => err?.name === 'AbortError');
});

function createVirtualClock() {
  let now = 0;
  const queue = [];
  let pumping = false;
  async function pump() {
    if (pumping) return;
    pumping = true;
    while (queue.length > 0) {
      for (let i = 0; i < 8; i++) await Promise.resolve();
      if (queue.length === 0) break;
      queue.sort((a, b) => a.at - b.at);
      const next = queue.shift();
      if (next.at > now) now = next.at;
      next.resolve();
    }
    pumping = false;
  }
  return {
    get now() {
      return now;
    },
    setNow(next) {
      if (next > now) now = next;
    },
    sleep(ms, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const entry = {
          at: now + ms,
          resolve: () => {
            cleanup();
            resolve();
          },
        };
        const onAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          cleanup();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const cleanup = () => signal?.removeEventListener('abort', onAbort);
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(entry);
        void pump();
      });
    },
  };
}

function scriptedBodyResponse(chunks, signal, sleepFn, totalBytes = 484_077_446) {
  let index = 0;
  const bodySize = chunks.reduce((sum, c) => sum + c.bytes, 0);
  const body = new ReadableStream({
    async pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const step = chunks[index++];
      if (step.delayMs > 0) {
        await sleepFn(step.delayMs, signal);
      }
      if (step.hangUntilAbort) {
        await new Promise((_, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      const chunk = new Uint8Array(step.bytes);
      if (chunk.byteLength >= 4) chunk[3] = 0x18;
      controller.enqueue(chunk);
    },
  });
  return new Response(body, {
    status: 206,
    headers: {
      'content-type': 'video/mp4',
      'content-range': `bytes 0-${Math.max(0, bodySize - 1)}/${totalBytes}`,
      'content-length': String(bodySize),
    },
  });
}

test('#107: high-TTFB fast-transfer route beats low-TTFB initial-burst slow-transfer route because pre-header TTFB is excluded', async () => {
  const clock = createVirtualClock();
  const douyin4kSize = 484_077_446; // 461.65 MiB (#107 reproduction sample)
  const sources = [
    {
      id: 's-v11-cold',
      url: 'https://v11-cold.douyinvod.com/4k-slow.mp4',
      access: 'direct',
      browser_fetch: 'allowed',
      size_bytes: douyin4kSize,
    },
    {
      id: 's-v26-cold',
      url: 'https://v26-cold.douyinvod.com/4k-fast.mp4',
      access: 'direct',
      browser_fetch: 'allowed',
      size_bytes: douyin4kSize,
    },
  ];

  const seenRanges = [];
  const fetchImpl = async (url, init) => {
    seenRanges.push({ url, range: init.headers.Range });
    if (url.includes('v11-cold')) {
      // Fast 30ms handshake/TTFB + 512 KiB burst in 16ms, then throttled to 3 MiB/s (1.5 MiB in 500ms)
      await clock.sleep(30, init.signal);
      return scriptedBodyResponse(
        [
          { bytes: 512 * 1024, delayMs: 16 },
          { bytes: 1536 * 1024, delayMs: 500 },
        ],
        init.signal,
        (ms, sig) => clock.sleep(ms, sig),
        douyin4kSize,
      );
    }
    if (url.includes('v26-cold')) {
      // Slow 1200ms cold TTFB, then sustained 22 MiB/s (2 MiB in 2000/22 ~= 90.91ms)
      await clock.sleep(1200, init.signal);
      return scriptedBodyResponse(
        [{ bytes: 2 * 1024 * 1024, delayMs: 2000 / 22 }],
        init.signal,
        (ms, sig) => clock.sleep(ms, sig),
        douyin4kSize,
      );
    }
    throw new Error(`unexpected probe for ${url}`);
  };

  const result = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    { fetchImpl, nowFn: () => clock.now },
  );

  assert.equal(result.didProbe, true);
  assert.deepEqual(
    seenRanges.map(r => r.range),
    ['bytes=0-2097151', 'bytes=0-2097151'],
  );

  const obsV11 = result.observations.find(o => o.source.id === 's-v11-cold');
  const obsV26 = result.observations.find(o => o.source.id === 's-v26-cold');
  assert.equal(obsV11.ok, true);
  assert.equal(obsV26.ok, true);
  assert.equal(obsV11.bytesRead, 2 * 1024 * 1024);
  assert.equal(obsV26.bytesRead, 2 * 1024 * 1024);
  // Pre-header TTFB (30ms and 1200ms) MUST NOT be counted in elapsedMs:
  assert.equal(obsV11.elapsedMs, 516);
  assert.ok(Math.abs(obsV26.elapsedMs - 2000 / 22) < 1e-6);
  assert.ok(
    Math.abs(obsV26.bytesPerSecond - 22 * 1024 * 1024) < 1,
    `expected ~22 MiB/s, got ${obsV26.bytesPerSecond}`,
  );
  assert.ok(
    obsV26.bytesPerSecond > obsV11.bytesPerSecond * 5,
    'v26-cold sustained throughput must beat v11-cold after excluding TTFB and diluting 512 KiB burst',
  );
  assert.equal(result.primary.id, 's-v26-cold');
  assert.deepEqual(result.orderedSources.map(s => s.id), ['s-v26-cold', 's-v11-cold']);
});

test('#107: adaptive probe window uses 512 KiB for <= 50 MiB or unknown size, 2 MiB for > 50 MiB, and honors explicit options.probeBytes', async () => {
  assert.equal(routeProbe.ROUTE_PROBE_MAX_SOURCES, 3);
  assert.equal(routeProbe.ROUTE_PROBE_BYTES, 512 * 1024);
  assert.equal(routeProbe.ROUTE_PROBE_LARGE_FILE_THRESHOLD_BYTES, 50 * 1024 * 1024);
  assert.equal(routeProbe.ROUTE_PROBE_LARGE_BYTES, 2 * 1024 * 1024);
  assert.equal(routeProbe.ROUTE_PROBE_TIMEOUT_MS, 3000);

  const fiftyMiB = 50 * 1024 * 1024;
  const cases = [
    { name: 'unknown size', sizeBytes: undefined, expectedRange: 'bytes=0-524287' },
    { name: 'small 10 MiB', sizeBytes: 10 * 1024 * 1024, expectedRange: 'bytes=0-524287' },
    { name: 'exact 50 MiB boundary', sizeBytes: fiftyMiB, expectedRange: 'bytes=0-524287' },
    { name: '50 MiB + 1 byte', sizeBytes: fiftyMiB + 1, expectedRange: 'bytes=0-2097151' },
    { name: 'Douyin 4K 484,077,446 B', sizeBytes: 484_077_446, expectedRange: 'bytes=0-2097151' },
  ];

  for (const tc of cases) {
    const mkSources = () => [
      {
        id: 's-slow',
        url: 'https://v11-cold.douyinvod.com/a.mp4',
        browser_fetch: 'allowed',
        ...(tc.sizeBytes !== undefined ? { size_bytes: tc.sizeBytes } : {}),
      },
      {
        id: 's-fast',
        url: 'https://v26-cold.douyinvod.com/a.mp4',
        browser_fetch: 'allowed',
        ...(tc.sizeBytes !== undefined ? { size_bytes: tc.sizeBytes } : {}),
      },
    ];

    // 1) Direct probeAndOrderSources
    const directRanges = [];
    await routeProbe.probeAndOrderSources(
      mkSources(),
      {},
      new AbortController().signal,
      {
        fetchImpl: async (url, init) => {
          directRanges.push(init.headers.Range);
          return rangedStreamResponse(64 * 1024, url.includes('v26') ? 1 : 10);
        },
      },
    );
    assert.deepEqual(
      directRanges,
      [tc.expectedRange, tc.expectedRange],
      `probeAndOrderSources range mismatch for ${tc.name}`,
    );

    // 2) Default export probeFileTarget
    const targetSources = mkSources();
    const targetRanges = [];
    const statuses = [];
    const updatedTarget = await routeProbe.default(
      {
        source: targetSources[0],
        url: targetSources[0].url,
        routes: targetSources.map(s => s.url),
        variant: {
          delivery: { kind: 'file', sources: targetSources },
        },
      },
      { type: 'video' },
      'douyin',
      {},
      new AbortController().signal,
      text => statuses.push(text),
      {
        fetchImpl: async (url, init) => {
          targetRanges.push(init.headers.Range);
          return rangedStreamResponse(64 * 1024, url.includes('v26') ? 1 : 10);
        },
      },
    );
    assert.deepEqual(
      targetRanges,
      [tc.expectedRange, tc.expectedRange],
      `probeFileTarget range mismatch for ${tc.name}`,
    );
    assert.equal(updatedTarget.source.id, 's-fast');
    assert.deepEqual(statuses, ['正在优选下载线路...']);
  }

  // Size extraction fallbacks in probeFileTarget: target.source.size_bytes, variant.metadata.size_bytes, secondary source.size_bytes, and options.sizeBytes
  for (const mode of ['targetSource', 'variantMetadata', 'secondarySource', 'optionsSizeBytes']) {
    const s0 = {
      id: 's-0',
      url: 'https://v11-cold.douyinvod.com/fallback.mp4',
      browser_fetch: 'allowed',
      ...(mode === 'targetSource' ? { size_bytes: 484_077_446 } : {}),
    };
    const s1 = {
      id: 's-1',
      url: 'https://v26-cold.douyinvod.com/fallback.mp4',
      browser_fetch: 'allowed',
      ...(mode === 'secondarySource' ? { size_bytes: 484_077_446 } : {}),
    };
    const sourcesForDelivery =
      mode === 'targetSource'
        ? [{ id: 's-0', url: s0.url, browser_fetch: 'allowed' }, s1]
        : [s0, s1];
    const ranges = [];
    await routeProbe.default(
      {
        source: s0,
        url: s0.url,
        routes: [s0.url, s1.url],
        variant: {
          ...(mode === 'variantMetadata' ? { metadata: { size_bytes: 484_077_446 } } : {}),
          delivery: { kind: 'file', sources: sourcesForDelivery },
        },
      },
      { type: 'video' },
      'douyin',
      {},
      new AbortController().signal,
      undefined,
      {
        ...(mode === 'optionsSizeBytes' ? { sizeBytes: 484_077_446 } : {}),
        fetchImpl: async (_url, init) => {
          ranges.push(init.headers.Range);
          return rangedStreamResponse(64 * 1024, 1);
        },
      },
    );
    assert.deepEqual(ranges, ['bytes=0-2097151', 'bytes=0-2097151'], `failed size extraction via ${mode}`);
  }

  // Explicit options.probeBytes overrides both large (> 50 MiB) and small/unknown sizes
  const overrideLargeRanges = [];
  await routeProbe.default(
    {
      source: { id: 's-0', url: 'https://v11-cold.douyinvod.com/o.mp4', browser_fetch: 'allowed', size_bytes: 484_077_446 },
      url: 'https://v11-cold.douyinvod.com/o.mp4',
      routes: ['https://v11-cold.douyinvod.com/o.mp4', 'https://v26-cold.douyinvod.com/o.mp4'],
      variant: {
        delivery: {
          kind: 'file',
          sources: [
            { id: 's-0', url: 'https://v11-cold.douyinvod.com/o.mp4', browser_fetch: 'allowed', size_bytes: 484_077_446 },
            { id: 's-1', url: 'https://v26-cold.douyinvod.com/o.mp4', browser_fetch: 'allowed', size_bytes: 484_077_446 },
          ],
        },
      },
    },
    { type: 'video' },
    'douyin',
    {},
    new AbortController().signal,
    undefined,
    {
      probeBytes: 256 * 1024,
      fetchImpl: async (_url, init) => {
        overrideLargeRanges.push(init.headers.Range);
        return rangedStreamResponse(64 * 1024, 1);
      },
    },
  );
  assert.deepEqual(overrideLargeRanges, ['bytes=0-262143', 'bytes=0-262143']);

  const overrideSmallRanges = [];
  await routeProbe.probeAndOrderSources(
    [
      { id: 's-0', url: 'https://v11-cold.douyinvod.com/s.mp4', browser_fetch: 'allowed', size_bytes: 1024 },
      { id: 's-1', url: 'https://v26-cold.douyinvod.com/s.mp4', browser_fetch: 'allowed', size_bytes: 1024 },
    ],
    {},
    new AbortController().signal,
    {
      probeBytes: 1024 * 1024,
      fetchImpl: async (_url, init) => {
        overrideSmallRanges.push(init.headers.Range);
        return rangedStreamResponse(64 * 1024, 1);
      },
    },
  );
  assert.deepEqual(overrideSmallRanges, ['bytes=0-1048575', 'bytes=0-1048575']);
});

test('#107: probeFileTarget caps probing at first 3 available allowed routes and preserves available[0] on all-fail', async () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  const sources = [
    {
      id: 's-expired',
      url: 'https://sns-video-exp.xhscdn.com/v.mp4',
      browser_fetch: 'allowed',
      expires_at: '2026-11-14T11:00:00Z',
      size_bytes: 80 * 1024 * 1024,
    },
    {
      id: 's-qn',
      url: 'https://sns-video-qn.xhscdn.com/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
    {
      id: 's-qc-403',
      url: 'https://sns-video-qc.xhscdn.com/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
    {
      id: 's-al',
      url: 'https://sns-video-al.xhscdn.com/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
    {
      id: 's-bd-fourth',
      url: 'https://sns-video-bd.xhscdn.com/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
  ];

  // When all 3 probed routes fail (403 / network / HTML), fallback picks available[0] ('s-qn') and keeps available order
  const probedUrls = [];
  const target = {
    source: sources[1],
    url: sources[1].url,
    routes: sources.slice(1).map(s => s.url),
    variant: { delivery: { kind: 'file', sources } },
  };
  const fallbackTarget = await routeProbe.default(
    target,
    { type: 'video' },
    'xiaohongshu',
    { now },
    new AbortController().signal,
    undefined,
    {
      fetchImpl: async url => {
        probedUrls.push(url);
        return new Response('Forbidden', { status: 403 });
      },
    },
  );

  // Same-eTLD+1 4-source list samples head primary (sources[1]), head #2 backfill (sources[2]), and tail distinct host (sources[4])
  assert.deepEqual(probedUrls, [sources[1].url, sources[2].url, sources[4].url]);
  assert.equal(fallbackTarget.source.id, 's-qn');
  assert.equal(fallbackTarget.url, sources[1].url);
  assert.deepEqual(fallbackTarget.routes, [
    sources[1].url,
    sources[2].url,
    sources[3].url,
    sources[4].url,
  ]);
});

test('#107: post-header timeout partial read uses post-header elapsedMs while pre-header, 0-byte timeout, and mid-stream reset return ok=false', async () => {
  const clock1 = createVirtualClock();
  const sources1 = [
    {
      id: 's-preheader-timeout',
      url: 'https://cdn-pre.example.test/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
    {
      id: 's-partial-body-timeout',
      url: 'https://cdn-partial.example.test/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
  ];

  const result1 = await routeProbe.probeAndOrderSources(
    sources1,
    {},
    new AbortController().signal,
    {
      timeoutMs: 80,
      nowFn: () => clock1.now,
      fetchImpl: async (url, init) => {
        if (url.includes('cdn-pre')) {
          return new Promise((_, reject) => {
            init.signal.addEventListener(
              'abort',
              () => {
                clock1.setNow(1500);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        }
        await Promise.resolve();
        clock1.setNow(1200);
        let chunkSent = false;
        const body = new ReadableStream({
          async pull(controller) {
            if (!chunkSent) {
              chunkSent = true;
              const chunk = new Uint8Array(1024 * 1024);
              chunk[3] = 0x18;
              controller.enqueue(chunk);
              return;
            }
            await new Promise((_, reject) => {
              init.signal.addEventListener(
                'abort',
                () => {
                  clock1.setNow(1500);
                  reject(new DOMException('Aborted', 'AbortError'));
                },
                { once: true },
              );
            });
          },
        });
        return new Response(body, {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': 'bytes 0-2097151/83886080',
          },
        });
      },
    },
  );

  const obsPre = result1.observations.find(o => o.source.id === 's-preheader-timeout');
  const obsPartial = result1.observations.find(o => o.source.id === 's-partial-body-timeout');

  // Pre-header timeout: transferStartedAt === undefined -> ok: false, bytesRead: 0, elapsedMs: 0, bytesPerSecond: 0
  assert.equal(obsPre.ok, false);
  assert.equal(obsPre.bytesRead, 0);
  assert.equal(obsPre.elapsedMs, 0);
  assert.equal(obsPre.bytesPerSecond, 0);

  // Post-header partial-read timeout: 1 MiB over 300ms post-header (1500 - 1200, excluding 1200ms TTFB)
  assert.equal(obsPartial.ok, true);
  assert.equal(obsPartial.bytesRead, 1024 * 1024);
  assert.equal(obsPartial.elapsedMs, 300);
  assert.equal(obsPartial.bytesPerSecond, (1024 * 1024 * 1000) / 300);
  assert.equal(result1.primary.id, 's-partial-body-timeout');

  // Post-header 0-byte timeout and mid-stream non-timeout network reset both return ok: false
  const clock2 = createVirtualClock();
  const sources2 = [
    {
      id: 's-zero-body-timeout',
      url: 'https://cdn-zero.example.test/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
    {
      id: 's-midstream-reset',
      url: 'https://cdn-reset.example.test/v.mp4',
      browser_fetch: 'allowed',
      size_bytes: 80 * 1024 * 1024,
    },
  ];

  const result2 = await routeProbe.probeAndOrderSources(
    sources2,
    {},
    new AbortController().signal,
    {
      timeoutMs: 60,
      nowFn: () => clock2.now,
      fetchImpl: async (url, init) => {
        clock2.setNow(400);
        if (url.includes('cdn-zero')) {
          return scriptedBodyResponse(
            [{ bytes: 64 * 1024, delayMs: 0, hangUntilAbort: true }],
            init.signal,
            async () => {},
          );
        }
        let sent = false;
        const body = new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true;
              const chunk = new Uint8Array(256 * 1024);
              chunk[3] = 0x18;
              controller.enqueue(chunk);
              return;
            }
            clock2.setNow(500);
            throw new TypeError('network reset');
          },
        });
        return new Response(body, {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': 'bytes 0-2097151/83886080',
          },
        });
      },
    },
  );

  const obsZero = result2.observations.find(o => o.source.id === 's-zero-body-timeout');
  const obsReset = result2.observations.find(o => o.source.id === 's-midstream-reset');
  assert.equal(obsZero.ok, false);
  assert.equal(obsZero.bytesRead, 0);
  assert.equal(obsZero.bytesPerSecond, 0);
  assert.equal(obsReset.ok, false);
  assert.equal(obsReset.bytesRead, 0);
  assert.equal(obsReset.bytesPerSecond, 0);
  assert.equal(result2.primary.id, 's-zero-body-timeout');
});

test('#107: HTTP 206 with CORS-hidden Content-Range (null) ranks routes and skips 403, while malformed exposed Content-Range is rejected', async () => {
  function hiddenContentRange206(size, delayPerChunkMs = 0, extraHeaders = {}) {
    let sent = 0;
    const chunkSize = 64 * 1024;
    const body = new ReadableStream({
      async pull(controller) {
        if (sent >= size) {
          controller.close();
          return;
        }
        if (delayPerChunkMs > 0) {
          await new Promise(resolve => setTimeout(resolve, delayPerChunkMs));
        }
        const n = Math.min(chunkSize, size - sent);
        const bytes = new Uint8Array(n);
        bytes[3] = 0x18;
        sent += n;
        controller.enqueue(bytes);
      },
    });
    return new Response(body, {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(size),
        ...extraHeaders,
      },
    });
  }

  const sources = [
    { id: 's-qc-403', url: 'https://sns-video-qc.xhscdn.com/v.mp4', browser_fetch: 'allowed' },
    { id: 's-qn-slow', url: 'https://sns-video-qn.xhscdn.com/v.mp4', browser_fetch: 'allowed' },
    { id: 's-al-unprobed', url: 'https://sns-video-al.xhscdn.com/v.mp4', browser_fetch: 'allowed' },
    { id: 's-bd-fast', url: 'https://sns-video-bd.xhscdn.com/v.mp4', browser_fetch: 'allowed' },
  ];

  const result = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    {
      fetchImpl: async url => {
        if (url.includes('sns-video-qc')) {
          return new Response('Forbidden', { status: 403, headers: { 'content-type': 'application/xml' } });
        }
        if (url.includes('sns-video-qn')) {
          return hiddenContentRange206(512 * 1024, 14);
        }
        if (url.includes('sns-video-bd')) {
          return hiddenContentRange206(512 * 1024, 1);
        }
        throw new Error(`unexpected probe for ${url}`);
      },
    },
  );

  assert.equal(result.didProbe, true);
  assert.equal(result.observations[0].ok, false);
  assert.equal(result.observations[1].ok, true);
  assert.equal(result.observations[1].bytesRead, 512 * 1024);
  assert.equal(result.observations[1].contentRangeExposed, false);
  assert.equal(result.observations[2].ok, true);
  assert.equal(result.observations[2].bytesRead, 512 * 1024);
  assert.equal(result.observations[2].contentRangeExposed, false);
  assert.equal(result.primary.id, 's-bd-fast');
  assert.deepEqual(
    result.orderedSources.map(s => s.id),
    ['s-bd-fast', 's-qn-slow', 's-qc-403', 's-al-unprobed'],
  );

  // Exposed but non-zero-start or malformed Content-Range on 206 must still be rejected
  const badRangeResult = await routeProbe.probeAndOrderSources(
    [
      { id: 's-bad-offset', url: 'https://kw1.example.test/v.mp4', browser_fetch: 'allowed' },
      { id: 's-bad-syntax', url: 'https://kw2.example.test/v.mp4', browser_fetch: 'allowed' },
      { id: 's-valid-hidden', url: 'https://txmov2.a.kwimgs.com/v.mp4', browser_fetch: 'allowed' },
    ],
    {},
    new AbortController().signal,
    {
      fetchImpl: async url => {
        if (url.includes('kw1.example.test')) {
          return hiddenContentRange206(512 * 1024, 1, { 'content-range': 'bytes 1024-525311/2103281' });
        }
        if (url.includes('kw2.example.test')) {
          return hiddenContentRange206(512 * 1024, 1, { 'content-range': 'invalid-range' });
        }
        return hiddenContentRange206(512 * 1024, 2);
      },
    },
  );

  assert.equal(badRangeResult.observations[0].ok, false);
  assert.equal(badRangeResult.observations[1].ok, false);
  assert.equal(badRangeResult.observations[2].ok, true);
  assert.equal(badRangeResult.primary.id, 's-valid-hidden');

  // live_photo pair members skip probeFileTarget so single saves match pair-ZIP first-source selection
  let liveCalls = 0;
  const liveSources = [
    { id: 'live-first', url: 'https://sns-v28.rednotecdn.com/live.mp4', browser_fetch: 'allowed' },
    { id: 'live-backup', url: 'https://sns-v11.rednotecdn.com/live.mp4', browser_fetch: 'allowed' },
  ];
  const liveTarget = {
    source: liveSources[0],
    url: liveSources[0].url,
    routes: liveSources.map(s => s.url),
    variant: { delivery: { kind: 'file', sources: liveSources } },
  };
  const liveResult = await routeProbe.default(
    liveTarget,
    { type: 'live_photo' },
    'xiaohongshu',
    {},
    new AbortController().signal,
    undefined,
    {
      fetchImpl: async () => {
        liveCalls++;
        return hiddenContentRange206(512 * 1024, 1);
      },
    },
  );
  assert.equal(liveCalls, 0);
  assert.equal(liveResult, liveTarget);
});

test('A3: zero-hardcoding unified sampling covers head primary, cross-eTLD+1, and tail heterogeneous full hostnames', () => {
  assert.equal(routeProbe.extractRegistrableDomain('v26-cold.douyinvod.com'), 'douyinvod.com');
  assert.equal(routeProbe.extractRegistrableDomain('upos-sz-mirrorcosov.bilivideo.com'), 'bilivideo.com');
  assert.equal(routeProbe.extractRegistrableDomain('cdn.media.example.co.jp'), 'example.co.jp');
  assert.equal(routeProbe.extractRegistrableDomain('edge.video.example.com.cn'), 'example.com.cn');

  // 1) Douyin head + cross-eTLD+1 + tail distinct overseas host
  const douyinSources = [
    { id: 'd0', url: 'https://v11-cold.douyinvod.com/a.mp4', browser_fetch: 'allowed' },
    { id: 'd1', url: 'https://v26-cold.douyinvod.com/a.mp4', browser_fetch: 'allowed' },
    { id: 'd2', url: 'https://v3-dy-o.zjcdn.com/a.mp4', browser_fetch: 'allowed' },
    { id: 'd3', url: 'https://v5-hl-mly-ov.zjcdn.com/a.mp4', browser_fetch: 'allowed' },
  ];
  assert.deepEqual(
    routeProbe.selectProbeCandidates(douyinSources, {}, 3).map(s => s.id),
    ['d0', 'd2', 'd3'],
  );

  // 2) Bilibili same-eTLD+1 list: head primary + head #2 backfill + tail cosov host
  const biliSources = [
    { id: 'b0', url: 'https://upos-sz-mirrorcos.bilivideo.com/v.m4s', browser_fetch: 'allowed' },
    { id: 'b1', url: 'https://upos-sz-mirrorali.bilivideo.com/v.m4s', browser_fetch: 'allowed' },
    { id: 'b2', url: 'https://upos-sz-mirrorhw.bilivideo.com/v.m4s', browser_fetch: 'allowed' },
    { id: 'b3', url: 'https://upos-sz-mirrorcosov.bilivideo.com/v.m4s', browser_fetch: 'allowed' },
  ];
  assert.deepEqual(
    routeProbe.selectProbeCandidates(biliSources, {}, 3).map(s => s.id),
    ['b0', 'b1', 'b3'],
  );

  // 3) 4 distinct eTLD+1s: head + first cross-eTLD+1 + tail distinct eTLD+1
  const multiRootSources = [
    { id: 'm0', url: 'https://a.cdn-one.test/v.mp4', browser_fetch: 'allowed' },
    { id: 'm1', url: 'https://b.cdn-two.test/v.mp4', browser_fetch: 'allowed' },
    { id: 'm2', url: 'https://c.cdn-three.test/v.mp4', browser_fetch: 'allowed' },
    { id: 'm3', url: 'https://d.cdn-four.test/v.mp4', browser_fetch: 'allowed' },
  ];
  assert.deepEqual(
    routeProbe.selectProbeCandidates(multiRootSources, {}, 3).map(s => s.id),
    ['m0', 'm1', 'm3'],
  );
});

test('A3: early-settle grace window avoids 3000ms dead-route stall while letting fast-body routes inside grace win', async () => {
  const sources = [
    { id: 's-fast', url: 'https://fast.example.test/v.mp4', browser_fetch: 'allowed' },
    { id: 's-dead', url: 'https://dead.example.test/v.mp4', browser_fetch: 'allowed' },
  ];
  let deadAborted = false;
  const t0 = Date.now();
  const result = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    {
      timeoutMs: 3000,
      earlySettleGraceMs: 80,
      fetchImpl: async (url, init) => {
        if (url.includes('fast.example.test')) {
          return rangedStreamResponse(512 * 1024, 1);
        }
        return new Promise((_, reject) => {
          init.signal.addEventListener(
            'abort',
            () => {
              deadAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      },
    },
  );
  const elapsed = Date.now() - t0;
  assert.equal(deadAborted, true, 'hung dead route must be aborted by early-settle');
  assert.ok(elapsed < 1000, `expected early-settle << 3000ms, took ${elapsed}ms`);
  assert.equal(result.primary.id, 's-fast');
  const deadObs = result.observations.find(o => o.source.id === 's-dead');
  assert.equal(deadObs.ok, false);
  assert.equal(deadObs.earlySettled, true);
});

test('A3: complete probe strictly outranks timed-out partial burst read (no throughput inversion)', async () => {
  const clock = createVirtualClock();
  const sources = [
    { id: 's-burst-timeout', url: 'https://burst.example.test/v.mp4', browser_fetch: 'allowed' },
    { id: 's-clean-complete', url: 'https://clean.example.test/v.mp4', browser_fetch: 'allowed' },
  ];

  const result = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    {
      timeoutMs: 120,
      earlySettleGraceMs: 500,
      nowFn: () => clock.now,
      fetchImpl: async (url, init) => {
        if (url.includes('burst.example.test')) {
          // Resolves headers AFTER clean-complete finishes (clock=60), delivers 128 KiB burst,
          // then stalls until its 120ms timeout fires at clock=65 -> 5ms elapsed = 25.6 MiB/s burst!
          await new Promise(r => setTimeout(r, 90));
          let sent = false;
          const body = new ReadableStream({
            async pull(controller) {
              if (!sent) {
                sent = true;
                const chunk = new Uint8Array(128 * 1024);
                chunk[3] = 0x18;
                controller.enqueue(chunk);
                return;
              }
              await new Promise((_, reject) => {
                if (init.signal.aborted) {
                  reject(new DOMException('Aborted', 'AbortError'));
                  return;
                }
                init.signal.addEventListener(
                  'abort',
                  () => {
                    clock.setNow(65);
                    reject(new DOMException('Aborted', 'AbortError'));
                  },
                  { once: true },
                );
              });
            },
          });
          return new Response(body, {
            status: 206,
            headers: {
              'content-type': 'video/mp4',
              'content-range': 'bytes 0-524287/10485760',
            },
          });
        }
        // Clean complete 512 KiB finishes at ~70ms wall-clock (50ms virtual elapsed 10->60 = 10 MiB/s < 25.6 MiB/s burst),
        // so early-settle fires at 70 + (120-60) = 130ms > 120ms, letting burst route hit its own timeoutMs (timedOut=true).
        await new Promise(r => setTimeout(r, 70));
        clock.setNow(10);
        let sentClean = false;
        const body = new ReadableStream({
          async pull(controller) {
            if (!sentClean) {
              sentClean = true;
              await new Promise(r => setTimeout(r, 5));
              const chunk = new Uint8Array(512 * 1024);
              chunk[3] = 0x18;
              clock.setNow(60);
              controller.enqueue(chunk);
              return;
            }
            controller.close();
          },
        });
        return new Response(body, {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': 'bytes 0-524287/10485760',
          },
        });
      },
    },
  );

  const obsComplete = result.observations.find(o => o.source.id === 's-clean-complete');
  const obsBurst = result.observations.find(o => o.source.id === 's-burst-timeout');
  assert.equal(obsComplete.ok, true);
  assert.equal(obsComplete.complete, true);
  assert.equal(obsBurst.ok, true);
  assert.equal(obsBurst.complete, false);
  assert.equal(obsBurst.timedOut, true);
  assert.ok(
    obsBurst.bytesPerSecond > obsComplete.bytesPerSecond,
    `expected timed-out burst rate (${obsBurst.bytesPerSecond}) > complete rate (${obsComplete.bytesPerSecond}) to verify anti-inversion`,
  );
  assert.equal(result.primary.id, 's-clean-complete', 'complete probe must strictly outrank partial timeout burst');
});

test('A4-3: shouldPreferAdaptiveExtensionOpfs triggers strictly on >=20MiB + hidden Content-Range + <5MiB/s complete probe', () => {
  const mkObs = (overrides = {}) => ({
    source: { id: 's1', url: 'https://cdn.example.test/v.mp4', browser_fetch: 'allowed' },
    url: 'https://cdn.example.test/v.mp4',
    ok: true,
    complete: true,
    timedOut: false,
    contentRangeExposed: false,
    bytesRead: 512 * 1024,
    elapsedMs: 256,
    bytesPerSecond: 2 * 1024 * 1024, // 2 MiB/s throttled single stream
    ...overrides,
  });

  // Meets all capability + measured-throughput gates -> true
  assert.equal(
    routeProbe.shouldPreferAdaptiveExtensionOpfs({
      observation: mkObs(),
      sizeBytes: 24 * 1024 * 1024,
    }),
    true,
  );
  // Mainland fast direct (>= 5 MiB/s) -> stays on Web SW (false)
  assert.equal(
    routeProbe.shouldPreferAdaptiveExtensionOpfs({
      observation: mkObs({ bytesPerSecond: 10 * 1024 * 1024 }),
      sizeBytes: 200 * 1024 * 1024,
    }),
    false,
  );
  // Content-Range exposed -> Web SW multi-range works natively (false)
  assert.equal(
    routeProbe.shouldPreferAdaptiveExtensionOpfs({
      observation: mkObs({ contentRangeExposed: true }),
      sizeBytes: 200 * 1024 * 1024,
    }),
    false,
  );
  // Small file (< 20 MiB) -> avoid OPFS overhead (false)
  assert.equal(
    routeProbe.shouldPreferAdaptiveExtensionOpfs({
      observation: mkObs(),
      sizeBytes: 12 * 1024 * 1024,
    }),
    false,
  );
  // Incomplete / timed-out probe -> false
  assert.equal(
    routeProbe.shouldPreferAdaptiveExtensionOpfs({
      observation: mkObs({ complete: false, timedOut: true }),
      sizeBytes: 100 * 1024 * 1024,
    }),
    false,
  );
  // HTTP 200 (server ignored Range -> contentRangeExposed undefined) -> false
  assert.equal(
    routeProbe.shouldPreferAdaptiveExtensionOpfs({
      observation: mkObs({ contentRangeExposed: undefined }),
      sizeBytes: 100 * 1024 * 1024,
    }),
    false,
  );
});

test('A3/A4-3: HTTP 200 non-Range probe leaves contentRangeExposed undefined so adaptive OPFS does not falsely trigger', async () => {
  const sources = [
    { id: 's-200-a', url: 'https://cdn-a.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 40 * 1024 * 1024 },
    { id: 's-200-b', url: 'https://cdn-b.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 40 * 1024 * 1024 },
  ];
  const result = await routeProbe.probeAndOrderSources(
    sources,
    {},
    new AbortController().signal,
    {
      fetchImpl: async () =>
        new Response(new Uint8Array(512 * 1024).fill(0x20), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        }),
    },
  );
  assert.equal(result.primaryObservation.ok, true);
  assert.equal(result.primaryObservation.complete, true);
  assert.equal(result.primaryObservation.contentRangeExposed, undefined);
  assert.equal(
    routeProbe.shouldPreferAdaptiveExtensionOpfs({
      observation: result.primaryObservation,
      sizeBytes: 40 * 1024 * 1024,
    }),
    false,
  );
});

test('small-file routeProbe skip: skips <= 2 MiB known CORS-allowed files, preserves backup routes for dead-primary failover, and never skips unknown-size images or > 2 MiB files', async () => {
  assert.equal(routeProbe.ROUTE_PROBE_MIN_FILE_BYTES, 2 * 1024 * 1024);

  const mkTarget = (sources, variantMeta) => ({
    source: sources[0],
    url: sources[0].url,
    routes: sources.map(s => s.url),
    variant: {
      ...(variantMeta ? { metadata: variantMeta } : {}),
      delivery: { kind: 'file', sources },
    },
  });

  // 1. Known small file (512 KiB & exact 2 MiB) with CORS-allowed primary -> skips probe cleanly (0 fetches, 0 status flicker, backups intact)
  for (const sz of [512 * 1024, 2 * 1024 * 1024]) {
    let fetchCalls = 0;
    const statuses = [];
    const sources = [
      { id: 's-0', url: 'https://v11-cold.douyinvod.com/small.mp4', browser_fetch: 'allowed', size_bytes: sz },
      { id: 's-1', url: 'https://v26-cold.douyinvod.com/small.mp4', browser_fetch: 'allowed', size_bytes: sz },
    ];
    const target = mkTarget(sources);
    const out = await routeProbe.default(
      target,
      { type: 'video' },
      'douyin',
      {},
      new AbortController().signal,
      text => statuses.push(text),
      { fetchImpl: async () => { fetchCalls++; return rangedStreamResponse(64 * 1024, 1); } },
    );
    assert.equal(fetchCalls, 0, `expected 0 probe fetches for ${sz} B file`);
    assert.deepEqual(statuses, [], 'must not flash route-probing status when skipping small file');
    assert.equal(out.skippedSmallFileProbe, true, 'must flag skippedSmallFileProbe so transport arms bounded non-last-route failover');
    assert.equal(out.url, sources[0].url);
    assert.deepEqual(out.routes, [sources[0].url, sources[1].url], 'must preserve backup routes for transport failover');
  }

  // 2. Dead primary (403) after skipping routeProbe seamlessly fails over to backup route in real downloadBlob
  {
    const { downloadBlob } = await import('../src/downloads/blob.ts');
    const sources = [
      { id: 's-dead', url: 'https://dead.example.test/clip.mp4', browser_fetch: 'allowed', size_bytes: 1024 * 1024 },
      { id: 's-ok', url: 'https://ok.example.test/clip.mp4', browser_fetch: 'allowed', size_bytes: 1024 * 1024 },
    ];
    let probeCalls = 0;
    const target = await routeProbe.default(
      mkTarget(sources),
      { type: 'video' },
      'douyin',
      {},
      new AbortController().signal,
      undefined,
      { fetchImpl: async () => { probeCalls++; return rangedStreamResponse(64 * 1024, 1); } },
    );
    assert.equal(probeCalls, 0);

    const origFetch = globalThis.fetch;
    const origDoc = globalThis.document;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const seenUrls = [];
    try {
      globalThis.document = {
        createElement: () => ({ click() {}, remove() {}, set href(_) {}, set download(_) {} }),
        body: { appendChild() {} },
      };
      URL.createObjectURL = () => 'blob:failover-test';
      URL.revokeObjectURL = () => {};
      globalThis.fetch = async (url) => {
        seenUrls.push(String(url));
        if (String(url).includes('dead.example.test')) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response(new Uint8Array(4096).fill(0x2a), {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': '4096' },
        });
      };
      const snap = await downloadBlob(
        { id: 'failover-1', url: target.url, routes: target.routes, filename: 'clip.mp4' },
        new AbortController().signal,
        () => {},
      );
      assert.equal(snap.status, 'completed');
      assert.equal(snap.loaded, 4096);
      assert.deepEqual(seenUrls, [sources[0].url, sources[1].url]);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.document = origDoc;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  }

  // 3. NEVER skip unknown-size images (e.g. XHS overseas image / 15 MiB lossless PNG with size_bytes unset)
  {
    let fetchCalls = 0;
    const sources = [
      { id: 'img-domestic', url: 'https://sns-webpic-qc.xhscdn.com/photo.png', browser_fetch: 'allowed' },
      { id: 'img-overseas', url: 'https://sns-webpic-qc.rednotecdn.com/photo.png', browser_fetch: 'allowed' },
    ];
    const out = await routeProbe.default(
      mkTarget(sources),
      { type: 'image' },
      'xiaohongshu',
      {},
      new AbortController().signal,
      undefined,
      {
        fetchImpl: async (url) => {
          fetchCalls++;
          return rangedStreamResponse(64 * 1024, String(url).includes('rednotecdn') ? 1 : 20);
        },
      },
    );
    assert.equal(fetchCalls, 2, 'unknown-size image MUST still run routeProbe');
    assert.equal(out.source.id, 'img-overseas');
  }

  // 4. NEVER skip > 2 MiB (2 MiB + 1 byte), conflicting larger sibling source, non-CORS primary, or explicit options.probeBytes
  const mustProbeCases = [
    {
      name: '2 MiB + 1 byte',
      sources: [
        { id: 's0', url: 'https://a.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 2 * 1024 * 1024 + 1 },
        { id: 's1', url: 'https://b.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 2 * 1024 * 1024 + 1 },
      ],
      expectedFetches: 2,
    },
    {
      name: 'conflicting larger sibling source (> 2 MiB)',
      sources: [
        { id: 's0', url: 'https://a.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 1024 * 1024 },
        { id: 's1', url: 'https://b.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 12 * 1024 * 1024 },
      ],
      expectedFetches: 2,
    },
    {
      name: 'non-CORS primary ahead of CORS-allowed backup (<= 2 MiB)',
      sources: [
        { id: 's0', url: 'https://dispatch.example.test/v.mp4', browser_fetch: 'unknown', size_bytes: 512 * 1024 },
        { id: 's1', url: 'https://cdn.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 512 * 1024 },
      ],
      expectedFetches: 1,
    },
    {
      name: 'explicit options.probeBytes overrides small-file skip',
      sources: [
        { id: 's0', url: 'https://a.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 512 * 1024 },
        { id: 's1', url: 'https://b.example.test/v.mp4', browser_fetch: 'allowed', size_bytes: 512 * 1024 },
      ],
      options: { probeBytes: 128 * 1024 },
      expectedFetches: 2,
    },
  ];
  for (const tc of mustProbeCases) {
    let fetchCalls = 0;
    await routeProbe.default(
      mkTarget(tc.sources),
      { type: 'video' },
      'douyin',
      {},
      new AbortController().signal,
      undefined,
      {
        ...(tc.options || {}),
        fetchImpl: async () => {
          fetchCalls++;
          return rangedStreamResponse(64 * 1024, 1);
        },
      },
    );
    assert.equal(fetchCalls, tc.expectedFetches, `must probe for case: ${tc.name}`);
  }

  // 5. Blob transport smallRouteFailover: pre-header blackhole (5s) and trickle (<64KiB/1.5s) fail over cleanly while last route keeps full 30s
  {
    const { downloadBlob } = await import('../src/downloads/blob.ts');
    const origFetch = globalThis.fetch;
    const origDoc = globalThis.document;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const origDateNow = Date.now;
    let fakeNow = 2_000_000;
    const pendingTimers = new Map();
    let timerSeq = 0;
    try {
      globalThis.document = {
        createElement: () => ({ click() {}, remove() {}, set href(_) {}, set download(_) {} }),
        body: { appendChild() {} },
      };
      URL.createObjectURL = () => 'blob:small-failover-test';
      URL.revokeObjectURL = () => {};
      Date.now = () => fakeNow;
      globalThis.setTimeout = (fn, ms = 0) => {
        const id = ++timerSeq;
        pendingTimers.set(id, { fn, ms });
        return id;
      };
      globalThis.clearTimeout = (id) => pendingTimers.delete(id);
      const fireDelay = (ms) => {
        for (const [id, t] of [...pendingTimers]) {
          if (t.ms === ms) {
            pendingTimers.delete(id);
            t.fn();
          }
        }
      };

      // 5a) Pre-header blackhole on S0 switches at 5000ms to S1
      const s0 = 'https://slow-blackhole.example.test/clip.mp4';
      const s1 = 'https://fast-backup.example.test/clip.mp4';
      const seenA = [];
      globalThis.fetch = async (url, init) => {
        seenA.push(String(url));
        if (String(url) === s0) {
          return new Promise((_res, rej) => {
            init.signal.addEventListener('abort', () => rej(init.signal.reason || new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        return new Response(new Uint8Array(8192).fill(0x61), {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': '8192' },
        });
      };
      const runA = downloadBlob(
        { id: 'blob-sf-a', url: s0, routes: [s0, s1], filename: 'clip.mp4', smallRouteFailover: true },
        new AbortController().signal,
        () => {},
      );
      await new Promise(r => setImmediate(r));
      assert.ok([...pendingTimers.values()].some(t => t.ms === 5000), 'downloadBlob must arm 5000ms header timer on non-last route');
      fakeNow += 5000;
      fireDelay(5000);
      const snapA = await runA;
      assert.equal(snapA.status, 'completed');
      assert.equal(snapA.loaded, 8192);
      assert.deepEqual(seenA, [s0, s1]);

      // 5b) Trickle S0 (< 64 KiB within 1.5s) switches to slow last-route S1, which keeps full 30s and succeeds
      const seenB = [];
      let releaseS1LastChunk;
      globalThis.fetch = async (url) => {
        seenB.push(String(url));
        if (String(url) === s0) {
          let pulls = 0;
          return new Response(new ReadableStream({
            pull(ctrl) {
              pulls++;
              if (pulls === 1) ctrl.enqueue(new Uint8Array(16 * 1024).fill(0x11));
            },
          }), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(96 * 1024) } });
        }
        let pulls = 0;
        return new Response(new ReadableStream({
          async pull(ctrl) {
            pulls++;
            if (pulls === 1) {
              ctrl.enqueue(new Uint8Array(16 * 1024).fill(0x77));
              return;
            }
            if (pulls === 2) {
              await new Promise(r => { releaseS1LastChunk = r; });
              ctrl.enqueue(new Uint8Array(16 * 1024).fill(0x88));
              return;
            }
            ctrl.close();
          },
        }), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(32 * 1024) } });
      };
      const runB = downloadBlob(
        { id: 'blob-sf-b', url: s0, routes: [s0, s1], filename: 'clip.mp4', smallRouteFailover: true },
        new AbortController().signal,
        () => {},
      );
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      assert.ok([...pendingTimers.values()].some(t => t.ms === 1500), 'downloadBlob must arm 1500ms trickle timer on non-last route');
      fakeNow += 1500;
      fireDelay(1500);
      for (let k = 0; k < 6; k++) await new Promise(r => setImmediate(r));
      assert.ok(![...pendingTimers.values()].some(t => t.ms === 1500 || t.ms === 5000), 'last route S1 must NEVER arm short failover timers in Blob');
      assert.ok([...pendingTimers.values()].some(t => t.ms === 30000), 'last route S1 must keep full 30000ms idle timer in Blob');
      fakeNow += 10000;
      releaseS1LastChunk();
      const snapB = await runB;
      assert.equal(snapB.status, 'completed');
      assert.equal(snapB.loaded, 32 * 1024);
      assert.deepEqual(seenB, [s0, s1]);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.document = origDoc;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      Date.now = origDateNow;
    }
  }
});
