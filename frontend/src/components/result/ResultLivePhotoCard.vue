<script setup>
import { computed, ref, watch } from "vue";
import AppIcon from "../AppIcon.vue";
import {
  readyItem,
  readyVariant,
  resourceSource,
  sourceUrl,
} from "../../utils/mediaContract";
import { apiConfig } from "../../services/apiConfig";
import { t } from "./resultI18n";

const props = defineProps({
  liveItems: { type: Array, default: () => [] },
  locale: String,
  isMobile: { type: Boolean, default: false },
  selection: Object,
  resultVersion: Number,
  safeImageUrl: Function,
  batchActionHint: { type: String, default: "" },
  batchOfferExtension: Boolean,
  isExtensionConnected: Boolean,
});

const emit = defineEmits([
  "select-live-quality",
  "download-live-video",
  "download-live-cover",
  "download-all-live",
  "download-all-live-covers",
  "mark-image-broken",
  "open-extension",
]);

const context = { apiOrigin: apiConfig.baseUrl };
const urlOf = (source) => (source ? sourceUrl(source, context) : "");

const activeLiveIndex = ref(0);
const liveViewMode = ref("video");
const totalLivePhotos = computed(() => props.liveItems.length);
let liveTouchStartX = 0;
let liveTouchStartY = 0;

const onLiveTouchStart = (event) => {
  const touch = event?.touches?.[0];
  if (!touch) return;
  liveTouchStartX = touch.clientX;
  liveTouchStartY = touch.clientY;
};

const onLiveTouchEnd = (event) => {
  if (totalLivePhotos.value <= 1) return;
  const touch = event?.changedTouches?.[0];
  if (!touch) return;
  const dx = touch.clientX - liveTouchStartX;
  const dy = touch.clientY - liveTouchStartY;
  if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
  if (dx < 0) {
    activeLiveIndex.value = (activeLiveIndex.value + 1) % totalLivePhotos.value;
  } else {
    activeLiveIndex.value =
      activeLiveIndex.value === 0
        ? totalLivePhotos.value - 1
        : activeLiveIndex.value - 1;
  }
};

const liveVariant = (item) => {
  if (!readyItem(item)) return null;
  const choice = props.selection?.selectionFor(item.id);
  return choice
    ? item.variants.find((variant) => variant.id === choice.variant_id)
    : item.variants.length === 1
      ? item.variants[0]
      : null;
};

const liveResources = (item) =>
  readyVariant(liveVariant(item)) && liveVariant(item).delivery.kind === "pair"
    ? liveVariant(item).delivery.resources
    : [];

const liveUrl = (item, role) => {
  const resource = liveResources(item).find(
    (candidate) => candidate.role === role,
  );
  return resource ? urlOf(resourceSource(resource)) : "";
};

watch(
  () => props.resultVersion,
  () => {
    activeLiveIndex.value = 0;
  },
);
</script>

