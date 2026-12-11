<script setup>
import AppIcon from "../AppIcon.vue";
import VideoPlaylist from "../VideoPlaylist.vue";
import { t } from "./resultI18n";

defineProps({
  hasVideo: Boolean,
  isMulti: Boolean,
  isMobile: { type: Boolean, default: false },
  alignDetails: Boolean,
  locale: String,
  platform: String,
  disableVideoPreload: Boolean,
  currentItem: Object,
  activeVariant: Object,
  activeVideoUrl: String,
  copyVideoUrl: { type: String, default: undefined },
  playerKey: String,
  mainPosterUrl: String,
  coverUrl: { type: String, default: "" },
  isCoverRefererBlocked: Boolean,
  playerQualityTagText: String,
  primaryDownloadLabel: String,
  isResolving: Boolean,
  canRefreshItem: { type: Boolean, default: undefined },
  targetMessage: String,
  downloadableCount: { type: Number, default: 0 },
  isYouTubeHelperInstallRequired: Boolean,
  ytHelperModalDismissed: Boolean,
  needsQualitySelection: Boolean,
  isActiveYouTubeSplitVideo: Boolean,
  isActiveYouTubeAudioOnly: Boolean,
  isActiveExtensionDashMux: Boolean,
  isActiveRefererProtectedVideo: Boolean,
  isExtensionConnected: Boolean,
  isYouTubeHelperBlocked: Boolean,
  isTargetBlocked: Boolean,
  selectedCount: { type: Number, default: 0 },
  batchZipAvailable: Boolean,
  batchZipBlockedHint: { type: String, default: "" },
  preActionDeliveryHint: { type: String, default: "" },
  preActionOfferExtension: Boolean,
  visibleVideos: { type: Array, default: () => [] },
  currentIndex: { type: Number, default: 0 },
  selectedSet: Object,
  selectedTotal: { type: Number, default: 0 },
  collections: { type: Array, default: () => [] },
  activeCollection: { type: Number, default: 0 },
  resolvingIds: Object,
  selection: Object,
});

const emit = defineEmits([
  "playback-error",
  "playback-loaded",
  "duration-detected",
  "mark-image-broken",
  "open-quality-picker",
  "open-yt-helper-modal",
  "open-extension",
  "refresh-item",
  "primary-download",
  "download-selected",
  "download-all-videos",
  "download-selected-zip",
  "download-cover",
  "copy-url",
  "select-video",
  "toggle-video",
  "select-all-videos",
  "clear-selection",
  "select-collection",
]);
</script>

