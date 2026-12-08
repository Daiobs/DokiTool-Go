import {
  SHARED_EXT_ERROR_CODE_TO_EN,
  SHARED_FILENAME_WARNING_EN,
} from "../core/media/sharedErrorI18n";
import { VARIANT_TARGET_REASON_TO_EN } from "../core/media/resultFormatters";

export type WebLocale = "zh-CN" | "en";

export function normalizeWebLocale(locale?: string | null): WebLocale {
  return locale === "en" ? "en" : "zh-CN";
}

export type SavePathKey =
  | "ext_mux"
  | "ext_hls"
  | "ext_direct"
  | "ext_accel"
  | "save_picker"
  | "opfs"
  | "stream_picker"
  | "memory_buffer"
  | "gm_download"
  | "browser_native";

const SAVE_PATH_TEMPLATES: Record<SavePathKey, { zh: string; en: string }> = {
  ext_mux: {
    zh: "保存路径：Chrome 扩展后台无损合流",
    en: "Save path: Chrome extension lossless mux",
  },
  ext_hls: {
    zh: "保存路径：Chrome 扩展自适应 HLS 无损封装",
    en: "Save path: Chrome extension adaptive HLS lossless MP4",
  },
  ext_direct: {
    zh: "保存路径：Chrome 扩展后台下载",
    en: "Save path: Chrome extension background download",
  },
  ext_accel: {
    zh: "保存路径：Chrome 扩展后台加速下载",
    en: "Save path: Chrome extension accelerated download",
  },
  save_picker: {
    zh: "保存路径：系统另存为流式直写",
    en: "Save path: System Save-As direct stream",
  },
  opfs: {
    zh: "保存路径：默认下载目录（OPFS 流式写盘）",
    en: "Save path: Default downloads folder (OPFS stream)",
  },
  stream_picker: {
    zh: "保存路径：保存对话框流式写盘",
    en: "Save path: Save dialog direct stream",
  },
  memory_buffer: {
    zh: "保存路径：内存合成后浏览器下载",
    en: "Save path: Browser download after mux",
  },
  gm_download: {
    zh: "保存路径：助手直接下载",
    en: "Save path: Helper direct download",
  },
  browser_native: {
    zh: "保存路径：默认下载目录（浏览器附件直下）",
    en: "Save path: Default downloads folder (browser direct)",
  },
};

export function formatSavePathLabel(
  key: SavePathKey,
  locale?: string | null,
): string {
  const entry = SAVE_PATH_TEMPLATES[key];
  return normalizeWebLocale(locale) === "en" ? entry.en : entry.zh;
}

const SAVE_PATH_ZH_TO_EN: Record<string, string> = Object.fromEntries(
  Object.values(SAVE_PATH_TEMPLATES).map((entry) => [entry.zh, entry.en]),
);

const CJK_RE = /[\u4e00-\u9fff]/;

export function localizeSavePathLabel(
  rawLabel: string | undefined | null,
  savePathKey: SavePathKey | undefined,
  savePath: string | undefined,
  locale?: string | null,
): string {
  if (savePathKey && SAVE_PATH_TEMPLATES[savePathKey]) {
    return formatSavePathLabel(savePathKey, locale);
  }
  const raw = typeof rawLabel === "string" ? rawLabel.trim() : "";
  if (!raw) return "";
  if (normalizeWebLocale(locale) !== "en") return raw;
  if (SAVE_PATH_ZH_TO_EN[raw]) return SAVE_PATH_ZH_TO_EN[raw];
  if (raw.startsWith("保存路径：")) {
    const rest = raw.slice("保存路径：".length).trim();
    if (!CJK_RE.test(rest)) return `Save path: ${rest}`;
    if (savePath === "save_picker") return SAVE_PATH_TEMPLATES.save_picker.en;
    if (savePath === "browser_native") {
      return SAVE_PATH_TEMPLATES.browser_native.en;
    }
    return savePath === "extension"
      ? "Save path: Chrome extension"
      : "Save path: Browser download";
  }
  return CJK_RE.test(raw) ? "Save path: Chrome extension" : raw;
}

