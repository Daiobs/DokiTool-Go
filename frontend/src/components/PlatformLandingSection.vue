<script setup lang="ts">
import { computed, ref, watch } from "vue";
import AppIcon from "./AppIcon.vue";
import { buildExtensionRoutePath, buildRoutePath } from "../seo/routes";
import type {
  CorePlatformId,
  PlatformLandingEntry,
} from "../seo/platformLandingTypes";
import { supportedPlatforms, platformEnName } from "../utils/platforms";

const props = defineProps<{
  content: PlatformLandingEntry;
  locale: "zh-CN" | "en";
  isMobile?: boolean;
}>();

const emit = defineEmits<{
  (e: "open-extension"): void;
  (
    e: "navigate-route",
    payload: {
      locale: "zh-CN" | "en";
      platformId: CorePlatformId | null;
      routeKind?: "home" | "platform" | "extension";
    },
  ): void;
}>();

const openFaqIndex = ref<number | null>(0);
watch(
  () => `${props.content.id}:${props.locale}`,
  () => {
    openFaqIndex.value = 0;
  },
);

const isEn = computed(() => props.locale === "en");
const homePath = computed(() => buildRoutePath(props.locale, null));
const extensionGuidePath = computed(() => buildExtensionRoutePath(props.locale));

const platformNameById = computed(() => {
  const map: Record<string, string> = {};
  for (const p of supportedPlatforms.value) {
    map[p.id] = isEn.value ? platformEnName(p.id, p.name) : p.name;
  }
  return map;
});

const relatedLinks = computed(() =>
  props.content.relatedPlatformIds.map((id) => ({
    id,
    href: buildRoutePath(props.locale, id),
    label: platformNameById.value[id] || id,
  })),
);

const deliveryToneClass = computed(() => {
  if (props.content.deliveryMode === "pure-web") {
    return "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-400/35";
  }
  if (props.content.deliveryMode === "extension-required") {
    return "bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-400/35";
  }
  return "bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-400/35";
});

const onRouteLinkClick = (
  event: MouseEvent,
  platformId: CorePlatformId | null,
  routeKind: "home" | "platform" | "extension" = platformId ? "platform" : "home",
) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  event.preventDefault();
  emit("navigate-route", { locale: props.locale, platformId, routeKind });
};
</script>