<template>
  <div
    v-if="hasVideo"
    class="rs-card rs-card--video"
    :class="{ 'rs-card--align-details': alignDetails }"
  >
    <div class="rs-card-hd">
      <div class="rs-card-hd-left">
        <AppIcon class="fas fa-play-circle rs-card-icon" /><span>{{
          t(locale, "videoSource")
        }}</span>
      </div>
      <button
        v-if="activeVariant"
        type="button"
        class="rs-quality-tag rs-quality-tag--btn"
        :title="t(locale, 'selectQuality')"
        @click="emit('open-quality-picker')"
      >{{
        playerQualityTagText
      }}</button>
    </div>
    <div class="rs-video-stage">
      <audio
        v-if="currentItem.type === 'audio' && activeVideoUrl"
        :key="playerKey"
        :data-playback-key="playerKey"
        :src="activeVideoUrl"
        :preload="disableVideoPreload ? 'none' : undefined"
        controls
        class="rs-music-player"
        @error="emit('playback-error', $event)"
        @loadeddata="emit('playback-loaded', $event)"
        @loadedmetadata="
          emit(
            'duration-detected',
            $event?.currentTarget?.duration ?? $event?.target?.duration,
          )
        "
      />
      <video
        v-else
        :key="playerKey"
        :data-playback-key="playerKey"
        :src="activeVideoUrl || undefined"
        :preload="disableVideoPreload ? 'none' : undefined"
        controls
        referrerpolicy="no-referrer"
        class="rs-video"
        :poster="mainPosterUrl || undefined"
        @error="emit('playback-error', $event)"
        @loadeddata="emit('playback-loaded', $event)"
        @loadedmetadata="
          emit(
            'duration-detected',
            $event?.currentTarget?.duration ?? $event?.target?.duration,
          )
        "
      >
        <track kind="captions" :src="undefined" />
      </video>
      <img
        v-if="mainPosterUrl"
        :src="mainPosterUrl"
        referrerpolicy="no-referrer"
        hidden
        alt=""
        class="rs-poster-probe"
        @error="emit('mark-image-broken', mainPosterUrl)"
      />
      <div v-if="isResolving || !activeVideoUrl" class="rs-stage-overlay">
        <div v-if="isResolving" class="rs-stage-spinner"></div>
        <span>{{ isResolving ? t(locale, "resolving") : targetMessage }}</span
        ><button
          v-if="downloadableCount > 0 && !activeVariant && !isResolving"
          class="rs-btn rs-btn--ghost"
          @click="emit('open-quality-picker')"
        >
          {{ t(locale, "selectQuality") }}</button
        ><button
          v-if="
            isActiveRefererProtectedVideo &&
            !isExtensionConnected &&
            !isResolving
          "
          type="button"
          data-ext-direct-install-cta
          class="rs-btn rs-btn--primary"
          @click="emit('open-extension')"
        >
          <AppIcon class="fas fa-download" /><span>{{
            isMobile
              ? locale === "en"
                ? "Desktop Chrome Extension Guide"
                : "查看桌面端扩展指南"
              : t(locale, "extInstallHintCta")
          }}</span></button
        ><button
          v-if="
            isActiveRefererProtectedVideo &&
            isExtensionConnected &&
            !isResolving
          "
          type="button"
          data-ext-direct-download-cta
          class="rs-btn rs-btn--primary"
          @click="emit('primary-download')"
        >
          <AppIcon class="fas fa-download" /><span>{{
            t(locale, "downloadViaExtension")
          }}</span></button
        ><button
          v-if="
            isYouTubeHelperInstallRequired &&
            !ytHelperModalDismissed &&
            !isResolving
          "
          type="button"
          data-yt-helper-install-cta
          class="rs-btn rs-btn--primary"
          @click="emit('open-extension')"
        >
          <AppIcon class="fas fa-download" /><span>{{
            t(locale, "reopenUpgradeNotice")
          }}</span></button
        ><button
          v-if="
            isYouTubeHelperInstallRequired &&
            ytHelperModalDismissed &&
            !isResolving
          "
          type="button"
          data-yt-helper-reopen
          class="rs-btn rs-btn--ghost"
          @click="emit('open-yt-helper-modal')"
        >
          {{ t(locale, "reopenUpgradeNotice") }}</button
        ><button
          v-if="(canRefreshItem !== undefined ? canRefreshItem : Boolean(currentItem && currentItem.state !== 'unavailable' && currentItem.resolve_url)) && !isResolving"
          class="rs-btn rs-btn--ghost"
          @click="emit('refresh-item', currentItem)"
        >
          {{ locale === "en" ? "Refresh item" : "刷新此条目" }}
        </button>
      </div>
    </div>
    <div class="rs-card-actions">
      <button
        @click="emit('primary-download')"
        class="rs-btn rs-btn--primary"
        :data-select-quality-first="needsQualitySelection || undefined"
        :data-youtube-mux-save="isActiveYouTubeSplitVideo || undefined"
        :data-youtube-audio-only-save="isActiveYouTubeAudioOnly || undefined"
        :data-extension-dash-mux-save="isActiveExtensionDashMux || undefined"
        :data-extension-direct-video="isActiveRefererProtectedVideo || undefined"
        :disabled="
          isYouTubeHelperBlocked ||
          isResolving ||
          (isTargetBlocked && !needsQualitySelection)
        "
      >
        <AppIcon
          :class="[
            'fas',
            needsQualitySelection ? 'fa-layer-group' : 'fa-download',
          ]"
        /><span>{{ primaryDownloadLabel }}</span>
      </button>
      <button
        v-if="isMulti"
        @click="
          selectedCount
            ? emit('download-selected')
            : emit('download-all-videos')
        "
        class="rs-btn rs-btn--secondary"
      >
        <AppIcon class="fas fa-layer-group" /><span>{{
          selectedCount
            ? t(locale, "downloadSelected") +
              (locale === "en" ? ` (${selectedCount})` : `（${selectedCount}）`)
            : t(locale, "downloadAllVideos")
        }}</span>
      </button>
      <button
        v-if="isMulti && batchZipAvailable"
        @click="
          emit(
            'download-selected-zip',
            selectedCount ? selection.getBatchVideos() : selection.list.value,
          )
        "
        class="rs-btn rs-btn--ghost"
      >
        <AppIcon class="fas fa-file-archive" />{{
          selectedCount
            ? t(locale, "downloadSelectedZip")
            : t(locale, "downloadAllZip")
        }}
      </button>
      <button
        @click="emit('copy-url', copyVideoUrl !== undefined ? copyVideoUrl : activeVideoUrl)"
        class="rs-btn rs-btn--ghost-light"
        :disabled="!(copyVideoUrl !== undefined ? copyVideoUrl : activeVideoUrl)"
      >
        <AppIcon class="fas fa-copy" /><span>{{
          t(locale, "copyVideo")
        }}</span>
      </button>
      <button
        v-if="coverUrl && !isYouTubeHelperBlocked"
        type="button"
        data-download-cover-btn
        :data-cover-referer-blocked="isCoverRefererBlocked || undefined"
        class="rs-btn rs-btn--ghost-light"
        @click="emit('download-cover', coverUrl)"
      >
        <AppIcon class="fas fa-image" /><span>{{
          t(locale, "downloadCover")
        }}</span>
      </button>
      <button
        v-if="coverUrl && !isYouTubeHelperBlocked"
        type="button"
        data-copy-cover-btn
        class="rs-btn rs-btn--ghost-light"
        @click="emit('copy-url', coverUrl)"
      >
        <AppIcon class="fas fa-link" /><span>{{
          t(locale, "copyCover")
        }}</span>
      </button>
    </div>
    <p
      v-if="preActionDeliveryHint"
      class="rs-batch-zip-hint rs-preaction-hint"
      data-preaction-delivery-hint
      role="status"
    >
      <span>{{ preActionDeliveryHint }}</span>
      <button
        v-if="preActionOfferExtension"
        type="button"
        class="rs-preaction-ext-link"
        data-preaction-install-cta
        @click="emit('open-extension')"
      >
        {{
          isMobile
            ? locale === "en"
              ? "Desktop extension guide"
              : "查看桌面端扩展指南"
            : isExtensionConnected
              ? locale === "en"
                ? "Upgrade extension"
                : "升级扩展"
              : locale === "en"
                ? "Install extension"
                : "安装扩展"
        }}
      </button>
    </p>
    <p
      v-if="isMulti && !batchZipAvailable && batchZipBlockedHint"
      class="rs-batch-zip-hint"
      data-batch-zip-hint
      role="status"
    >
      <AppIcon class="fas fa-info-circle" /><span>{{ batchZipBlockedHint }}</span>
    </p>
  </div>

  <div v-if="isMulti" class="rs-card rs-card--playlist">
    <div class="rs-card-hd">
      <div class="rs-card-hd-left">
        <AppIcon class="fas fa-list rs-card-icon" /><span
          >{{ t(locale, "episodes")
          }}{{
            locale === "en"
              ? ` (${visibleVideos.length})`
              : `（${visibleVideos.length}）`
          }}</span
        >
      </div>
    </div>
    <div class="rs-playlist">
      <VideoPlaylist
        :videos="visibleVideos"
        :current-index="currentIndex"
        :selected-set="selectedSet"
        :total="selectedTotal"
        :collections="collections"
        :active-collection="activeCollection"
        :resolving-ids="resolvingIds"
        :locale="locale"
        @select="emit('select-video', $event)"
        @toggle="emit('toggle-video', $event)"
        @select-all="emit('select-all-videos')"
        @clear-selection="emit('clear-selection')"
        @select-collection="emit('select-collection', $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.rs-card--video {
  border-color: var(--c-border);
}
.rs-batch-zip-hint {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  gap: 0.4rem;
  margin: 0;
  padding: 0 1.125rem 0.875rem;
  font-size: 0.78rem;
  line-height: 1.45;
  color: var(--c-fg-3);
  text-align: center;
}
.rs-batch-zip-hint .fas {
  flex-shrink: 0;
  margin-top: 0.15rem;
  color: var(--c-accent);
}
.rs-quality-tag {
  font-size: 0.7rem;
  padding: 0.18rem 0.6rem;
  border-radius: 999px;
  background: var(--dt-accent-soft, rgba(79, 70, 229, 0.08));
  color: var(--c-accent);
  font-weight: 600;
}
.rs-quality-tag--btn {
  border: 1px solid var(--dt-accent-border, rgba(79, 70, 229, 0.24));
  cursor: pointer;
  font-family: inherit;
  transition: background-color var(--t-fast), border-color var(--t-fast);
}
.rs-quality-tag--btn:hover {
  background: var(--dt-accent-soft-strong, rgba(79, 70, 229, 0.14));
  border-color: var(--c-accent);
}

