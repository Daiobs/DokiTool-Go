<script setup lang="ts">
import { computed, getCurrentInstance, getCurrentScope, onMounted, onScopeDispose, ref, watch } from "vue";
import AppIcon from "./AppIcon.vue";
import { BATCH_MAX_URLS } from "../core/batchUrlExtractor";
import { isRefererBlockedWebImageUrl } from "../core/media";
import type {
  BatchExportFormat,
  BatchFilterKey,
} from "../core/batchMediaHelpers";
import type { ExternalMediaDownloadOutcome } from "../composables/download/archive";
import { useBatchParser, type BatchQueueItem } from "../composables/useBatchParser";
import { copyTextToClipboard } from "../utils/clipboard";
import { resolvePlatformPresentation } from "../utils/platforms";
import type { ExtensionBridgeState } from "../services/extensionBridge";
import type { MediaSelection, UnifiedMedia } from "../types/media";

const props = withDefaults(
  defineProps<{
    locale?: "zh-CN" | "en";
    isReady?: boolean;
    isMobile?: boolean;
    initialBatchInput?: string;
    extensionState?: ExtensionBridgeState;
    latestExtensionVersion?: string;
  }>(),
  {
    locale: "zh-CN",
    isReady: true,
    isMobile: false,
    initialBatchInput: "",
    extensionState: () => ({
      connected: false,
      version: "",
      extensionId: "",
      capabilities: [],
      useSaveFilePicker: false,
    }),
    latestExtensionVersion: "",
  },
);

const emit = defineEmits<{
  (e: "open-extension"): void;
  (e: "copy-feedback", ok: boolean): void;
  (
    e: "show-toast",
    message: string,
    type?: "success" | "error" | "warning" | "info",
    duration?: number,
  ): void;
  (
    e: "download-batch-media",
    payload: {
      media: UnifiedMedia;
      selection?: MediaSelection | null;
      itemSelections?: Record<string, MediaSelection>;
      preferExtensionDirect?: boolean;
      extensionOnly?: boolean;
      onOutcome?: (outcome: ExternalMediaDownloadOutcome) => void;
      onDone?: (accepted: boolean) => void;
    },
  ): void;
  (
    e: "open-in-home",
    payload: { url: string; media?: UnifiedMedia | null },
  ): void;
  (e: "consume-initial-input"): void;
}>();

const isEn = computed(() => props.locale === "en");
const localeRef = computed(() => props.locale);
const extStateRef = computed<ExtensionBridgeState>(() => ({
  connected: Boolean(props.extensionState?.connected),
  version: props.extensionState?.version || "",
  extensionId: props.extensionState?.extensionId || "",
  capabilities: props.extensionState?.capabilities ?? [],
  useSaveFilePicker: Boolean(props.extensionState?.useSaveFilePicker),
}));

const {
  rawInput,
  preview,
  items,
  filteredItems,
  activeFilter,
  stats,
  isRunning,
  wasStopped,
  hasResults,
  hasSkipped,
  failedOrTimeoutCount,
  completedCount,
  totalExportableResources,
  buildExportText,
  recomputeAnalysisForItems,
  startBatch,
  stopBatch,
  resumeBatch,
  retryItem,
  retryFailedItems,
  clearAll,
} = useBatchParser({
  locale: localeRef,
  extensionState: extStateRef,
});

if (getCurrentInstance()) {
  onMounted(() => {
    if (props.initialBatchInput) {
      rawInput.value = props.initialBatchInput;
      emit("consume-initial-input");
    }
  });
} else if (props.initialBatchInput) {
  rawInput.value = props.initialBatchInput;
}

watch(
  extStateRef,
  () => {
    recomputeAnalysisForItems();
  },
  { deep: true },
);

watch(
  () => props.locale,
  (nextLocale) => {
    for (const item of items.value) {
      item.platformLabel = resolvePlatformPresentation(
        item.media?.platform || item.platform,
        nextLocale,
      ).label;
    }
  },
);

const textareaRef = ref<HTMLTextAreaElement | null>(null);
const exportFormat = ref<"urls" | "markdown" | "aria2">("urls");
const sendingAllToExtension = ref(false);
const brokenCovers = ref<Record<string, boolean>>({});
let batchSessionGen = 0;
let isUnmounted = false;
if (getCurrentScope()) {
  onScopeDispose(() => {
    isUnmounted = true;
  });
}

const extensionConnected = computed(() => extStateRef.value.connected);
const extensionUseSavePicker = computed(
  () => extensionConnected.value && extStateRef.value.useSaveFilePicker,
);

const extensionDownloadableItems = computed(() =>
  items.value.filter(
    (it) =>
      it.status === "success" &&
      it.media &&
      it.analysis &&
      it.analysis.canExtensionDownload,
  ),
);

const extensionEligibleResourceCount = computed(() =>
  extensionDownloadableItems.value.reduce(
    (sum, it) => sum + (it.analysis?.extensionEligibleCount ?? 0),
    0,
  ),
);

const exportHonestySummary = computed(() => {
  let omittedReady = 0;
  let omittedDeferred = 0;
  let refererProtected = 0;
  for (const it of items.value) {
    if (it.status !== "success" || !it.analysis) continue;
    omittedReady += it.analysis.exportOmittedReadyCount;
    omittedDeferred += it.analysis.deferredItemCount;
    refererProtected += it.analysis.refererProtectedExportCount;
  }
  return { omittedReady, omittedDeferred, refererProtected };
});

const previewOverflowCount = computed(
  () => preview.value.overflowCount ?? preview.value.overflowItems.length,
);

const previewHasXhsTokenWarning = computed(() =>
  preview.value.items.some((it) =>
    it.warnings.includes("xhs_missing_xsec_token"),
  ),
);
const previewHasProfileWarning = computed(() =>
  preview.value.items.some((it) =>
    it.warnings.includes("likely_feed_or_profile"),
  ),
);

const parsingItems = computed(() =>
  items.value.filter((it) => it.status === "parsing"),
);

const waitingItems = computed(() =>
  items.value.filter((it) => it.status === "waiting"),
);