<template>
  <section
    :data-platform-landing="content.id"
    class="max-w-5xl mx-auto mb-16 space-y-12"
  >
    <nav
      aria-label="Breadcrumb"
      class="flex flex-wrap items-center gap-2 text-xs sm:text-sm text-slate-500 dark:text-slate-400"
    >
      <a
        :href="homePath"
        @click="onRouteLinkClick($event, null)"
        class="hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
      >
        {{ isEn ? "Home" : "首页" }}
      </a>
      <span aria-hidden="true">/</span>
      <span class="font-medium text-slate-800 dark:text-slate-200">
        {{ content.displayName }}
      </span>
    </nav>

    <div
      class="rounded-2xl border border-slate-200/80 dark:border-slate-700/80 bg-white/90 dark:bg-slate-800/80 p-6 sm:p-8 shadow-sm space-y-5"
    >
      <div class="flex flex-wrap items-center gap-2.5">
        <span
          :class="[
            'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border',
            deliveryToneClass,
          ]"
        >
          <AppIcon class="fas fa-check-circle text-xs"></AppIcon>
          {{ content.deliveryBadge }}
        </span>
        <span
          class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border bg-slate-50 text-slate-700 border-slate-200 dark:bg-slate-900/60 dark:text-slate-200 dark:border-slate-700"
        >
          <AppIcon class="fas fa-bolt text-xs text-amber-500"></AppIcon>
          {{ content.maxQualityBadge }}
        </span>
        <span
          class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-900/60 dark:text-slate-300 dark:border-slate-700"
        >
          {{ content.mediaTypesLabel }}
        </span>
      </div>

      <p class="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
        <strong class="text-slate-800 dark:text-slate-100">
          {{ isEn ? "Supported links: " : "支持域名与链接：" }}
        </strong>
        {{ content.supportedDomainsNote }}
      </p>

      <div class="grid grid-cols-1 md:grid-cols-3 gap-4 pt-1">
        <article
          v-for="(item, idx) in content.highlights"
          :key="idx"
          class="rounded-xl border border-slate-200/70 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-900/50 p-4 space-y-2"
        >
          <h2 class="text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100">
            {{ item.title }}
          </h2>
          <p class="text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
            {{ item.detail }}
          </p>
        </article>
      </div>

      <div
        class="rounded-xl border border-amber-200/80 dark:border-amber-700/50 bg-amber-50/70 dark:bg-amber-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
      >
        <p class="text-xs sm:text-sm text-amber-950 dark:text-amber-200 leading-relaxed">
          <strong class="font-semibold">
            {{ isEn ? "Scope & Privacy Note: " : "能力边界与隐私说明：" }}
          </strong>
          {{ content.honestLimits }}
        </p>
        <div
          v-if="content.deliveryMode !== 'pure-web'"
          class="shrink-0 flex flex-wrap items-center gap-2"
        >
          <button
            v-if="!isMobile"
            type="button"
            data-platform-extension-cta
            @click="emit('open-extension')"
            class="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-medium bg-indigo-600 bg-gradient-to-r from-indigo-500 to-purple-500 text-white hover:opacity-95 transition-opacity"
          >
            {{ isEn ? "Install Chrome MV3 Extension" : "安装 Chrome MV3 官方扩展" }}
          </button>
          <a
            :href="extensionGuidePath"
            data-platform-extension-guide-link
            @click="onRouteLinkClick($event, null, 'extension')"
            class="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-medium border border-indigo-300 dark:border-indigo-500/40 bg-white dark:bg-slate-800 text-indigo-700 dark:text-indigo-300 hover:border-indigo-500 transition-colors"
          >
            {{
              isMobile
                ? isEn
                  ? "Desktop Extension Guide →"
                  : "查看桌面端扩展教程 →"
                : isEn
                  ? "Install & SHA-256 Guide →"
                  : "安装与安全校验教程 →"
            }}
          </a>
        </div>
      </div>
    </div>

    <div id="course" class="scroll-mt-16 sm:scroll-mt-18 space-y-5">
      <h2 class="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 text-center">
        {{ isEn ? `How to Download from ${content.displayName}` : `${content.displayName}解析与下载步骤` }}
      </h2>
      <ol class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <li
          v-for="(step, idx) in content.steps"
          :key="idx"
          class="rounded-2xl border border-slate-200/80 dark:border-slate-700/80 bg-white dark:bg-slate-800 p-5 space-y-2 shadow-sm"
        >
          <span
            class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-indigo-600 text-white text-xs font-bold"
          >
            {{ idx + 1 }}
          </span>
          <p class="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
            {{ step }}
          </p>
        </li>
      </ol>
    </div>

    <div id="faq" class="scroll-mt-16 sm:scroll-mt-18 space-y-5">
      <h2 class="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 text-center">
        {{ isEn ? `${content.displayName} FAQ` : `${content.displayName}常见问题` }}
      </h2>
      <div class="max-w-3xl mx-auto space-y-3">
        <div
          v-for="(faq, idx) in content.faqs"
          :key="idx"
          class="rounded-2xl border border-slate-200/80 dark:border-slate-700/80 bg-white dark:bg-slate-800 overflow-hidden shadow-sm"
        >
          <button
            :id="`platform-faq-trigger-${idx}`"
            type="button"
            :aria-expanded="openFaqIndex === idx ? 'true' : 'false'"
            :aria-controls="`platform-faq-panel-${idx}`"
            @click="openFaqIndex = openFaqIndex === idx ? null : idx"
            class="w-full px-5 py-4 text-left text-sm sm:text-base font-medium text-slate-900 dark:text-slate-100 flex items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-700/40 transition-colors"
          >
            <span>{{ faq.q }}</span>
            <AppIcon
              :class="[
                'fas text-slate-400 shrink-0',
                openFaqIndex === idx ? 'fa-chevron-up' : 'fa-chevron-down',
              ]"
            ></AppIcon>
          </button>
          <div
            :id="`platform-faq-panel-${idx}`"
            role="region"
            :aria-labelledby="`platform-faq-trigger-${idx}`"
            v-show="openFaqIndex === idx"
            class="px-5 pb-4 text-sm text-slate-600 dark:text-slate-300 leading-relaxed"
          >
            {{ faq.a }}
          </div>
        </div>
      </div>
    </div>

    <div
      class="rounded-2xl border border-slate-200/80 dark:border-slate-700/80 bg-slate-50/80 dark:bg-slate-800/50 p-5 flex flex-wrap items-center justify-between gap-3"
    >
      <span class="text-xs sm:text-sm font-medium text-slate-600 dark:text-slate-300">
        {{ isEn ? "Explore other supported platforms:" : "更多支持的平台专题：" }}
      </span>
      <div class="flex flex-wrap items-center gap-2">
        <a
          v-for="rel in relatedLinks"
          :key="rel.id"
          :href="rel.href"
          @click="onRouteLinkClick($event, rel.id)"
          class="px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:border-indigo-400 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
        >
          {{ rel.label }}
        </a>
        <a
          :href="homePath"
          @click="onRouteLinkClick($event, null)"
          class="px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
        >
          {{ isEn ? "All 16 Platforms →" : "全部 16 平台 →" }}
        </a>
      </div>
    </div>
  </section>
</template>