export type DownloadMessageKey =
  // Task statuses
  | "status_queued"
  | "status_preparing"
  | "status_preparing_generic"
  | "status_downloading"
  | "status_completed"
  | "status_completed_browser_confirm"
  | "status_completed_short"
  | "status_failed"
  | "status_cancelled"
  | "status_interrupted"
  | "status_handed_off"
  | "status_manual"
  | "status_waiting_data"
  | "status_waiting_server"
  | "status_route_probing"
  | "status_rate_limit_wait"
  | "status_rate_limit_wait_item"
  | "status_confirming_cancel"
  | "status_cancel_unconfirmed"
  | "status_state_pending"
  | "status_refreshing_link"
  | "status_expired_auto_refresh"
  | "status_save_picker_writing"
  | "status_save_picker_done"
  | "status_archive_waiting"
  | "status_archive_preparing"
  | "status_archive_packing"
  | "status_archive_progress"
  | "status_archive_resolving_item"
  | "status_archive_fetching_item"
  | "status_archive_generating"
  | "status_archive_failed"
  | "status_segments_downloading"
  | "status_segments_progress"
  | "status_segments_retrying"
  | "status_segments_switching_route"
  | "status_segments_waiting"
  | "status_yt_preparing_video"
  | "status_yt_preparing_audio"
  | "status_ext_connecting"
  | "status_ext_queued"
  | "status_ext_downloading"
  | "status_ext_muxing"
  | "status_ext_saving"
  | "status_ext_mux_taken_over"
  | "status_ext_hls_taken_over"
  | "status_ext_bg_saving"
  | "status_ext_bg_audio"
  | "status_ext_accel_4"
  | "status_ext_sw_fallback"
  | "status_ext_slow_upgrade"
  | "status_ext_completed"
  | "status_ext_failed"
  | "status_ext_outdated"
  // Toasts & fallback notices
  | "toast_selection_busy"
  | "toast_duplicate_task"
  | "toast_install_ext_first"
  | "toast_install_ext_mux"
  | "toast_install_ext_hls"
  | "toast_native_attachment_started"
  | "toast_popup_blocked_open_source"
  | "toast_popup_blocked_allow_retry"
  | "toast_manual_toutiao_opened"
  | "toast_manual_toutiao_click"
  | "toast_manual_cors_image_opened"
  | "toast_manual_cors_image_click"
  | "toast_manual_cors_video_click"
  | "toast_manual_video_opened"
  | "toast_manual_image_opened"
  | "toast_handed_off_browser"
  | "toast_save_picker_saved"
  | "toast_route_switched"
  | "toast_ext_saved"
  | "toast_ext_upgrade_required"
  | "toast_ext_capability_unavailable"
  | "toast_ext_protected_source"
  | "toast_open_folder_failed"
  | "toast_archive_done"
  | "toast_archive_failed"
  | "toast_segments_failed"
  | "toast_no_downloadable_items"
  | "toast_live_version_unavailable"
  | "toast_live_select_first"
  | "toast_yt_separate_fallback"
  | "fallback_yt_no_audio_with_reason"
  | "fallback_yt_no_audio"
  | "toast_copied"
  | "toast_copy_failed"
  | "toast_retry_failed_started"
  | "toast_retry_failed_partial"
  | "toast_retry_failed_none"
  | "toast_cancel_all_done"
  | "toast_cancel_all_partial"
  | "toast_cancel_all_none"
  // Client errors
  | "err_user_cancelled"
  | "err_check_browser_downloads"
  | "err_task_state_unknown_retry"
  | "err_task_state_unknown_clear"
  | "err_ext_connect_failed"
  | "err_ext_comm_lost"
  | "err_ext_cancel_unconfirmed"
  | "err_ext_state_unconfirmed"
  | "err_ext_download_failed"
  | "err_refresh_missing_entry"
  | "err_refresh_not_ext_eligible"
  | "err_refresh_failed"
  | "err_refresh_timeout"
  | "err_refresh_work_mismatch"
  | "err_refresh_not_complete_file"
  | "err_split_mux_no_audio"
  | "err_pair_incomplete"
  | "err_variant_unsupported"
  | "err_pair_missing_resources"
  | "err_pair_resource_not_found"
  | "err_archive_empty"
  | "err_archive_cors"
  | "err_archive_unsupported"
  | "err_archive_limit"
  | "err_segments_empty"
  | "err_parse_invalid_url"
  | "err_parse_timeout"
  | "err_parse_invalid_json"
  | "err_parse_http_failed"
  | "err_parse_failed"
  | "err_resolve_url_invalid"
  | "err_refresh_url_invalid"
  | "err_resolve_missing_entry"
  | "err_resolve_missing_attachment"
  | "err_resolve_missing_item"
  | "err_yt_login_required"
  | "err_no_download_route"
  | "err_mobile_blob_single_limit"
  | "err_mobile_blob_budget_retained"
  | "err_mobile_blob_budget_total";

export interface LocalizedMessage {
  key: DownloadMessageKey;
  params?: Record<string, string | number>;
}

