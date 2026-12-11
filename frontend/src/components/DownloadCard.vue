<script setup>
import '../utils/extendedIconPaths'
import AppIcon from './AppIcon.vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatRemainingEta } from '../core/media/transferEta'
import {
  formatDownloadMessage,
  localizeDownloadError,
  localizeFilenameWarning,
  localizeSavePathLabel,
  translateStatusTextForLocale,
} from '../utils/downloadI18n'

const props = defineProps({
  downloads: { type: Array, default: () => [] },
  locale: { type: String, default: 'zh-CN' },
  retryingFailed: { type: Boolean, default: false },
  cancellingAll: { type: Boolean, default: false },
  mobileBlobActions: { type: Object, default: () => ({}) },
})
const emit = defineEmits(['cancel', 'cancel-all', 'retry', 'retry-failed', 'refresh', 'query', 'handoff', 'clear-completed', 'open-folder', 'share-file', 'resave-file'])
const isEn = computed(() => props.locale === 'en')

const filenameWarningRemediation = computed(() =>
  isEn.value
    ? 'Tip: Enable "Ask where to save each file" in DokiTool extension settings, or disable conflicting download extensions.'
    : '建议：在 DokiTool 扩展设置中开启「下载时询问保存位置」，或停用冲突的第三方下载插件。',
)
const displayFilenameWarning = (item) => localizeFilenameWarning(item?.filenameWarning, props.locale)
const shouldShowFilenameRemediation = (item) => {
  const warning = displayFilenameWarning(item)
  return Boolean(
    warning &&
    !warning.includes('下载时询问保存位置') &&
    !warning.includes('Ask where to save each file'),
  )
}

const IMAGE_MANUAL_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|heic|heif)$/i
const isImageManualTask = (item) => {
  if (typeof item?.filename === 'string' && IMAGE_MANUAL_EXT_RE.test(item.filename.trim())) return true
  try {
    return typeof item?.url === 'string' && IMAGE_MANUAL_EXT_RE.test(new URL(item.url).pathname)
  } catch { return false }
}
const isDebug = () => {
  try { if (new URLSearchParams(window.location?.search).get('debug') === '1') return true } catch {}
  try { return window.localStorage?.getItem('dokitool:debug') === '1' } catch { return false }
}
const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return parseFloat((bytes / Math.pow(1024, index)).toFixed(2)) + ' ' + units[index]
}
const formatSpeed = (speed) => formatBytes(speed) + '/s'
const formatElapsed = (elapsed) => {
  const rawSeconds = Math.max(0, elapsed || 0)
  if (isEn.value) {
    if (rawSeconds < 10) return `${rawSeconds.toFixed(1)}s`
    const seconds = Math.floor(rawSeconds)
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  }
  if (rawSeconds < 10) return `${rawSeconds.toFixed(1)} 秒`
  const seconds = Math.floor(rawSeconds)
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}
const getStatusColor = (status) => ({ downloading: 'text-blue-700 dark:text-blue-400', completed: 'text-emerald-700 dark:text-emerald-400', failed: 'text-red-700 dark:text-red-400', interrupted: 'text-red-700 dark:text-red-400', cancelled: 'text-slate-600 dark:text-slate-400', 'handed-off': 'text-blue-700 dark:text-blue-400', manual: 'text-amber-800 dark:text-amber-300' }[status] || 'text-slate-600 dark:text-slate-400')
const getStatusIcon = (status) => ({ downloading: 'fa-spinner fa-spin', completed: 'fa-check-circle', failed: 'fa-exclamation-circle', cancelled: 'fa-times-circle', 'handed-off': 'fa-external-link-alt', manual: 'fa-external-link-alt' }[status] || 'fa-hourglass-half')
const observationText = (item) => {
  if (isEn.value) {
    return item.recoveryExpired
      ? 'Result unconfirmed'
      : item.observation === 'unknown'
        ? 'Progress temporarily unavailable'
        : item.observation === 'stalled'
          ? 'Transfer stalled; wait or cancel'
          : ''
  }
  return item.recoveryExpired ? '结果未确认' : item.observation === 'unknown' ? '暂时无法获取进度' : item.observation === 'stalled' ? '传输暂无进展，可等待或取消' : ''
}
const isActive = (item) => !item.recoveryExpired && (['queued', 'preparing', 'downloading'].includes(item.status) || item.observation === 'unknown')
const isSettled = (item) => (item.transport === 'browser_streaming' && item.observation === 'unknown' && item.ownerGone === true && item.recoveryExpired === true)
  || (!item.observation && ['completed', 'failed', 'cancelled', 'interrupted', 'handed-off', 'manual'].includes(item.status))
