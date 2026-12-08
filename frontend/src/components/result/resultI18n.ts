const content: Record<string, Record<string, string>> = {
  "zh-CN": {
    resultTitle: "解析结果",
    sourceHint: "当前使用源链接直连播放与下载",
    relaySourceHint: "当前通过本站媒体服务播放与下载",
    playbackFailed:
      "该视频源无法在本站直接播放，但通常仍可直接下载；也可尝试其他画质或打开原作品。",
    openOriginal: "打开原作品",
    downloadSingle: "下载视频",
    downloadSilentVideo: "下载无声视频",
    downloadWithAudio: "下载有声视频",
    downloadTierWithAudio: "下载 {tier} 有声视频",
    downloadAudio: "下载音频",
    downloadAudioFormat: "下载音频 ({format})",
    downloadLive: "下载实况",
    downloadAll: "下载全部",
    downloadSelected: "下载选中",
    downloadAllVideos: "下载全部",
    downloadSelectedZip: "选中打包ZIP",
    downloadAllZip: "全部打包ZIP",
    resolving: "解析中…",
    episodes: "分集",
    collections: "合集",
    copyVideo: "复制链接",
    downloadCover: "下载封面",
    copyCover: "复制封面链接",
    qualityPrefLabel: "默认偏好",
    qualityPrefBest: "最高画质",
    qualityPref1080p: "1080p 优先",
    qualityPrefAudio: "仅音频",
    backupTitle: "备用画质",
    unknown: "未知",
    allImages: "下载全部图片",
    allImagesZip: "打包下载全部图片 (ZIP)",
    downloadSingleImage: "保存原图",
    previewVideo: "动态视频",
    previewCover: "静态封面",
    downloadAllLive: "下载全部实况",
    downloadAllCovers: "下载全部封面",
    musicTitle: "背景音乐",
    unknownMusic: "未知音乐",
    unknownAuthor: "未知作者",
    liveVideo: "实况",
    infoTitle: "作品标题",
    unknownTitle: "未知标题",
    publishTime: "发布时间",
    unknownTime: "未知时间",
    type: "作品类型",
    video: "视频",
    audio: "音频",
    images: "图片集",
    live: "实况",
    collection: "合集",
    unknownType: "未知",
    quality: "画质",
    duration: "时长",
    unknownQuality: "未知",
    overlayVideo: "下载视频",
    overlayCover: "下载封面",
    infoLikes: "获赞 {count}",
    copied: "已复制",
    copiedHint: "链接已复制到剪贴板",
    statPlay: "播放",
    statLike: "点赞",
    statComment: "评论",
    statCollect: "收藏",
    statShare: "分享",
    tabInfo: "详情",
    tabStats: "数据",
    tabTags: "标签",
    tabMusic: "音乐",
    tabBackup: "画质选项",
    imagesTitle: "图片集",
    imagesCount: "{count} 张",
    liveCount: "{count} 组",
    bitRate: "码率",
    codec: "编码",
    resolution: "分辨率",
    currentPlaying: "当前已选",
    preview: "预览",
    close: "关闭",
    page: "页",
    videoSource: "视频源",
    imageSource: "图片来源",
    liveSource: "实况来源",
    noBackups: "暂无备用画质",
    selectQuality: "选择画质",
    selectQualityFirst: "请先选择画质",
    biliDashTitle: "检测到 B 站 {tier} DASH（共 {count} 档）",
    biliDashTitleOne: "检测到 B 站 {tier} DASH（共 1 档）",
    biliDashUpTo: "最高 {res}",
    biliDashHint:
      "网页版继续保留直连 MP4 即时预览与下载；安装 DokiTool Chrome 扩展即可零 Cookie 本地无损合流下载免登录 DASH。",
    biliDashCta: "安装 Chrome 扩展无损下载",
    biliDashBadge: "免登录 DASH · 需 Chrome 扩展",
    biliDashSummaryAll: "{tier} DASH 档位 · 需 Chrome 扩展 ({count})",
    biliDashSummaryMixed: "其他版本 · 含免登录 DASH ({count})",
    biliDashMuxExplain:
      "该免登录 DASH 档位需附带 B 站来源头并本地无损合流，安装 DokiTool Chrome 扩展即可一键保存",
    biliDashOpenGuide: "打开扩展安装指引",
    biliDashMuxCap: "DASH 无损合流",
    biliDashAudioExplain:
      "该独立音轨需附带源站来源头才能读取，网页直连会被拒绝；安装 DokiTool Chrome 扩展即可零 Cookie 一键保存原声 M4A。",
    biliDashAudioCta: "安装 Chrome 扩展保存原声 M4A",
    extConnected: "扩展已连接",
    extConnectedTitle:
      "已连接 DokiTool Chrome 扩展，可直接解锁 DASH 无损合流下载",
    extUpdateBadge: "有新版 v{version}",
    extUpdateBadgeTitle:
      "检测到新版本扩展 v{version}，点击打开升级指引（免油猴解锁 YouTube 4K60 & B 站 1080P 无损合流）",
    reopenUpgradeNotice: "安装扩展解锁",
    extMuxTag: "扩展无损合流",
    extHlsTag: "扩展无损封装",
    extInstallHintWithRes: "需要 {res} 无损合流？",
    extInstallHintGeneric: "需要更高画质无损合流？",
    extInstallHintCta: "安装 Chrome 扩展",
    extAudioConnectedExplain:
      "已连接 DokiTool Chrome 扩展，可直接零 Cookie 保存原声 M4A。",
    extAudioDownloadCta: "通过扩展保存原声 M4A",
    extDirectReadyOverlay: "Chrome 扩展已就绪 · 点击下方按钮零中转满血直下",
    extDirectRequiredOverlay:
      "该视频源受平台防盗链保护，安装 DokiTool Chrome 扩展即可零中转满血直下",
    downloadViaExtension: "通过扩展下载",
    installExtensionToDownload: "安装扩展直下",
  },
  en: {
    resultTitle: "Result",
    sourceHint: "Using direct source link",
    relaySourceHint: "Playback and downloads use this site’s media service",
    playbackFailed:
      "This source cannot play directly here, but downloading below usually still works. You can also try another quality or open the original post.",
    openOriginal: "Open original post",
    downloadSingle: "Download Video",
    downloadSilentVideo: "Download Silent Video",
    downloadWithAudio: "Download Video with Audio",
    downloadTierWithAudio: "Download {tier} Video with Audio",
    downloadAudio: "Download Audio",
    downloadAudioFormat: "Download Audio ({format})",
    downloadLive: "Download Live",
    downloadAll: "Download All",
    downloadSelected: "Download Selected",
    downloadAllVideos: "Download All",
    downloadSelectedZip: "Selected as ZIP",
    downloadAllZip: "All as ZIP",
    resolving: "Resolving…",
    episodes: "Episodes",
    collections: "Collections",
    copyVideo: "Copy URL",
    downloadCover: "Download Cover",
    copyCover: "Copy Cover URL",
    qualityPrefLabel: "Default",
    qualityPrefBest: "Best",
    qualityPref1080p: "Prefer 1080p",
    qualityPrefAudio: "Audio only",
    backupTitle: "Backup Quality",
    unknown: "Unknown",
    allImages: "Download Images",
    allImagesZip: "Download All as ZIP",
    downloadSingleImage: "Save",
    previewVideo: "Live Video",
    previewCover: "Cover Photo",
    downloadAllLive: "Download All Live",
    downloadAllCovers: "Download All Covers",
    musicTitle: "Background Music",
    unknownMusic: "Unknown Music",
    unknownAuthor: "Unknown Artist",
    liveVideo: "Live",
    infoTitle: "Title",
    unknownTitle: "Unknown Title",
    publishTime: "Published",
    unknownTime: "Unknown",
    type: "Type",
    video: "Video",
    audio: "Audio",
    images: "Album",
    live: "Live",
    collection: "Collection",
    unknownType: "Unknown",
    quality: "Quality",
    duration: "Duration",
    unknownQuality: "Unknown",
    overlayVideo: "Download Video",
    overlayCover: "Download Cover",
    infoLikes: "{count} likes",
    copied: "Copied",
    copiedHint: "URL copied to clipboard",
    statPlay: "Plays",
    statLike: "Likes",
    statComment: "Comments",
    statCollect: "Favorites",
    statShare: "Shares",
    tabInfo: "Details",
    tabStats: "Stats",
    tabTags: "Tags",
    tabMusic: "Music",
    tabBackup: "Quality",
    imagesTitle: "Album",
    imagesCount: "{count} images",
    liveCount: "{count} groups",
    bitRate: "Bitrate",
    codec: "Codec",
    resolution: "Resolution",
    currentPlaying: "Selected",
    preview: "Preview",
    close: "Close",
    page: "page",
    videoSource: "Video Source",
    imageSource: "Image Source",
    liveSource: "Live Source",
    noBackups: "No backup qualities",
    selectQuality: "Select Quality",
    selectQualityFirst: "Select Quality First",
    biliDashTitle: "{tier} Bilibili DASH Available ({count} tiers)",
    biliDashTitleOne: "{tier} Bilibili DASH Available (1 tier)",
    biliDashUpTo: "Up to {res}",
    biliDashHint:
      "Direct MP4 preview and download stay ready here. Install the DokiTool Chrome Extension for cookie-free local lossless DASH muxing.",
    biliDashCta: "Get Chrome Extension for Lossless DASH",
    biliDashBadge: "No-Login DASH · Chrome Ext",
    biliDashSummaryAll: "{tier} DASH · Chrome Extension ({count})",
    biliDashSummaryMixed: "Other versions · incl. No-Login DASH ({count})",
    biliDashMuxExplain:
      "This no-login DASH tier requires Bilibili referer headers and local lossless muxing. Install the DokiTool Chrome Extension to save it in one click.",
    biliDashOpenGuide: "Open Extension Guide",
    biliDashMuxCap: "DASH Lossless Mux",
    biliDashAudioExplain:
      "This standalone audio track requires origin referer headers and cannot be fetched directly in the web page. Install the DokiTool Chrome Extension for cookie-free one-click M4A saving.",
    biliDashAudioCta: "Get Chrome Extension for M4A Audio",
    extConnected: "Extension Connected",
    extConnectedTitle:
      "Connected to DokiTool Chrome Extension — lossless DASH mux downloads are unlocked",
    extUpdateBadge: "Update v{version}",
    extUpdateBadgeTitle:
      "Extension v{version} is available — click to open the upgrade guide",
    reopenUpgradeNotice: "Install Extension",
    extMuxTag: "Extension Mux",
    extHlsTag: "Extension HLS MP4",
    extInstallHintWithRes: "Need {res} lossless mux?",
    extInstallHintGeneric: "Need higher-quality lossless mux?",
    extInstallHintCta: "Install Chrome Extension",
    extAudioConnectedExplain:
      "Connected to DokiTool Chrome Extension — save original M4A audio directly without cookies.",
    extAudioDownloadCta: "Save M4A Audio via Extension",
    extDirectReadyOverlay:
      "Chrome extension ready · Click below for zero-relay direct download",
    extDirectRequiredOverlay:
      "This video source is referer-protected. Install the DokiTool Chrome extension for zero-relay direct download.",
    downloadViaExtension: "Download via Extension",
    installExtensionToDownload: "Install Extension to Download",
  },
};