<template>
  <div class="rs-card rs-card--live">
    <div class="rs-live-carousel">
      <div class="rs-live-carousel-hd">
        <span class="rs-live-badge">
          <span class="rs-live-dot"></span>
          {{ t(locale, "live") }} {{ activeLiveIndex + 1 }}/{{
            totalLivePhotos
          }}
        </span>
        <button
          v-if="liveItems[activeLiveIndex]?.variants?.length > 1"
          class="rs-btn rs-btn--ghost rs-btn--sm"
          @click="emit('select-live-quality', liveItems[activeLiveIndex])"
        >
          {{ t(locale, "selectQuality") }}
        </button>
        <div class="rs-live-toggle">
          <button
            @click="liveViewMode = 'video'"
            class="rs-live-toggle-btn"
            :class="{ 'rs-live-toggle-btn--on': liveViewMode === 'video' }"
          >
            <AppIcon class="fas fa-video"></AppIcon>
            {{ t(locale, "previewVideo") }}
          </button>
          <button
            @click="liveViewMode = 'cover'"
            class="rs-live-toggle-btn"
            :class="{ 'rs-live-toggle-btn--on': liveViewMode === 'cover' }"
          >
            <AppIcon class="fas fa-image"></AppIcon>
            {{ t(locale, "previewCover") }}
          </button>
        </div>
      </div>

      <div
        class="rs-live-carousel-body"
        @touchstart.passive="onLiveTouchStart"
        @touchend.passive="onLiveTouchEnd"
      >
        <button
          @click="
            activeLiveIndex =
              activeLiveIndex === 0 ? totalLivePhotos - 1 : activeLiveIndex - 1
          "
          class="rs-live-nav rs-live-nav--prev"
          :disabled="totalLivePhotos <= 1"
        >
          <AppIcon class="fas fa-chevron-left"></AppIcon>
        </button>
        <button
          @click="activeLiveIndex = (activeLiveIndex + 1) % totalLivePhotos"
          class="rs-live-nav rs-live-nav--next"
          :disabled="totalLivePhotos <= 1"
        >
          <AppIcon class="fas fa-chevron-right"></AppIcon>
        </button>

        <div class="rs-live-carousel-content">
          <template v-if="liveViewMode === 'video'">
            <video
              :src="liveUrl(liveItems[activeLiveIndex], 'motion')"
              :poster="
                safeImageUrl(liveUrl(liveItems[activeLiveIndex], 'image')) ||
                undefined
              "
              controls
              referrerpolicy="no-referrer"
              class="rs-live-carousel-video"
            >
              <track kind="captions" :src="undefined" />
            </video>
            <img
              v-if="safeImageUrl(liveUrl(liveItems[activeLiveIndex], 'image'))"
              :src="safeImageUrl(liveUrl(liveItems[activeLiveIndex], 'image'))"
              referrerpolicy="no-referrer"
              hidden
              alt=""
              class="rs-poster-probe"
              @error="
                emit(
                  'mark-image-broken',
                  liveUrl(liveItems[activeLiveIndex], 'image'),
                )
              "
            />
          </template>
          <template v-else>
            <img
              v-if="safeImageUrl(liveUrl(liveItems[activeLiveIndex], 'image'))"
              :src="safeImageUrl(liveUrl(liveItems[activeLiveIndex], 'image'))"
              referrerpolicy="no-referrer"
              class="rs-live-carousel-image"
              :alt="`${t(locale, 'live')} ${activeLiveIndex + 1}`"
              @error="
                emit(
                  'mark-image-broken',
                  liveUrl(liveItems[activeLiveIndex], 'image'),
                )
              "
            />
          </template>
        </div>
      </div>

      <div class="rs-live-carousel-actions">
        <button
          @click="emit('download-live-video', liveItems[activeLiveIndex])"
          class="rs-btn rs-btn--ghost"
        >
          <AppIcon class="fas fa-video"></AppIcon>
          {{ t(locale, "overlayVideo") }}
        </button>
        <button
          @click="emit('download-live-cover', liveItems[activeLiveIndex])"
          class="rs-btn rs-btn--ghost"
        >
          <AppIcon class="fas fa-image"></AppIcon>
          {{ t(locale, "overlayCover") }}
        </button>
      </div>
    </div>

    <div class="rs-live-bulk-bar">
      <button
        @click="emit('download-all-live')"
        class="rs-btn rs-btn--primary"
      >
        <AppIcon class="fas fa-download"></AppIcon>
        {{ t(locale, "downloadAllLive") }} ({{ totalLivePhotos }}
        {{ t(locale, "live") }})
      </button>
      <button
        @click="emit('download-all-live-covers')"
        class="rs-btn rs-btn--ghost"
      >
        <AppIcon class="fas fa-images"></AppIcon>
        {{ t(locale, "downloadAllCovers") }} ({{ totalLivePhotos }})
      </button>
    </div>
    <p
      v-if="batchActionHint"
      class="rs-live-batch-hint"
      data-live-batch-hint
      role="status"
    >
      <span>{{ batchActionHint }}</span>
      <button
        v-if="batchOfferExtension && !isExtensionConnected"
        type="button"
        class="rs-live-ext-link"
        data-live-install-cta
        @click="emit('open-extension')"
      >
        {{
          isMobile
            ? locale === "en"
              ? "Desktop extension guide"
              : "查看桌面端扩展指南"
            : locale === "en"
              ? "Install extension"
              : "安装扩展"
        }}
      </button>
    </p>
  </div>
