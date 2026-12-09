import test from "node:test";
import assert from "node:assert/strict";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import {
  SAVE_PICKER_IDLE_STATUS_MS,
  SAVE_PICKER_SPEED_TICK_MS,
  SAVE_PICKER_SPEED_WINDOW_MS,
  createSavePickerSpeedTracker,
  tryRunSavePickerTransfer,
} from "../src/composables/download/savePickerTransfer.ts";
import { syncWebSaveFilePickerPreference } from "../src/downloads/saveFilePicker.ts";
import { formatDownloadText } from "../src/utils/downloadI18n.ts";
import { loadSfc } from "./helpers/loadSfc.mjs";

test("createSavePickerSpeedTracker computes steady sliding-window speed without bucket drift, decays to exact 0 B/s on stall, and reports honest post-stall trickle", () => {
  // 1. Steady 4 MiB/s with high-frequency 16ms chunks over 10s (verifies bucket start timestamp never drifts)
  {
    const t0 = 1_000_000;
    const tracker = createSavePickerSpeedTracker(t0);
    let loaded = 0;
    const chunkBytes = 64 * 1024; // 64 KiB every 16ms = 4 MiB/s
    for (let ms = 16; ms <= 10_000; ms += 16) {
      loaded += chunkBytes;
      tracker.recordLoaded(loaded, t0 + ms);
    }
    const snap = tracker.snapshot(t0 + 10_000);
    const expectedBps = 4 * 1024 * 1024;
    assert.ok(
      Math.abs(snap.speed - expectedBps) / expectedBps < 0.05,
      `steady 4 MiB/s stream must stay within 5% of true rate (got ${snap.speed} vs ${expectedBps})`,
    );
    assert.ok(Math.abs(snap.averageSpeed - expectedBps) / expectedBps < 0.05);

    // Immediately stall for 2.1s -> speed MUST decay all the way to exact 0 B/s
    const midStall = tracker.snapshot(t0 + 11_000);
    assert.ok(midStall.speed > 0 && midStall.speed < snap.speed, "speed must decay monotonically during partial stall");
    const fullStall = tracker.snapshot(t0 + 12_050);
    assert.equal(fullStall.speed, 0, "live speed must reach exact 0 B/s once sliding window expires");
    assert.ok(fullStall.averageSpeed > 0, "cumulative averageSpeed remains preserved separately from live speed");
  }

  // 2. Huge initial burst -> long stall -> tiny 1 KiB trickle (must NOT inflate to cumulative average or 1ms spike)
  {
    const t0 = 2_000_000;
    const tracker = createSavePickerSpeedTracker(t0);
    const burstBytes = 10 * 1024 * 1024; // 10 MiB burst in first 1s
    tracker.recordLoaded(burstBytes, t0 + 1_000);
    assert.equal(tracker.snapshot(t0 + 1_000).speed, burstBytes);

    // Stall for 10s
    const stalled = tracker.snapshot(t0 + 11_000);
    assert.equal(stalled.speed, 0, "10s stall must show exact 0 B/s");
    assert.equal(stalled.idleMs, 10_000);

    // 1 KiB trickle arrives at t0 + 11_001 -> honest 512 B/s over 2s window (NOT ~950 KB/s cumulative average!)
    tracker.recordLoaded(burstBytes + 1024, t0 + 11_001);
    const trickle = tracker.snapshot(t0 + 11_001);
    assert.equal(trickle.speed, 1024 / (SAVE_PICKER_SPEED_WINDOW_MS / 1000));
    assert.ok(
      trickle.speed < 2048,
      `post-stall 1 KiB trickle must report ~512 B/s, never inflated cumulative average (got ${trickle.speed})`,
    );
    assert.equal(trickle.idleMs, 0);
  }

  // 3. Backward clock skew never produces NaN, Infinity, or negative metrics
  {
    const t0 = 3_000_000;
    const tracker = createSavePickerSpeedTracker(t0);
    tracker.recordLoaded(1024 * 1024, t0 + 1_000);
    const skewed = tracker.snapshot(t0 - 5_000);
    assert.ok(Number.isFinite(skewed.speed) && skewed.speed >= 0);
    assert.ok(Number.isFinite(skewed.averageSpeed) && skewed.averageSpeed >= 0);
    assert.ok(Number.isFinite(skewed.elapsed) && skewed.elapsed >= 0);
    assert.ok(Number.isFinite(skewed.idleMs) && skewed.idleMs >= 0);
  }
});