const statusBanner = computed(() => {
  if (!hasResults.value) return null;
  if (isRunning.value) {
    const activeParsing = parsingItems.value;
    const activeWaiting = waitingItems.value;
    if (activeParsing.length > 1) {
      const waitingSuffix =
        activeWaiting.length > 0
          ? isEn.value
            ? ` (${activeWaiting.length} pacing)`
            : `（另 ${activeWaiting.length} 条等待限流/通道）`
          : "";
      return {
        tone: "indigo" as const,
        text: isEn.value
          ? `Parsing ${activeParsing.length} links across independent pools (${completedCount.value}/${stats.value.total} completed)${waitingSuffix}…`
          : `正在跨通道并行解析 ${activeParsing.length} 条（已完成 ${completedCount.value}/${stats.value.total}）${waitingSuffix}…`,
      };
    }
    if (activeParsing.length === 1) {
      const cur = activeParsing[0];
      return {
        tone: "indigo" as const,
        text: isEn.value
          ? `Parsing #${cur.index} (${completedCount.value}/${stats.value.total} completed)${cur.stageText ? ` — ${cur.stageText}` : "…"}`
          : `正在解析第 ${cur.index} 条（已完成 ${completedCount.value}/${stats.value.total}）${cur.stageText ? ` · ${cur.stageText}` : "…"}`,
      };
    }
    const coolingItem = activeWaiting.find((it) => it.cooldownSeconds > 0);
    if (coolingItem) {
      return {
        tone: "amber" as const,
        text: isEn.value
          ? `Rate-limit pacing before item #${coolingItem.index} (${coolingItem.cooldownSeconds}s remaining) — ${completedCount.value}/${stats.value.total} done.`
          : `防限流礼貌冷却中（第 ${coolingItem.index} 条，剩余 ${coolingItem.cooldownSeconds}s）· 已完成 ${completedCount.value}/${stats.value.total}。`,
      };
    }
    const waitingLockItem = activeWaiting[0];
    if (waitingLockItem) {
      return {
        tone: "amber" as const,
        text: isEn.value
          ? `Waiting for active parse in same pool before item #${waitingLockItem.index} (${completedCount.value}/${stats.value.total} done)…`
          : `等待同通道解析完成后继续第 ${waitingLockItem.index} 条（已完成 ${completedCount.value}/${stats.value.total}）…`,
      };
    }
    return {
      tone: "indigo" as const,
      text: isEn.value
        ? `Parsing batch (${completedCount.value}/${stats.value.total} completed)…`
        : `正在解析队列（已完成 ${completedCount.value}/${stats.value.total}）…`,
    };
  }
  if (wasStopped.value && hasSkipped.value) {
    return {
      tone: "amber" as const,
      text: isEn.value
        ? `Batch paused: ${stats.value.success} succeeded, ${stats.value.skipped} paused. Click Resume to continue.`
        : `已停止解析：成功 ${stats.value.success} 条，${stats.value.skipped} 条待继续。点击「继续解析」可恢复剩余链接。`,
    };
  }
  if (stats.value.success === 0 && stats.value.total > 0) {
    return {
      tone: "rose" as const,
      text: isEn.value
        ? `Batch finished with 0 succeeded out of ${stats.value.total} links. Check errors below or retry.`
        : `解析结束，共 ${stats.value.total} 条链接均未成功，请查看下方原因或单独重试。`,
    };
  }
  return {
    tone: "emerald" as const,
    text: isEn.value
      ? `Batch complete — returned ${stats.value.total} results (${stats.value.success} succeeded).`
      : `解析完成，共返回 ${stats.value.total} 条结果（成功 ${stats.value.success} 条）。`,
  };
});

const statusFilterChips = computed<
  Array<{ key: BatchFilterKey; label: string; count: number }>
>(() => [
  { key: "all", label: isEn.value ? "All" : "全部", count: stats.value.total },
  {
    key: "success",
    label: isEn.value ? "Success" : "成功",
    count: stats.value.success,
  },
  {
    key: "failed",
    label: isEn.value ? "Failed" : "失败",
    count: stats.value.failed,
  },
  {
    key: "timeout",
    label: isEn.value ? "Timeout" : "超时",
    count: stats.value.timeout,
  },
  {
    key: "skipped",
    label: isEn.value ? "Skipped" : "跳过",
    count: stats.value.skipped,
  },
  {
    key: "video",
    label: isEn.value ? "Video" : "视频",
    count: stats.value.video,
  },
  {
    key: "image",
    label: isEn.value ? "Image" : "图片",
    count: stats.value.image,
  },
]);

function handleStart(): void {
  if (!props.isReady || isRunning.value) return;
  batchSessionGen++;
  brokenCovers.value = {};
  const result = startBatch();
  if (result.items.length === 0) {
    emit(
      "show-toast",
      isEn.value
        ? "No valid public share links detected. Paste one link per line."
        : "未识别到有效的公开分享链接，请每行粘贴一条链接或分享口令",
      "warning",
    );
    textareaRef.value?.focus();
    return;
  }
  const extraCount = result.overflowCount ?? result.overflowItems.length;
  if (extraCount > 0 || result.inputTruncated) {
    const suffix = result.inputTruncated ? "+" : "";
    emit(
      "show-toast",
      isEn.value
        ? `Batch limit is ${BATCH_MAX_URLS} links: queued the first ${BATCH_MAX_URLS} and ignored ${extraCount}${suffix}.`
        : `单批最多支持 ${BATCH_MAX_URLS} 条链接，已自动解析前 ${BATCH_MAX_URLS} 条并忽略其余 ${extraCount}${suffix} 条`,
      "info",
      4500,
    );
  }
}

async function handleQuickPaste(): Promise<void> {
  if (!props.isReady || isRunning.value) return;
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.readText === "function"
    ) {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        rawInput.value = rawInput.value.trim()
          ? `${rawInput.value.trimEnd()}\n${text.trim()}`
          : text.trim();
        textareaRef.value?.focus();
        return;
      }
      emit(
        "show-toast",
        isEn.value ? "Clipboard is empty" : "剪贴板为空，请先复制分享链接",
        "info",
      );
      return;
    }
  } catch {
    // Clipboard read permission denied or unsupported
  }
  textareaRef.value?.focus();
  emit(
    "show-toast",
    isEn.value
      ? "Paste directly into the box (Ctrl/Cmd + V)"
      : "请直接在输入框内粘贴链接（Ctrl/Cmd + V）",
    "info",
  );
}

async function copyText(text: string): Promise<void> {
  if (!text.trim()) {
    emit("copy-feedback", false);
    return;
  }
  const ok = await copyTextToClipboard(text);
  emit("copy-feedback", ok);
}

async function handleCopyCardDirectUrls(item: BatchQueueItem): Promise<void> {
  const analysis = item.analysis;
  if (!analysis || analysis.exportResources.length === 0) {
    emit("copy-feedback", false);
    return;
  }
  const text = analysis.exportResources.map((r) => r.url).join("\n");
  const ok = await copyTextToClipboard(text);
  if (!ok) {
    emit("copy-feedback", false);
    return;
  }
  const count = analysis.exportResources.length;
  const omitted = analysis.exportOmittedReadyCount;
  const deferred = analysis.deferredItemCount;
  const protectedCount = analysis.refererProtectedExportCount;
  if (omitted > 0 || deferred > 0 || protectedCount > 0) {
    const notesEn: string[] = [];
    const notesZh: string[] = [];
    if (omitted > 0) {
      notesEn.push(
        `${omitted} item(s) omitted (require local mux/HLS remux)`,
      );
      notesZh.push(`${omitted} 项需合流/HLS 封装未包含在纯直链中`);
    }
    if (deferred > 0) {
      notesEn.push(
        `${deferred} deferred part(s) not yet resolved (open Full Details)`,
      );
      notesZh.push(`${deferred} 个分 P 尚未解析（请打开完整详情加载）`);
    }
    if (protectedCount > 0) {
      notesEn.push(
        `${protectedCount} link(s) are Referer-protected (require extension or Referer header)`,
      );
      notesZh.push(`${protectedCount} 条链接受防盗链保护（浏览器直接打开可能 403，需扩展或带 Referer）`);
    }
    emit(
      "show-toast",
      isEn.value
        ? `Copied ${count} direct URL(s); ${notesEn.join("; ")}.`
        : `已复制 ${count} 条直链（${notesZh.join("；")}）`,
      "info",
      5500,
    );
    return;
  }
  emit("copy-feedback", true);
}

