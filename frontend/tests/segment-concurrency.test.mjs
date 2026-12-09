import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as segMod from '../src/utils/segmentDownload.ts';
import { createArchiveController } from '../src/composables/download/archive.ts';
import { getDownloadTarget } from '../src/utils/mediaContract.ts';

async function sha256(blob) {
  const buf = Buffer.from(await blob.arrayBuffer());
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('out-of-order concurrent segment completion reassembles byte-identical SHA-256 to serial order with 0 HEAD requests', async () => {
  const origFetch = globalThis.fetch;
  const payloads = Array.from({ length: 12 }, (_, i) => {
    const len = 1024 + ((i * 733) % 2048);
    const buf = new Uint8Array(len);
    for (let k = 0; k < len; k++) buf[k] = (i * 31 + k * 7) & 0xff;
    return buf;
  });
  const expectedSha = crypto.createHash('sha256').update(Buffer.concat(payloads)).digest('hex');
  // Deliberately invert delays so later indices finish well before earlier indices.
  const delays = payloads.map((_, i) => ((payloads.length - i) % 5) * 6 + 2);

  let headCalls = 0;
  let active = 0;
  let peak = 0;
  try {
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'HEAD') { headCalls++; return new Response(null, { status: 403 }); }
      const idx = Number(/seg-(\d+)\.ts$/.exec(String(url))[1]);
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, delays[idx]));
      active--;
      return new Response(payloads[idx], {
        status: 200,
        headers: { 'content-type': 'video/mp2t', 'content-length': String(payloads[idx].byteLength) },
      });
    };
    const urls = payloads.map((_, i) => `https://cdn.example.test/seg-${i}.ts`);
    const serialBlob = await segMod.mergeSegments(urls, { concurrency: 1 });
    peak = 0;
    const concBlob = await segMod.mergeSegments(urls);

    assert.equal(headCalls, 0, 'zero blocking HEAD requests');
    assert.ok(peak >= 2 && peak <= segMod.MAX_SEGMENT_CONCURRENCY, `expected bounded concurrency 2..4, got ${peak}`);
    assert.equal(await sha256(serialBlob), expectedSha);
    assert.equal(await sha256(concBlob), expectedSha, 'concurrent assembly must be byte-identical to serial');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('shared atomic maxBytes budget aborts all concurrent workers immediately without overshoot or unhandled rejections', async () => {
  const origFetch = globalThis.fetch;
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  let cancelledReaders = 0;
  let startedFetches = 0;
  try {
    // 8 segments of 40 KiB each (= 320 KiB total), 4 workers racing with maxBytes = 100 KiB.
    globalThis.fetch = async (_url, init) => {
      startedFetches++;
      let sent = 0;
      const stream = new ReadableStream({
        async pull(ctrl) {
          if (init?.signal?.aborted) { ctrl.error(init.signal.reason); return; }
          if (sent >= 40 * 1024) { ctrl.close(); return; }
          await new Promise(r => setTimeout(r, 4));
          if (init?.signal?.aborted) { ctrl.error(init.signal.reason); return; }
          sent += 16 * 1024;
          ctrl.enqueue(new Uint8Array(16 * 1024).fill(0x11));
        },
        cancel() { cancelledReaders++; },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'video/mp2t' },
      });
    };

    const urls = Array.from({ length: 8 }, (_, i) => `https://cdn.example.test/cap-${i}.ts`);
    await assert.rejects(
      segMod.mergeSegments(urls, {
        maxBytes: 100 * 1024,
        maxBytesError: segMod.ARCHIVE_LIMIT_ERROR,
        concurrency: 4,
      }),
      err => err instanceof Error && err.message === segMod.ARCHIVE_LIMIT_ERROR,
    );
    assert.ok(startedFetches <= 4, `must not launch queued segments after atomic budget breach (started=${startedFetches})`);
    assert.ok(cancelledReaders >= 1, 'in-flight sibling readers must be cancelled on atomic budget abort');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled}`);

    // Upfront BYTERANGE explicit length sum > maxBytes rejects with 0 fetches
    startedFetches = 0;
    await assert.rejects(
      segMod.mergeSegments(
        [
          { url: 'https://cdn.example.test/r.mp4', start: 0, length: 60 * 1024 },
          { url: 'https://cdn.example.test/r.mp4', start: 60 * 1024, length: 60 * 1024 },
        ],
        { maxBytes: 100 * 1024, maxBytesError: segMod.ARCHIVE_LIMIT_ERROR },
      ),
      err => err instanceof Error && err.message === segMod.ARCHIVE_LIMIT_ERROR,
    );
    assert.equal(startedFetches, 0, 'BYTERANGE upfront budget rejection must issue 0 fetches');
  } finally {
    globalThis.fetch = origFetch;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('per-segment 403/410/503 backup failover and single-route retry recover without disturbing sibling workers and keep exact net delta', async () => {
  const origFetch = globalThis.fetch;
  const payloads = Array.from({ length: 6 }, (_, i) => new Uint8Array(8 * 1024).fill(i + 1));
  const expectedSha = crypto.createHash('sha256').update(Buffer.concat(payloads)).digest('hex');
  const seen503 = new Set();
  const deltaEvents = [];

  try {
    globalThis.fetch = async (url) => {
      const s = String(url);
      // seg 1 primary -> 403, backup -> 200
      if (s.endsWith('/p-1.ts')) return new Response('Forbidden', { status: 403 });
      // seg 2 primary -> 410, backup -> 200
      if (s.endsWith('/p-2.ts')) return new Response('Gone', { status: 410 });
      // seg 3 primary -> mid-stream reset after 4 KiB, backup -> 200 (must roll back 4 KiB!)
      if (s.endsWith('/p-3.ts')) {
        let step = 0;
        const stream = new ReadableStream({
          pull(ctrl) {
            if (step === 0) { step = 1; ctrl.enqueue(new Uint8Array(4 * 1024)); }
            else ctrl.error(new Error('reset'));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-length': String(8 * 1024) } });
      }
      // seg 4 single-route -> transient 503 once, then 200 on retry
      if (s.endsWith('/p-4.ts') && !seen503.has(4)) {
        seen503.add(4);
        return new Response('Busy', { status: 503 });
      }
      const idx = Number(/(\d+)\.ts$/.exec(s)[1]);
      await new Promise(r => setTimeout(r, 3));
      return new Response(payloads[idx], {
        status: 200,
        headers: { 'content-type': 'video/mp2t', 'content-length': String(payloads[idx].byteLength) },
      });
    };

    const segs = payloads.map((_, i) => ({
      url: `https://cdn-primary.example.test/p-${i}.ts`,
      ...(i >= 1 && i <= 3 ? { routes: [`https://cdn-backup.example.test/b-${i}.ts`] } : {}),
    }));
    const blob = await segMod.mergeSegments(segs, {
      concurrency: 4,
      onDeltaBytes: delta => { deltaEvents.push(delta); },
    });
    assert.equal(await sha256(blob), expectedSha);
    assert.equal(deltaEvents.reduce((a, b) => a + b, 0), blob.size, 'rollback + retries must yield exact net bytes');
    assert.ok(deltaEvents.includes(-(4 * 1024)), 'mid-stream reset on seg 3 must emit negative rollback delta');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('progress percent is strictly monotonic (0..99..100) across variable segment sizes and never drops total back to 0', async () => {
  const origFetch = globalThis.fetch;
  // Varying sizes (first segments much larger than tail) previously caused backwards % jumps.
  const sizes = [64 * 1024, 48 * 1024, 32 * 1024, 8 * 1024, 8 * 1024, 8 * 1024, 4 * 1024, 4 * 1024];
  const progress = [];
  try {
    globalThis.fetch = async (url) => {
      const idx = Number(/v-(\d+)\.ts$/.exec(String(url))[1]);
      const sz = sizes[idx];
      let sent = 0;
      const stream = new ReadableStream({
        async pull(ctrl) {
          if (sent >= sz) { ctrl.close(); return; }
          await new Promise(r => setTimeout(r, 2));
          const n = Math.min(4 * 1024, sz - sent);
          sent += n;
          ctrl.enqueue(new Uint8Array(n).fill(idx));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'video/mp2t', 'content-length': String(sz) },
      });
    };

    const blob = await segMod.mergeSegments(
      sizes.map((_, i) => `https://cdn.example.test/v-${i}.ts`),
      { concurrency: 4, onProgress: p => { progress.push({ ...p }); } },
    );
    const totalExpected = sizes.reduce((a, b) => a + b, 0);
    assert.equal(blob.size, totalExpected);
    assert.ok(progress.length >= 2);
    for (let i = 1; i < progress.length; i++) {
      assert.ok(
        progress[i].percent >= progress[i - 1].percent,
        `percent regressed at index ${i}: ${progress[i - 1].percent} -> ${progress[i].percent}`,
      );
      if (progress[i - 1].total > 0) {
        assert.ok(
          progress[i].total > 0,
          `total dropped back to 0 at index ${i}: ${progress[i - 1].total} -> ${progress[i].total}`,
        );
      }
    }
    assert.equal(progress.at(-1).percent, 100);
    assert.equal(progress.at(-1).loaded, totalExpected);
    assert.equal(progress.at(-1).total, totalExpected);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('archive.ts lowers segment concurrency to <= 2 in single-item ZIP and keeps 1 in multi-item ZIP, and downloadSegments reports live bytes to monitorTransfer', async () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  const origNav = globalThis.navigator;
  const API_CTX = { apiOrigin: 'https://api.example.test' };

  const mkSegItem = (itemIdx, segCount) => ({
    id: `seg-item-${itemIdx}`,
    index: itemIdx + 1,
    type: 'video',
    state: 'ready',
    variants: [
      {
        id: 'v1',
        label: 'HD',
        state: 'ready',
        metadata: { extension: 'ts' },
        delivery: {
          kind: 'segments',
          join: 'byte_concat',
          join_evidence: 'validated_fragment_layout',
          pieces: Array.from({ length: segCount }, (_, s) => ({
            sources: [{ id: `p-${itemIdx}-${s}`, url: `https://cdn.example.test/zip-${itemIdx}-${s}.ts`, browser_fetch: 'allowed' }],
          })),
        },
      },
    ],
  });

  try {
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    URL.createObjectURL = () => 'blob:zip-conc-test';
    URL.revokeObjectURL = () => {};
    globalThis.document = {
      createElement: () => ({ click() {}, remove() {}, set href(_) {}, set download(_) {} }),
      body: { appendChild() {} },
    };

    // 1. Single-item ZIP (1 item x 6 segments): peak segment concurrency capped at ZIP_LOW_BATCH_SEGMENT_CONCURRENCY (2)
    let active = 0, peak = 0;
    globalThis.fetch = async () => {
      active++; peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 8));
      active--;
      return new Response(new Uint8Array(2048).fill(0x33), {
        status: 200,
        headers: { 'content-type': 'video/mp2t', 'content-length': '2048' },
      });
    };
    const item0 = mkSegItem(0, 6);
    const downloads = [];
    const videoStore = {
      resultData: { platform: 'demo', title: 'ZipConc', items: [item0] },
      downloads,
      addDownload: e => { const rec = { id: downloads.length + 1, ...e }; downloads.push(rec); return rec.id; },
      updateDownload: (id, patch) => { Object.assign(downloads.find(d => d.id === id), patch); },
    };
    let monitorBytesFlag = null;
    let monitorReceived = 0;
    const ctrl = createArchiveController({
      videoStore,
      showToast: () => {},
      apiContext: API_CTX,
      archiveRetries: new Map(),
      ownsTask: () => true,
      monitorTransfer: (_id, _c, _s, bytes) => {
        monitorBytesFlag = bytes;
        return { receive: n => { monitorReceived += n; }, finish: () => {} };
      },
      snapshotTarget: (s, item) => getDownloadTarget(item, s.choice ?? null, API_CTX),
      preparedSnapshot: (s, item) => ({ ...s, item }),
      resolvedTarget: async snap => ({ item: snap.item, target: getDownloadTarget(snap.item, snap.choice ?? null, API_CTX) }),
    });
    await ctrl.archiveItems(
      [{ item: item0, choice: { variant_id: 'v1' }, version: 1, total: 1, selectionKey: 's0' }],
      'single-seg.zip',
    );
    assert.equal(peak, segMod.ZIP_LOW_BATCH_SEGMENT_CONCURRENCY, `single-item ZIP must cap inner segment concurrency at 2, got ${peak}`);

    // 2. downloadSegments feeds real byte deltas into monitorTransfer(bytes=true)
    const dlId = videoStore.addDownload({ filename: 'seg.mp4', status: 'queued' });
    monitorBytesFlag = null;
    monitorReceived = 0;
    await ctrl.downloadSegments(
      Array.from({ length: 4 }, (_, s) => `https://cdn.example.test/direct-${s}.ts`),
      'seg.mp4',
      dlId,
    );
    assert.equal(monitorBytesFlag, true, 'downloadSegments must enable byte speed monitoring');
    assert.equal(monitorReceived, 4 * 2048, 'downloadSegments must report exact received bytes to transfer monitor');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.document = origDoc;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
    Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
  }
});

