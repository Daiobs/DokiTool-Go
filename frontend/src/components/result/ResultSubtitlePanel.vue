<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import AppIcon from "../AppIcon.vue";
import {
  createSubtitleDownloadController,
  type SubtitleControllerState,
} from "../../core/media/subtitleController";
import type { SubtitleTrackOption } from "../../core/media/subtitleEngine";

const props = withDefaults(
  defineProps<{
    tracks: SubtitleTrackOption[];
    baseTitle?: string;
    locale?: string;
    disabled?: boolean;
    fetchImpl?: typeof fetch;
  }>(),
  {
    baseTitle: "subtitle",
    locale: "zh-CN",
    disabled: false,
    fetchImpl: undefined,
  },
);

const emit = defineEmits<{
  (e: "copy-url", url: string): void;
}>();

const isEn = computed(() => props.locale === "en");

const safeTrackUrl = (track: SubtitleTrackOption): string => {
  const raw = (track.url || track.routes?.[0] || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.href
      : "";
  } catch {
    return "";
  }
};

const handleCopyTrackUrl = (track: SubtitleTrackOption) => {
  const url = safeTrackUrl(track);
  if (!url) return;
  emit("copy-url", url);
};

const formatDownloadError = (err: unknown): string => {
  const rec = err as { code?: string; name?: string } | null;
  if (rec?.code === "SUBTITLE_TOO_LARGE") {
    return isEn.value
      ? "Subtitle file exceeds the 5 MiB safety limit and was aborted."
      : "字幕文件超过 5 MiB 安全上限，已中止下载。";
  }
  if (
    rec?.code === "SUBTITLE_FETCH_FAILED" ||
    rec?.code === "SUBTITLE_HTTP_ERROR" ||
    err instanceof TypeError
  ) {
    return isEn.value
      ? "Unable to fetch this subtitle directly in the browser (blocked by CORS or expired link). Refresh or try the DokiTool extension."
      : "无法在网页内直接拉取该字幕（可能受源站跨域 CORS 限制或链接已过期），请刷新解析或改用 DokiTool 扩展重试。";
  }
  return isEn.value
    ? "Failed to process this subtitle track. Please try again."
    : "字幕下载或转换失败，请稍后重试。";
};

const controllerState = ref<SubtitleControllerState | null>(null);
const controller = createSubtitleDownloadController({
  getBaseTitle: () => props.baseTitle || "subtitle",
  isDisabled: () => props.disabled,
  getFetchImpl: () => props.fetchImpl,
  formatError: formatDownloadError,
  formatEmptyCuesError: () =>
    isEn.value
      ? "No valid subtitle cues were found in this track."
      : "未能从该字幕轨解析出有效时间轴内容。",
  formatSuccessStatus: (result) =>
    isEn.value
      ? `Saved ${result.filename} (${result.cueCount} cues)`
      : `已生成 ${result.filename}（共 ${result.cueCount} 条字幕）`,
  onStateChange: (next) => {
    controllerState.value = next;
  },
});
controllerState.value = controller.getState();

watch(
  () => props.tracks,
  (list) => controller.syncTracks(list),
  { immediate: true },
);

onUnmounted(() => {
  controller.dispose();
});

const snap = computed(() => controllerState.value ?? controller.getState());
const targetFormat = computed({
  get: () => snap.value.targetFormat,
  set: (v) => controller.setTargetFormat(v),
});
const primaryId = computed({
  get: () => snap.value.primaryId,
  set: (v) => controller.setPrimaryId(v),
});
const secondaryId = computed({
  get: () => snap.value.secondaryId,
  set: (v) => controller.setSecondaryId(v),
});
const primaryTrack = computed(() => snap.value.primaryTrack);
const secondaryCandidates = computed(() => snap.value.secondaryCandidates);
const secondaryTrack = computed(() => snap.value.secondaryTrack);
const canMergeBilingual = computed(() => snap.value.canMergeBilingual);
const busyKey = computed(() => snap.value.busyKey);
const errorMessage = computed(() => snap.value.errorMessage);
const statusMessage = computed(() => snap.value.statusMessage);

