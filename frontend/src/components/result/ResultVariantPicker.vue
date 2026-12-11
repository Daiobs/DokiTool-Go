<script setup>
import { computed, ref } from "vue";
import AppIcon from "../AppIcon.vue";
import { formatAudioLanguageBadge } from "../../core/media";
import { localizeVariantTargetReason } from "../../core/media/resultFormatters";
import {
  formatCodecLabel,
  variantSpecifications,
} from "../../utils/mediaSources";
import { t, qualityBitrates, formatBitrate } from "./resultI18n";

const props = defineProps({
  locale: String,
  isMobile: { type: Boolean, default: false },
  currentItemId: String,
  qualityOptions: { type: Array, default: () => [] },
  downloadableCount: { type: Number, default: 0 },
  otherQualityOptions: { type: Array, default: () => [] },
  hasHiddenQualityVariants: Boolean,
  showAllQualityVariants: Boolean,
  unavailableQualityReason: String,
  higherQualityNotice: Boolean,
  isBilibili: Boolean,
  isExtensionConnected: Boolean,
  bilibiliDashSummary: { type: Object, default: null },
  displayVariantLabel: Function,
  formatOptionSize: Function,
  qualityPreference: { type: String, default: "best" },
});

const emit = defineEmits([
  "select-quality",
  "toggle-show-all",
  "update-quality-preference",
  "copy-url",
  "open-extension",
]);

const QUALITY_PREF_OPTIONS = [
  { value: "best", labelKey: "qualityPrefBest" },
  { value: "1080p", labelKey: "qualityPref1080p" },
  { value: "audio", labelKey: "qualityPrefAudio" },
];

const panelEl = ref(null);
const showAllLockedOptions = ref(false);

const LOCKED_INLINE_PREVIEW_LIMIT = 3;

// Decision 4A: preserve real parsed ready extension-only high-quality candidates
// (DASH mux + whitelisted adaptive HLS) inline as locked options with concise
// install/upgrade guidance (strictly excluding `deferred` or unwhitelisted CDNs).
const lockedExtensionMuxOptions = computed(() =>
  props.otherQualityOptions.filter((option) => {
    if (option?.variant?.state === "deferred") return false;
    if (option?.lockedAdaptiveHls) return true;
    return !props.isExtensionConnected && Boolean(option?.dashMux);
  }),
);
const visibleLockedExtensionMuxOptions = computed(() =>
  showAllLockedOptions.value
    ? lockedExtensionMuxOptions.value
    : lockedExtensionMuxOptions.value.slice(0, LOCKED_INLINE_PREVIEW_LIMIT),
);
const hiddenLockedCount = computed(() =>
  Math.max(
    0,
    lockedExtensionMuxOptions.value.length -
      visibleLockedExtensionMuxOptions.value.length,
  ),
);

const visibleOtherOptions = computed(() =>
  props.otherQualityOptions.filter(
    (option) => !option?.dashMux && !option?.lockedAdaptiveHls,
  ),
);

const localizedOtherReason = (option) =>
  localizeVariantTargetReason(
    option?.downloadTarget?.message,
    props.locale,
  );

const effectiveVideoMetadata = (variant) => {
  if (!variant || variant.state === "deferred") return variant?.metadata;
  const base = variant.metadata || {};
  if (variant.delivery?.kind !== "mux") return base;
  const vid = variant.delivery.resources?.find((r) => r.role === "video")?.metadata;
  if (!vid) return base;
  return {
    ...vid,
    ...base,
    width: base.width ?? vid.width,
    height: base.height ?? vid.height,
    video_codec: base.video_codec ?? vid.video_codec,
    video_bitrate_bps: base.video_bitrate_bps ?? vid.video_bitrate_bps ?? vid.bitrate_bps,
    bitrate_bps: base.bitrate_bps ?? vid.bitrate_bps,
  };
};

const foldedVariantsTooltip = (option) => {
  const count = Number(option?.hiddenVariantCount || 0);
  if (count <= 0) return "";
  const codecs = Array.isArray(option?.hiddenCodecs) ? option.hiddenCodecs.filter(Boolean) : [];
  if (props.locale === "en") {
    return codecs.length
      ? `${count} more variant${count > 1 ? "s" : ""} folded (${codecs.join(", ")}). Click "All downloadable versions" to expand.`
      : `${count} more variant${count > 1 ? "s" : ""} folded. Click "All downloadable versions" to expand.`;
  }
  return codecs.length
    ? `已折叠 ${count} 个同档位变体（${codecs.join(" / ")}），点击上方「全部可下载版本」展开`
    : `已折叠 ${count} 个同档位变体，点击上方「全部可下载版本」展开`;
};