</template>

<style scoped>
.rs-live-dot {
  display: inline-block;
  width: 0.45rem;
  height: 0.45rem;
  border-radius: 50%;
  background: #f87171;
}
.rs-live-carousel {
  background: #060913;
}
.rs-live-carousel-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.625rem 0.875rem;
  background: rgba(0, 0, 0, 0.35);
}
.rs-live-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.25rem 0.65rem;
  background-color: #4f46e5;
  background-image: linear-gradient(135deg, #4f46e5, #6d28d9);
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  color: #ffffff;
}
.rs-live-toggle {
  display: flex;
  gap: 0.3rem;
  background: rgba(255, 255, 255, 0.08);
  border-radius: 0.45rem;
  padding: 0.15rem;
}
.rs-live-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem 0.55rem;
  border: none;
  background: transparent;
  border-radius: 0.35rem;
  color: rgba(255, 255, 255, 0.72);
  font-size: 0.6875rem;
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--t-fast), color var(--t-fast);
  font-family: inherit;
}
.rs-live-toggle-btn:hover {
  color: #ffffff;
}
.rs-live-toggle-btn--on {
  background: rgba(255, 255, 255, 0.18);
  color: #ffffff;
}
.rs-live-toggle-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.rs-live-carousel-body {
  position: relative;
  aspect-ratio: 16/9;
}
.rs-live-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  z-index: 10;
  width: 2.5rem;
  height: 2.5rem;
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.2);
  background: rgba(0, 0, 0, 0.45);
  color: #ffffff;
  font-size: 0.9rem;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color var(--t-fast), border-color var(--t-fast);
}
.rs-live-nav:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.18);
  border-color: rgba(255, 255, 255, 0.35);
}
.rs-live-nav--prev {
  left: 0.5rem;
}
.rs-live-nav--next {
  right: 0.5rem;
}
.rs-live-nav:disabled {
  opacity: 0.2;
  cursor: not-allowed;
}
.rs-live-carousel-content {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.rs-live-carousel-video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.rs-live-carousel-image {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}
.rs-live-carousel-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
  padding: 0.65rem 0.875rem;
  background: rgba(0, 0, 0, 0.25);
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.rs-live-carousel-actions .rs-btn--ghost {
  background: rgba(255, 255, 255, 0.1);
  color: #f1f5f9;
  border-color: rgba(255, 255, 255, 0.2);
}
.rs-live-carousel-actions .rs-btn--ghost:hover {
  background: rgba(255, 255, 255, 0.18);
  border-color: rgba(255, 255, 255, 0.32);
  color: #ffffff;
}
.rs-live-bulk-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
  padding: 0.85rem 1.1rem;
  border-top: 1px solid var(--c-border);
}

.rs-live-batch-hint {
  margin: 0 1rem 0.9rem;
  font-size: 0.72rem;
  line-height: 1.5;
  color: var(--c-fg-2);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.rs-live-ext-link {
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
  .rs-live-carousel-body {
    aspect-ratio: auto;
    min-height: 240px;
    max-height: min(62vh, 460px);
    max-height: min(62dvh, 460px);
  }
  .rs-live-carousel-video,
  .rs-live-carousel-image {
    max-height: min(62vh, 460px);
    max-height: min(62dvh, 460px);
  }
  .rs-live-carousel-hd {
    padding: 0.5rem 0.625rem;
  }
  .rs-live-badge {
    font-size: 0.65rem;
    padding: 0.2rem 0.5rem;
  }
  .rs-live-toggle-btn {
    padding: 0.2rem 0.4rem;
    font-size: 0.625rem;
  }
  .rs-live-nav {
    width: 2rem;
    height: 2rem;
    font-size: 0.75rem;
  }
  .rs-live-bulk-bar {
    flex-direction: column;
  }
}
</style>