const MESSAGE_TEMPLATES: Record<DownloadMessageKey, { zh: string; en: string }> = {
  status_queued: { zh: "排队中...", en: "Queued…" },
  status_preparing: { zh: "准备下载...", en: "Preparing…" },
  status_preparing_generic: { zh: "准备中...", en: "Preparing…" },
  status_downloading: { zh: "下载中...", en: "Downloading…" },
  status_completed: { zh: "传输完成", en: "Transfer complete" },
  status_completed_browser_confirm: {
    zh: "传输完成，请在浏览器确认保存",
    en: "Transfer complete; please confirm in browser",
  },
  status_completed_short: { zh: "已完成", en: "Completed" },
  status_failed: { zh: "下载失败", en: "Download failed" },
  status_cancelled: { zh: "已取消", en: "Cancelled" },
  status_interrupted: { zh: "下载连接已中断", en: "Connection interrupted" },
  status_handed_off: { zh: "已交给浏览器", en: "Handed off to browser" },
  status_manual: { zh: "打开源链接", en: "Open source link" },
  status_waiting_data: { zh: "等待数据...", en: "Waiting for data…" },
  status_waiting_server: {
    zh: "等待服务器响应...",
    en: "Waiting for server response…",
  },
  status_route_probing: {
    zh: "正在优选下载线路...",
    en: "Selecting fastest route…",
  },
  status_rate_limit_wait: {
    zh: "请求受限，等待 {sec} 秒后重试...",
    en: "Rate limited, retrying in {sec}s…",
  },
  status_rate_limit_wait_item: {
    zh: "请求受限，等待 {sec} 秒后重试（{index}/{total}）...",
    en: "Rate limited, retrying in {sec}s ({index}/{total})…",
  },
  status_confirming_cancel: {
    zh: "正在确认取消...",
    en: "Confirming cancellation…",
  },
  status_cancel_unconfirmed: {
    zh: "无法确认取消结果",
    en: "Unable to confirm cancellation",
  },
  status_state_pending: {
    zh: "下载状态待确认",
    en: "Status pending confirmation",
  },
  status_refreshing_link: { zh: "正在刷新链接...", en: "Refreshing link…" },
  status_expired_auto_refresh: {
    zh: "签名链接已过期，正在自动刷新链接...",
    en: "Link expired, refreshing automatically…",
  },
  status_save_picker_writing: {
    zh: "系统另存为直写中...",
    en: "Writing directly to disk…",
  },
  status_save_picker_done: {
    zh: "已通过系统另存为直写保存",
    en: "Saved directly to disk",
  },
  status_archive_waiting: {
    zh: "等待分片或打包任务...",
    en: "Waiting for archive or segment slot…",
  },
  status_archive_preparing: {
    zh: "准备打包...",
    en: "Preparing archive…",
  },
  status_archive_packing: {
    zh: "正在打包...",
    en: "Packing archive…",
  },
  status_archive_progress: {
    zh: "打包 {done}/{total}...",
    en: "Packing {done}/{total}…",
  },
  status_archive_resolving_item: {
    zh: "解析分集 {index}/{total}...",
    en: "Resolving item {index}/{total}…",
  },
  status_archive_fetching_item: {
    zh: "打包 {done}/{total}（获取第 {index} 项）...",
    en: "Packing {done}/{total} (fetching #{index})…",
  },
  status_archive_generating: {
    zh: "生成压缩包...",
    en: "Generating ZIP archive…",
  },
  status_archive_failed: { zh: "打包失败", en: "Archive failed" },
  status_segments_downloading: {
    zh: "下载分片中...",
    en: "Downloading segments…",
  },
  status_segments_progress: {
    zh: "下载分片 {segment}/{total}（{percent}%）",
    en: "Downloading segment {segment}/{total} ({percent}%)",
  },
  status_segments_retrying: {
    zh: "分片 {segment}/{total} 重试中（{percent}%）...",
    en: "Retrying segment {segment}/{total} ({percent}%)…",
  },
  status_segments_switching_route: {
    zh: "分片 {segment}/{total} 切换备用线路（{percent}%）...",
    en: "Switching route for segment {segment}/{total} ({percent}%)…",
  },
  status_segments_waiting: {
    zh: "分片 {segment}/{total} 等待响应（{percent}%）...",
    en: "Waiting for segment {segment}/{total} ({percent}%)…",
  },
  status_yt_preparing_video: {
    zh: "准备下载视频轨...",
    en: "Preparing video track…",
  },
  status_yt_preparing_audio: {
    zh: "准备下载音轨...",
    en: "Preparing audio track…",
  },
  status_ext_connecting: {
    zh: "正在连接 Chrome 扩展...",
    en: "Connecting to Chrome extension…",
  },
  status_ext_queued: {
    zh: "扩展排队中...",
    en: "Queued in extension…",
  },
  status_ext_downloading: {
    zh: "扩展下载中...",
    en: "Downloading via extension…",
  },
  status_ext_muxing: {
    zh: "扩展无损合流中...",
    en: "Muxing losslessly in extension…",
  },
  status_ext_saving: {
    zh: "扩展写盘保存中...",
    en: "Saving via extension…",
  },
  status_ext_mux_taken_over: {
    zh: "扩展已接管，正在无损合流...",
    en: "Extension muxing losslessly…",
  },
  status_ext_hls_taken_over: {
    zh: "扩展已接管，正在无损封装 HLS 为 MP4...",
    en: "Extension remuxing HLS to MP4…",
  },
  status_ext_bg_saving: {
    zh: "扩展后台保存中...",
    en: "Saving via extension…",
  },
  status_ext_bg_audio: {
    zh: "扩展后台保存原声中...",
    en: "Saving audio via extension…",
  },
  status_ext_accel_4: {
    zh: "扩展 4 路并发高速下载中...",
    en: "Downloading via extension (4 streams)…",
  },
  status_ext_sw_fallback: {
    zh: "流式通道不可用，已切至扩展后台下载...",
    en: "Switched to extension background download…",
  },
  status_ext_slow_upgrade: {
    zh: "单流偏慢，已自动切至扩展 4 路并发加速...",
    en: "Switched to extension 4-stream acceleration…",
  },
  status_ext_completed: {
    zh: "已通过扩展保存",
    en: "Saved via extension",
  },
  status_ext_failed: {
    zh: "扩展下载失败",
    en: "Extension download failed",
  },
  status_ext_outdated: {
    zh: "扩展版本过旧，请升级",
    en: "Extension update required",
  },
  toast_selection_busy: {
    zh: "该版本和来源已有任务正在处理，请在下载列表查看进度",
    en: "This quality and source is already downloading — check the downloads panel.",
  },
  toast_duplicate_task: {
    zh: "该资源已有下载任务",
    en: "This media is already in the download queue.",
  },
  toast_install_ext_first: {
    zh: "请先安装并启用 DokiTool Chrome 官方扩展后再下载",
    en: "Please install and enable the official DokiTool Chrome extension before downloading.",
  },
  toast_install_ext_mux: {
    zh: "请先安装并启用 DokiTool Chrome 官方扩展以进行无损合流下载",
    en: "Please install and enable the official DokiTool Chrome extension for lossless mux downloads.",
  },
  toast_install_ext_hls: {
    zh: "请安装或升级 DokiTool Chrome 官方扩展以解锁自适应 HLS 本地无损封装",
    en: "Please install or upgrade the official DokiTool Chrome extension to unlock adaptive HLS lossless MP4 remuxing.",
  },
  toast_native_attachment_started: {
    zh: "已在新标签页尝试浏览器附件下载，请在浏览器下载列表或打开的标签页查看",
    en: "Started browser attachment download in a new tab — check your browser downloads list.",
  },
  toast_popup_blocked_open_source: {
    zh: "浏览器限制了新标签页打开，请点击下载卡片中的“打开源链接”继续",
    en: 'Pop-up blocked — click "Open source link" in the download card to continue.',
  },
  toast_popup_blocked_allow_retry: {
    zh: "浏览器限制了新标签页打开，请允许弹窗后再次点击“打开源链接”",
    en: 'Pop-up blocked — allow pop-ups and click "Open source link" again.',
  },
  toast_manual_toutiao_opened: {
    zh: "因头条 CDN 限制跨域直下，已切换为打开源链接，请在新标签页右键选择「视频另存为」（手机端使用浏览器菜单保存，iOS Safari 可在「文件」App 存入相册）",
    en: 'Direct download is restricted by this CDN. The source video opened in a new tab — right-click and choose "Save video as…" (on mobile use your browser menu; on iOS Safari save via the Files app to Photos).',
  },
  toast_manual_toutiao_click: {
    zh: "因头条 CDN 限制跨域直下，已切换为打开源链接；请点击下载卡片中的「打开源链接」，在新标签页右键选择「视频另存为」（手机端使用浏览器菜单保存，iOS Safari 可在「文件」App 存入相册）",
    en: 'Direct download is restricted by this CDN. Click "Open source link" in the download card, then right-click and choose "Save video as…" (on mobile use your browser menu; on iOS Safari save via the Files app to Photos).',
  },
  toast_manual_cors_image_opened: {
    zh: "该图源受浏览器跨域（CORS）限制，已在新标签页打开原图，请右键选择「图片另存为」（手机端长按保存图片），或安装 Chrome 扩展一键下载",
    en: 'This image host restricts browser CORS downloads. The original image opened in a new tab — right-click "Save image as…" (long-press on mobile), or install the Chrome extension for one-click saving.',
  },
  toast_manual_cors_image_click: {
    zh: "该图源受浏览器跨域（CORS）限制，请点击下载卡片中的「打开源链接」并在新标签页右键选择「图片另存为」（手机端长按保存图片），或安装 Chrome 扩展一键下载",
    en: 'This image host restricts browser CORS downloads. Click "Open source link" in the download card and choose "Save image as…" (long-press on mobile), or install the Chrome extension for one-click saving.',
  },
  toast_manual_cors_video_click: {
    zh: "该源站受浏览器跨域（CORS）或附件下载头限制，请点击下载卡片中的「打开源链接」并在新标签页右键选择「视频另存为」（手机端使用浏览器菜单保存，iOS Safari 可在「文件」App 存入相册），或安装 Chrome 扩展一键下载",
    en: 'This host restricts browser CORS or attachment downloads. Click "Open source link" in the download card and choose "Save video as…" (on mobile use your browser menu; on iOS Safari save via the Files app to Photos), or install the Chrome extension for one-click saving.',
  },
  toast_manual_video_opened: {
    zh: "已在新标签页打开源视频，请右键选择「视频另存为」（手机端使用浏览器菜单保存，iOS Safari 可在「文件」App 存入相册）",
    en: 'Source video opened in a new tab — right-click and choose "Save video as…" (on mobile use your browser menu; on iOS Safari save via the Files app to Photos).',
  },
  toast_manual_image_opened: {
    zh: "已在新标签页打开原图，请右键选择「图片另存为」（手机端长按保存图片）",
    en: 'Original image opened in a new tab — right-click and choose "Save image as…" (long-press on mobile).',
  },
  toast_handed_off_browser: {
    zh: "请在打开的页面或浏览器下载列表查看进度；本站无法确认下载是否完成",
    en: "Check progress in the opened tab or browser downloads list; this site cannot confirm completion.",
  },
  toast_save_picker_saved: {
    zh: "已直写保存：{filename}",
    en: "Saved directly: {filename}",
  },
  toast_route_switched: {
    zh: "下载已切换到同画质可用线路，播放器与复制链接已同步",
    en: "Switched to a working mirror of the same quality; player and copy link synced.",
  },
  toast_ext_saved: {
    zh: "已通过 Chrome 扩展保存：{filename}",
    en: "Saved via Chrome extension: {filename}",
  },
  toast_ext_upgrade_required: {
    zh: "扩展版本过旧，请升级至最新版 v{version} 后重试",
    en: "Chrome extension is outdated — upgrade to v{version} and retry.",
  },
  toast_ext_capability_unavailable: {
    zh: "当前已连接扩展（v{installed}）已不低于站点托管版本（v{hosted}），暂不支持该下载能力，无需降级安装",
    en: "Connected extension (v{installed}) is already at or above the hosted package (v{hosted}); this download capability is unavailable — no downgrade needed.",
  },
  toast_ext_protected_source: {
    zh: "该视频源受防盗链保护，请安装或启用最新版 DokiTool Chrome 扩展以零中转直下",
    en: "This video source requires anti-hotlink headers — install or enable the latest DokiTool Chrome extension for direct download.",
  },
  toast_open_folder_failed: {
    zh: "无法打开下载文件夹，请在浏览器下载列表中查看",
    en: "Unable to open downloads folder — please check your browser downloads list.",
  },
  toast_archive_done: {
    zh: "已打包 {count} 个文件",
    en: "Archived {count} file(s)",
  },
  toast_archive_failed: {
    zh: "打包失败：{reason}",
    en: "Archive failed: {reason}",
  },
  toast_segments_failed: {
    zh: "分片下载失败：{reason}",
    en: "Segment download failed: {reason}",
  },
  toast_no_downloadable_items: {
    zh: "没有可下载的条目",
    en: "No downloadable items available.",
  },
  toast_live_version_unavailable: {
    zh: "所选实况版本已不可用，请重新选择",
    en: "Selected Live Photo variant is unavailable — please pick another.",
  },
  toast_live_select_first: {
    zh: "请先选择实况版本",
    en: "Please select a Live Photo variant first.",
  },
  toast_yt_separate_fallback: {
    zh: "合并保存不可用（{reason}），已自动回退为音视频分开保存",
    en: "Lossless mux unavailable ({reason}); saving video and audio separately.",
  },
  fallback_yt_no_audio_with_reason: {
    zh: "{reason}（未找到独立音轨，仅保存视频轨）",
    en: "{reason} (no standalone audio track found; saving video only)",
  },
  fallback_yt_no_audio: {
    zh: "未找到独立音轨，仅保存视频轨",
    en: "No standalone audio track found; saving video track only.",
  },
  toast_copied: { zh: "已复制到剪贴板", en: "Copied to clipboard" },
  toast_copy_failed: { zh: "复制失败", en: "Copy failed" },
  toast_retry_failed_started: {
    zh: "已重试 {count} 个失败任务",
    en: "Retrying {count} failed download(s)",
  },
  toast_retry_failed_partial: {
    zh: "已重试 {started} 个失败任务，{skipped} 个已跳过",
    en: "Retrying {started} failed download(s); {skipped} skipped",
  },
  toast_retry_failed_none: {
    zh: "当前没有可重试的失败任务",
    en: "No retryable failed downloads",
  },
  toast_cancel_all_done: {
    zh: "已取消 {count} 个下载任务",
    en: "Cancelled {count} download(s)",
  },
  toast_cancel_all_partial: {
    zh: "已取消 {cancelled} 个下载任务，{unconfirmed} 个待确认",
    en: "Cancelled {cancelled} download(s); {unconfirmed} pending confirmation",
  },
  toast_cancel_all_none: {
    zh: "当前没有可取消的进行中任务",
    en: "No active downloads to cancel",
  },
  err_user_cancelled: { zh: "用户取消下载", en: "Cancelled by user" },
  err_check_browser_downloads: {
    zh: "请检查浏览器下载列表",
    en: "Please check your browser downloads list",
  },
  err_task_state_unknown_retry: {
    zh: "原任务状态未知，请先检查浏览器下载列表",
    en: "Previous transfer state is unknown — check your browser downloads list first.",
  },
  err_task_state_unknown_clear: {
    zh: "原任务状态未知，暂不能清除",
    en: "Previous transfer state is unknown and cannot be cleared yet.",
  },
  err_ext_connect_failed: {
    zh: "连接 Chrome 扩展失败，请确认扩展已启用",
    en: "Failed to connect to Chrome extension — please confirm it is enabled.",
  },
  err_ext_comm_lost: {
    zh: "与 Chrome 扩展通信中断，请检查扩展下载队列",
    en: "Lost connection to Chrome extension — check the extension download queue.",
  },
  err_ext_cancel_unconfirmed: {
    zh: "无法确认原扩展任务已取消，已阻止重复下载；请检查扩展下载队列或稍后重试",
    en: "Could not confirm the previous extension task was cancelled; duplicate download prevented — check the extension queue or retry later.",
  },
  err_ext_state_unconfirmed: {
    zh: "无法确认原扩展任务状态，已暂停切换下载以避免重复保存；请检查扩展下载队列或重连后重试",
    en: "Could not verify the previous extension task; skipped fallback to avoid duplicate downloads — check the extension queue or retry after reconnecting.",
  },
  err_ext_download_failed: {
    zh: "Chrome 扩展下载失败",
    en: "Chrome extension download failed",
  },
  err_refresh_missing_entry: {
    zh: "原任务缺少可核对的刷新入口，请重新解析并选择",
    en: "No verifiable refresh URL for this task — please parse and select again.",
  },
  err_refresh_not_ext_eligible: {
    zh: "刷新后原版本不再可用于扩展下载，请重新解析并选择",
    en: "Refreshed variant is no longer eligible for extension download — please parse again.",
  },
  err_refresh_failed: { zh: "刷新链接失败", en: "Failed to refresh link" },
  err_refresh_timeout: {
    zh: "解析准备超过 30 秒，请重试",
    en: "Preparation timed out after 30s — please retry.",
  },
  err_refresh_work_mismatch: {
    zh: "刷新响应与原作品不一致，请重新解析并选择",
    en: "Refreshed response does not match the original item — please parse again.",
  },
  err_refresh_not_complete_file: {
    zh: "原版本不再是完整文件，请重新选择",
    en: "Original variant is no longer a complete file — please select again.",
  },
  err_split_mux_no_audio: {
    zh: "重新解析后未找到可用音频轨，无法无损合流",
    en: "No usable audio track found after refresh; lossless mux unavailable.",
  },
  err_pair_incomplete: {
    zh: "实况资源不完整",
    en: "Live Photo resources are incomplete.",
  },
  err_variant_unsupported: {
    zh: "该版本暂不支持",
    en: "This variant is not currently supported.",
  },
  err_pair_missing_resources: {
    zh: "所选实况版本不再包含配对资源，请重新选择",
    en: "Selected Live Photo variant no longer contains paired resources.",
  },
  err_pair_resource_not_found: {
    zh: "所选实况资源不存在，请重新选择",
    en: "Selected Live Photo resource was not found.",
  },
  err_archive_empty: {
    zh: "没有可打包的资源",
    en: "No archivable resources found.",
  },
  err_archive_cors: {
    zh: "受浏览器 CORS 或防盗链限制，无法在网页端打包 ZIP，请使用 DokiTool Chrome 官方扩展批量下载",
    en: "Browser CORS or hotlink restrictions block Web ZIP; use the official DokiTool Chrome extension for batch downloads.",
  },
  err_archive_unsupported: {
    zh: "该分集当前不支持网页打包 ZIP，请刷新条目或使用官方 Chrome 扩展下载",
    en: "This item does not support Web ZIP; refresh the item or use the official Chrome extension.",
  },
  err_archive_limit: {
    zh: "打包总大小超过 500 MB 上限，请分批或单文件下载",
    en: "Total archive size exceeds the 500 MB limit — split your selection or download individually.",
  },
  err_segments_empty: {
    zh: "没有可用的分片",
    en: "No playable segments available.",
  },
  err_parse_invalid_url: {
    zh: "请输入有效分享链接",
    en: "Please enter a valid share link.",
  },
  err_parse_timeout: {
    zh: "解析请求超时，请重试",
    en: "Parse request timed out — please retry.",
  },
  err_parse_invalid_json: {
    zh: "接口返回无效数据（HTTP {status}）",
    en: "API returned invalid data (HTTP {status})",
  },
  err_parse_http_failed: {
    zh: "解析失败（HTTP {status}）",
    en: "Parse failed (HTTP {status})",
  },
  err_parse_failed: { zh: "解析失败", en: "Parse failed" },
  err_resolve_url_invalid: {
    zh: "条目解析地址无效",
    en: "Invalid item resolve URL.",
  },
  err_refresh_url_invalid: {
    zh: "条目刷新地址无效",
    en: "Invalid item refresh URL.",
  },
  err_resolve_missing_entry: {
    zh: "条目缺少解析入口",
    en: "Item is missing a resolve URL.",
  },
  err_resolve_missing_attachment: {
    zh: "解析响应缺少原伴随音轨，请重新解析并选择",
    en: "Refreshed response is missing the original audio track — please parse again.",
  },
  err_resolve_missing_item: {
    zh: "解析响应缺少所请求条目",
    en: "Resolved response is missing the requested item.",
  },
  err_yt_login_required: {
    zh: "当前网络出口被 YouTube 要求验证，请更换节点后重试",
    en: "YouTube requires verification on your current network — switch nodes and retry.",
  },
  err_no_download_route: {
    zh: "没有可用的下载线路",
    en: "No download routes available.",
  },
  err_mobile_blob_single_limit: {
    zh: "文件体积超过移动端内存安全上限（150 MB），请点击「打开源链接」由系统浏览器直接保存",
    en: "File exceeds the mobile browser memory safety limit (150 MB). Tap \"Open Source Link\" to save directly with your system browser.",
  },
  err_mobile_blob_budget_retained: {
    zh: "移动端浏览器仍有刚保存的大文件尚未释放内存（总预算 180 MB），请等待约 {sec} 秒后再试，或点击「打开源链接」直接保存",
    en: "Mobile browser is still releasing memory from a recent download (180 MB total budget). Wait about {sec}s and retry, or tap \"Open Source Link\" to save directly.",
  },
  err_mobile_blob_budget_total: {
    zh: "移动端浏览器累计待释放内存超过安全上限（180 MB），请等待约 {sec} 秒后再试，或点击「打开源链接」直接保存",
    en: "Total pending mobile browser memory exceeds the safety limit (180 MB). Wait about {sec}s and retry, or tap \"Open Source Link\" to save directly.",
  },
};