const focusFirstOption = () => {
  const panel = panelEl.value;
  panel?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  const firstOption = panel?.querySelector?.(".rs-backup-item");
  firstOption?.focus?.();
};

defineExpose({ focusFirstOption });
</script>

<template>
  <div ref="panelEl" class="rs-tab-panel">
    <div class="rs-backup-label-row">
      <span>{{ t(locale, "selectQuality") }}</span>
      <button
        v-if="hasHiddenQualityVariants"
        class="rs-quality-display-toggle"
        :aria-expanded="showAllQualityVariants"
        @click="emit('toggle-show-all')"
      >
        {{
          showAllQualityVariants
            ? locale === "en"
              ? "Compact view"
              : "精简展示"
            : locale === "en"
              ? `All downloadable versions (${downloadableCount})`
              : `全部可下载版本 (${downloadableCount})`
        }}
      </button>
    </div>
    <div
      v-if="downloadableCount > 1"
      class="rs-quality-pref-row"
      data-testid="web-quality-preference"
    >
      <span class="rs-quality-pref-label">{{ t(locale, "qualityPrefLabel") }}</span>
      <div
        class="rs-quality-pref-group"
        role="group"
        :aria-label="t(locale, 'qualityPrefLabel')"
      >
        <button
          v-for="pref in QUALITY_PREF_OPTIONS"
          :key="pref.value"
          type="button"
          class="rs-quality-pref-btn"
          :class="{ 'rs-quality-pref-btn--on': qualityPreference === pref.value }"
          :data-quality-pref="pref.value"
          :aria-pressed="qualityPreference === pref.value"
          @click="emit('update-quality-preference', pref.value)"
        >
          {{ t(locale, pref.labelKey) }}
        </button>
      </div>
    </div>
    <p
      v-if="unavailableQualityReason"
      class="rs-stat-note rs-quality-unavailable"
      role="status"
    >
      {{ unavailableQualityReason }}
    </p>
    <p
      v-if="higherQualityNotice && !bilibiliDashSummary && !isExtensionConnected"
      class="rs-stat-note rs-higher-quality-note"
    >
      {{
        locale === "en"
          ? "Higher quality is available but requires processing that is not supported yet."
          : "存在更高画质，需要处理，当前暂不支持。"
      }}
    </p>
    <div class="rs-backup-list">
      <div
        v-for="option in qualityOptions"
        :key="option.variant.id"
        class="rs-backup-group"
      >
        <button
          @click="emit('select-quality', option)"
          class="rs-backup-item"
          :class="{ 'rs-backup-item--cur': option.active }"
          :data-extension-mux="option.extensionMux || undefined"
          :data-extension-hls="option.extensionHls || undefined"
        >
          <div class="rs-backup-hd">
            <span class="rs-backup-name"
              >{{ formatOptionSize(option) }} ·
              {{ displayVariantLabel(option.variant) }}</span
            ><span v-if="option.active" class="rs-backup-playing"
              ><AppIcon class="fas fa-circle-check rs-backup-cur" />{{
                t(locale, "currentPlaying")
              }}</span
            >
          </div>
          <div class="rs-backup-meta">
            <span
              v-if="option.extensionMux"
              class="rs-backup-meta-tag rs-backup-meta-tag--ext"
              data-extension-mux-tag
              >{{ t(locale, "extMuxTag") }}</span
            ><span
              v-else-if="option.extensionHls"
              class="rs-backup-meta-tag rs-backup-meta-tag--ext"
              data-extension-hls-tag
              >{{ t(locale, "extHlsTag") }}</span
            ><span
              v-else-if="option.source?.browser_fetch === 'blocked'"
              class="rs-backup-meta-tag rs-backup-meta-tag--ext"
              data-extension-direct-tag
              >{{
                isExtensionConnected
                  ? locale === "en"
                    ? "Extension Direct"
                    : "扩展直下"
                  : isMobile
                    ? locale === "en"
                      ? "Desktop Extension"
                      : "需桌面端扩展"
                    : locale === "en"
                      ? "Extension Required"
                      : "需扩展直下"
              }}</span
            ><span
              v-if="
                option.variant.metadata?.has_audio === false &&
                !option.extensionMux &&
                !option.clientSplitMux
              "
              class="rs-backup-meta-tag"
              data-silent-video-tag
              >{{ locale === "en" ? "Video only" : "仅视频无声" }}</span
            ><span
              v-if="formatAudioLanguageBadge(option.variant.metadata, locale)"
              class="rs-backup-meta-tag"
              data-audio-language-tag
              >{{
                formatAudioLanguageBadge(option.variant.metadata, locale)
              }}</span
            ><span
              v-if="option.variant.provenance === 'original_endpoint'"
              class="rs-backup-meta-tag"
              >{{ locale === "en" ? "Original" : "原画" }}</span
            ><span
              v-for="rate in qualityBitrates(effectiveVideoMetadata(option.variant), locale)"
              :key="rate.key"
              class="rs-backup-meta-tag"
              ><AppIcon class="fas fa-wave-square" />
              {{ rate.label }} {{ formatBitrate(rate.value) }} </span
            ><span
              v-if="effectiveVideoMetadata(option.variant)?.width"
              class="rs-backup-meta-tag"
              ><AppIcon class="fas fa-arrows-alt" />{{
                effectiveVideoMetadata(option.variant).height
                  ? `${effectiveVideoMetadata(option.variant).width}×${effectiveVideoMetadata(option.variant).height}`
                  : `${effectiveVideoMetadata(option.variant).width}w`
              }}</span
            ><span
              v-if="effectiveVideoMetadata(option.variant)?.video_codec"
              class="rs-backup-meta-tag"
              :title="effectiveVideoMetadata(option.variant).video_codec"
              ><AppIcon class="fas fa-microchip" />{{
                formatCodecLabel(effectiveVideoMetadata(option.variant).video_codec)
              }}</span
            ><span
              v-else-if="option.variant.metadata?.audio_codec"
              class="rs-backup-meta-tag"
              :title="option.variant.metadata.audio_codec"
              ><AppIcon class="fas fa-microchip" />{{
                formatCodecLabel(option.variant.metadata.audio_codec)
              }}</span
            ><span
              v-if="
                option.capabilities.length &&
                !option.extensionMux &&
                !option.extensionHls
              "
              class="rs-backup-meta-tag"
              >{{ option.capabilities.join(" + ") }}</span
            ><span
              v-if="!showAllQualityVariants && option.hiddenVariantCount > 0"
              class="rs-backup-meta-tag rs-backup-meta-tag--more"
              data-testid="rs-folded-variants-badge"
              :title="foldedVariantsTooltip(option)"
              >{{
                locale === "en"
                  ? `+${option.hiddenVariantCount} more`
                  : `+${option.hiddenVariantCount} 变体`
              }}</span
            >
          </div>
        </button>
      </div>
      <div
        v-for="option in visibleLockedExtensionMuxOptions"
        :key="`locked-${option.variant.id}`"
        class="rs-backup-group"
      >
        <div
          class="rs-locked-item"
          :data-locked-extension-mux="option.dashMux ? 'true' : undefined"
          :data-locked-extension-hls="
            option.lockedAdaptiveHls ? 'true' : undefined
          "
          :aria-disabled="true"
        >
          <div class="rs-backup-hd">
            <span class="rs-backup-name"
              ><AppIcon class="fas fa-lock rs-backup-lock" />
              {{ formatOptionSize(option) }} ·
              {{ displayVariantLabel(option.variant) }}</span
            ><button
              type="button"
              class="rs-backup-unlock-btn"
              data-locked-unlock-cta
              @click="emit('open-extension')"
            >
              {{
                isMobile
                  ? locale === "en"
                    ? "Desktop extension"
                    : "需桌面端扩展"
                  : option.lockedAdaptiveHls && isExtensionConnected
                    ? locale === "en"
                      ? "Upgrade extension"
                      : "升级扩展解锁"
                    : locale === "en"
                      ? "Unlock with extension"
                      : "装扩展解锁"
              }}
            </button>
          </div>
          <div class="rs-backup-meta">
            <span class="rs-backup-meta-tag rs-backup-meta-tag--locked">{{
              option.lockedAdaptiveHls
                ? isExtensionConnected
                  ? locale === "en"
                    ? "Upgrade extension for HLS MP4"
                    : "需升级扩展无损封装"
                  : locale === "en"
                    ? "Requires extension HLS MP4"
                    : "需扩展无损封装"
                : locale === "en"
                  ? "Requires extension mux"
                  : "需扩展本地合流"
            }}</span
            ><span
              v-if="effectiveVideoMetadata(option.variant)?.width"
              class="rs-backup-meta-tag"
              ><AppIcon class="fas fa-arrows-alt" />{{
                effectiveVideoMetadata(option.variant).height
                  ? `${effectiveVideoMetadata(option.variant).width}×${effectiveVideoMetadata(option.variant).height}`
                  : `${effectiveVideoMetadata(option.variant).width}w`
              }}</span
            ><span
              v-if="effectiveVideoMetadata(option.variant)?.video_codec"
              class="rs-backup-meta-tag"
              :title="effectiveVideoMetadata(option.variant).video_codec"
              ><AppIcon class="fas fa-microchip" />{{
                formatCodecLabel(effectiveVideoMetadata(option.variant).video_codec)
              }}</span
            >
          </div>
        </div>
      </div>
      <button
        v-if="lockedExtensionMuxOptions.length > LOCKED_INLINE_PREVIEW_LIMIT"
        type="button"
        class="rs-quality-display-toggle rs-locked-more-btn"
        data-locked-toggle-more
        :aria-expanded="showAllLockedOptions"
        @click="showAllLockedOptions = !showAllLockedOptions"
      >
        {{
          showAllLockedOptions
            ? locale === "en"
              ? "Hide extra locked tiers"
              : "收起其余需扩展高画质"
            : locale === "en"
              ? `Show ${hiddenLockedCount} more extension-only HD tiers`
              : `展开其余 ${hiddenLockedCount} 个需扩展高画质`
        }}
      </button>
    </div>
    <details
      v-if="visibleOtherOptions.length"
      :key="currentItemId"
      class="rs-other-versions"
    >
      <summary>
        {{
          locale === "en"
            ? `Other versions (${visibleOtherOptions.length})`
            : `其他版本 (${visibleOtherOptions.length})`
        }}
      </summary>
      <div
        v-for="option in visibleOtherOptions"
        :key="option.variant.id"
        class="rs-other-version"
      >
        <div class="rs-backup-name">
          {{ displayVariantLabel(option.variant) }}
        </div>
        <div class="rs-backup-meta">
          <span
            v-for="specification in variantSpecifications(option.variant, locale)"
            :key="specification"
            class="rs-backup-meta-tag"
            >{{ specification }}</span
          >
          <span v-if="option.capabilities.length" class="rs-backup-meta-tag">{{
            option.capabilities.join(" + ")
          }}</span>
        </div>
        <p class="rs-stat-note">{{ localizedOtherReason(option) }}</p>
        <div v-if="option.streamCopyUrl" class="rs-other-version-actions">
          <button
            type="button"
            class="rs-other-copy-btn"
            data-testid="copy-stream-url-btn"
            @click="emit('copy-url', option.streamCopyUrl)"
          >
            <AppIcon class="fas fa-copy" />
            <span>{{ locale === "en" ? "Copy stream URL" : "复制流链接" }}</span>
          </button>
        </div>
      </div>
    </details>
  </div>