.rs-video-stage {
  background: #060913;
  position: relative;
}
.rs-stage-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  color: rgba(255, 255, 255, 0.92);
  font-size: 0.875rem;
  background: rgba(6, 9, 19, 0.68);
  backdrop-filter: blur(2px);
}
.rs-stage-spinner {
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 50%;
  border: 3px solid rgba(255, 255, 255, 0.25);
  border-top-color: var(--dt-accent-solid, #4f46e5);
  animation: rs-spin 0.8s linear infinite;
}
@keyframes rs-spin {
  to {
    transform: rotate(360deg);
  }
}
.rs-playlist {
  padding: 0.875rem 1rem;
}
.rs-video {
  display: block;
  width: 100%;
  max-height: 520px;
  object-fit: contain;
  background: #000;
}
.rs-music-player {
  width: 100%;
  height: 2.25rem;
  border-radius: 999px;
}
@media (max-width: 640px) {
  .rs-video {
    max-height: min(62vh, 460px);
    max-height: min(62dvh, 460px);
  }
}
@media (min-width: 641px) and (max-width: 1039px) {
  .rs-video {
    max-height: 400px;
  }
}
@media (min-width: 1040px) {
  .rs-card--video.rs-card--align-details {
    display: flex;
    flex-direction: column;
    flex: 1;
  }
  .rs-card--align-details .rs-video-stage {
    flex: 1;
    min-height: 0;
  }
  .rs-card--align-details .rs-video {
    position: absolute;
    inset: 0;
    height: 100%;
    max-height: none;
  }
}

.rs-preaction-hint {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.rs-preaction-ext-link {
  border: none;
  background: transparent;
  color: var(--c-accent);
  font-size: inherit;
  font-weight: 600;
  padding: 0;
  cursor: pointer;
  text-decoration: underline;
  font-family: inherit;
}

@media (max-width: 480px) {
  .rs-card-actions {
    padding: 0.65rem 0.875rem;
  }
  .rs-video {
    max-height: min(62vh, 460px);
    max-height: min(62dvh, 460px);
  }
}
@media (min-width: 481px) and (max-width: 767px) {
  .rs-video {
    max-height: min(62vh, 460px);
    max-height: min(62dvh, 460px);
  }
}
</style>