export function createLocalizedMessage(
  key: DownloadMessageKey,
  params?: Record<string, string | number>,
): LocalizedMessage {
  return params ? { key, params } : { key };
}

export function formatDownloadMessage(
  message: LocalizedMessage,
  locale?: string | null,
): string {
  const entry = MESSAGE_TEMPLATES[message.key];
  if (!entry) return "";
  const template =
    normalizeWebLocale(locale) === "en" ? entry.en : entry.zh;
  if (!message.params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    message.params && name in message.params
      ? String(message.params[name])
      : `{${name}}`,
  );
}

export function formatDownloadText(
  key: DownloadMessageKey,
  locale?: string | null,
  params?: Record<string, string | number>,
): string {
  return formatDownloadMessage(createLocalizedMessage(key, params), locale);
}

const KNOWN_EXACT_STATUS_TO_EN: Record<string, string> = {
  "排队中": "Queued",
  "排队中...": "Queued…",
  "排队等待下载...": "Queued for download…",
  "重新排队下载...": "Re-queued for download…",
  "准备中...": "Preparing…",
  "准备下载": "Preparing",
  "准备下载...": "Preparing…",
  "正在准备下载...": "Preparing download…",
  "正在准备 YouTube 音视频下载...": "Preparing YouTube video & audio…",
  "正在准备音视频无损合流...": "Preparing lossless mux…",
  "正在优选下载线路...": "Selecting fastest route…",
  "下载中…": "Downloading…",
  "下载中...": "Downloading…",
  "正在流式下载...": "Streaming download…",
  "正在重新流式下载...": "Restarting stream…",
  "断点续传下载中...": "Resuming download…",
  "浏览器原生下载中...": "Downloading via browser…",
  "等待数据...": "Waiting for data…",
  "等待服务器响应...": "Waiting for server response…",
  "传输完成": "Transfer complete",
  "传输完成，请在浏览器确认保存": "Transfer complete; please confirm in browser",
  "已完成": "Completed",
  "下载失败": "Download failed",
  "已取消": "Cancelled",
  "下载连接已中断": "Connection interrupted",
  "已交给浏览器": "Handed off to browser",
  "打开源链接": "Open source link",
  "正在连接 Chrome 扩展...": "Connecting to Chrome extension…",
  "扩展排队中...": "Queued in extension…",
  "扩展下载中...": "Downloading via extension…",
  "扩展无损合流中...": "Muxing losslessly in extension…",
  "扩展写盘保存中...": "Saving via extension…",
  "扩展已接管，正在无损合流...": "Extension muxing losslessly…",
  "扩展已接管，正在无损封装 HLS 为 MP4...": "Extension remuxing HLS to MP4…",
  "正在解析自适应 HLS 轨道...": "Parsing adaptive HLS tracks…",
  "正在无损封装 HLS 为 MP4...": "Remuxing HLS to MP4 losslessly…",
  "扩展后台保存中...": "Saving via extension…",
  "扩展后台保存原声中...": "Saving audio via extension…",
  "扩展 4 路并发高速下载中...": "Downloading via extension (4 streams)…",
  "流式通道不可用，已切至扩展后台下载...": "Switched to extension background download…",
  "正在下载音视频轨道...": "Downloading video & audio tracks…",
  "音频轨已完成，高清视频轨下载中...": "Audio ready, downloading HD video…",
  "视频轨已完成，音频轨下载中...": "Video ready, downloading audio…",
  "无损合流中...": "Muxing losslessly…",
  "正在无损合流...": "Muxing losslessly…",
  "正在合并音视频...": "Muxing video & audio…",
  "正在交接浏览器落盘...": "Handing off file to browser…",
  "落盘中...": "Saving to disk…",
  "已通过扩展保存": "Saved via extension",
  "扩展下载失败": "Extension download failed",
  "扩展版本过旧，请升级": "Extension update required",
  "正在刷新链接...": "Refreshing link…",
  "签名链接已过期，正在自动刷新链接...": "Link expired, refreshing automatically…",
  "签名链接已过期，正在自动重新解析...": "Link expired, re-parsing automatically…",
  "正在确认取消...": "Confirming cancellation…",
  "无法确认取消结果": "Unable to confirm cancellation",
  "下载状态待确认": "Status pending confirmation",
  "单流偏慢，已自动切至扩展 4 路并发加速...": "Switched to extension 4-stream acceleration…",
  "系统另存为直写中...": "Writing directly to disk…",
  "已通过系统另存为直写保存": "Saved directly to disk",
  "等待分片或打包任务...": "Waiting for archive or segment slot…",
  "准备打包...": "Preparing archive…",
  "正在打包...": "Packing archive…",
  "生成压缩包...": "Generating ZIP archive…",
  "打包失败": "Archive failed",
  "下载分片中...": "Downloading segments…",
  "准备下载视频轨...": "Preparing video track…",
  "准备下载音轨...": "Preparing audio track…",
  "存储空间不足": "Insufficient browser storage",
  "未授权媒体域名": "Unlisted media domain",
  "保存中断": "Save interrupted",
  "保存失败": "Save failed",
};