const isRowRetryable = (item) =>
  !item.observation &&
  !item.recoveryExpired &&
  item.canRetry !== false &&
  (!item.deliveryId || Boolean(item.url))
const orderedDownloads = computed(() => [...props.downloads.filter(isActive), ...props.downloads.filter(item => !isActive(item))])
const activeCount = computed(() => props.downloads.filter(isActive).length)
const settledCount = computed(() => props.downloads.filter(isSettled).length)
const retryableFailedIds = computed(() =>
  props.downloads
    .filter(item => isRowRetryable(item) && (item.status === 'failed' || item.status === 'interrupted'))
    .map(item => item.id),
)
const cancellableActiveIds = computed(() =>
  props.downloads
    .filter(
      item =>
        (!item.observation || item.observation === 'stalled') &&
        !item.recoveryExpired &&
        ['queued', 'preparing', 'downloading'].includes(item.status),
    )
    .map(item => item.id),
)
const hasDualBatchActions = computed(
  () => cancellableActiveIds.value.length >= 2 && retryableFailedIds.value.length >= 2,
)
const etaText = (item) => {
  if (
    item.progressKind !== 'bytes' ||
    item.status !== 'downloading' ||
    item.totalIsExact !== true ||
    item.observation ||
    item.recoveryExpired ||
    item.extPhase === 'muxing' ||
    item.extPhase === 'saving'
  ) {
    return ''
  }
  return formatRemainingEta(
    item.loaded,
    item.total,
    item.speed,
    item.status,
    item.totalIsExact,
    props.locale,
  )
}
const outcomeSummary = computed(() => {
  const labels = isEn.value
    ? [['completed', 'Completed'], ['failed', 'Failed'], ['cancelled', 'Cancelled'], ['interrupted', 'Interrupted'], ['handed-off', 'Browser'], ['manual', 'Open source']]
    : [['completed', '完成'], ['failed', '失败'], ['cancelled', '取消'], ['interrupted', '连接中断'], ['handed-off', '浏览器处理'], ['manual', '打开源链接']]
  return labels
    .map(([status, label]) => [props.downloads.filter(item => isSettled(item) && item.status === status).length, label])
    .filter(([count]) => count > 0)
    .map(([count, label]) => (isEn.value ? `${count} ${label}` : `${label} ${count}`))
    .join(' · ')
})
const summary = computed(() => {
  if (isEn.value) {
    if (activeCount.value) {
      return `${activeCount.value} in progress${settledCount.value ? ` · ${settledCount.value} finished` : ''}`
    }
    const unconfirmed = props.downloads.filter(item => item.recoveryExpired).length
    return [outcomeSummary.value, unconfirmed ? `${unconfirmed} unconfirmed` : ''].filter(Boolean).join(' · ') || 'Downloads'
  }
  return activeCount.value
    ? `${activeCount.value} 个进行中${settledCount.value ? ` · 已结束 ${settledCount.value}` : ''}`
    : [outcomeSummary.value, props.downloads.some(item => item.recoveryExpired) ? `未确认 ${props.downloads.filter(item => item.recoveryExpired).length}` : ''].filter(Boolean).join(' · ') || '下载记录'
})
const statusText = (item) => {
  const obs = observationText(item)
  if (obs) return obs
  if (item.status === 'completed') {
    return isEn.value ? 'Transfer complete' : '传输完成'
  }
  const translated = translateStatusTextForLocale(item.statusText, item.statusMessage, props.locale)
  if (translated) return translated
  if (isEn.value) {
    const enFallbacks = {
      queued: 'Queued',
      preparing: 'Preparing',
      downloading: 'Downloading…',
      failed: 'Download failed',
      cancelled: 'Cancelled',
      interrupted: 'Connection interrupted',
      'handed-off': 'Handed off to browser',
      manual: 'Open source link',
    }
    return enFallbacks[item.status] || item.status
  }
  return ({ queued: '排队中', preparing: '准备下载', downloading: '下载中…', failed: '下载失败', cancelled: '已取消', interrupted: '下载连接已中断', 'handed-off': '已交给浏览器', manual: '打开源链接' }[item.status] || item.status)
}
const displaySavePathLabel = (item) =>
  localizeSavePathLabel(item?.savePathLabel, item?.savePathKey, item?.savePath, props.locale)