async function handleCopyAllResources(): Promise<void> {
  const output = buildExportText(exportFormat.value);
  if (!output) {
    emit(
      "show-toast",
      isEn.value
        ? "No downloadable direct resource links available yet"
        : "暂无可复制的成功资源链接",
      "info",
    );
    return;
  }
  const ok = await copyTextToClipboard(output);
  if (ok) {
    const { omittedReady, omittedDeferred, refererProtected } =
      exportHonestySummary.value;
    if (omittedReady > 0 || omittedDeferred > 0 || refererProtected > 0) {
      const notesEn: string[] = [];
      const notesZh: string[] = [];
      if (omittedReady > 0) {
        notesEn.push(`${omittedReady} mux/HLS-only item(s) omitted`);
        notesZh.push(`另有 ${omittedReady} 项仅支持合流/HLS 封装未导出直链`);
      }
      if (omittedDeferred > 0) {
        notesEn.push(`${omittedDeferred} deferred part(s) require Full Details`);
        notesZh.push(`另有 ${omittedDeferred} 个待解析分 P 需在完整详情加载`);
      }
      if (refererProtected > 0) {
        notesEn.push(`${refererProtected} link(s) Referer-protected`);
        notesZh.push(`其中 ${refererProtected} 条受防盗链保护`);
      }
      emit(
        "show-toast",
        isEn.value
          ? `Copied ${totalExportableResources.value} direct link(s) (${exportFormat.value.toUpperCase()}); ${notesEn.join("; ")}.`
          : `已复制 ${totalExportableResources.value} 条直链（${notesZh.join("；")}）`,
        omittedReady > 0 || omittedDeferred > 0 ? "info" : "success",
        5500,
      );
      return;
    }
    emit(
      "show-toast",
      isEn.value
        ? `Copied ${totalExportableResources.value} resource links (${exportFormat.value.toUpperCase()})`
        : `已复制 ${totalExportableResources.value} 条成功资源链接`,
      "success",
    );
  } else {
    emit("copy-feedback", false);
  }
}

function triggerClientTextDownload(
  content: string,
  filename: string,
  mimeType: string,
): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 45_000);
  }
}

function handleExportFile(format: Extract<BatchExportFormat, "txt" | "json">): void {
  const output = buildExportText(format);
  if (!output) {
    emit(
      "show-toast",
      isEn.value
        ? "No succeeded results to export yet"
        : "暂无可导出的成功结果",
      "info",
    );
    return;
  }
  const ext = format === "json" ? "json" : "txt";
  const mime =
    format === "json"
      ? "application/json;charset=utf-8"
      : "text/plain;charset=utf-8";
  triggerClientTextDownload(output, `dokitool-batch-links.${ext}`, mime);
  const { omittedReady, omittedDeferred, refererProtected } =
    exportHonestySummary.value;
  if (omittedReady > 0 || omittedDeferred > 0 || refererProtected > 0) {
    const notesEn: string[] = [];
    const notesZh: string[] = [];
    if (omittedReady > 0) {
      notesEn.push(`${omittedReady} mux/HLS-only item(s) omitted`);
      notesZh.push(`另有 ${omittedReady} 项仅支持合流/HLS 封装未写入直链清单`);
    }
    if (omittedDeferred > 0) {
      notesEn.push(`${omittedDeferred} deferred part(s) require Full Details`);
      notesZh.push(`另有 ${omittedDeferred} 个待解析分 P 需在完整详情加载`);
    }
    if (refererProtected > 0) {
      notesEn.push(`${refererProtected} link(s) Referer-protected`);
      notesZh.push(`其中 ${refererProtected} 条受防盗链保护`);
    }
    emit(
      "show-toast",
      isEn.value
        ? `Exported manifest (dokitool-batch-links.${ext}); ${notesEn.join("; ")}.`
        : `已导出清单文件（dokitool-batch-links.${ext}；${notesZh.join("；")}）`,
      omittedReady > 0 || omittedDeferred > 0 ? "info" : "success",
      5500,
    );
    return;
  }
  emit(
    "show-toast",
    isEn.value
      ? `Exported manifest (dokitool-batch-links.${ext})`
      : `已导出清单文件（dokitool-batch-links.${ext}）`,
    "success",
  );
}

function formatPartialSkipDetails(
  counts: {
    skippedLivePhotos?: number;
    skippedUnavailable?: number;
    skippedDeferred?: number;
    skippedExtensionRequired?: number;
    skippedUnsupported?: number;
  },
  en: boolean,
): string {
  const parts: string[] = [];
  const live = counts.skippedLivePhotos ?? 0;
  const unavail = counts.skippedUnavailable ?? 0;
  const deferred = counts.skippedDeferred ?? 0;
  const extReq = counts.skippedExtensionRequired ?? 0;
  const unsupported = counts.skippedUnsupported ?? 0;
  if (live > 0) {
    parts.push(
      en
        ? `${live} Live Photo item(s) (use per-card Download to save ZIP)`
        : `${live} 项实况照片（请单卡下载保存 ZIP）`,
    );
  }
  if (deferred > 0) {
    parts.push(
      en
        ? `${deferred} deferred part(s) (open Full Details to resolve & select quality)`
        : `${deferred} 个待解析分 P（请打开完整详情按需加载并选择清晰度）`,
    );
  }
  if (unavail > 0) {
    parts.push(
      en
        ? `${unavail} unavailable item(s)`
        : `${unavail} 项不可用资源`,
    );
  }
  if (extReq > 0) {
    parts.push(
      en
        ? `${extReq} item(s) require connected/updated Chrome extension`
        : `${extReq} 项需连接或升级 Chrome 官方扩展`,
    );
  }
  if (unsupported > 0) {
    parts.push(
      en
        ? `${unsupported} non-whitelisted/unsupported item(s)`
        : `${unsupported} 项非白名单或不支持条目`,
    );
  }
  return parts.join(en ? "; " : "、");
}

function handleDownloadCard(item: BatchQueueItem): void {
  if (!item.media || !item.analysis) return;
  if (
    item.analysis.readyItemCount === 0 &&
    item.analysis.deferredItemCount > 0
  ) {
    emit("open-in-home", { url: item.url, media: item.media });
    return;
  }
  if (item.analysis.deliveryMode === "unavailable") {
    emit(
      "show-toast",
      isEn.value
        ? "No downloadable media resources are available in this post."
        : "该作品暂无可下载的媒体资源。",
      "warning",
    );
    return;
  }
  if (item.analysis.requiresExtension) {
    emit("open-extension");
    return;
  }
  const isAlbumCard =
    item.analysis.primaryKind === "album" ||
    (item.analysis.primaryKind === "live_photo" &&
      item.analysis.livePhotoCount > 1);
  emit("download-batch-media", {
    media: item.media,
    selection: item.analysis.primarySelection,
    itemSelections: item.analysis.itemSelections,
    preferExtensionDirect: extensionConnected.value,
    onOutcome: (outcome) => {
      if (outcome.deduped || outcome.notifiedByArchive) return;
      const deferred = outcome.skippedDeferredCount ?? 0;
      const extReq = outcome.skippedExtensionRequiredCount ?? 0;
      const unsupported = isAlbumCard ? 0 : outcome.skippedUnsupportedCount;
      const skippedExtra =
        outcome.skippedUnavailableCount + deferred + extReq + unsupported;
      if (outcome.queuedCount > 0 && skippedExtra > 0) {
        const detail = formatPartialSkipDetails(
          {
            skippedUnavailable: outcome.skippedUnavailableCount,
            skippedDeferred: deferred,
            skippedExtensionRequired: extReq,
            skippedUnsupported: unsupported,
          },
          isEn.value,
        );
        emit(
          "show-toast",
          isEn.value
            ? `Queued ${outcome.queuedCount}/${outcome.totalItems} item(s); skipped ${detail}.`
            : `已提交 ${outcome.queuedCount}/${outcome.totalItems} 项下载；跳过 ${detail}。`,
          "info",
          5500,
        );
      } else if (outcome.queuedCount === 0 && extReq > 0) {
        emit(
          "show-toast",
          isEn.value
            ? "Connected DokiTool Chrome extension is unavailable or needs an update to save these streams."
            : "DokiTool Chrome 扩展未连接或需要升级后才能保存当前流媒体。",
          "warning",
          5500,
        );
      }
    },
  });
}