/**
 * Translates known Chinese status strings (including dynamic extension / archive /
 * segment progress strings) into English while returning clean non-CJK or fallback text.
 */
export function translateStatusTextForLocale(
  rawText: string | undefined | null,
  statusMessage: LocalizedMessage | undefined,
  locale?: string | null,
): string {
  if (statusMessage) {
    return formatDownloadMessage(statusMessage, locale);
  }
  const raw = typeof rawText === "string" ? rawText.trim() : "";
  if (!raw) return "";
  if (normalizeWebLocale(locale) !== "en") return raw;
  if (KNOWN_EXACT_STATUS_TO_EN[raw]) return KNOWN_EXACT_STATUS_TO_EN[raw];
  if (!CJK_RE.test(raw)) return raw;

  let m: RegExpMatchArray | null;
  if ((m = raw.match(/等待\s*(\d+)\s*秒后重试（(\d+)\/(\d+)）/))) {
    return `Rate limited, retrying in ${m[1]}s (${m[2]}/${m[3]})…`;
  }
  if ((m = raw.match(/等待\s*(\d+)\s*秒/))) {
    return `Rate limited, retrying in ${m[1]}s…`;
  }
  if ((m = raw.match(/^备用线路\s*(\d+)\/(\d+)\s*下载中/))) {
    return `Downloading via mirror ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^打包\s*(\d+)\/(\d+)（获取第\s*(\d+)\s*项）/))) {
    return `Packing ${m[1]}/${m[2]} (fetching #${m[3]})…`;
  }
  if ((m = raw.match(/^打包\s*(\d+)\/(\d+)/))) {
    return `Packing ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^解析分集\s*(\d+)\/(\d+)/))) {
    return `Resolving item ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^下载分片\s*(\d+)\/(\d+)（(\d+)%）/))) {
    return `Downloading segment ${m[1]}/${m[2]} (${m[3]}%)`;
  }
  if ((m = raw.match(/^分片\s*(\d+)\/(\d+)\s*重试中（(\d+)%）/))) {
    return `Retrying segment ${m[1]}/${m[2]} (${m[3]}%)…`;
  }
  if ((m = raw.match(/^分片\s*(\d+)\/(\d+)\s*切换备用线路（(\d+)%）/))) {
    return `Switching route for segment ${m[1]}/${m[2]} (${m[3]}%)…`;
  }
  if ((m = raw.match(/^分片\s*(\d+)\/(\d+)\s*等待响应（(\d+)%）/))) {
    return `Waiting for segment ${m[1]}/${m[2]} (${m[3]}%)…`;
  }
  if ((m = raw.match(/^正在下载分片\s*(\d+)\/(\d+)/))) {
    return `Downloading segment ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^已合并分片\s*(\d+)\/(\d+)/))) {
    return `Merged segment ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^正在(?:流式写入|收集)打包文件\s*(\d+)\/(\d+)/))) {
    return `Packing file ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/YouTube 分块并发下载中（(\d+)%）/))) {
    return `Downloading YouTube chunks (${m[1]}%)…`;
  }
  if ((m = raw.match(/正在高速下载并合并音视频（(\d+)%）/))) {
    return `Downloading & muxing (${m[1]}%)…`;
  }
  return "";
}

const KNOWN_EXACT_ERROR_TO_EN: Record<string, string> = {
  "用户取消下载": "Cancelled by user",
  "下载已取消": "Download cancelled",
  "下载失败": "Download failed",
  "打包失败": "Archive failed",
  "页面请求取消下载": "Cancelled by page request",
  "浏览器停止接收下载数据": "Browser stopped receiving download data",
  "浏览器中止下载请求": "Browser aborted the download request",
  "下载服务未就绪，请重试": "Download service is not ready — please retry.",
  "下载服务版本不兼容": "Download service version is incompatible.",
  "下载服务版本不兼容，请刷新页面后重试": "Download service version is incompatible — please refresh the page and retry.",
  "下载服务应答超时，状态未知；请勿重复启动，刷新后检查任务": "Download service timed out with unknown status; please do not restart — refresh and check tasks.",
  "下载服务查询或注册超时": "Timed out discovering or registering the download service.",
  "下载服务安装失败": "Download service failed to install.",
  "下载服务激活超时": "Download service activation timed out.",
  "下载服务未激活": "Download service is not active.",
  "下载服务正在更新，请稍后重试": "Download service is updating — please retry shortly.",
  "当前浏览器不支持流式下载": "Streaming downloads are not supported in this browser.",
  "下载连接页面加载失败": "Download bridge page failed to load.",
  "下载连接页面无效": "Download bridge page is invalid.",
  "下载连接未受下载服务控制": "Download bridge is not controlled by the download service.",
  "无法确认下载连接的控制关系": "Unable to verify download bridge control.",
  "下载连接页面加载超时": "Timed out loading the download bridge page.",
  "下载连接已释放": "Download bridge was released.",
  "等待下载空位超过 2 分钟，请在其他下载结束后重试": "Waited over 2 minutes for a download slot — please retry after other downloads finish.",
  "当前排队或进行中的下载过多，请稍后重试": "Too many queued or active downloads — please retry shortly.",
  "来源超过 45 秒没有返回数据，请重新下载": "Upstream returned no data for over 45 seconds — please download again.",
  "浏览器未接收下载，请重试或手动打开源链接": "Browser did not accept the download — retry or open the source link manually.",
  "下载响应无效": "Invalid download response.",
  "不支持并发分片下载": "Concurrent range downloads are not supported by this source.",
  "分片校验失败，来源内容可能已变化": "Range validation failed — source content may have changed.",
  "分片未返回完整内容": "Range response was truncated.",
  "分片连接空闲超时": "Range stream timed out while idle.",
  "下载连接空闲超时": "Download stream timed out while idle.",
  "无法读取媒体内容，请重试": "Unable to read media content — please retry.",
  "下载服务返回了无效交付地址": "Download service returned an invalid delivery URL.",
  "无法确认原下载任务状态": "Unable to confirm previous download status.",
  "无法确认下载结果，请查看浏览器下载列表。": "Unable to confirm download result; please check your browser downloads list.",
  "正在确认取消结果，请勿重复启动": "Confirming cancellation; please do not restart yet.",
  "暂时无法获取进度，传输可能仍在继续；请勿重复启动": "Progress temporarily unavailable; transfer may still be running. Please do not restart yet.",
  "下载中断": "Download interrupted",
  ...VARIANT_TARGET_REASON_TO_EN,
  "资源返回了页面或播放清单，不能作为完整视频保存": "Upstream returned a web page or playlist instead of a complete video.",
  "资源返回了页面或播放清单，不能作为完整媒体保存": "Upstream returned a web page or playlist instead of a complete media file.",
  "下载内容超过声明大小，文件不完整或响应异常": "Received more bytes than declared — response is incomplete or corrupted.",
  "下载长度与来源声明不一致": "Downloaded byte length does not match declared source size.",
  "资源地址返回了错误页面": "Source URL returned an error page.",
  "该资源不支持读取": "This source does not support streaming reads.",
  "资源超过允许的读取范围": "Resource exceeds the allowed size limit.",
  "资源下载长度不符": "Downloaded length mismatch.",
  "资源下载不完整": "Download incomplete.",
  "分片下载失败": "Segment download failed.",
  "分片数量无效": "Invalid segment count.",
  "分片元数据探测超时": "Segment metadata probe timed out.",
  "无效的分片字节范围": "Invalid segment byte range.",
  "分片服务器没有返回请求的字节范围": "Server did not return the requested byte range.",
  "等待打包或分片下载的任务过多": "Too many queued archive or segment tasks.",
  "打包总大小超过 500 MB 上限，请分批或单文件下载": "Total archive size exceeds the 500 MB limit — split your selection or download individually.",
  "直写连接空闲超时": "Direct-write stream timed out while idle.",
  "当前环境不支持 fetch": "Fetch API is unavailable in this environment.",
  "缺少符合安全规则的可直写媒体地址": "No safe direct-write media URL available.",
  "下载域名不在允许白名单内，已拦截直写": "Media host is outside the allowlist; direct write blocked.",
  "重定向目标不在安全白名单内，已拦截直写": "Redirect target is outside the allowlist; direct write blocked.",
  "直写拉取媒体失败，请回退默认下载": "Direct-write fetch failed; please use standard download.",
  "未检测到 Chrome 扩展运行环境": "Chrome extension runtime not detected.",
  "连接 Chrome 扩展超时": "Timed out connecting to Chrome extension.",
  "Chrome 扩展未返回有效响应": "Chrome extension returned an empty response.",
  "无法连接到 Chrome 扩展": "Unable to connect to Chrome extension.",
  "与 Chrome 扩展通信失败": "Failed to communicate with Chrome extension.",
  "调用 Chrome 扩展失败": "Failed to invoke Chrome extension.",
  "原任务失效，请重新解析": "Previous task expired — please parse again.",
  "连接 Chrome 扩展失败，请确认扩展已启用": "Failed to connect to Chrome extension — please confirm it is enabled.",
  "与 Chrome 扩展通信中断，请检查扩展下载队列": "Lost connection to Chrome extension — check the extension download queue.",
  "无法确认原扩展任务已取消，已阻止重复下载；请检查扩展下载队列或稍后重试": "Could not confirm the previous extension task was cancelled; duplicate download prevented — check the extension queue or retry later.",
  "无法确认原扩展任务状态，已暂停切换下载以避免重复保存；请检查扩展下载队列或重连后重试": "Could not verify the previous extension task; skipped fallback to avoid duplicate downloads — check the extension queue or retry after reconnecting.",
  "Chrome 扩展下载失败": "Chrome extension download failed",
  "扩展下载失败": "Extension download failed",
  "请检查浏览器下载列表": "Please check your browser downloads list",
  "没有可用的下载线路": "No download routes available.",
  "文件体积超过移动端内存安全上限（150 MB），请点击「打开源链接」由系统浏览器直接保存":
    "File exceeds the mobile browser memory safety limit (150 MB). Tap \"Open Source Link\" to save directly with your system browser.",
};

const EXT_ERROR_CODE_TO_EN: Readonly<Record<string, string>> =
  SHARED_EXT_ERROR_CODE_TO_EN;

/**
 * Localizes client/transport/extension error messages for English display while
 * strictly preserving HTTP codes, byte counts, and unknown upstream diagnostics.
 */
export function localizeDownloadError(
  rawError: string | undefined | null,
  errorMessage: LocalizedMessage | undefined,
  locale?: string | null,
  errorCode?: string,
): string {
  if (errorMessage) {
    return formatDownloadMessage(errorMessage, locale);
  }
  const raw = typeof rawError === "string" ? rawError.trim() : "";
  if (normalizeWebLocale(locale) !== "en") return raw;
  if (!raw) {
    return errorCode && EXT_ERROR_CODE_TO_EN[errorCode]
      ? EXT_ERROR_CODE_TO_EN[errorCode]
      : "";
  }
  if (!CJK_RE.test(raw)) return raw;
  if (KNOWN_EXACT_ERROR_TO_EN[raw]) return KNOWN_EXACT_ERROR_TO_EN[raw];

  let m: RegExpMatchArray | null;
  if ((m = raw.match(/^资源不是完整文件响应（HTTP\s*(\d+)）$/))) {
    return `Upstream did not return a complete file (HTTP ${m[1]}).`;
  }
  if ((m = raw.match(/^资源请求未返回完整文件（HTTP\s*(\d+)）$/))) {
    return `Upstream did not return a complete file (HTTP ${m[1]}).`;
  }
  if ((m = raw.match(/^下载不完整：期望\s*(\S+)\s*字节，实际\s*(\d+)\s*字节$/))) {
    const expected = m[1] === "未知" ? "unknown" : m[1];
    return `Incomplete download: expected ${expected} bytes, received ${m[2]} bytes.`;
  }
  if ((m = raw.match(/^该版本需要\s+(.+?)，当前暂不支持$/))) {
    const caps = m[1].split("、").join(", ");
    return `This variant requires ${caps}, which is not currently supported.`;
  }
  if ((m = raw.match(/^待解析，当前暂不可用：(.+)$/))) {
    return `Pending resolution (currently unavailable): ${m[1]}`;
  }
  if ((m = raw.match(/^分片响应异常（HTTP\s*(\d+)）$/))) {
    return `Range request failed (HTTP ${m[1]}).`;
  }
  if ((m = raw.match(/^来源返回异常（HTTP\s*(\d+)）$/))) {
    return `Upstream returned HTTP ${m[1]}.`;
  }
  if ((m = raw.match(/^浏览器保存中断（([^）]+)）$/))) {
    return `Browser save interrupted (${m[1]}).`;
  }
  if ((m = raw.match(/^扩展版本过旧，请升级至最新版\s*v?([^\s后]+)后重试$/))) {
    return `Chrome extension is outdated — upgrade to v${m[1]} and retry.`;
  }
  if (
    (m = raw.match(
      /^移动端浏览器仍有刚保存的大文件尚未释放内存（总预算\s*(\d+)\s*MB），请等待约\s*(\d+)\s*秒后再试，或点击「打开源链接」直接保存$/,
    ))
  ) {
    return `Mobile browser is still releasing memory from a recent download (${m[1]} MB total budget). Wait about ${m[2]}s and retry, or tap "Open Source Link" to save directly.`;
  }
  if (
    (m = raw.match(
      /^移动端浏览器累计待释放内存超过安全上限（(\d+)\s*MB），请等待约\s*(\d+)\s*秒后再试，或点击「打开源链接」直接保存$/,
    ))
  ) {
    return `Total pending mobile browser memory exceeds the safety limit (${m[1]} MB). Wait about ${m[2]}s and retry, or tap "Open Source Link" to save directly.`;
  }
  if (errorCode && EXT_ERROR_CODE_TO_EN[errorCode]) {
    return EXT_ERROR_CODE_TO_EN[errorCode];
  }
  // Preserve unknown diagnostic / upstream messages intact rather than hiding or mangling them.
  return raw;
}

export function localizeFilenameWarning(
  rawWarning: string | undefined | null,
  locale?: string | null,
): string {
  const raw = typeof rawWarning === "string" ? rawWarning.trim() : "";
  if (!raw) return "";
  if (normalizeWebLocale(locale) !== "en") return raw;
  if (!CJK_RE.test(raw)) return raw;
  if (
    raw.includes("其他下载类扩展改写了保存文件名") &&
    (raw.includes("下载时询问保存位置") || raw.includes("停用冲突"))
  ) {
    return SHARED_FILENAME_WARNING_EN;
  }
  return raw;
}

export { localizeApiErrorMessage } from "./parseErrorI18n";