</template>

<style scoped>
.rs-tab-panel {
  padding: 1rem 1.125rem;
  animation: rsFadeIn 0.2s ease;
}
.rs-stat-note {
  margin-top: 0.6rem;
  font-size: 0.6875rem;
  line-height: 1.5;
  color: var(--c-fg-3);
}
.rs-backup-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.6875rem;
  color: var(--c-fg-3);
  margin-bottom: 0.5rem;
  font-weight: 500;
}
.rs-quality-display-toggle {
  border: 0;
  padding: 0;
  background: none;
  color: var(--c-accent);
  font: inherit;
  cursor: pointer;
}
.rs-backup-list {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}
.rs-other-versions {
  margin-top: 0.65rem;
  color: var(--c-fg-3);
  font-size: 0.6875rem;
}
.rs-other-versions > summary {
  cursor: pointer;
}
.rs-other-version {
  display: grid;
  gap: 0.25rem;
  padding: 0.5rem 0;
  border-bottom: 1px solid var(--c-border-2);
}
.rs-other-version-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.25rem;
}
.rs-other-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.25rem 0.6rem;
  border-radius: var(--r-sm, 0.375rem);
  border: 1px solid var(--c-border);
  background: var(--c-bg-2);
  color: var(--c-fg-2);
  font-size: 0.6875rem;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--t-fast);
}
.rs-other-copy-btn:hover {
  border-color: var(--c-accent);
  color: var(--c-fg);
  background: var(--c-bg-3);
}
.rs-backup-item {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.5rem 0.75rem;
  background: var(--c-bg-2);
  border: 1px solid var(--c-border-2);
  border-radius: var(--r-md);
  cursor: pointer;
  text-align: left;
  font-family: inherit;
  width: 100%;
  transition: all var(--t-fast);
}
.rs-backup-item:hover {
  border-color: var(--dt-accent-border, rgba(79, 70, 229, 0.3));
  background: var(--dt-accent-soft, rgba(79, 70, 229, 0.06));
}
.rs-backup-item--cur {
  border-color: var(--c-accent);
  background: var(--dt-accent-soft, rgba(79, 70, 229, 0.08));
  box-shadow: 0 0 0 1px var(--c-accent);
}
.rs-backup-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.rs-backup-name {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--c-fg);
}
.rs-backup-cur {
  color: var(--c-accent);
  font-size: 0.8rem;
}
.rs-backup-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}
.rs-backup-meta-tag {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  font-size: 0.625rem;
  color: var(--c-fg-3);
  background: var(--c-bg);
  padding: 0.1rem 0.45rem;
  border-radius: 0.25rem;
}
.rs-backup-meta-tag--ext {
  color: #4338ca;
  background: rgba(99, 102, 241, 0.12);
  font-weight: 600;
}
.dark .rs-backup-meta-tag--ext {
  color: #c7d2fe;
  background: rgba(129, 140, 248, 0.2);
}
.rs-backup-meta-tag--more {
  color: var(--c-accent);
  background: rgba(108, 92, 231, 0.08);
  font-weight: 600;
}
.rs-backup-playing {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  flex-shrink: 0;
  white-space: nowrap;
  font-size: 0.625rem;
  font-weight: 600;
  color: var(--c-accent);
}
.rs-locked-item {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  width: 100%;
  padding: 0.7rem 0.8rem;
  border-radius: 0.65rem;
  border: 1px dashed var(--c-border);
  background: var(--c-bg-soft, var(--c-bg-2));
  text-align: left;
  opacity: 0.9;
  cursor: default;
}
.rs-backup-lock {
  margin-right: 0.25rem;
  color: var(--c-fg-3);
  font-size: 0.7rem;
}
.rs-backup-unlock-btn {
  flex-shrink: 0;
  border: 1px solid var(--c-accent);
  background: transparent;
  color: var(--c-accent);
  font-size: 0.65rem;
  font-weight: 600;
  padding: 0.16rem 0.5rem;
  border-radius: 999px;
  cursor: pointer;
  font-family: inherit;
}
.rs-backup-unlock-btn:hover {
  background: rgba(108, 92, 231, 0.1);
}
.rs-backup-meta-tag--locked {
  color: var(--c-fg-2);
  background: rgba(148, 163, 184, 0.16);
  font-weight: 600;
}
.rs-locked-more-btn {
  align-self: flex-start;
  margin-top: 0.2rem;
}
.rs-quality-pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-bottom: 0.5rem;
}
.rs-quality-pref-label {
  font-size: 0.7rem;
  font-weight: 600;
  color: var(--c-fg-3);
}
.rs-quality-pref-group {
  display: inline-flex;
  padding: 2px;
  border-radius: 0.5rem;
  background: var(--c-bg-2);
  border: 1px solid var(--c-border);
}
.rs-quality-pref-btn {
  border: none;
  background: transparent;
  color: var(--c-fg-2);
  font-size: 0.68rem;
  font-weight: 600;
  padding: 0.2rem 0.5rem;
  border-radius: 0.375rem;
  cursor: pointer;
  font-family: inherit;
  transition: background-color var(--t-fast), color var(--t-fast);
}
.rs-quality-pref-btn--on {
  background: var(--c-accent-solid, #4f46e5);
  color: #ffffff;
}
@keyframes rsFadeIn {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
@media (prefers-reduced-motion: reduce) {
  .rs-tab-panel {
    animation: none;
  }
}
</style>
