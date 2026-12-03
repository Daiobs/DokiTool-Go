// Inspect the production import graph, not a warmed developer browser.
// This is a transfer-size regression guard, not an LCP/weak-network benchmark.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const dist = new URL('../dist/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('.vite/manifest.json', dist), 'utf8'));
const keys = new Set();
const files = new Set(['index.html']);
function visit(key) {
  if (keys.has(key)) return;
  keys.add(key);
  const entry = manifest[key];
  assert.ok(entry, `Missing manifest entry: ${key}`);
  for (const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) files.add(file);
  for (const dependency of entry.imports ?? []) visit(dependency);
}
visit('index.html');
const resultKey = 'src/components/ResultSection.vue';
const zipKey = Object.keys(manifest).find(key => manifest[key].name === 'jszip.min');
const youtubeHelperKey = 'src/utils/youtubeHelperCore.js';
const youtubeHelperChunkKey = manifest[youtubeHelperKey]
  ? youtubeHelperKey
  : Object.keys(manifest).find(key => manifest[key].name === 'youtubeHelperCore');
const youtubeValidationKey = 'src/utils/youtube/helperValidation.js';
const youtubeValidationChunkKey = manifest[youtubeValidationKey]
  ? youtubeValidationKey
  : Object.keys(manifest).find(key => manifest[key].name === 'helperValidation');
const mediaDownloadKey = 'src/composables/useMediaDownload.ts';
const mediaDownloadChunkKey = manifest[mediaDownloadKey]
  ? mediaDownloadKey
  : Object.keys(manifest).find(key => manifest[key].name === 'useMediaDownload');
const downloadCardKey = 'src/components/DownloadCard.vue';
const extensionModalKey = 'src/components/ExtensionDownloadModal.vue';
assert.ok(manifest[resultKey]?.isDynamicEntry, 'Result UI must remain an independent async chunk');
assert.ok(zipKey && manifest[zipKey].isDynamicEntry, 'ZIP must remain an independent async chunk');
assert.equal(
  youtubeHelperChunkKey,
  undefined,
  'Heavy youtubeHelperCore.js must stay out of Web SPA dist entirely (extension-only)',
);
assert.ok(
  youtubeValidationChunkKey && manifest[youtubeValidationChunkKey]?.isDynamicEntry,
  'YouTube helperValidation must remain an independent async chunk',
);
assert.ok(mediaDownloadChunkKey && manifest[mediaDownloadChunkKey]?.isDynamicEntry, 'Media download composable must remain an independent async chunk');
assert.ok(manifest[downloadCardKey]?.isDynamicEntry, 'Download card UI must remain an independent async chunk');
assert.ok(manifest[extensionModalKey]?.isDynamicEntry, 'Extension download modal must remain an independent async chunk');
assert.ok(!keys.has(resultKey) && !keys.has(zipKey), 'Result UI/ZIP must not be in the initial static import graph');
assert.ok(
  !keys.has(youtubeHelperKey) &&
    !keys.has(youtubeValidationKey) &&
    !keys.has(youtubeValidationChunkKey) &&
    !keys.has(mediaDownloadKey) &&
    !keys.has(mediaDownloadChunkKey) &&
    !keys.has(downloadCardKey) &&
    !keys.has(extensionModalKey),
  'youtubeHelperCore, helperValidation, useMediaDownload, DownloadCard, and ExtensionDownloadModal must not be in the initial static import graph',
);
const forbiddenInitialChunkTokens = [
  'downloadI18n',
  'errorGuidance',
  'parseErrorI18n',
  'extendedIconPaths',
  'executionPlanner',
];
for (const token of forbiddenInitialChunkTokens) {
  assert.ok(
    ![...keys].some(key => key.includes(token)) &&
      ![...files].some(file => file.includes(token)),
    `${token} must remain outside the index.html initial static import graph`,
  );
}
assert.ok(
  manifest['monitor.html'],
  'Expected monitor.html multi-page entry in Vite manifest',
);
const isMonitorArtifact = value =>
  typeof value === 'string' &&
  (value === 'monitor.html' ||
    value.startsWith('src/monitor/') ||
    value.includes('assets/monitor-'));
assert.ok(
  ![...keys].some(isMonitorArtifact) && ![...files].some(isMonitorArtifact),
  'Monitor dashboard chunks and assets must not enter index.html initial static import graph',
);
const assetNames = await readdir(new URL('assets/', dist));
assert.ok(!assetNames.some(name => /\.(woff2?|ttf|otf)$/i.test(name)), 'UI must not regain external font dependencies');

const measured = [];
for (const file of [...files].sort()) {
  const data = await readFile(new URL(file, dist));
  const gzip = /\.(html|js|css|svg)$/.test(file);
  measured.push({ file, rawBytes: data.length, estimatedTransferBytes: gzip ? gzipSync(data).length : data.length });
}
const sum = predicate => measured.filter(predicate).reduce((bytes, file) => bytes + file.estimatedTransferBytes, 0);
const summary = {
  initialJavaScriptBytes: sum(file => file.file.endsWith('.js')),
  initialCssBytes: sum(file => file.file.endsWith('.css')),
  conservativeInitialBytes: sum(() => true),
  budgets: { initialJavaScriptBytes: 100000, initialCssBytes: 16000, conservativeInitialBytes: 240000 },
  note: 'Text estimated with gzip; counts all static images including lazy platform artwork and the touch icon. Excludes API/media. Does not measure LCP, browser caches, connection latency or CPU.',
  files: measured,
};
for (const [metric, budget] of Object.entries(summary.budgets)) {
  assert.ok(summary[metric] <= budget, `${metric}: ${summary[metric]} exceeds ${budget}`);
}
console.log(JSON.stringify(summary, null, 2));