export const t = (locale: string | undefined, key: string): string =>
  (locale && content[locale]?.[key]) || content["zh-CN"][key] || key;

export const formatBilibiliDashTier = (
  maxResolution: string | null | undefined,
  locale?: string,
): string => {
  const res = String(maxResolution || "")
    .trim()
    .replace(/(\d+)p/gi, "$1P");
  if (!res) {
    return locale === "en" ? "No-Login" : "免登录";
  }
  return locale === "en" ? `${res} (No Login)` : `${res}（免登录）`;
};

const interpolateBilibiliDashTier = (
  template: string,
  tier: string,
  locale?: string,
): string => {
  const text = template.replace("{tier}", tier);
  return locale === "en"
    ? text
    : text.replace(/）\s+/g, "）").replace(/站\s+免登录/g, "站免登录");
};

export const formatBilibiliDashTitle = (
  summary:
    | { tierCount?: number; maxResolution?: string | null }
    | null
    | undefined,
  locale?: string,
): string => {
  if (!summary) return "";
  const count = Number(summary.tierCount) || 0;
  const key = count === 1 ? "biliDashTitleOne" : "biliDashTitle";
  const tier = formatBilibiliDashTier(summary.maxResolution, locale);
  return interpolateBilibiliDashTier(t(locale, key), tier, locale).replace(
    "{count}",
    String(count),
  );
};

export const formatBilibiliDashSummaryAll = (
  summary: { maxResolution?: string | null } | null | undefined,
  count: number | string,
  locale?: string,
): string => {
  const tier = formatBilibiliDashTier(summary?.maxResolution, locale);
  return interpolateBilibiliDashTier(
    t(locale, "biliDashSummaryAll"),
    tier,
    locale,
  ).replace("{count}", String(count));
};

export const formatDate = (timestamp: unknown): string => {
  if (!timestamp) return "";
  const numeric =
    typeof timestamp === "number" || /^\d+(\.\d+)?$/.test(String(timestamp));
  const value = numeric
    ? Number(timestamp) * (Number(timestamp) < 1e12 ? 1000 : 1)
    : String(timestamp).replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T");
  const date = new Date(value);
  if (isNaN(date.getTime())) return "";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
  return `${y}-${m}-${d} ${time}`;
};

export {
  formatBitrate,
  parsePositiveSafeBytes,
  qualityBitrates,
  resolveVariantDimensions,
  resolveYouTubeAudioFormatLabel,
  resolveYouTubeDownloadTier,
  resolveYouTubeHighResTier,
  stripSilentOnlyNotice,
} from "../../core/media/resultFormatters";