const displayFallbackReason = (item) => {
  if (item?.fallbackMessage) {
    return formatDownloadMessage(item.fallbackMessage, props.locale)
  }
  return typeof item?.fallbackReason === 'string' ? item.fallbackReason : ''
}
const displayError = (item) =>
  localizeDownloadError(item?.error, item?.errorMessage, props.locale, item?.extErrorCode)
const hostOf = (item) => {
  try {
    const u = typeof item?.url === 'string' && new URL(item.url)
    return u && /^https?:$/.test(u.protocol) ? u.hostname : ''
  } catch { return '' }
}

const timingId = ref(null)
const copyHint = ref('')
const toggleTiming = (id) => {
  timingId.value = timingId.value === id ? null : id
  copyHint.value = ''
}
const timingReport = computed(() => {
  const item = props.downloads.find(task => task.id === timingId.value)
  if (!item?.timing) return ''
  const rows = item.timing.windows.map(({ from, to, ms, readMs, demandMs }) =>
    [from, to, ms, ms > 0 ? ((to - from) / 1000 / ms).toFixed(2) : '—', readMs, demandMs].join('\t'))
  if (isEn.value) {
    return [
      `Worker ${item.workerBuild} · ${statusText(item)}`,
      `First chunk wait ${item.timing.firstBlockMs} ms`,
      'Start byte\tEnd byte (excl)\tWindow ms\tAvg MB/s\tWait source ms\tWait browser ms',
      ...rows,
    ].join('\n')
  }
  return [
    `Worker ${item.workerBuild} · ${statusText(item)}`,
    `首块等待 ${item.timing.firstBlockMs} ms`,
    '起始字节\t结束字节（不含）\t区间 ms\t均速 MB/s\t等来源流 ms\t等浏览器接收 ms',
    ...rows,
  ].join('\n')
})
const copyTiming = async () => {
  try {
    await navigator.clipboard.writeText(timingReport.value)
    copyHint.value = isEn.value ? 'Copied' : '已复制'
  } catch { copyHint.value = isEn.value ? 'Select text above to copy' : '可选中上方文本复制' }
}

const isAttentionRequired = (item) =>
  !item.recoveryExpired && ['failed', 'interrupted', 'manual'].includes(item.status)
const mobileBlobActionFor = (item) =>
  item?.status === 'completed' && item?.transport === 'browser_blob'
    ? props.mobileBlobActions?.[item.id] || null
    : null
const hasMobileBlobRescue = computed(() => props.downloads.some((item) => Boolean(mobileBlobActionFor(item))))
const shouldAutoExpandDetails = (item) => isActive(item) || isAttentionRequired(item)
const hasAttentionRequired = computed(() => props.downloads.some(isAttentionRequired))

