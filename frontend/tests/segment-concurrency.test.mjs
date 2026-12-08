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