const trackKindLabel = (kind: SubtitleTrackOption["trackKind"]): string => {
  if (kind === "manual") return isEn.value ? "Manual" : "人工";
  if (kind === "auto") return isEn.value ? "Auto" : "自动";
  return "";
};

const formatTrackOptionLabel = (track: SubtitleTrackOption): string => {
  const kindText = trackKindLabel(track.trackKind);
  const langTag =
    track.language &&
    track.label.toLowerCase() !== track.language.toLowerCase()
      ? ` (${track.language})`
      : "";
  return `${track.label}${langTag}${kindText ? ` · ${kindText}` : ""}`;
};

const runDownload = controller.runDownload;
const downloadConfigured = controller.downloadConfigured;
</script>

<template>
  <div class="rs-tab-panel rs-sub-panel" data-testid="result-subtitle-panel">
    <div class="rs-sub-head">
      <span class="rs-sub-summary">
        <AppIcon class="fas fa-comment-dots" />
        <span>{{
          isEn
            ? `${tracks.length} subtitle track${tracks.length === 1 ? "" : "s"}`
            : `共 ${tracks.length} 条字幕轨`
        }}</span>
      </span>
      <div class="rs-sub-fmt" role="group" :aria-label="isEn ? 'Output format' : '导出格式'">
        <button
          type="button"
          class="rs-sub-fmt-btn"
          :class="{ 'rs-sub-fmt-btn--on': targetFormat === 'vtt' }"
          @click="targetFormat = 'vtt'"
        >VTT</button>
        <button
          type="button"
          class="rs-sub-fmt-btn"
          :class="{ 'rs-sub-fmt-btn--on': targetFormat === 'srt' }"
          @click="targetFormat = 'srt'"
        >SRT</button>
      </div>
    </div>

    <div v-if="canMergeBilingual" class="rs-sub-merge" data-testid="subtitle-bilingual-box">
      <div class="rs-sub-merge-title">
        <AppIcon class="fas fa-layer-group" />
        <span>{{ isEn ? "Single / Bilingual Export" : "单语 / 双语合并导出" }}</span>
      </div>
      <div class="rs-sub-selects">
        <label class="rs-sub-field">
          <span class="rs-sub-field-label">{{ isEn ? "Primary" : "主字幕" }}</span>
          <select v-model="primaryId" class="rs-sub-select" :disabled="disabled || !!busyKey">
            <option v-for="track in tracks" :key="track.id" :value="track.id">
              {{ formatTrackOptionLabel(track) }}
            </option>
          </select>
        </label>
        <label class="rs-sub-field">
          <span class="rs-sub-field-label">{{ isEn ? "Secondary (optional)" : "副字幕（双语可选）" }}</span>
          <select v-model="secondaryId" class="rs-sub-select" :disabled="disabled || !!busyKey">
            <option value="">{{ isEn ? "None (single language)" : "不合并（单语导出）" }}</option>
            <option v-for="track in secondaryCandidates" :key="track.id" :value="track.id">
              {{ formatTrackOptionLabel(track) }}
            </option>
          </select>
        </label>
      </div>
      <button
        type="button"
        class="rs-sub-primary-btn"
        data-testid="subtitle-primary-download"
        :disabled="disabled || !!busyKey || !primaryTrack"
        @click="downloadConfigured"
      >
        <AppIcon :class="['fas', busyKey === 'configured' ? 'fa-spinner fa-spin' : 'fa-download']" />
        <span>{{
          secondaryTrack
            ? isEn
              ? `Download Bilingual (.${targetFormat})`
              : `下载双语字幕 (.${targetFormat})`
            : isEn
              ? `Download Selected (.${targetFormat})`
              : `下载所选字幕 (.${targetFormat})`
        }}</span>
      </button>
    </div>

    <p v-if="errorMessage" class="rs-sub-alert rs-sub-alert--err" role="alert" data-testid="subtitle-error">
      <AppIcon class="fas fa-exclamation-circle" />
      <span>{{ errorMessage }}</span>
    </p>
    <p v-else-if="statusMessage" class="rs-sub-alert rs-sub-alert--ok" role="status" data-testid="subtitle-status">
      <AppIcon class="fas fa-circle-check" />
      <span>{{ statusMessage }}</span>
    </p>

    <ul class="rs-sub-list">
      <li v-for="track in tracks" :key="track.id" class="rs-sub-item" :data-subtitle-id="track.id">
        <div class="rs-sub-meta">
          <div class="rs-sub-title-row">
            <span class="rs-sub-label">{{ track.label }}</span>
            <span
              v-if="trackKindLabel(track.trackKind)"
              class="rs-sub-badge"
              :class="`rs-sub-badge--${track.trackKind}`"
              :data-track-kind="track.trackKind"
            >{{ trackKindLabel(track.trackKind) }}</span>
          </div>
          <div class="rs-sub-submeta">
            <span v-if="track.language">{{ track.language }}</span>
            <span class="rs-sub-ext">{{ track.format.toUpperCase() }}</span>
          </div>
        </div>
        <div class="rs-sub-actions">
          <button
            type="button"
            class="rs-sub-mini-btn"
            :disabled="disabled || !!busyKey"
            @click="runDownload(track, null, 'vtt', `${track.id}:vtt`)"
          >VTT</button>
          <button
            type="button"
            class="rs-sub-mini-btn"
            :disabled="disabled || !!busyKey"
            @click="runDownload(track, null, 'srt', `${track.id}:srt`)"
          >SRT</button>
          <button
            v-if="safeTrackUrl(track)"
            type="button"
            class="rs-sub-mini-btn"
            data-testid="subtitle-copy-btn"
            :title="isEn ? 'Copy subtitle track URL' : '复制字幕直链'"
            @click="handleCopyTrackUrl(track)"
          >{{ isEn ? "Copy" : "复制" }}</button>
          <a
            v-if="safeTrackUrl(track)"
            class="rs-sub-mini-btn rs-sub-mini-link"
            data-testid="subtitle-open-link"
            :href="safeTrackUrl(track)"
            target="_blank"
            rel="noopener noreferrer"
            :title="isEn ? 'Open subtitle URL in new tab' : '在新标签页打开字幕链接'"
          >{{ isEn ? "Open" : "打开" }}</a>
        </div>
      </li>
    </ul>

    <p class="rs-sub-footnote" data-testid="subtitle-cors-notice">
      {{
        isEn
          ? "Fetched directly in your browser without cookies (5 MiB cap). Some sites block cross-origin browser fetch (CORS) — use Copy or Open on any track as a safe fallback."
          : "字幕正文在浏览器本地无 Cookie 直连拉取（单轨上限 5 MiB）。部分源站限制跨域直连（CORS），若导出受限可使用每轨右侧「复制 / 打开」作为回退。"
      }}
    </p>
  </div>