// The panel owns presentation only. Folding never changes a transfer or its history.
const preferenceKey = 'dokitool.download-panel'
const expanded = ref(props.downloads.some((item) => isActive(item) || item.status === 'manual'))
const manuallyCollapsed = ref(false)
const hovered = ref(false)
const focused = ref(false)
let collapseTimer
const stopCollapseTimer = () => clearTimeout(collapseTimer)
const togglePanel = () => {
  expanded.value = !expanded.value
  manuallyCollapsed.value = !expanded.value
  try { window.localStorage.setItem(preferenceKey, expanded.value ? 'expanded' : 'collapsed') } catch { /* Storage is optional. */ }
}
onMounted(() => {
  try {
    const saved = window.localStorage.getItem(preferenceKey)
    manuallyCollapsed.value = saved === 'collapsed'
    if (saved) expanded.value = saved === 'expanded'
  } catch { /* Private browsing must not disable the panel. */ }
})
watch(() => props.downloads.filter(item => isActive(item) || isAttentionRequired(item)).map(item => `${item.id}:${item.status}`), (keys, previous) => {
  if (!manuallyCollapsed.value && keys.some(key => !previous.includes(key))) expanded.value = true
})
watch(() => props.downloads.length, (count) => {
  // Removing the last focused/hovered row need not dispatch leave events.
  if (!count) {
    hovered.value = false
    focused.value = false
    expanded.value = false
  }
})
watch([expanded, activeCount, hasAttentionRequired, hasMobileBlobRescue, hovered, focused], () => {
  stopCollapseTimer()
  if (expanded.value && !activeCount.value && !hasAttentionRequired.value && !hovered.value && !focused.value) {
    collapseTimer = setTimeout(() => { expanded.value = false }, hasMobileBlobRescue.value ? 20000 : 5000)
  }
})
onBeforeUnmount(stopCollapseTimer)
</script>