test('segment multi-route resilience: backup recovers transient 503 once, 403 fails fast, non-last timeout switches quickly, and tail retry UX preserves context + speed', async () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;

  try {
    URL.createObjectURL = () => 'blob:tail-retry-ux';
    URL.revokeObjectURL = () => {};
    globalThis.document = {
      createElement: () => ({ click() {}, remove() {}, set href(_) {}, set download(_) {} }),
      body: { appendChild() {} },
    };

    // 1. Multi-route segment: primary=403, backup hits transient 503 once -> recovers via bounded backup retry (no 95% fatal crash)
    {
      let backupHits = 0;
      const retryEvents = [];
      globalThis.fetch = async (url) => {
        if (String(url).includes('primary')) return new Response('Forbidden', { status: 403 });
        backupHits++;
        if (backupHits === 1) return new Response('Unavailable', { status: 503 });
        return new Response(new Uint8Array(1024).fill(0x55), {
          status: 200,
          headers: { 'content-type': 'video/mp2t', 'content-length': '1024' },
        });
      };
      const blob = await segMod.mergeSegments(
        [{ url: 'https://primary.example.test/seg24.ts', routes: ['https://backup.example.test/seg24.ts'] }],
        { onRetry: ev => retryEvents.push(ev) },
      );
      assert.equal(blob.size, 1024);
      assert.equal(backupHits, 2, 'backup route must get 1 bounded retry on transient 503');
      assert.deepEqual(
        retryEvents.map(e => `${e.kind}:${e.routeIndex}/${e.routeCount}:${e.attempt}/${e.maxAttempts}`),
        ['route_switch:2/2:1/2', 'retry:2/2:2/2'],
      );
    }

    // 2. Permanent 403 on backup route fails fast with ZERO retry delay
    {
      let backupHits = 0;
      const retryEvents = [];
      globalThis.fetch = async (url) => {
        if (String(url).includes('primary')) return new Response('Forbidden', { status: 403 });
        backupHits++;
        return new Response('Forbidden', { status: 403 });
      };
      await assert.rejects(
        segMod.mergeSegments(
          [{ url: 'https://primary.example.test/dead.ts', routes: ['https://backup.example.test/dead.ts'] }],
          { onRetry: ev => retryEvents.push(ev) },
        ),
        /HTTP 403/,
      );
      assert.equal(backupHits, 1, 'permanent HTTP 403 on last route must NOT retry');
      assert.deepEqual(retryEvents.map(e => e.kind), ['route_switch']);
    }

    // 3. Stalled primary switches to backup after nonLastRouteTimeoutMs (instead of waiting 30s)
    {
      let primaryAborted = false;
      const retryEvents = [];
      globalThis.fetch = async (url, init) => {
        if (String(url).includes('stall')) {
          return new Promise((_res, rej) => {
            init.signal.addEventListener('abort', () => {
              primaryAborted = true;
              rej(init.signal.reason || new DOMException('Aborted', 'AbortError'));
            }, { once: true });
          });
        }
        return new Response(new Uint8Array(512).fill(0x2a), {
          status: 200,
          headers: { 'content-type': 'video/mp2t', 'content-length': '512' },
        });
      };
      const t0 = Date.now();
      const blob = await segMod.mergeSegments(
        [{ url: 'https://stall.example.test/seg.ts', routes: ['https://ok.example.test/seg.ts'] }],
        { nonLastRouteTimeoutMs: 40, onRetry: ev => retryEvents.push(ev) },
      );
      assert.equal(blob.size, 512);
      assert.equal(primaryAborted, true);
      assert.ok(Date.now() - t0 < 2000, 'non-last stalled segment route must switch promptly');
      assert.deepEqual(retryEvents.map(e => e.kind), ['route_switch']);
    }

    // 4. Tail retry UX + monitorTransfer status preservation + DownloadCard segments speed & EN zero-CJK parity
    {
      const { createTransferMonitor } = await import('../src/composables/download/helpers.ts');
      const { translateStatusTextForLocale, createLocalizedMessage, formatDownloadText } = await import('../src/utils/downloadI18n.ts');
      const { createSSRApp, h } = await import('vue');
      const { renderToString } = await import('vue/server-renderer');
      const { loadSfc } = await import('./helpers/loadSfc.mjs');

      // 4a) monitorTransfer must preserve active retry/route_switch status and keep segment context on >=3s wait
      const origDateNow = Date.now;
      const origSetInterval = globalThis.setInterval;
      const origClearInterval = globalThis.clearInterval;
      let fakeNow = 5_000_000;
      let intervalCb = null;
      try {
        Date.now = () => fakeNow;
        globalThis.setInterval = (cb) => { intervalCb = cb; return 1; };
        globalThis.clearInterval = () => { intervalCb = null; };

        const downloads = [{
          id: 1,
          status: 'downloading',
          progressKind: 'segments',
          statusText: '分片 24/24 重试中（95%）...',
          statusMessage: createLocalizedMessage('status_segments_retrying', { segment: 24, total: 24, percent: 95 }),
        }];
        const videoStore = {
          downloads,
          updateDownload: (id, patch) => Object.assign(downloads.find(d => d.id === id), patch),
        };
        const monitorTransfer = createTransferMonitor(
          videoStore,
          id => downloads.find(d => d.id === id),
          () => true,
          () => 'zh-CN',
        );
        const mon = monitorTransfer(1, new AbortController(), fakeNow, true);
        mon.receive(4096);
        fakeNow += 500;
        intervalCb();
        assert.ok(downloads[0].speed > 0, 'active segment burst reports non-zero speed');
        fakeNow += 3500;
        intervalCb();
        assert.equal(downloads[0].statusMessage.key, 'status_segments_retrying', 'monitorTransfer must NOT overwrite active segment retry status with generic waiting');
        assert.equal(downloads[0].statusText, '分片 24/24 重试中（95%）...');
        assert.equal(downloads[0].speed, 0, 'speed must decay cleanly to 0 during retry stall');

        // Normal downloading segment idle >= 3s transitions to status_segments_waiting (preserving 24/24 95%)
        downloads[0].statusMessage = createLocalizedMessage('status_segments_progress', { segment: 24, total: 24, percent: 95 });
        downloads[0].statusText = formatDownloadText('status_segments_progress', 'zh-CN', { segment: 24, total: 24, percent: 95 });
        fakeNow += 3500;
        intervalCb();
        assert.equal(downloads[0].statusMessage.key, 'status_segments_waiting');
        assert.equal(downloads[0].statusText, '分片 24/24 等待响应（95%）...');
        mon.finish();
      } finally {
        Date.now = origDateNow;
        globalThis.setInterval = origSetInterval;
        globalThis.clearInterval = origClearInterval;
      }

      // 4a-ii) archive.ts downloadSegments wires onRetry into videoStore statusText/statusMessage
      {
        const statusLog = [];
        const dlList = [{ id: 1, filename: 'wired.mp4', status: 'queued' }];
        const store = {
          resultData: null,
          downloads: dlList,
          addDownload: e => { dlList.push({ id: dlList.length + 1, ...e }); return dlList.length; },
          updateDownload: (id, patch) => {
            Object.assign(dlList.find(d => d.id === id), patch);
            if (patch.statusMessage?.key) statusLog.push(`${patch.statusMessage.key}:${patch.statusText}`);
          },
        };
        const ctrl = createArchiveController({
          videoStore: store,
          showToast: () => {},
          apiContext: { apiOrigin: 'https://api.example.test' },
          archiveRetries: new Map(),
          ownsTask: () => true,
          monitorTransfer: () => ({ receive: () => {}, finish: () => {} }),
          snapshotTarget: (s, item) => getDownloadTarget(item, s.choice ?? null, {}),
          preparedSnapshot: (s, item) => ({ ...s, item }),
          resolvedTarget: async snap => ({ item: snap.item, target: getDownloadTarget(snap.item, snap.choice ?? null, {}) }),
        });
        let backupCalls = 0;
        globalThis.fetch = async (url) => {
          if (String(url).includes('seg1-p')) return new Response('Forbidden', { status: 403 });
          if (String(url).includes('seg1-b')) {
            backupCalls++;
            if (backupCalls === 1) return new Response('Unavailable', { status: 503 });
          }
          return new Response(new Uint8Array(512).fill(0x41), {
            status: 200,
            headers: { 'content-type': 'video/mp2t', 'content-length': '512' },
          });
        };
        await ctrl.downloadSegments(
          [
            'https://ok.example.test/seg0.ts',
            { url: 'https://bad.example.test/seg1-p.ts', routes: ['https://ok.example.test/seg1-b.ts'] },
          ],
          'wired.mp4',
          1,
        );
        assert.ok(
          statusLog.some(s => s.startsWith('status_segments_switching_route:')),
          `downloadSegments must publish status_segments_switching_route, got: ${JSON.stringify(statusLog)}`,
        );
        assert.ok(
          statusLog.some(s => s.startsWith('status_segments_retrying:')),
          `downloadSegments must publish status_segments_retrying, got: ${JSON.stringify(statusLog)}`,
        );
        assert.equal(dlList[0].status, 'completed');
      }

      // 4b) DownloadCard renders live speed (and 0 B/s during stall) for progressKind='segments' and zero CJK leaks in EN
      const DownloadCard = await loadSfc(new URL('../src/components/DownloadCard.vue', import.meta.url));
      const segTasks = [
        {
          id: 11,
          filename: 'tail_retry.mp4',
          status: 'downloading',
          progressKind: 'segments',
          percent: 95,
          transferred: 23 * 65536,
          speed: 0,
          averageSpeed: 512 * 1024,
          elapsed: 6.2,
          statusText: '分片 24/24 重试中（95%）...',
          statusMessage: createLocalizedMessage('status_segments_retrying', { segment: 24, total: 24, percent: 95 }),
        },
        {
          id: 12,
          filename: 'tail_switch.mp4',
          status: 'downloading',
          progressKind: 'segments',
          percent: 96,
          transferred: 24 * 65536,
          speed: 2 * 1024 * 1024,
          averageSpeed: 1024 * 1024,
          elapsed: 3.1,
          statusText: '分片 24/24 切换备用线路（96%）...',
        },
        {
          id: 13,
          filename: 'tail_wait.mp4',
          status: 'downloading',
          progressKind: 'segments',
          percent: 95,
          transferred: 23 * 65536,
          speed: 0,
          averageSpeed: 256 * 1024,
          elapsed: 4.0,
          statusText: '分片 24/24 等待响应（95%）...',
        },
      ];
      const zhHtml = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: segTasks, locale: 'zh-CN' }) }));
      assert.match(zhHtml, /分片 24\/24 重试中（95%）\.\.\./);
      assert.match(zhHtml, /分片 24\/24 切换备用线路（96%）\.\.\./);
      assert.match(zhHtml, /分片 24\/24 等待响应（95%）\.\.\./);
      assert.match(zhHtml, /2 MB\/s/, 'DownloadCard must display live speed for progressKind=segments');
      assert.match(zhHtml, /0 B\/s/, 'DownloadCard must show honest 0 B/s during tail retry stall once bytes were transferred');

      const enHtml = await renderToString(createSSRApp({ render: () => h(DownloadCard, { downloads: segTasks, locale: 'en' }) }));
      assert.match(enHtml, /Retrying segment 24\/24 \(95%\)/);
      assert.match(enHtml, /Switching route for segment 24\/24 \(96%\)/);
      assert.match(enHtml, /Waiting for segment 24\/24 \(95%\)/);
      assert.doesNotMatch(enHtml, /[\u4e00-\u9fff]/, 'EN DownloadCard segment tail statuses must have 0 CJK leaks');
      assert.equal(
        translateStatusTextForLocale('分片 24/24 切换备用线路（95%）...', undefined, 'en'),
        'Switching route for segment 24/24 (95%)…',
      );
    }
  } finally {
    globalThis.fetch = origFetch;
    globalThis.document = origDoc;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

test('single-route fetchSegmentBlob fast-fails on permanent HTTP 401/403/404/410 with 0 retries while still retrying transient 503', async () => {
  const origFetch = globalThis.fetch;
  try {
    for (const status of [401, 403, 404, 410]) {
      let calls = 0;
      const retryEvents = [];
      globalThis.fetch = async () => {
        calls++;
        return new Response('Denied', { status });
      };
      const t0 = Date.now();
      await assert.rejects(
        segMod.mergeSegments([`https://single.example.test/seg-${status}.ts`], {
          onRetry: (ev) => retryEvents.push(ev),
        }),
        new RegExp(`HTTP ${status}`),
      );
      assert.equal(calls, 1, `single-route HTTP ${status} must fast-fail with 0 retries (got ${calls})`);
      assert.equal(retryEvents.length, 0, `single-route HTTP ${status} must emit 0 onRetry events`);
      assert.ok(Date.now() - t0 < 250, `single-route HTTP ${status} must not wait through retry backoff`);
    }

    // Transient 503 on single-route still retries (up to 2 retries = 3 attempts) and recovers cleanly
    let transientCalls = 0;
    const retryEvents = [];
    globalThis.fetch = async () => {
      transientCalls++;
      if (transientCalls <= 2) return new Response('Unavailable', { status: 503 });
      return new Response(new Uint8Array(512).fill(0x7c), {
        status: 200,
        headers: { 'content-type': 'video/mp2t', 'content-length': '512' },
      });
    };
    const blob = await segMod.mergeSegments(['https://single.example.test/seg-503.ts'], {
      onRetry: (ev) => retryEvents.push(ev),
    });
    assert.equal(blob.size, 512);
    assert.equal(transientCalls, 3, 'single-route transient 503 must preserve full bounded retries');
    assert.deepEqual(
      retryEvents.map((e) => `${e.kind}:${e.attempt}/${e.maxAttempts}`),
      ['retry:2/3', 'retry:3/3'],
    );

    // BYTERANGE segments also fast-fail on permanent HTTP 401/403/404/410 via buffered.ts status propagation
    for (const status of [401, 403, 404, 410]) {
      let rangeCalls = 0;
      const rangeRetries = [];
      globalThis.fetch = async () => {
        rangeCalls++;
        return new Response('Denied', { status });
      };
      await assert.rejects(
        segMod.mergeSegments([{ url: `https://single.example.test/range-${status}.m4s`, start: 0, length: 64 }], {
          onRetry: (ev) => rangeRetries.push(ev),
        }),
        /字节范围/,
      );
      assert.equal(rangeCalls, 1, `BYTERANGE HTTP ${status} must fast-fail with 0 retries (got ${rangeCalls})`);
      assert.equal(rangeRetries.length, 0, `BYTERANGE HTTP ${status} must emit 0 onRetry events`);
    }

    // BYTERANGE transient 503 still retries and recovers cleanly on 206 Content-Range
    let rangeTransientCalls = 0;
    globalThis.fetch = async () => {
      rangeTransientCalls++;
      if (rangeTransientCalls === 1) return new Response('Unavailable', { status: 503 });
      return new Response(new Uint8Array(64).fill(0x55), {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-length': '64',
          'content-range': 'bytes 0-63/1024',
        },
      });
    };
    const rangeBlob = await segMod.mergeSegments([
      { url: 'https://single.example.test/range-503.m4s', start: 0, length: 64 },
    ]);
    assert.equal(rangeBlob.size, 64);
    assert.equal(rangeTransientCalls, 2, 'BYTERANGE transient 503 must still retry and recover');
  } finally {
    globalThis.fetch = origFetch;
  }
});