async function handleSendAllToExtension(): Promise<void> {
  if (!extensionConnected.value) {
    emit("open-extension");
    return;
  }
  if (sendingAllToExtension.value) return;
  const targets = extensionDownloadableItems.value;
  if (targets.length === 0) {
    emit(
      "show-toast",
      isEn.value
        ? "No succeeded items ready for extension download"
        : "暂无可送入扩展下载的成功条目",
      "info",
    );
    return;
  }

  const dispatchGen = batchSessionGen;
  sendingAllToExtension.value = true;
  let queuedResources = 0;
  let skippedLivePhotos = 0;
  let skippedUnavailable = 0;
  let skippedDeferred = 0;
  let skippedExtensionRequired = 0;
  let skippedInFlight = 0;
  let skippedUnsupported = 0;
  try {
    for (const item of targets) {
      if (isUnmounted || dispatchGen !== batchSessionGen) break;
      if (!item.media || !item.analysis) continue;
      let outcome: ExternalMediaDownloadOutcome | null = null;
      const accepted = await new Promise<boolean>((resolve) => {
        emit("download-batch-media", {
          media: item.media!,
          selection: item.analysis!.primarySelection,
          itemSelections: item.analysis!.itemSelections,
          preferExtensionDirect: true,
          extensionOnly: true,
          onOutcome: (res) => {
            outcome = res;
          },
          onDone: (ok) => resolve(ok),
        });
      });
      if (isUnmounted || dispatchGen !== batchSessionGen) break;
      const resolvedOutcome = outcome as ExternalMediaDownloadOutcome | null;
      if (resolvedOutcome) {
        queuedResources += resolvedOutcome.queuedCount;
        skippedLivePhotos += resolvedOutcome.skippedLivePhotoCount;
        skippedUnavailable += resolvedOutcome.skippedUnavailableCount;
        skippedDeferred += resolvedOutcome.skippedDeferredCount ?? 0;
        skippedExtensionRequired +=
          resolvedOutcome.skippedExtensionRequiredCount ?? 0;
        skippedInFlight += resolvedOutcome.skippedInFlightCount ?? 0;
        skippedUnsupported += resolvedOutcome.skippedUnsupportedCount;
      } else if (accepted) {
        queuedResources += Math.max(1, item.analysis.extensionEligibleCount);
        skippedLivePhotos += item.analysis.extensionSkippedLivePhotoCount;
        skippedUnavailable += item.analysis.unavailableItemCount;
        skippedDeferred += item.analysis.deferredItemCount;
      } else {
        skippedUnsupported += Math.max(1, item.analysis.readyItemCount);
      }
    }
    if (isUnmounted || dispatchGen !== batchSessionGen) return;
    const totalSkipped =
      skippedLivePhotos +
      skippedUnavailable +
      skippedDeferred +
      skippedExtensionRequired +
      skippedUnsupported;
    if (queuedResources > 0 && totalSkipped > 0) {
      const skipDetail = formatPartialSkipDetails(
        {
          skippedLivePhotos,
          skippedUnavailable,
          skippedDeferred,
          skippedExtensionRequired,
          skippedUnsupported,
        },
        isEn.value,
      );
      emit(
        "show-toast",
        isEn.value
          ? `Sent ${queuedResources} resource(s) to the extension queue; skipped ${skipDetail}.`
          : `已将 ${queuedResources} 项资源送入扩展后台队列；已跳过 ${skipDetail}。`,
        "info",
        6000,
      );
    } else if (queuedResources > 0) {
      emit(
        "show-toast",
        isEn.value
          ? `Sent ${queuedResources} item(s) to the extension background queue (up to 3 concurrent).`
          : `已将 ${queuedResources} 项素材送入扩展后台队列（最多 3 并发合流落盘）`,
        "success",
        4500,
      );
    } else if (skippedExtensionRequired > 0) {
      emit(
        "show-toast",
        isEn.value
          ? "DokiTool Chrome extension disconnected or requires an update — reconnect or upgrade and try again."
          : "DokiTool Chrome 扩展已断开或版本过旧，请重新连接或升级扩展后再试。",
        "warning",
        5500,
      );
      emit("open-extension");
    } else if (skippedInFlight > 0) {
      if (totalSkipped > 0) {
        const skipDetail = formatPartialSkipDetails(
          {
            skippedLivePhotos,
            skippedUnavailable,
            skippedDeferred,
            skippedExtensionRequired,
            skippedUnsupported,
          },
          isEn.value,
        );
        emit(
          "show-toast",
          isEn.value
            ? `${skippedInFlight} resource(s) are already downloading in the queue; skipped ${skipDetail}.`
            : `${skippedInFlight} 项资源已在下载队列中；已跳过 ${skipDetail}。`,
          "info",
          5500,
        );
      } else {
        emit(
          "show-toast",
          isEn.value
            ? "All selected resources are already downloading in the queue."
            : "当前条目均已在下载队列中，无需重复提交。",
          "info",
          4000,
        );
      }
    } else {
      emit(
        "show-toast",
        isEn.value
          ? "These links are outside the extension whitelist or Live Photos — use per-card Download or Copy Links."
          : "当前条目不属于扩展白名单直下范围或为实况照片，请使用单卡下载或复制直链",
        "warning",
        5000,
      );
    }
  } finally {
    sendingAllToExtension.value = false;
  }
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

function statusBadgeLabel(item: BatchQueueItem): string {
  switch (item.status) {
    case "queued":
      return isEn.value ? "Queued" : "排队中";
    case "waiting":
      if (item.cooldownSeconds > 0) {
        return isEn.value
          ? `Pacing ${item.cooldownSeconds}s`
          : `冷却 ${item.cooldownSeconds}s`;
      }
      return isEn.value ? "Waiting…" : "等待通道…";
    case "parsing":
      return isEn.value ? "Parsing…" : "解析中…";
    case "success":
      return isEn.value ? "Success" : "解析成功";
    case "timeout":
      return isEn.value ? "Timeout" : "解析超时";
    case "skipped":
      return isEn.value ? "Skipped" : "已跳过";
    default:
      return isEn.value ? "Failed" : "解析失败";
  }
}

function statusBadgeClass(item: BatchQueueItem): string {
  switch (item.status) {
    case "success":
      return "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30";
    case "failed":
      return "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30";
    case "timeout":
      return "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30";
    case "waiting":
      return "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30";
    case "parsing":
      return "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30";
    default:
      return "bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700";
  }
}

function mediaKindBadge(item: BatchQueueItem): string {
  const a = item.analysis;
  if (!a) return "";
  if (a.primaryKind === "mixed") {
    const partsEn: string[] = [];
    const partsZh: string[] = [];
    if (a.videoCount > 0) {
      partsEn.push(`${a.videoCount} video`);
      partsZh.push(`${a.videoCount} 视频`);
    }
    if (a.imageCount > 0) {
      partsEn.push(`${a.imageCount} image${a.imageCount > 1 ? "s" : ""}`);
      partsZh.push(`${a.imageCount} 图片`);
    }
    if (a.livePhotoCount > 0) {
      partsEn.push(`${a.livePhotoCount} Live`);
      partsZh.push(`${a.livePhotoCount} 实况`);
    }
    return isEn.value
      ? `Mixed · ${partsEn.join(" + ")}`
      : `混排 · ${partsZh.join(" + ")}`;
  }
  if (a.primaryKind === "album") {
    const total = a.imageCount + a.livePhotoCount;
    if (a.livePhotoCount > 0) {
      return isEn.value
        ? `Album · ${total} (${a.livePhotoCount} Live)`
        : `图集 · ${total} 项（含 ${a.livePhotoCount} 实况）`;
    }
    return isEn.value ? `Album · ${a.imageCount}` : `图集 · ${a.imageCount} 张`;
  }
  if (a.primaryKind === "live_photo") {
    return isEn.value
      ? `Live Photo${a.livePhotoCount > 1 ? ` · ${a.livePhotoCount}` : ""}`
      : `实况${a.livePhotoCount > 1 ? ` · ${a.livePhotoCount} 组` : ""}`;
  }
  if (a.primaryKind === "image") return isEn.value ? "Image" : "图片";
  if (a.primaryKind === "audio") return isEn.value ? "Audio" : "音频";
  return a.itemCount > 1
    ? isEn.value
      ? `Video · ${a.itemCount} items`
      : `视频 · ${a.itemCount} P`
    : isEn.value
      ? "Video"
      : "视频";
}

function handleClearAll(): void {
  batchSessionGen++;
  brokenCovers.value = {};
  clearAll();
}

function handleRetryItem(id: string): void {
  if (brokenCovers.value[id]) {
    const next = { ...brokenCovers.value };
    delete next[id];
    brokenCovers.value = next;
  }
  retryItem(id);
}

function handleRetryFailedItems(): void {
  let changed = false;
  const next = { ...brokenCovers.value };
  for (const item of items.value) {
    if (
      (item.status === "failed" || item.status === "timeout") &&
      next[item.id]
    ) {
      delete next[item.id];
      changed = true;
    }
  }
  if (changed) {
    brokenCovers.value = next;
  }
  retryFailedItems();
}

function primaryDownloadButtonLabel(item: BatchQueueItem): string {
  const a = item.analysis;
  if (!a) return isEn.value ? "Download" : "下载";
  if (a.readyItemCount === 0 && a.deferredItemCount > 0) {
    return isEn.value
      ? `Open Details (${a.deferredItemCount} parts)`
      : `完整详情加载 (${a.deferredItemCount} P)`;
  }
  if (a.deliveryMode === "unavailable") {
    return isEn.value ? "Unavailable" : "暂不可下载";
  }
  if (a.requiresExtension) {
    if (extensionConnected.value) {
      return isEn.value ? "Upgrade Extension to Save" : "升级扩展无损保存";
    }
    return props.isMobile
      ? isEn.value
        ? "Desktop Extension Required"
        : "需桌面端扩展"
      : isEn.value
        ? "Install Extension to Save"
        : "安装扩展无损保存";
  }
  if (a.deliveryMode === "extension_ready") {
    if (a.readyItemCount > 1) {
      return isEn.value
        ? `Send to Extension (${a.readyItemCount})`
        : `送入扩展下载 (${a.readyItemCount})`;
    }
    return isEn.value ? "Send to Extension" : "送入扩展下载";
  }
  if (a.primaryKind === "mixed") {
    return isEn.value
      ? `Download All (${a.readyItemCount})`
      : `下载全部 (${a.readyItemCount})`;
  }
  if (a.primaryKind === "album") {
    const total = a.readyItemCount > 0 ? a.readyItemCount : a.imageCount + a.livePhotoCount;
    return isEn.value
      ? `Download Album (${total})`
      : `下载图集 (${total})`;
  }
  if (a.primaryKind === "live_photo" && a.livePhotoCount > 1) {
    const total = a.readyItemCount > 0 ? a.readyItemCount : a.livePhotoCount;
    return isEn.value
      ? `Download Live Album (${total})`
      : `下载实况图集 (${total})`;
  }
  if (a.primaryKind === "video" && a.readyItemCount > 1) {
    return isEn.value
      ? `Download All (${a.readyItemCount})`
      : `下载全部 (${a.readyItemCount} P)`;
  }
  return isEn.value ? "Download" : "下载本条";
}

function safeBatchCoverUrl(raw: string | undefined): string {
  return raw && !isRefererBlockedWebImageUrl(raw) ? raw : "";
}

function markCoverBroken(id: string): void {
  brokenCovers.value = { ...brokenCovers.value, [id]: true };
}
</script>

<template>
  <section
    data-batch-parse-page="true"
    class="py-8 sm:py-10 max-w-5xl mx-auto"
  >
    <!-- Hero Header -->
    <div class="text-center mb-6 sm:mb-8">
      <h1 class="text-3xl sm:text-4xl font-extrabold tracking-tight text-slate-900 dark:text-white">
        {{ isEn ? "Batch Parser" : "批量解析" }}
      </h1>
      <p class="mt-2.5 text-sm sm:text-base text-slate-600 dark:text-slate-400 max-w-2xl mx-auto">
        {{
          isEn
            ? `One link per line, up to ${BATCH_MAX_URLS} links per batch — independent platforms parse in parallel with rate-limit pacing.`
            : `一行一个链接，一次最多 ${BATCH_MAX_URLS} 条；跨平台智能并行解析并保留每条素材的独立状态。`
        }}
      </p>

      <!-- Honest Extension Cooperation Strip -->
      <div
        v-if="extensionConnected"
        data-batch-ext-banner="connected"
        class="mt-4 inline-flex flex-wrap items-center justify-center gap-2 rounded-xl border border-emerald-200/80 bg-emerald-50/80 px-3.5 py-2 text-xs text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200"
      >
        <span class="w-2 h-2 rounded-full bg-emerald-500 shrink-0" aria-hidden="true"></span>
        <span>
          {{
            isEn
              ? `Chrome Extension${extStateRef.version ? ` v${extStateRef.version}` : ""} connected — cooperative parsing and background lossless downloads active.`
              : `Chrome 官方扩展${extStateRef.version ? ` v${extStateRef.version}` : ""} 已连接 · 支持协同解析与一键后台无损下载`
          }}
        </span>
        <span
          v-if="extensionUseSavePicker"
          class="text-amber-700 dark:text-amber-300"
        >
          {{
            isEn
              ? "(Note: Ask-where-to-save is enabled in extension settings, so Chrome will prompt per file.)"
              : "（提示：扩展当前开启了「每次另存为」，批量下载时浏览器会逐条弹出保存框）"
          }}
        </span>
      </div>
      <div
        v-else-if="!isMobile"
        data-batch-ext-banner="disconnected"
        class="mt-4 inline-flex flex-wrap items-center justify-center gap-2 rounded-xl border border-indigo-200/70 bg-indigo-50/70 px-3.5 py-2 text-xs text-indigo-800 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-200"
      >
        <AppIcon class="fas fa-bolt text-indigo-500 dark:text-indigo-400" aria-hidden="true"></AppIcon>
        <span>
          {{
            isEn
              ? "Pure web supports direct parsing & link export; install the official Chrome extension to unlock YouTube, Bilibili 1080P, TikTok & one-click background downloads."
              : "纯网页支持抖音 4K / 小红书 / 快手等直下与导出清单；安装 Chrome 官方扩展可联动 YouTube、B站 1080P、TikTok 与一键后台下载。"
          }}
        </span>
        <button
          type="button"
          class="font-semibold underline underline-offset-2 hover:text-indigo-600 dark:hover:text-indigo-300"
          @click="emit('open-extension')"
        >
          {{ isEn ? "Install Extension" : "了解扩展" }}
        </button>
      </div>
    </div>

    <!-- Input Card -->
    <div class="rounded-2xl border border-slate-200/80 dark:border-slate-700/70 bg-white/95 dark:bg-slate-900/85 shadow-sm p-4 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2.5">
        <label
          for="batch-urls-textarea"
          class="text-sm font-semibold text-slate-800 dark:text-slate-100"
        >
          {{ isEn ? "Media Links" : "素材链接" }}
        </label>
        <div class="flex items-center gap-2 text-xs">
          <span
            data-batch-detected-count
            :class="[
              'inline-flex items-center px-2 py-0.5 rounded-full font-medium',
              previewOverflowCount > 0 || preview.inputTruncated
                ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                : preview.items.length > 0
                  ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300'
                  : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
            ]"
          >
            {{ preview.items.length }} / {{ BATCH_MAX_URLS }}
          </span>
          <button
            type="button"
            :disabled="!isReady || isRunning"
            class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition"
            @click="handleQuickPaste"
          >
            {{ isEn ? "Paste" : "粘贴" }}
          </button>
          <button
            type="button"
            :disabled="!isReady || (!rawInput && !hasResults)"
            class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition"
            @click="handleClearAll"
          >
            {{ isEn ? "Clear" : "清空" }}
          </button>
        </div>
      </div>

      <textarea
        id="batch-urls-textarea"
        ref="textareaRef"
        v-model="rawInput"
        data-batch-input
        data-allow-mismatch="attribute"
        rows="7"
        :readonly="isRunning"
        spellcheck="false"
        :placeholder="
          isEn
            ? 'Paste up to 8 share links or copied app share snippets (one per line)...\nhttps://www.douyin.com/video/...\nhttps://www.xiaohongshu.com/discovery/item/...\nhttps://youtu.be/...'
            : '每行粘贴 1 条视频/图文链接，或直接粘贴含文字和 Emoji 的 App 分享口令（最多 8 条）…\nhttps://www.douyin.com/user/self?modal_id=...\nhttps://www.xiaohongshu.com/discovery/item/...\nhttps://www.bilibili.com/video/BV...'
        "
        class="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-950/60 px-3.5 py-3 text-sm leading-relaxed text-slate-800 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/70 focus:border-indigo-500 resize-y font-mono"
      ></textarea>

      <!-- Live Preflight Extraction Feedback -->
      <div
        v-if="rawInput.trim()"
        data-batch-preflight-summary
        class="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400"
      >
        <span class="inline-flex items-center gap-1 font-medium text-slate-700 dark:text-slate-200">
          <AppIcon class="fas fa-check-circle text-emerald-500" aria-hidden="true"></AppIcon>
          {{
            isEn
              ? `Detected ${preview.items.length} valid link(s)`
              : `已识别 ${preview.items.length} 条有效链接`
          }}
        </span>
        <span
          v-if="preview.healedWrapCount > 0"
          class="inline-flex items-center px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300"
        >
          {{
            isEn
              ? `Auto-repaired ${preview.healedWrapCount} wrapped URL(s)`
              : `已自动修复 ${preview.healedWrapCount} 条换行截断`
          }}
        </span>
        <span
          v-if="preview.duplicateCount > 0"
          class="inline-flex items-center px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
        >
          {{
            isEn
              ? `${preview.duplicateCount} duplicate(s) skipped`
              : `已去重 ${preview.duplicateCount} 条`
          }}
        </span>
        <span
          v-if="previewOverflowCount > 0"
          class="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 font-medium"
        >
          {{
            isEn
              ? `Cap ${BATCH_MAX_URLS}: ${previewOverflowCount}${preview.inputTruncated ? "+" : ""} extra link(s) ignored`
              : `超出 ${BATCH_MAX_URLS} 条上限，将忽略后 ${previewOverflowCount}${preview.inputTruncated ? "+" : ""} 条`
          }}
        </span>
        <span
          v-if="preview.inputTruncated"
          class="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
        >
          {{
            isEn
              ? "Large input truncated during preview scan (first 8 valid links still queued)"
              : "粘贴内容较长，预检仅扫描前部内容（前 8 条有效链接正常解析）"
          }}
        </span>
        <span
          v-if="previewHasXhsTokenWarning"
          class="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
        >
          {{
            isEn
              ? "Tip: Some Xiaohongshu PC links miss xsec_token — copying full share text improves success."
              : "提示：部分小红书链接缺少 xsec_token，建议复制完整分享口令以提高成功率"
          }}
        </span>
        <span
          v-if="previewHasProfileWarning"
          class="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
        >
          {{
            isEn
              ? "Tip: A link looks like a profile/homepage without a specific post ID."
              : "提示：部分链接疑似主页/列表页（缺少具体作品 ID）"
          }}
        </span>
      </div>

      <!-- Primary Controls Row -->
      <div class="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          data-batch-start-btn
          :disabled="!isReady || isRunning || preview.items.length === 0"
          class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold bg-indigo-600 bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-700 hover:to-purple-700 text-white shadow-sm disabled:opacity-50 disabled:cursor-not-allowed transition ux-focus"
          @click="handleStart"
        >
          <AppIcon
            :class="[
              'fas',
              !isReady || isRunning ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles',
            ]"
            aria-hidden="true"
          ></AppIcon>
          <span>
            {{
              !isReady
                ? isEn
                  ? "Preparing…"
                  : "正在准备…"
                : isRunning
                  ? isEn
                    ? "Parsing Batch…"
                    : "正在批量解析…"
                  : isEn
                    ? "Start Batch Parse"
                    : "开始批量解析"
            }}
          </span>
        </button>

        <button
          v-if="isRunning"
          type="button"
          data-batch-stop-btn
          class="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-medium border border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100 dark:border-rose-500/40 dark:bg-rose-500/15 dark:text-rose-300 transition ux-focus"
          @click="stopBatch"
        >
          <AppIcon class="fas fa-times" aria-hidden="true"></AppIcon>
          <span>{{ isEn ? "Stop" : "停止解析" }}</span>
        </button>

        <button
          v-if="!isRunning && hasSkipped"
          type="button"
          data-batch-resume-btn
          class="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-medium border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300 transition ux-focus"
          @click="resumeBatch"
        >
          <AppIcon class="fas fa-play-circle" aria-hidden="true"></AppIcon>
          <span>
            {{
              isEn
                ? `Resume (${stats.skipped})`
                : `继续解析 (${stats.skipped})`
            }}
          </span>
        </button>

        <button
          v-if="!isRunning && failedOrTimeoutCount > 0"
          type="button"
          data-batch-retry-failed-btn
          class="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-medium border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 dark:border-indigo-500/35 dark:bg-indigo-500/15 dark:text-indigo-300 transition ux-focus"
          @click="handleRetryFailedItems"
        >
          <AppIcon class="fas fa-redo" aria-hidden="true"></AppIcon>
          <span>
            {{
              isEn
                ? `Retry Failed (${failedOrTimeoutCount})`
                : `重试失败项 (${failedOrTimeoutCount})`
            }}
          </span>
        </button>

        <p class="text-xs text-slate-500 dark:text-slate-400">
          {{
            isEn
              ? "Results appear item by item — a failed link never blocks the rest."
              : "解析结果会逐条展示，失败链接不会影响其他链接。"
          }}
        </p>
      </div>
    </div>

    <!-- Results Section -->
    <div v-if="hasResults" data-batch-results class="mt-8 space-y-4">
      <!-- Results Header & Global Actions -->
      <div class="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div>
          <h2 class="text-lg font-bold text-slate-900 dark:text-white">
            {{ isEn ? "Results" : "解析结果" }}
          </h2>
          <div class="mt-2 flex flex-wrap items-center gap-2 text-xs font-medium">
            <span class="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              {{ isEn ? `Total ${stats.total}` : `总链接 ${stats.total}` }}
            </span>
            <span class="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
              {{ isEn ? `Success ${stats.success}` : `成功 ${stats.success}` }}
            </span>
            <span class="px-2.5 py-1 rounded-full bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300">
              {{ isEn ? `Failed ${stats.failed}` : `失败 ${stats.failed}` }}
            </span>
            <span class="px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
              {{ isEn ? `Timeout ${stats.timeout}` : `超时 ${stats.timeout}` }}
            </span>
            <span class="px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400">
              {{ isEn ? `Skipped ${stats.skipped}` : `跳过 ${stats.skipped}` }}
            </span>
            <span class="px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
              {{ isEn ? `Video ${stats.video}` : `视频 ${stats.video}` }}
            </span>
            <span class="px-2.5 py-1 rounded-full bg-purple-50 text-purple-700 dark:bg-purple-500/15 dark:text-purple-300">
              {{ isEn ? `Image ${stats.image}` : `图片 ${stats.image}` }}
            </span>
          </div>
        </div>

        <!-- Global Export / Extension Bulk Actions -->
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="extensionConnected && extensionDownloadableItems.length > 0"
            type="button"
            data-batch-send-all-ext
            :disabled="sendingAllToExtension"
            class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm disabled:opacity-60 transition ux-focus"
            @click="handleSendAllToExtension"
          >
            <AppIcon
              :class="['fas', sendingAllToExtension ? 'fa-spinner fa-spin' : 'fa-download']"
              aria-hidden="true"
            ></AppIcon>
            <span>
              {{
                extensionEligibleResourceCount > extensionDownloadableItems.length
                  ? isEn
                    ? `Send All to Extension (${extensionDownloadableItems.length} · ${extensionEligibleResourceCount} items)`
                    : `全部送入扩展下载 (${extensionDownloadableItems.length} 条 · ${extensionEligibleResourceCount} 项)`
                  : isEn
                    ? `Send All to Extension (${extensionDownloadableItems.length})`
                    : `全部送入扩展下载 (${extensionDownloadableItems.length})`
              }}
            </span>
          </button>

          <select
            v-model="exportFormat"
            :aria-label="isEn ? 'Link copy format' : '复制格式'"
            class="px-2.5 py-2 rounded-xl text-xs border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          >
            <option value="urls">{{ isEn ? "URLs" : "纯直链" }}</option>
            <option value="markdown">Markdown</option>
            <option value="aria2">aria2</option>
          </select>

          <button
            type="button"
            data-batch-copy-all
            :disabled="totalExportableResources === 0"
            class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition ux-focus"
            @click="handleCopyAllResources"
          >
            <AppIcon class="fas fa-link" aria-hidden="true"></AppIcon>
            <span>
              {{
                isEn
                  ? "Copy All Succeeded Links"
                  : "复制全部成功资源链接"
              }}
            </span>
          </button>

          <button
            type="button"
            data-batch-export-txt
            :disabled="totalExportableResources === 0"
            class="inline-flex items-center gap-1 px-3 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition ux-focus"
            @click="handleExportFile('txt')"
          >
            TXT
          </button>
          <button
            type="button"
            data-batch-export-json
            :disabled="totalExportableResources === 0"
            class="inline-flex items-center gap-1 px-3 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition ux-focus"
            @click="handleExportFile('json')"
          >
            JSON
          </button>
        </div>
      </div>

      <!-- Status Banner -->
      <div
        v-if="statusBanner"
        data-batch-status-banner
        role="status"
        :class="[
          'rounded-xl border px-4 py-2.5 text-sm font-medium flex items-center gap-2',
          statusBanner.tone === 'emerald'
            ? 'border-emerald-200 bg-emerald-50/90 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200'
            : statusBanner.tone === 'amber'
              ? 'border-amber-200 bg-amber-50/90 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200'
              : statusBanner.tone === 'rose'
                ? 'border-rose-200 bg-rose-50/90 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200'
                : 'border-indigo-200 bg-indigo-50/90 text-indigo-800 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-200',
        ]"
      >
        <AppIcon
          :class="[
            'fas shrink-0',
            isRunning
              ? 'fa-spinner fa-spin'
              : statusBanner.tone === 'emerald'
                ? 'fa-check-circle'
                : 'fa-exclamation-circle',
          ]"
          aria-hidden="true"
        ></AppIcon>
        <span>{{ statusBanner.text }}</span>
      </div>

      <!-- Filter Pills -->
      <div
        role="tablist"
        :aria-label="isEn ? 'Filter batch results' : '筛选解析结果'"
        class="flex flex-wrap items-center gap-1.5"
      >
        <button
          v-for="chip in statusFilterChips"
          :key="chip.key"
          type="button"
          role="tab"
          :aria-selected="activeFilter === chip.key"
          :data-batch-filter="chip.key"
          :class="[
            'px-3 py-1.5 rounded-full text-xs font-medium border transition ux-focus',
            activeFilter === chip.key
              ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800',
          ]"
          @click="activeFilter = chip.key"
        >
          {{ chip.label }}
        </button>

        <button
          v-for="plat in stats.platforms"
          :key="`platform:${plat.id}`"
          type="button"
          role="tab"
          :aria-selected="activeFilter === `platform:${plat.id}`"
          :data-batch-filter="`platform:${plat.id}`"
          :class="[
            'px-3 py-1.5 rounded-full text-xs font-medium border transition ux-focus',
            activeFilter === `platform:${plat.id}`
              ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800',
          ]"
          @click="activeFilter = `platform:${plat.id}`"
        >
          {{ plat.label }}
        </button>
      </div>

      <!-- Filtered Cards List -->
      <div
        v-if="filteredItems.length === 0"
        class="rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 p-8 text-center text-sm text-slate-500 dark:text-slate-400"
      >
        {{ isEn ? "No items match this filter." : "当前筛选条件下暂无条目。" }}
      </div>

      <div v-else class="space-y-3">
        <article
          v-for="item in filteredItems"
          :key="item.id"
          :data-batch-item-id="item.id"
          :data-batch-item-status="item.status"
          :data-batch-item-platform="item.platform"
          class="rounded-2xl border border-slate-200/80 dark:border-slate-700/70 bg-white/95 dark:bg-slate-900/85 p-4 sm:p-5 shadow-sm transition"
        >
          <!-- Card Top Header -->
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-xs font-mono text-slate-400 dark:text-slate-500">
                  #{{ item.index }}
                </span>
                <span class="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                  {{ item.platformLabel }}
                </span>
                <span
                  v-if="item.status === 'success' && item.analysis"
                  class="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300"
                >
                  {{ mediaKindBadge(item) }}
                </span>
                <span
                  v-if="item.status === 'success' && item.analysis?.qualityLabel"
                  class="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-purple-50 text-purple-700 dark:bg-purple-500/15 dark:text-purple-300"
                >
                  {{ item.analysis.qualityLabel }}
                </span>
                <span
                  v-if="item.status === 'success' && item.cacheHit"
                  class="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
                >
                  {{ isEn ? "Cached" : "缓存秒返" }}
                </span>
              </div>

              <h3 class="mt-1.5 text-sm sm:text-base font-semibold text-slate-900 dark:text-white break-words">
                {{
                  item.status === "success" && item.analysis
                    ? item.analysis.title
                    : statusBadgeLabel(item)
                }}
              </h3>

              <p
                class="mt-1 text-xs text-slate-500 dark:text-slate-400 break-all line-clamp-1"
                :title="item.url"
              >
                {{ item.url }}
              </p>
            </div>

            <span
              :class="[
                'shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold border',
                statusBadgeClass(item),
              ]"
            >
              <AppIcon
                v-if="item.status === 'parsing' || item.status === 'waiting'"
                class="fas fa-spinner fa-spin"
                aria-hidden="true"
              ></AppIcon>
              <span>{{ statusBadgeLabel(item) }}</span>
            </span>
          </div>

          <!-- Active (Queued / Waiting / Parsing) Body -->
          <div
            v-if="item.status === 'queued' || item.status === 'waiting' || item.status === 'parsing'"
            class="mt-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300"
          >
            {{
              item.stageText ||
              (item.status === "queued"
                ? isEn
                  ? "Waiting in queue…"
                  : "正在排队等待解析…"
                : isEn
                  ? "Processing…"
                  : "正在处理…")
            }}
          </div>

          <!-- Success Body -->
          <div
            v-else-if="item.status === 'success' && item.analysis"
            class="mt-3.5 flex flex-col sm:flex-row gap-4"
          >
            <div
              v-if="safeBatchCoverUrl(item.analysis.coverUrl) && !brokenCovers[item.id]"
              class="w-full sm:w-40 h-40 sm:h-24 shrink-0 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70"
            >
              <img
                :src="safeBatchCoverUrl(item.analysis.coverUrl)"
                :alt="item.analysis.title"
                loading="lazy"
                referrerpolicy="no-referrer"
                class="w-full h-full object-cover"
                @error="markCoverBroken(item.id)"
              />
            </div>

            <div class="min-w-0 flex-1 flex flex-col justify-between gap-3">
              <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                <span v-if="item.analysis.author">
                  {{ isEn ? "Creator:" : "作者：" }}{{ item.analysis.author }}
                </span>
                <span v-if="item.analysis.durationSec > 0">
                  {{ isEn ? "Duration:" : "时长：" }}{{ formatDuration(item.analysis.durationSec) }}
                </span>
                <span v-if="item.analysis.subtitleCount > 0">
                  {{
                    isEn
                      ? `${item.analysis.subtitleCount} subtitle track(s)`
                      : `含 ${item.analysis.subtitleCount} 条字幕轨`
                  }}
                </span>
                <span
                  v-if="item.analysis.deliveryMode === 'unavailable' && item.analysis.deferredItemCount === 0"
                  data-batch-item-unavailable-note
                  class="text-rose-700 dark:text-rose-300 font-medium"
                >
                  {{
                    isEn
                      ? "No downloadable media resources in this post"
                      : "该作品暂无可下载的媒体资源"
                  }}
                </span>
                <span
                  v-else-if="item.analysis.unavailableItemCount > 0"
                  data-batch-item-partial-unavailable
                  class="text-amber-700 dark:text-amber-300 font-medium"
                >
                  {{
                    isEn
                      ? `${item.analysis.readyItemCount}/${item.analysis.itemCount} available (${item.analysis.unavailableItemCount} unavailable)`
                      : `可用 ${item.analysis.readyItemCount}/${item.analysis.itemCount} 项（${item.analysis.unavailableItemCount} 项不可用）`
                  }}
                </span>
                <span
                  v-if="item.analysis.deferredItemCount > 0"
                  data-batch-item-deferred-note
                  class="text-indigo-700 dark:text-indigo-300 font-medium"
                >
                  {{
                    isEn
                      ? `${item.analysis.deferredItemCount} deferred part(s) — open Full Details to select`
                      : `${item.analysis.deferredItemCount} 个待解析分 P（点击完整详情按需选画质）`
                  }}
                </span>
                <span v-if="item.analysis.requiresExtension" class="text-amber-700 dark:text-amber-300 font-medium">
                  {{
                    props.isMobile
                      ? isEn
                        ? "Lossless mux / protected stream requires the desktop Chrome/Edge extension"
                        : "高画质合流或防盗链流需在桌面端 Chrome/Edge 使用官方扩展"
                      : isEn
                        ? "Lossless mux / protected stream requires official Chrome extension"
                        : "高画质合流或防盗链流需通过 Chrome 官方扩展下载"
                  }}
                </span>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-batch-item-download
                  :disabled="item.analysis.deliveryMode === 'unavailable' && item.analysis.deferredItemCount === 0"
                  :aria-disabled="item.analysis.deliveryMode === 'unavailable' && item.analysis.deferredItemCount === 0 ? 'true' : undefined"
                  :class="[
                    'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition ux-focus',
                    item.analysis.deliveryMode === 'unavailable' && item.analysis.deferredItemCount === 0
                      ? 'border border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed dark:border-slate-700 dark:bg-slate-800 dark:text-slate-500'
                      : item.analysis.requiresExtension
                        ? 'border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200'
                        : 'bg-indigo-600 hover:bg-indigo-700 text-white',
                  ]"
                  @click="handleDownloadCard(item)"
                >
                  <AppIcon class="fas fa-download" aria-hidden="true"></AppIcon>
                  <span>{{ primaryDownloadButtonLabel(item) }}</span>
                </button>

                <button
                  v-if="item.analysis.primaryDirectUrl"
                  type="button"
                  data-batch-item-copy-direct
                  class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition ux-focus"
                  @click="handleCopyCardDirectUrls(item)"
                >
                  <AppIcon class="fas fa-link" aria-hidden="true"></AppIcon>
                  <span>
                    {{
                      item.analysis.exportResources.length > 1
                        ? isEn
                          ? `Copy ${item.analysis.exportResources.length} Direct URLs`
                          : `复制 ${item.analysis.exportResources.length} 条直链`
                        : isEn
                          ? "Copy Direct URL"
                          : "复制直链"
                    }}
                  </span>
                </button>

                <button
                  type="button"
                  data-batch-item-open-home
                  class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition ux-focus"
                  @click="emit('open-in-home', { url: item.url, media: item.media })"
                >
                  <AppIcon class="fas fa-external-link-alt" aria-hidden="true"></AppIcon>
                  <span>{{ isEn ? "Full Details" : "查看完整画质" }}</span>
                </button>

                <button
                  type="button"
                  class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition ux-focus"
                  @click="copyText(item.url)"
                >
                  <span>{{ isEn ? "Copy Link" : "复制原链接" }}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- Failed / Timeout / Skipped Body -->
          <div v-else class="mt-3 space-y-3">
            <div
              :class="[
                'rounded-xl border px-3.5 py-2.5 text-xs sm:text-sm flex items-start gap-2',
                item.status === 'skipped'
                  ? 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-300'
                  : item.status === 'timeout'
                    ? 'border-amber-200 bg-amber-50/90 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200'
                    : 'border-rose-200 bg-rose-50/90 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200',
              ]"
            >
              <AppIcon class="fas fa-exclamation-circle mt-0.5 shrink-0" aria-hidden="true"></AppIcon>
              <span class="break-words">
                {{
                  item.status === "skipped"
                    ? item.stageText ||
                      (isEn ? "Skipped — click retry or resume." : "已跳过，可点击继续或重新解析此链接。")
                    : item.errorMessage ||
                      (isEn
                        ? "Parsing failed. Please check the link and retry."
                        : "解析执行失败，请检查链接后重试。")
                }}
              </span>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <button
                v-if="item.status !== 'skipped' && item.errorMessage"
                type="button"
                data-batch-item-copy-error
                class="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition ux-focus"
                @click="copyText(`${item.url}\n${item.errorCode ? `[${item.errorCode}] ` : ''}${item.errorMessage}`)"
              >
                {{ isEn ? "Copy Error" : "复制错误" }}
              </button>
              <button
                type="button"
                data-batch-item-copy-source
                class="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition ux-focus"
                @click="copyText(item.url)"
              >
                {{ isEn ? "Copy Link" : "复制原链接" }}
              </button>
              <button
                type="button"
                data-batch-item-retry
                class="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white transition ux-focus"
                @click="handleRetryItem(item.id)"
              >
                <AppIcon class="fas fa-redo" aria-hidden="true"></AppIcon>
                <span>{{ isEn ? "Retry This Link" : "重新解析此链接" }}</span>
              </button>
              <button
                v-if="
                  item.extensionAction ||
                  (props.isMobile &&
                    (item.desktopExtensionGuide ||
                      item.errorCode === 'HELPER_REQUIRED'))
                "
                type="button"
                data-batch-item-ext-action
                class="px-3 py-1.5 rounded-lg text-xs font-semibold border border-indigo-300 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-200 transition ux-focus"
                @click="emit('open-extension')"
              >
                {{
                  props.isMobile
                    ? isEn
                      ? "Desktop Chrome Extension Guide"
                      : "查看桌面端扩展指南"
                    : item.extensionAction === "upgrade"
                      ? isEn
                        ? "Upgrade Chrome Extension"
                        : "升级 Chrome 官方扩展"
                      : isEn
                        ? "Install Chrome Extension"
                        : "安装 Chrome 官方扩展"
                }}
              </button>
            </div>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>