<template>
  <div v-if="downloads.length" data-download-panel class="download-panel fixed bottom-4 right-4 z-50 w-80 max-w-[calc(100vw-2rem)]"
    @mouseenter="hovered = true" @mouseleave="hovered = false"
    @focusin="focused = true" @focusout="focused = $event.currentTarget.contains($event.relatedTarget)">
    <section id="download-panel-list" :hidden="!expanded" class="download-panel-list theme-colors bg-white dark:bg-[#11192c] border border-slate-200 dark:border-slate-400/20 rounded-xl shadow-lg dark:shadow-none mb-2" :aria-label="isEn ? 'Download tasks' : '下载任务'">
      <div
        v-for="item in orderedDownloads"
        :key="item.id"
        :data-download-id="item.id"
        :data-worker-build="item.workerBuild"
        :data-worker-instance="item.workerInstance"
        :data-task-id="item.deliveryId"
        :data-recovery-expired="item.recoveryExpired || undefined"
        :data-download-state="item.observation || item.status"
        :data-download-transport="item.transport"
        class="download-panel-item theme-colors border-b border-slate-200/80 dark:border-slate-400/15 last:border-b-0"
      >
        <div :class="isActive(item) ? 'p-4' : 'px-4 py-3'">
          <div class="flex items-start justify-between gap-2">
            <div class="flex-1 min-w-0 mr-3">
              <div class="theme-colors font-medium text-slate-800 dark:text-slate-200 truncate text-sm" :title="item.filename">
                {{ item.filename || (isEn ? 'Download file' : '下载文件') }}
              </div>
              <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1">
                <AppIcon :class="['fas', item.observation ? 'fa-hourglass-half' : getStatusIcon(item.status), getStatusColor(item.status)]"></AppIcon>
                <span class="text-xs" :class="getStatusColor(item.status)">
                  {{ statusText(item) }}
                </span>
                <span
                  v-if="(item.progressKind === 'bytes' || (item.progressKind === 'segments' && ((item.speed || 0) > 0 || (item.transferred || 0) > 0))) && item.status === 'downloading' && !item.observation && item.extPhase !== 'muxing' && item.extPhase !== 'saving'"
                  class="text-xs text-slate-600 dark:text-slate-300"
                >
                  {{ formatSpeed(item.speed) }}
                </span>
                <span
                  v-if="etaText(item)"
                  data-download-eta
                  class="text-xs text-slate-600 dark:text-slate-300"
                >
                  · {{ etaText(item) }}
                </span>
              </div>
              <div
                v-if="isDebug() && hostOf(item)"
                data-download-host
                class="mt-1 text-[11px] font-mono text-slate-600 dark:text-slate-400 truncate"
                :title="hostOf(item)"
              >
                {{ hostOf(item) }}
              </div>
            </div>

            <div class="flex items-center gap-1.5">
              <button
                v-if="item.status === 'completed' && item.canOpenFolder"
                type="button"
                data-download-open-folder
                @click="emit('open-folder', item.id)"
                class="px-2 py-1 rounded-lg text-xs font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 transition-colors shrink-0"
                :title="isEn ? 'Show saved file in folder' : '在文件管理器中打开所在文件夹'"
              >
                {{ isEn ? 'Show in folder' : '打开文件夹' }}
              </button>
              <button v-if="item.status === 'manual' && item.nativeAvailable && item.url" type="button"
                @click="emit('handoff', item.id)" class="text-xs text-indigo-700 dark:text-indigo-300 hover:underline">
                {{ isEn ? 'Open source link' : '打开源链接' }}
              </button>
              <button
                v-if="isRowRetryable(item) && ['failed', 'cancelled', 'handed-off', 'interrupted'].includes(item.status)"
                @click="emit('retry', item.id)"
                class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#1e2c4a] text-slate-600 dark:text-slate-300 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors"
                :title="isEn ? 'Retry' : '重试'"
              >
                <AppIcon class="fas fa-redo text-sm"></AppIcon>
              </button>

              <button
                v-if="isActive(item)"
                @click="emit('cancel', item.id)"
                class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#1e2c4a] text-slate-600 dark:text-slate-300 hover:text-red-700 dark:hover:text-red-400 transition-colors"
                :title="isEn ? 'Cancel' : '取消'"
              >
                <AppIcon class="fas fa-times text-sm"></AppIcon>
              </button>

              <button
                v-if="isSettled(item)"
                @click="emit('clear-completed', item.id)"
                class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#1e2c4a] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
                :title="isEn ? 'Clear' : '清除'"
              >
                <AppIcon class="fas fa-times text-sm"></AppIcon>
              </button>
            </div>
          </div>

          <div
            v-if="displaySavePathLabel(item)"
            :data-download-save-path="item.savePath || undefined"
            class="mt-1.5 text-xs text-slate-500 dark:text-slate-400"
          >
            {{ displaySavePathLabel(item) }}
          </div>

          <div
            v-if="displayFallbackReason(item)"
            data-download-fallback-reason
            class="mt-2 text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 rounded-lg px-2.5 py-1.5 leading-snug"
          >
            {{ displayFallbackReason(item) }}
          </div>

          <div
            v-if="displayFilenameWarning(item)"
            data-download-filename-warning
            role="alert"
            class="mt-2 text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 rounded-lg px-2.5 py-1.5 leading-snug"
          >
            <div>{{ displayFilenameWarning(item) }}</div>
            <div v-if="shouldShowFilenameRemediation(item)" data-download-filename-remediation class="mt-1 opacity-90">
              {{ filenameWarningRemediation }}
            </div>
          </div>

          <div v-if="item.recoveryExpired" class="mt-2 text-xs text-slate-500 dark:text-slate-400">
            {{ isEn ? 'Unable to confirm download result; please check your browser downloads list.' : '无法确认下载结果，请查看浏览器下载列表。' }}
            <button type="button" @click="emit('query', item.id)" class="block mt-2 text-indigo-600 dark:text-indigo-400 hover:underline">{{ isEn ? 'Check status again' : '重新查询状态' }}</button>
          </div>

          <div
            v-if="mobileBlobActionFor(item)"
            data-mobile-blob-rescue
            class="mt-2 rounded-lg border border-indigo-200/80 dark:border-indigo-800/60 bg-indigo-50/70 dark:bg-indigo-950/35 px-2.5 py-2 text-xs text-slate-700 dark:text-slate-200"
          >
            <div class="leading-snug">
              {{
                isEn
                  ? 'If your mobile browser did not save automatically, tap Share / Save or Open source.'
                  : '若手机浏览器未弹出保存，请点「分享 / 存相册」或「打开源链接」保存。'
              }}
            </div>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <button
                v-if="mobileBlobActionFor(item).canShare"
                type="button"
                data-download-mobile-share
                @click="emit('share-file', item.id)"
                class="px-2.5 py-1 rounded-md text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-700 transition-colors"
              >
                {{ isEn ? 'Share / Save' : '分享 / 存相册' }}
              </button>
              <button
                type="button"
                data-download-mobile-resave
                @click="emit('resave-file', item.id)"
                class="px-2 py-1 rounded-md text-xs font-medium border border-indigo-300 dark:border-indigo-700 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100/70 dark:hover:bg-indigo-900/40 transition-colors"
              >
                {{ isEn ? 'Save again' : '重新保存' }}
              </button>
              <button
                v-if="item.nativeAvailable && item.url"
                type="button"
                data-download-mobile-open-source
                @click="emit('handoff', item.id)"
                class="text-xs text-indigo-700 dark:text-indigo-300 hover:underline"
              >
                {{ isEn ? 'Open source' : '打开源链接' }}
              </button>
            </div>
          </div>

          <div v-if="item.status === 'downloading' && !item.recoveryExpired" class="mt-3 mb-2">
            <div class="flex justify-between text-xs text-slate-600 dark:text-slate-300 mb-1">
              <span v-if="item.progressKind === 'bytes'">{{ formatBytes(item.loaded || 0) }}<template v-if="item.total"> / {{ formatBytes(item.total) }}</template><template v-else> / {{ isEn ? 'Size unknown' : '大小未知' }}</template></span>
              <span v-else>{{ item.progressKind === 'archive' ? (isEn ? 'Packaging progress' : '打包进度') : (isEn ? 'Segment progress' : '分片进度') }}</span>
              <span v-if="item.progressKind !== 'bytes' || item.total || (item.percent || 0) > 0">{{ item.percent || 0 }}%</span>
            </div>
            <div class="h-2 bg-slate-100 dark:bg-[#17223b] rounded-full overflow-hidden">
              <div
                class="h-full transition-[width] duration-150 rounded-full bg-indigo-600 dark:bg-indigo-400"
                :style="{ width: (item.percent || 0) + '%' }"
              ></div>
            </div>
          </div>

          <details :open="shouldAutoExpandDetails(item)" class="download-details">
            <summary :hidden="isActive(item)" class="mt-1 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">{{ isEn ? 'View details' : '查看详情' }}</summary>
            <div v-if="item.status === 'completed'" class="text-xs text-slate-600 dark:text-slate-300 mt-2">
              {{
                item.savePath === 'extension'
                  ? (isEn ? 'Saved via Chrome extension to your default downloads folder.' : '已通过 Chrome 扩展保存至浏览器默认下载目录。')
                  : (isEn ? 'Transfer complete; please confirm the saved file in your browser.' : '传输完成，请在浏览器确认保存。')
              }}
            </div>
            <div v-if="item.elapsed !== undefined && item.status !== 'handed-off'" class="text-xs text-slate-600 dark:text-slate-300 mt-2"
              :title="isEn ? 'Total time includes preparation and queueing; average speed measures delivered data, not disk write completion or bandwidth tests' : '总用时包含准备与排队；传输均速统计交付的数据，不代表文件已保存到磁盘，也不是宽带测速'">
              {{ isEn ? 'Total time' : '总用时' }} {{ formatElapsed(item.elapsed) }}
              <template v-if="(item.progressKind === 'bytes' || item.progressKind === 'segments') && item.transferred"> · {{ item.transferElapsed === undefined ? (isEn ? 'Avg' : '平均') : (isEn ? 'Transfer avg' : '传输均速') }} {{ formatSpeed(item.averageSpeed) }}</template>
            </div>
            <div v-if="item.status === 'handed-off'" class="text-xs text-slate-600 dark:text-slate-300 mt-2">
              {{ isEn ? 'Check progress and result in your browser downloads list; this site cannot track it.' : '请在浏览器下载列表确认进度和结果，本站无法追踪。' }}
            </div>
            <div v-if="item.status === 'manual'" class="text-xs text-slate-600 dark:text-slate-300 mt-2">
              <template v-if="isEn">
                {{ isImageManualTask(item) ? 'Click "Open source link", then right-click in the new tab and choose "Save image as…" (or long-press on mobile).' : 'Click "Open source link", then right-click in the new tab and choose "Save video as…" (on mobile, use your browser menu; on iOS Safari save via the Files app to Photos).' }}
              </template>
              <template v-else>
                {{ isImageManualTask(item) ? '请点击「打开源链接」，在新标签页右键选择「图片另存为」（手机端长按保存图片）。' : '请点击「打开源链接」，在新标签页右键选择「视频另存为」（手机端使用浏览器菜单下载；iOS Safari 请在「文件」App 中存入相册）。' }}
              </template>
            </div>
            <div v-if="isDebug() && item.timing" class="mt-2 text-xs">
              <button type="button" @click="toggleTiming(item.id)" :aria-expanded="timingId === item.id"
                class="text-indigo-600 dark:text-indigo-400 hover:underline">{{ isEn ? 'Segment timing' : '分段计时' }}</button>
              <template v-if="timingId === item.id">
                <textarea readonly wrap="off" :aria-label="isEn ? 'Download segment timing' : '下载分段计时'" :value="timingReport"
                  class="mt-1 block w-full h-28 text-xs font-mono bg-transparent text-slate-600 dark:text-slate-300"></textarea>
                <button type="button" @click="copyTiming" class="mt-1 text-indigo-700 dark:text-indigo-300 hover:underline">{{ isEn ? 'Copy timing' : '复制计时' }}</button>
                <span class="ml-1 text-slate-600 dark:text-slate-300" role="status">{{ copyHint }}</span>
              </template>
            </div>
            <button v-if="item.nativeAvailable && !item.observation && ['failed', 'cancelled', 'interrupted'].includes(item.status)"
              @click="emit('handoff', item.id)"
              class="mt-2 text-xs text-indigo-700 dark:text-indigo-300 hover:underline"
              :title="isEn ? 'Open source file for browser handling; transfer speed is not tracked here' : '打开源文件，由浏览器处理；本站不再显示该次下载速度'">
              {{ isEn ? 'Open source link' : '打开源链接' }}
            </button>
            <button v-if="item.refreshAvailable && !item.observation && ['failed', 'interrupted'].includes(item.status)"
              type="button" @click="emit('refresh', item.id)"
              class="block mt-2 text-xs text-indigo-700 dark:text-indigo-300 hover:underline"
              :title="isEn ? 'Re-parse once and verify the original variant and source; will not switch to a different default' : '重新解析一次并核对原版本与来源；不会改用新的默认版本'">
              {{ isEn ? 'Refresh link & retry' : '刷新链接并重试' }}
            </button>
            <div v-if="['failed', 'interrupted', 'cancelled'].includes(item.status) && displayError(item)" class="text-xs mt-1"
              :class="item.status === 'cancelled' ? 'text-slate-600 dark:text-slate-400' : 'text-red-700 dark:text-red-400'">
              {{ displayError(item) }}
            </div>
          </details>
        </div>
      </div>
    </section>

    <div
      class="theme-colors bg-white dark:bg-[#11192c] rounded-xl shadow-lg dark:shadow-none border border-slate-200 dark:border-slate-400/20 px-3 py-2"
    >
      <div class="flex items-center justify-between gap-2">
        <button type="button" @click="togglePanel" :aria-expanded="expanded" aria-controls="download-panel-list"
          :aria-label="expanded ? (isEn ? 'Collapse download tasks' : '收起下载任务') : (isEn ? 'Expand download tasks' : '展开下载任务')"
          class="theme-colors min-w-0 flex-1 flex items-center gap-2 py-1 text-sm text-slate-700 dark:text-slate-200 text-left" :title="summary">
          <AppIcon class="fas fa-cloud-download-alt text-indigo-600 dark:text-indigo-400" />
          <span class="truncate flex-1" aria-live="polite">{{ summary }}</span>
          <AppIcon :class="['fas text-xs', expanded ? 'fa-chevron-down' : 'fa-chevron-up']" />
        </button>

        <button
          v-if="cancellableActiveIds.length >= 2 && !hasDualBatchActions"
          type="button"
          data-download-cancel-all
          :disabled="cancellingAll"
          @click="emit('cancel-all', cancellableActiveIds)"
          class="px-2 py-0.5 rounded-md text-xs font-medium shrink-0 whitespace-nowrap border border-amber-300 dark:border-amber-400/35 bg-amber-50 dark:bg-amber-500/15 text-amber-900 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-500/25 disabled:opacity-60 disabled:cursor-wait transition-colors"
          :title="isEn ? `Cancel ${cancellableActiveIds.length} active downloads` : `一键取消 ${cancellableActiveIds.length} 个进行中任务`"
        >
          {{ cancellingAll ? (isEn ? 'Cancelling…' : '取消中…') : (isEn ? 'Cancel all' : '全部取消') }}
        </button>

        <button
          v-if="retryableFailedIds.length >= 2 && !hasDualBatchActions"
          type="button"
          data-download-retry-failed
          :disabled="retryingFailed"
          @click="emit('retry-failed', retryableFailedIds)"
          class="px-2 py-0.5 rounded-md text-xs font-medium shrink-0 whitespace-nowrap border border-red-300 dark:border-red-400/35 bg-red-50 dark:bg-red-500/15 text-red-800 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-500/25 disabled:opacity-60 disabled:cursor-wait transition-colors"
          :title="isEn ? `Retry ${retryableFailedIds.length} failed downloads` : `一键重试 ${retryableFailedIds.length} 个失败任务`"
        >
          {{
            retryingFailed
              ? (isEn ? 'Retrying…' : '重试中…')
              : (isEn ? `Retry failed (${retryableFailedIds.length})` : `重试失败 (${retryableFailedIds.length})`)
          }}
        </button>

        <button
          v-if="settledCount"
          type="button"
          @click="emit('clear-completed', 'all')"
          :aria-label="isEn ? 'Clear finished' : '清除已结束'"
          :title="isEn ? 'Clear finished' : '清除已结束'"
          class="text-xs shrink-0 whitespace-nowrap text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100"
        >
          {{ (retryableFailedIds.length >= 2 || cancellableActiveIds.length >= 2) ? (isEn ? 'Clear' : '清除') : (isEn ? 'Clear finished' : '清除已结束') }}
        </button>
      </div>

      <div
        v-if="hasDualBatchActions"
        data-download-dual-batch-bar
        class="mt-1.5 pt-1.5 border-t border-slate-200 dark:border-slate-400/15 flex flex-wrap items-center justify-end gap-1.5"
      >
        <button
          type="button"
          data-download-cancel-all
          :disabled="cancellingAll"
          @click="emit('cancel-all', cancellableActiveIds)"
          class="px-2 py-0.5 rounded-md text-xs font-medium shrink-0 whitespace-nowrap border border-amber-300 dark:border-amber-400/35 bg-amber-50 dark:bg-amber-500/15 text-amber-900 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-500/25 disabled:opacity-60 disabled:cursor-wait transition-colors"
          :title="isEn ? `Cancel ${cancellableActiveIds.length} active downloads` : `一键取消 ${cancellableActiveIds.length} 个进行中任务`"
        >
          {{ cancellingAll ? (isEn ? 'Cancelling…' : '取消中…') : (isEn ? 'Cancel all' : '全部取消') }}
        </button>
        <button
          type="button"
          data-download-retry-failed
          :disabled="retryingFailed"
          @click="emit('retry-failed', retryableFailedIds)"
          class="px-2 py-0.5 rounded-md text-xs font-medium shrink-0 whitespace-nowrap border border-red-300 dark:border-red-400/35 bg-red-50 dark:bg-red-500/15 text-red-800 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-500/25 disabled:opacity-60 disabled:cursor-wait transition-colors"
          :title="isEn ? `Retry ${retryableFailedIds.length} failed downloads` : `一键重试 ${retryableFailedIds.length} 个失败任务`"
        >
          {{
            retryingFailed
              ? (isEn ? 'Retrying…' : '重试中…')
              : (isEn ? `Retry failed (${retryableFailedIds.length})` : `重试失败 (${retryableFailedIds.length})`)
          }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.download-panel-list {
  max-height: min(60vh, 480px);
  max-height: min(60dvh, 480px);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.download-panel-list[hidden] { display: none; }
.download-panel button:focus-visible,
.download-panel summary:focus-visible {
  outline: 2px solid #6366f1;
  outline-offset: 2px;
}
@media (max-width: 639px) {
  .download-panel-list { max-height: 50vh; max-height: 50dvh; }
}
@supports (bottom: env(safe-area-inset-bottom)) {
  .download-panel { bottom: max(1rem, env(safe-area-inset-bottom)); }
}
</style>