</template>

<style scoped>
.rs-sub-panel { display: flex; flex-direction: column; gap: 0.75rem; }
.rs-sub-head { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
.rs-sub-summary { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.75rem; font-weight: 600; color: var(--c-fg-2); }
.rs-sub-fmt { display: inline-flex; padding: 2px; border-radius: 0.5rem; background: var(--c-bg-2); border: 1px solid var(--c-border); }
.rs-sub-fmt-btn { border: none; background: transparent; color: var(--c-fg-2); font-size: 0.72rem; font-weight: 600; padding: 0.22rem 0.6rem; border-radius: 0.375rem; cursor: pointer; font-family: inherit; transition: background-color var(--t-fast), color var(--t-fast); }
.rs-sub-fmt-btn--on { background: var(--c-accent-solid, #4f46e5); color: #ffffff; }
.rs-sub-merge { display: flex; flex-direction: column; gap: 0.55rem; padding: 0.7rem 0.75rem; border-radius: var(--r-md); background: var(--c-bg-2); border: 1px solid var(--c-border-2); }
.rs-sub-merge-title { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.75rem; font-weight: 600; color: var(--c-fg); }
.rs-sub-selects { display: flex; flex-direction: column; gap: 0.45rem; }
.rs-sub-field { display: flex; flex-direction: column; gap: 0.2rem; }
.rs-sub-field-label { font-size: 0.7rem; font-weight: 600; color: var(--c-fg-2); }
.rs-sub-select { width: 100%; padding: 0.38rem 0.55rem; font-size: 0.75rem; color: var(--c-fg); background: var(--c-bg-elevated); border: 1px solid var(--c-border); border-radius: 0.45rem; font-family: inherit; }
.rs-sub-primary-btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem; width: 100%; padding: 0.52rem 0.85rem; font-size: 0.78rem; font-weight: 600; border-radius: 0.55rem; border: 1px solid rgba(255, 255, 255, 0.14); cursor: pointer; font-family: inherit; background-color: #4f46e5; background-image: linear-gradient(135deg, #4f46e5 0%, #6d28d9 100%); color: #ffffff; transition: opacity var(--t-fast); }
.rs-sub-primary-btn:hover:not(:disabled) { background-color: #4338ca; background-image: linear-gradient(135deg, #4338ca 0%, #5b21b6 100%); }
.rs-sub-primary-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.rs-sub-alert { margin: 0; display: flex; align-items: flex-start; gap: 0.4rem; padding: 0.55rem 0.65rem; border-radius: var(--r-sm); font-size: 0.72rem; line-height: 1.45; }
.rs-sub-alert--err { background: var(--dt-danger-soft, rgba(220, 38, 38, 0.09)); color: var(--c-danger); border: 1px solid var(--dt-danger-border, rgba(220, 38, 38, 0.28)); }
.rs-sub-alert--ok { background: var(--dt-success-soft, rgba(5, 150, 105, 0.11)); color: var(--c-success); border: 1px solid var(--dt-success-border, rgba(5, 150, 105, 0.28)); }
.rs-sub-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.45rem; }
.rs-sub-item { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; padding: 0.55rem 0.65rem; background: var(--c-bg-2); border: 1px solid var(--c-border-2); border-radius: var(--r-md); }
.rs-sub-meta { min-width: 0; display: flex; flex-direction: column; gap: 0.2rem; }
.rs-sub-title-row { display: flex; align-items: center; gap: 0.35rem; flex-wrap: wrap; }
.rs-sub-label { font-size: 0.75rem; font-weight: 600; color: var(--c-fg); word-break: break-word; }
.rs-sub-badge { font-size: 0.65rem; font-weight: 700; padding: 0.1rem 0.45rem; border-radius: 999px; line-height: 1.3; }
.rs-sub-badge--manual { background: var(--dt-success-soft, rgba(5, 150, 105, 0.11)); color: var(--c-success); border: 1px solid var(--dt-success-border, rgba(5, 150, 105, 0.28)); }
.rs-sub-badge--auto { background: var(--dt-warning-soft, rgba(217, 119, 6, 0.11)); color: var(--c-warn); border: 1px solid var(--dt-warning-border, rgba(217, 119, 6, 0.28)); }
.rs-sub-submeta { display: flex; align-items: center; gap: 0.4rem; font-size: 0.7rem; color: var(--c-fg-3); }
.rs-sub-ext { font-weight: 600; letter-spacing: 0.03em; }
.rs-sub-actions { display: inline-flex; flex-wrap: wrap; gap: 0.3rem; flex-shrink: 0; }
.rs-sub-mini-btn { padding: 0.28rem 0.52rem; font-size: 0.7rem; font-weight: 600; border-radius: 0.4rem; border: 1px solid var(--c-border); background: var(--c-bg-elevated); color: var(--c-fg-2); cursor: pointer; font-family: inherit; transition: border-color var(--t-fast), color var(--t-fast); text-decoration: none; display: inline-flex; align-items: center; }
.rs-sub-mini-btn:hover:not(:disabled) { border-color: var(--c-accent); color: var(--c-accent); }
.rs-sub-mini-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.rs-sub-footnote { margin: 0; font-size: 0.7rem; line-height: 1.45; color: var(--c-fg-3); }
@media (max-width: 640px) {
  .rs-sub-select { font-size: 1rem; padding: 0.45rem 0.6rem; }
}
</style>