test("tryRunSavePickerTransfer decays speed honestly to 0 B/s on stall, hides stale ETA, transitions to waiting status, restores on resume, and leaks 0 intervals", async () => {
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origPicker = globalThis.showSaveFilePicker;

  let fakeNow = 10_000_000;
  const activeTimers = new Map();
  let nextTimerId = 1;
  const fireIntervals = () => {
    for (const entry of [...activeTimers.values()]) {
      entry.cb();
    }
  };

  try {
    syncWebSaveFilePickerPreference(true);
    Date.now = () => fakeNow;
    globalThis.setInterval = (cb, ms) => {
      const id = nextTimerId++;
      activeTimers.set(id, { cb, ms });
      return id;
    };
    globalThis.clearInterval = (id) => {
      activeTimers.delete(id);
    };

    const writtenChunks = [];
    let writableClosed = false;
    globalThis.showSaveFilePicker = async () => ({
      name: "demo.mp4",
      async createWritable() {
        return {
          async write(chunk) {
            writtenChunks.push(new Uint8Array(chunk));
          },
          async close() {
            writableClosed = true;
          },
          async abort() {},
        };
      },
    });

    const totalSize = 8 * 1024 * 1024;
    let streamController;
    const stream = new ReadableStream({
      start(ctrl) {
        streamController = ctrl;
      },
    });
    globalThis.fetch = async () =>
      new Response(stream, {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(totalSize),
          "content-encoding": "identity",
        },
      });

    const controller = new AbortController();
    const downloads = [{ id: 1, filename: "demo.mp4", status: "preparing", abortController: controller }];
    const videoStore = {
      downloads,
      updateDownload: (id, patch) => {
        Object.assign(downloads.find((d) => d.id === id), patch);
      },
    };
    const deliveryTasks = new Map([["del-1", 1]]);
    const toasts = [];
    const locale = "zh-CN";
    const deps = {
      videoStore,
      getLocale: () => locale,
      t: (key, params) => formatDownloadText(key, locale, params),
      showToast: (msg) => toasts.push(msg),
      ownsTask: (id, ctrl) => downloads.find((d) => d.id === id)?.abortController === ctrl,
      deliveryTasks,
    };

    const runPromise = tryRunSavePickerTransfer(
      {
        url: "https://cdn.example.test/demo.mp4",
        filename: "demo.mp4",
        downloadId: 1,
        deliveryId: "del-1",
        controller,
        savePickerCtx: {
          routes: ["https://cdn.example.test/demo.mp4"],
          resultVersion: 1,
          selectedUrl: "https://cdn.example.test/demo.mp4",
          formatMime: "video/mp4",
          sources: [{ id: "s0", url: "https://cdn.example.test/demo.mp4", size_bytes: totalSize }],
        },
      },
      deps,
    );

    // Wait for stream setup & ticker registration
    for (let i = 0; i < 30 && (!streamController || activeTimers.size === 0); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(activeTimers.size, 1, "savePickerTransfer must register 1 live speed ticker");
    assert.equal([...activeTimers.values()][0].ms, SAVE_PICKER_SPEED_TICK_MS);

    // Phase 1: 2 MiB burst at t+1s -> active speed ~2 MiB/s + valid ETA in DownloadCard
    fakeNow += 1_000;
    streamController.enqueue(new Uint8Array(2 * 1024 * 1024).fill(0x21));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(downloads[0].status, "downloading");
    assert.equal(downloads[0].statusMessage.key, "status_save_picker_writing");
    assert.ok(downloads[0].speed >= 1.9 * 1024 * 1024, `expected ~2 MiB/s active speed, got ${downloads[0].speed}`);

    const DownloadCard = await loadSfc(new URL("../src/components/DownloadCard.vue", import.meta.url));
    const activeHtml = await renderToString(
      createSSRApp({ render: () => h(DownloadCard, { downloads: [{ ...downloads[0] }], locale: "zh-CN" }) }),
    );
    assert.match(activeHtml, /2 MB\/s/);
    assert.match(activeHtml, /data-download-eta/, "active save_picker transfer with exact total renders honest ETA");

    // Phase 2: Mid-stream stall — advance clock by 2.5s (past 2s sliding window) and fire ticks
    fakeNow += 500;
    fireIntervals();
    assert.ok(downloads[0].speed > 0 && downloads[0].speed < 2 * 1024 * 1024, "speed decays smoothly at +0.5s stall");

    fakeNow += 2_000; // total 2.5s without chunks -> window empty -> exact 0 B/s!
    fireIntervals();
    assert.equal(downloads[0].speed, 0, "stalled save_picker transfer must decay honestly to exact 0 B/s");
    assert.ok(downloads[0].averageSpeed > 0, "averageSpeed still reflects cumulative average");

    const stalledHtml = await renderToString(
      createSSRApp({ render: () => h(DownloadCard, { downloads: [{ ...downloads[0] }], locale: "zh-CN" }) }),
    );
    assert.match(stalledHtml, /0 B\/s/, "DownloadCard must display 0 B/s during save_picker stall");
    assert.doesNotMatch(stalledHtml, /data-download-eta/, "DownloadCard must hide stale ETA when speed decays to 0 B/s");

    // Phase 2b: Reach >= 3s idle -> status transitions to status_waiting_data (both ZH and EN)
    fakeNow += SAVE_PICKER_IDLE_STATUS_MS;
    fireIntervals();
    assert.equal(downloads[0].speed, 0);
    assert.equal(downloads[0].statusMessage.key, "status_waiting_data");
    const waitingEnHtml = await renderToString(
      createSSRApp({ render: () => h(DownloadCard, { downloads: [{ ...downloads[0] }], locale: "en" }) }),
    );
    assert.match(waitingEnHtml, /Waiting for data/);
    assert.match(waitingEnHtml, /0 B\/s/);

    // Phase 3: Resume with a 4 KiB trickle chunk -> restores status_save_picker_writing & honest 2 KB/s (not inflated avg!)
    fakeNow += 100;
    streamController.enqueue(new Uint8Array(4 * 1024).fill(0x22));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(downloads[0].statusMessage.key, "status_save_picker_writing");
    assert.equal(downloads[0].speed, 2 * 1024, "post-stall 4 KiB chunk must report honest 2 KB/s over 2s window");

    // Phase 4: Finish remaining bytes and close stream -> completed + 0 active intervals
    fakeNow += 1_000;
    const remaining = totalSize - (2 * 1024 * 1024 + 4 * 1024);
    streamController.enqueue(new Uint8Array(remaining).fill(0x23));
    streamController.close();
    const handled = await runPromise;

    assert.equal(handled, true);
    assert.equal(writableClosed, true);
    assert.equal(downloads[0].status, "completed");
    assert.equal(downloads[0].speed, 0);
    assert.equal(downloads[0].loaded, totalSize);
    assert.equal(activeTimers.size, 0, "completed savePickerTransfer must clear its interval cleanly");
    assert.equal(toasts.length, 1);

    // Phase 5: Cancellation, CORS fallback (return false), and ownership loss all clear intervals with 0 residue
    for (const mode of ["cancel", "fallback", "ownership_lost"]) {
      const c2 = new AbortController();
      const dlRow = { id: 2, filename: "err.mp4", status: "preparing", abortController: c2 };
      const store2 = {
        downloads: [dlRow],
        updateDownload: (_id, patch) => Object.assign(dlRow, patch),
      };
      let rejectFetch;
      globalThis.fetch = async (_url, init) => {
        if (mode === "fallback") {
          throw new TypeError("Failed to fetch");
        }
        return new Promise((_res, rej) => {
          rejectFetch = rej;
          init.signal.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")), { once: true });
        });
      };
      const p2 = tryRunSavePickerTransfer(
        {
          url: "https://cdn.example.test/err.mp4",
          filename: "err.mp4",
          downloadId: 2,
          deliveryId: "del-2",
          controller: c2,
          savePickerCtx: {
            routes: ["https://cdn.example.test/err.mp4"],
            resultVersion: 1,
            selectedUrl: "https://cdn.example.test/err.mp4",
          },
        },
        {
          videoStore: store2,
          getLocale: () => "en",
          t: (key, params) => formatDownloadText(key, "en", params),
          showToast: () => {},
          ownsTask: (_id, ctrl) => dlRow.abortController === ctrl,
          deliveryTasks: new Map([["del-2", 2]]),
        },
      );
      if (mode === "cancel") {
        for (let i = 0; i < 20 && activeTimers.size === 0; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        c2.abort();
      } else if (mode === "ownership_lost") {
        for (let i = 0; i < 20 && activeTimers.size === 0; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        dlRow.abortController = new AbortController();
        fireIntervals();
        assert.equal(activeTimers.size, 0, "lost ownership must stop ticker on next tick");
        rejectFetch(new Error("abandoned"));
      }
      const res2 = await p2;
      assert.equal(activeTimers.size, 0, `mode=${mode} must leave 0 active intervals`);
      if (mode === "fallback") {
        assert.equal(res2, false);
        assert.equal(dlRow.speed, 0);
        assert.equal(dlRow.savePath, undefined);
      } else if (mode === "cancel") {
        assert.equal(res2, true);
        assert.equal(dlRow.status, "cancelled");
        assert.equal(dlRow.speed, 0);
      } else {
        assert.equal(res2, true);
      }
    }

    // Phase 6: Non-finite windowMs/startedAt sanitization, immediate abort ticker cleanup during pending writable.abort(),
    // and monotonic completion elapsed under backward clock skew
    {
      const nanTracker = createSavePickerSpeedTracker(1_000, { windowMs: Number.NaN });
      nanTracker.recordLoaded(2048, 2_000);
      assert.equal(nanTracker.snapshot(2_000).speed, 2048);
      assert.equal(nanTracker.snapshot(10_000).speed, 0);

      // Abort while writable.abort() is still pending: ticker clears immediately and never reverts status to downloading
      let resolveAbortWritable;
      const abortWritableStarted = new Promise((r) => {
        globalThis.showSaveFilePicker = async () => ({
          name: "cancel-slow.mp4",
          async createWritable() {
            return {
              async write() {},
              async close() {},
              abort() {
                r();
                return new Promise((done) => {
                  resolveAbortWritable = done;
                });
              },
            };
          },
        });
      });
      let slowStreamCtrl;
      globalThis.fetch = async (_u, init) =>
        new Response(
          new ReadableStream({
            start(c) {
              slowStreamCtrl = c;
              init.signal.addEventListener(
                "abort",
                () => {
                  try {
                    c.error(new DOMException("Aborted", "AbortError"));
                  } catch {}
                },
                { once: true },
              );
            },
          }),
          {
            status: 200,
            headers: { "content-type": "video/mp4", "content-length": "4096" },
          },
        );
      const abortCtrl = new AbortController();
      const abortRow = { id: 3, filename: "cancel-slow.mp4", status: "preparing", abortController: abortCtrl };
      const abortPromise = tryRunSavePickerTransfer(
        {
          url: "https://cdn.example.test/cancel-slow.mp4",
          filename: "cancel-slow.mp4",
          downloadId: 3,
          deliveryId: "del-3",
          controller: abortCtrl,
          savePickerCtx: {
            routes: ["https://cdn.example.test/cancel-slow.mp4"],
            resultVersion: 1,
            selectedUrl: "https://cdn.example.test/cancel-slow.mp4",
          },
        },
        {
          videoStore: {
            downloads: [abortRow],
            updateDownload: (_id, patch) => Object.assign(abortRow, patch),
          },
          getLocale: () => "en",
          t: (key, params) => formatDownloadText(key, "en", params),
          showToast: () => {},
          ownsTask: (_id, ctrl) => abortRow.abortController === ctrl,
          deliveryTasks: new Map([["del-3", 3]]),
        },
      );
      for (let i = 0; i < 30 && (!slowStreamCtrl || activeTimers.size === 0); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      slowStreamCtrl.enqueue(new Uint8Array(512).fill(0x33));
      await new Promise((r) => setTimeout(r, 15));
      abortCtrl.abort();
      abortRow.status = "cancelled";
      assert.equal(activeTimers.size, 0, "abort event must stop ticker immediately even before writable.abort() resolves");
      fireIntervals();
      assert.equal(abortRow.status, "cancelled", "cancelled row must never revert to downloading");
      await abortWritableStarted;
      resolveAbortWritable();
      assert.equal(await abortPromise, true);
      assert.equal(abortRow.status, "cancelled");

      // Backward clock skew right before completion preserves monotonic elapsed & honest averageSpeed
      fakeNow = 20_000_000;
      globalThis.showSaveFilePicker = async () => ({
        name: "skew.mp4",
        async createWritable() {
          return {
            async write() {},
            async close() {
              fakeNow = 19_990_000; // NTP clock step backward by 10s
            },
            async abort() {},
          };
        },
      });
      let skewCtrl;
      globalThis.fetch = async () =>
        new Response(
          new ReadableStream({
            start(c) {
              skewCtrl = c;
            },
          }),
          {
            status: 200,
            headers: { "content-type": "video/mp4", "content-length": "10000" },
          },
        );
      const skewAbort = new AbortController();
      const skewRow = { id: 4, filename: "skew.mp4", status: "preparing", abortController: skewAbort };
      const skewPromise = tryRunSavePickerTransfer(
        {
          url: "https://cdn.example.test/skew.mp4",
          filename: "skew.mp4",
          downloadId: 4,
          deliveryId: "del-4",
          controller: skewAbort,
          savePickerCtx: {
            routes: ["https://cdn.example.test/skew.mp4"],
            resultVersion: 1,
            selectedUrl: "https://cdn.example.test/skew.mp4",
          },
        },
        {
          videoStore: {
            downloads: [skewRow],
            updateDownload: (_id, patch) => Object.assign(skewRow, patch),
          },
          getLocale: () => "en",
          t: (key, params) => formatDownloadText(key, "en", params),
          showToast: () => {},
          ownsTask: (_id, ctrl) => skewRow.abortController === ctrl,
          deliveryTasks: new Map([["del-4", 4]]),
        },
      );
      for (let i = 0; i < 30 && !skewCtrl; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      fakeNow = 20_010_000; // 10s elapsed
      skewCtrl.enqueue(new Uint8Array(10_000).fill(0x44));
      skewCtrl.close();
      assert.equal(await skewPromise, true);
      assert.equal(skewRow.status, "completed");
      assert.equal(skewRow.elapsed, 10, "completion elapsed must remain monotonic under backward clock skew");
      assert.equal(skewRow.averageSpeed, 1000, "completion averageSpeed must stay honest under backward clock skew");
      assert.equal(activeTimers.size, 0);
    }
  } finally {
    syncWebSaveFilePickerPreference(false);
    globalThis.fetch = origFetch;
    Date.now = origDateNow;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    if (origPicker === undefined) delete globalThis.showSaveFilePicker;
    else globalThis.showSaveFilePicker = origPicker;
  }
});
