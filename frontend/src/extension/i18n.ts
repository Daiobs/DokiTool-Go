/**
 * Pure bilingual i18n dictionary and dynamic runtime status/error translator
 * for the DokiTool Chrome MV3 SidePanel.
 *
 * Strictly host-pure (zero Vue / DOM / chrome.* / storage imports) so both
 * pure view models (`sidePanelResultModel.ts`) and SFCs can share it cleanly.
 */

import {
  SHARED_BACKEND_API_ERROR_TO_EN,
  SHARED_EXT_ERROR_CODE_TO_EN,
  SHARED_FILENAME_WARNING_EN,
} from "../core/media/sharedErrorI18n";

export type ExtensionLocaleMode = "auto" | "zh-CN" | "en";
export type EffectiveExtensionLocale = "zh-CN" | "en";

const CJK_RE = /[\u4e00-\u9fff]/;

export function normalizeEffectiveExtensionLocale(
  locale?: string | null,
): EffectiveExtensionLocale {
  return locale === "en" ? "en" : "zh-CN";
}

/**
 * Resolves a stored locale preference (`auto | zh-CN | en`) into an effective
 * SidePanel locale (`zh-CN | en`) given a browser UI language string.
 * - `zh*` (e.g. `zh-CN`, `zh-TW`, `zh-HK`) -> `zh-CN`
 * - any other non-empty language (e.g. `en-US`, `ja`, `fr`) -> `en`
 * - empty / unknown -> `zh-CN`
 */
export function resolveEffectiveExtensionLocale(
  mode: ExtensionLocaleMode | unknown,
  browserLanguage?: string | null,
): EffectiveExtensionLocale {
  if (mode === "zh-CN") return "zh-CN";
  if (mode === "en") return "en";
  const lang = typeof browserLanguage === "string" ? browserLanguage.trim() : "";
  if (!lang) return "zh-CN";
  return /^zh(?:[-_]|$)/i.test(lang) ? "zh-CN" : "en";
}

export function extPick<T>(
  locale: string | null | undefined,
  zh: T,
  en: T,
): T {
  return normalizeEffectiveExtensionLocale(locale) === "en" ? en : zh;
}

const PLATFORM_LABEL_EN_BY_ID: Readonly<Record<string, string>> = {
  douyin: "Douyin",
  kuaishou: "Kuaishou",
  bilibili: "Bilibili",
  xiaohongshu: "Xiaohongshu",
  toutiao: "Toutiao",
  weibo: "Weibo",
  pipixia: "Pipixia",
  pipigx: "Pipigx",
  zuiyou: "Zuiyou",
  pinterest: "Pinterest",
  tiktok: "TikTok",
  jimeng: "Jimeng",
  doubao: "Doubao",
  x: "X",
  youtube: "YouTube",
  instagram: "Instagram",
  facebook: "Facebook",
  tumblr: "Tumblr",
  generic: "Generic site",
  unknown: "Unknown",
};

const PLATFORM_LABEL_ZH_TO_EN: Readonly<Record<string, string>> = {
  "抖音": "Douyin",
  "快手": "Kuaishou",
  "哔哩哔哩": "Bilibili",
  "B站": "Bilibili",
  "小红书": "Xiaohongshu",
  "今日头条": "Toutiao",
  "头条": "Toutiao",
  "微博": "Weibo",
  "皮皮虾": "Pipixia",
  "皮皮搞笑": "Pipigx",
  "最右": "Zuiyou",
  "即梦": "Jimeng",
  "豆包": "Doubao",
  "通用站点": "Generic site",
  "未知平台": "Unknown",
};

export function localizeExtensionPlatformLabel(
  platformIdOrLabel: string | undefined | null,
  locale?: string | null,
): string {
  const raw = typeof platformIdOrLabel === "string" ? platformIdOrLabel.trim() : "";
  const isEn = normalizeEffectiveExtensionLocale(locale) === "en";
  if (!raw) return isEn ? "Unknown" : "未知平台";
  if (!isEn) return raw;
  const byId = PLATFORM_LABEL_EN_BY_ID[raw.toLowerCase()];
  if (byId) return byId;
  const byZh = PLATFORM_LABEL_ZH_TO_EN[raw];
  if (byZh) return byZh;
  return raw;
}

export interface ExtensionContextMenuTitles {
  inspect: string;
  quickDownload: string;
  parseSelection: string;
}

export function getExtensionContextMenuTitles(
  locale?: string | null,
): ExtensionContextMenuTitles {
  if (normalizeEffectiveExtensionLocale(locale) === "en") {
    return {
      inspect: "Parse link with DokiTool",
      quickDownload: "Quick download with DokiTool (Best quality / All media)",
      parseSelection: "Parse selected link with DokiTool",
    };
  }
  return {
    inspect: "用 DokiTool 解析此链接",
    quickDownload: "用 DokiTool 极速下载（最高画质 / 全部图集）",
    parseSelection: "用 DokiTool 解析选中链接",
  };
}

export interface ExtensionActionShellCopy {
  defaultTitle: string;
  fallbackTaskTitle: string;
  stageLabels: Readonly<Record<"queued" | "parsing" | "downloading" | "muxing" | "saving", string>>;
  completedTitle: string;
  failedTitle: string;
  formatMultiTitle(
    activeCount: number,
    aggPct: number,
    speedPart: string,
    topTitle: string,
    topPct: number,
  ): string;
}

export function getExtensionActionShellCopy(
  locale?: string | null,
): ExtensionActionShellCopy {
  if (normalizeEffectiveExtensionLocale(locale) === "en") {
    return {
      defaultTitle: "Open DokiTool Side Panel",
      fallbackTaskTitle: "Download task",
      stageLabels: {
        queued: "Queued",
        parsing: "Parsing",
        downloading: "Downloading",
        muxing: "Muxing",
        saving: "Saving",
      },
      completedTitle: "DokiTool · Downloads completed (click to open Side Panel)",
      failedTitle: "DokiTool · A background download failed (click to review or retry)",
      formatMultiTitle(activeCount, aggPct, speedPart, topTitle, topPct) {
        return `DokiTool · Downloading ${activeCount} tasks · Total ${aggPct}%${speedPart}\nCurrent: ${topTitle} (${topPct}%)`;
      },
    };
  }
  return {
    defaultTitle: "打开 DokiTool 侧边栏",
    fallbackTaskTitle: "下载任务",
    stageLabels: {
      queued: "排队中",
      parsing: "解析中",
      downloading: "下载中",
      muxing: "合流中",
      saving: "保存中",
    },
    completedTitle: "DokiTool · 后台下载已完成（点击打开侧边栏查看）",
    failedTitle: "DokiTool · 有后台任务失败（点击打开侧边栏查看或重试）",
    formatMultiTitle(activeCount, aggPct, speedPart, topTitle, topPct) {
      return `DokiTool · 后台下载中 ${activeCount} 个任务 · 总进度 ${aggPct}%${speedPart}\n当前：${topTitle} (${topPct}%)`;
    },
  };
}

export function getExtensionPlaceholderTitles(locale?: string | null) {
  const isEn = normalizeEffectiveExtensionLocale(locale) === "en";
  return {
    unsupportedLink: isEn ? "Unsupported link" : "不支持的链接",
    defaultDownloadTitle: isEn ? "Download task" : "下载任务",
    defaultWebBridgeTitle: isEn ? "Media download" : "媒体下载",
    quickDownload(platformId: string, platformLabelZh: string): string {
      if (isEn) {
        const label = localizeExtensionPlatformLabel(
          platformId || platformLabelZh,
          "en",
        );
        return `${label} quick download`;
      }
      return `${platformLabelZh} 极速下载`;
    },
    batchItem(platformId: string, platformLabelZh: string, url: string): string {
      if (isEn) {
        const label = localizeExtensionPlatformLabel(
          platformId || platformLabelZh,
          "en",
        );
        return `${label} · ${url}`;
      }
      return `${platformLabelZh} · ${url}`;
    },
  };
}

const STATUS_TEXT_TO_EN: Readonly<Record<string, string>> = {
  "排队中": "Queued",
  "排队中...": "Queued…",
  "排队等待下载...": "Queued for download…",
  "重新排队下载...": "Re-queued for download…",
  "等待批量解析...": "Queued for batch parse…",
  "排队等待后台解析...": "Queued for episode parse…",
  "正在后台解析分集地址...": "Resolving episode link…",
  "解析完成，排队下载...": "Resolved, queued for download…",
  "分集解析失败": "Episode resolve failed",
  "刷新链接失败": "Link refresh failed",
  "正在准备 YouTube 音视频下载...": "Preparing YouTube streams…",
  "正在准备音视频无损合流...": "Preparing lossless mux…",
  "正在准备下载...": "Preparing download…",
  "存储空间不足": "Insufficient storage space",
  "正在解析链接...": "Parsing link…",
  "重新解析中...": "Re-parsing…",
  "后台极速解析中...": "Quick-parsing in background…",
  "正在流式下载...": "Streaming download…",
  "断点续传下载中...": "Resuming download…",
  "浏览器原生下载中...": "Downloading via Chrome…",
  "视频轨下载中...": "Downloading video track…",
  "音频轨下载中...": "Downloading audio track…",
  "视频轨已完成，音频轨下载中...": "Video ready, downloading audio…",
  "音视频流下载中...": "Downloading video & audio…",
  "无损合流中...": "Muxing losslessly…",
  "正在无损合流...": "Muxing losslessly…",
  "无损合流收尾中...": "Finalizing lossless mux…",
  "正在解析自适应 HLS 轨道...": "Parsing adaptive HLS tracks…",
  "正在无损封装 HLS 为 MP4...": "Remuxing HLS to MP4 losslessly…",
  "正在合并音视频...": "Muxing video & audio…",
  "正在写入 ZIP 压缩包...": "Writing ZIP archive…",
  "正在交接浏览器落盘...": "Handing off to Chrome…",
  "落盘中...": "Saving to disk…",
  "已完成": "Completed",
  "已取消": "Cancelled",
  "保存中断": "Save interrupted",
  "保存失败": "Save failed",
  "启动失败": "Start failed",
  "解析失败": "Parse failed",
  "下载失败": "Download failed",
  "后台调度失败": "Queue dispatch failed",
  "未授权媒体域名": "Unlisted media host",
  "非有效媒体链接": "Invalid media link",
  "后台休眠中断，点击重试将重新解析": "Interrupted by browser sleep — retry to re-parse",
  "签名链接已过期，正在自动重新解析...": "Link expired — re-parsing automatically…",
};

/**
 * Dynamically translates background task `statusText` into English when
 * SidePanel locale is `en`, without requiring any edits to background/offscreen
 * transfer engines.
 */
export function localizeExtensionTaskStatusText(
  rawStatusText: string | undefined | null,
  locale?: string | null,
): string {
  const raw = typeof rawStatusText === "string" ? rawStatusText.trim() : "";
  if (!raw) return "";
  if (normalizeEffectiveExtensionLocale(locale) !== "en") return raw;
  if (STATUS_TEXT_TO_EN[raw]) return STATUS_TEXT_TO_EN[raw];
  if (!CJK_RE.test(raw)) return raw;

  let m: RegExpMatchArray | null;
  if ((m = raw.match(/^正在下载分片\s*(\d+)\/(\d+)/))) {
    return `Downloading segment ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^已合并分片\s*(\d+)\/(\d+)/))) {
    return `Merged segment ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^正在(?:流式写入|收集)打包文件\s*(\d+)\/(\d+)/))) {
    return `Packing file ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^备用线路\s*(\d+)\/(\d+)\s*下载中/))) {
    return `Downloading via mirror ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/^切换线路\s*(\d+)\/(\d+)/))) {
    return `Switching to mirror ${m[1]}/${m[2]}…`;
  }
  if ((m = raw.match(/YouTube 分块并发下载中（(\d+)%）/))) {
    return `Downloading YouTube chunks (${m[1]}%)…`;
  }
  if ((m = raw.match(/正在高速下载并合并音视频（(\d+)%）/))) {
    return `Downloading & muxing (${m[1]}%)…`;
  }
  if ((m = raw.match(/正在并发拉流视频与音频轨（(\d+)%）/))) {
    return `Streaming video & audio (${m[1]}%)…`;
  }
  if ((m = raw.match(/等待\s*(\d+)\s*秒后重试/))) {
    return `Retrying in ${m[1]}s…`;
  }
  if ((m = raw.match(/无损合流中（(\d+)%）/))) {
    return `Muxing losslessly (${m[1]}%)…`;
  }
  if (/无损合流/.test(raw)) return "Muxing losslessly…";
  if (/交接浏览器落盘|落盘中/.test(raw)) return "Saving to disk…";
  if (/重新解析/.test(raw)) return "Re-parsing…";
  if (/排队/.test(raw)) return "Queued…";
  if (/正在下载|流式下载|拉流/.test(raw)) return "Downloading…";
  return raw;
}

const PARSE_STAGE_TO_EN: Readonly<Record<string, string>> = {
  "正在准备解析上下文 (1/3)…": "Preparing parse context (1/3)…",
  "正在获取视频流清单 (2/3)…": "Fetching stream manifest (2/3)…",
  "正在解密高画质签名 (3/3)…": "Decoding high-quality streams (3/3)…",
  "正在通过扩展协同解析 TikTok 页面...": "Co-parsing TikTok page via extension…",
  "正在获取 TikTok 作品数据 (1/2)…": "Fetching TikTok media metadata (1/2)…",
  "正在校验并生成下载方案 (2/2)…": "Validating and building download plan (2/2)…",
  "正在无痕解析媒体直链...": "Parsing media links privately…",
};

export function localizeExtensionParseStageText(
  rawStage: string | undefined | null,
  locale?: string | null,
): string {
  const raw = typeof rawStage === "string" ? rawStage.trim() : "";
  if (!raw) return "";
  if (normalizeEffectiveExtensionLocale(locale) !== "en") return raw;
  if (PARSE_STAGE_TO_EN[raw]) return PARSE_STAGE_TO_EN[raw];
  if (!CJK_RE.test(raw)) return raw;
  if (/准备解析上下文/.test(raw)) return "Preparing parse context (1/3)…";
  if (/获取视频流清单/.test(raw)) return "Fetching stream manifest (2/3)…";
  if (/解密高画质签名/.test(raw)) return "Decoding high-quality streams (3/3)…";
  if (/TikTok/.test(raw)) return "Co-parsing TikTok page via extension…";
  return raw;
}

const KNOWN_EXTENSION_ERROR_TO_EN: Readonly<Record<string, string>> = {
  // Storage / hostWhitelist validation
  "后端地址不能为空": "Backend URL cannot be empty.",
  "后端地址包含非法字符或端口格式无效": "Backend URL contains invalid characters or port.",
  "后端地址格式无效": "Invalid backend URL format.",
  "后端地址无效": "Invalid backend URL.",
  "后端地址不允许包含账号密码信息": "Backend URL must not include username or password.",
  "后端地址不允许包含查询参数或锚点": "Backend URL must not include query parameters or hash.",
  "后端地址仅填写域名与端口，请勿包含子路径": "Enter only origin and port without a sub-path.",
  "后端地址端口超出合法范围（1–65535）": "Backend URL port must be between 1 and 65535.",
  "非本机回环地址必须使用 https:// 协议": "Non-loopback backend URLs must use https://.",
  "仅支持 https:// 域名或本机 http://127.0.0.1 / http://localhost":
    "Only https:// public domains or local http://127.0.0.1 / http://localhost are supported.",
  "后端地址不支持内网 IP 或非公开域名，回环调试请使用 http://127.0.0.1 或 http://localhost":
    "Private IPs and non-public hosts are not allowed; use http://127.0.0.1 or http://localhost for local debugging.",
  "后端地址必须是合法的公开域名": "Backend URL must be a valid public domain.",
  // RPC & coordinator
  "扩展后台通信接口不可用（请在 Chrome 扩展环境中运行）":
    "Extension background bridge is unavailable (run inside Chrome extension).",
  "后台服务通信中断，请重试": "Lost connection to background worker — please retry.",
  "后台未返回有效响应，请重试": "Background worker returned an empty response — please retry.",
  "与扩展后台通信失败": "Failed to communicate with extension background.",
  "后台处理失败": "Background processing failed.",
  "后台交接失败": "Background handoff failed.",
  "下载任务调度异常": "Failed to schedule download task.",
  "任务已取消": "Task cancelled.",
  "已取消": "Cancelled.",
  "chrome.downloads API 不可用": "chrome.downloads API is unavailable.",
  "调用浏览器下载失败": "Failed to invoke browser download.",
  "调用浏览器原生下载失败": "Failed to invoke Chrome native download.",
  "启动后台下载失败": "Failed to start background download.",
  "解析链接失败": "Failed to parse link.",
  "解析失败，请稍后重试": "Parse failed — please retry shortly.",
  "已取消解析": "Parse cancelled.",
  "未找到可重试的任务记录": "Retryable task record not found.",
  "重试链接无效": "Retry link is invalid.",
  "条目解析地址无效": "Episode resolve URL is invalid.",
  "条目源链接不在受支持的 18 个平台白名单内":
    "Item source link is outside the 18 supported core platforms.",
  "请输入有效的公开媒体链接（已本地拦截内网、IP 与浏览器内部地址）":
    "Please enter a valid public media link (private/IP/browser-internal URLs blocked locally).",
  "请求后端超时，请稍后重试": "Backend request timed out — please retry shortly.",
  "未配置凭据": "Credentials are not configured.",
  "获取监控统计超时，请稍后重试": "Monitoring stats request timed out — please retry shortly.",
  "监控接口返回数据格式无效": "Monitoring API returned invalid data.",
  "无法获取监控统计": "Unable to load monitoring stats.",
  "Offscreen 执行器未响应": "Offscreen worker did not respond.",
  "Offscreen 请求失败": "Offscreen worker request failed.",
  "YouTube 视频受年龄限制，零 Cookie 匿名模式无法解析":
    "This YouTube video is age-restricted and unavailable in zero-cookie mode.",
  "YouTube 视频仅限频道会员观看，零 Cookie 模式不支持":
    "This YouTube video is members-only and unsupported in zero-cookie mode.",
  "YouTube 视频为私密内容，无法访问":
    "This YouTube video is private and cannot be accessed.",
  "YouTube 当前节点要求人机验证，请稍后重试或更换节点":
    "YouTube requested verification on this network — please retry later or switch networks.",
  "YouTube 当前视频状态不可播放":
    "This YouTube video is currently unavailable for playback.",
  "未提取到有效的公开媒体链接": "No valid public media link found.",
  "该链接格式无效或属于受保护的本地/内网地址（零外发请求）":
    "Link is invalid or points to a protected local/private address (0 requests sent).",
  "后台休眠中断，点击重试将重新解析":
    "Interrupted while browser slept — click Retry to re-parse.",
  "外部桥接处理失败": "External bridge request failed.",
  "无法连接后端服务": "Unable to reach backend server.",
  // Known Go backend structured errors (shared SSOT)
  ...SHARED_BACKEND_API_ERROR_TO_EN,
  "下载失败": "Download failed.",
  "已拦截直连": "Direct fetch blocked.",
  // ZIP eligibility & build errors
  "该长尾流媒体域名不在扩展权限白名单内，支持复制直链或打开原帖":
    "This stream host is outside the extension allowlist — copy link or open original post.",
  "该媒体直链不符合扩展安全下载规则，请打开原帖查看":
    "Media link does not meet extension safety rules — open original post instead.",
  "该平台视频不支持内存打包 ZIP，请使用「存子文件夹」直接落盘":
    'Videos from this platform cannot be packed into ZIP in memory — use "Subfolder" mode instead.',
  "HLS 流媒体分片条目请使用「存子文件夹」流式落盘":
    'HLS segmented streams require "Subfolder" streaming mode instead of ZIP.',
  "该长尾站点媒体域名不在扩展打包白名单内，请使用「存子文件夹」直接通过浏览器原生保存":
    'This media host is outside the ZIP packing allowlist — use "Subfolder" mode for native browser downloads.',
  "已选文件体积超过 500 MB 打包上限，请使用「存子文件夹」（无体积限制）":
    'Selected items exceed the 500 MB ZIP limit — use "Subfolder" mode (no size limit).',
  "YouTube 4K/高画质分离流需使用「存子文件夹」逐集无损合流（零内存上限）":
    'YouTube 4K/HD split streams require "Subfolder" mode for lossless background muxing (no memory limit).',
  "DASH 音视频分离流需使用「存子文件夹」逐集无损合流（零内存上限）":
    'DASH split audio/video streams require "Subfolder" mode for lossless muxing (no memory limit).',
  "多P延迟解析条目请使用「存子文件夹」后台流式下载（支持断点与自动刷新）":
    'Deferred multi-part episodes require "Subfolder" background streaming (supports auto-refresh and per-part recovery).',
  "没有可打包的已就绪条目": "No ready items available to pack.",
  "分集解析完成但当前无可下载的媒体线路":
    "Episode resolved, but no downloadable media route is available.",
  "当前压缩包不支持自动整包刷新，请重新解析或改用「存子文件夹」下载":
    'This ZIP archive cannot be auto-refreshed as a whole — re-parse or switch to "Subfolder" mode.',
  "整包刷新失败：重新解析的平台与原作品不一致":
    "Archive refresh failed: re-parsed platform does not match the original work.",
  "整包刷新失败：重新解析的作品身份已变化，已中止打包":
    "Archive refresh aborted: re-parsed work identity changed.",
  "整包刷新失败：重新解析的响应缺少作品身份，已中止打包":
    "Archive refresh aborted: re-parsed response is missing work identity.",
  "整包刷新失败：原选中的部分条目已不可用或变为延迟解析，请重新解析或改用「存子文件夹」":
    'Archive refresh failed: some selected items are no longer directly available — re-parse or use "Subfolder" mode.',
  "整包刷新失败：原选中的附件条目已消失或格式变化，已中止打包":
    "Archive refresh aborted: a selected attachment is missing or changed format.",
  "整包刷新失败：原选中的画质/条目版本已变化，已中止打包":
    "Archive refresh aborted: a selected variant is no longer available.",
  "整包刷新失败：实况媒体资源身份不匹配，已中止打包":
    "Archive refresh aborted: Live Photo resource identity mismatch.",
  "整包刷新失败：实况条目传输方式已变化，请改用「存子文件夹」":
    'Archive refresh failed: Live Photo delivery changed — use "Subfolder" mode.',
  "整包刷新失败：分段条目重建失败，请改用「存子文件夹」":
    'Archive refresh failed: unable to rebuild segmented entry — use "Subfolder" mode.',
  "整包刷新失败：条目交付方式已变化，请重新解析或改用「存子文件夹」":
    'Archive refresh failed: item delivery kind changed — re-parse or use "Subfolder" mode.',
  "整包刷新失败：刷新后的媒体域名不在扩展打包白名单内，请改用「存子文件夹」":
    'Archive refresh failed: refreshed media host is outside the ZIP allowlist — use "Subfolder" mode.',
  "整包刷新失败：刷新后的分段域名不在扩展打包白名单内，请改用「存子文件夹」":
    'Archive refresh failed: refreshed segment host is outside the ZIP allowlist — use "Subfolder" mode.',
  "重新解析后未找到可用音频轨，无法无损合流":
    "No matching audio track found after refresh; lossless muxing aborted.",
  // SidePanel local validation errors
  "未识别到支持的 18 个核心平台链接（本地隐私保护：未向后端发送任何请求）":
    "No supported core platform link detected (local privacy guard: 0 requests sent).",
  "未识别到有效的公开媒体链接（已本地拦截内网、IP 与浏览器内部地址）":
    "No valid public media link detected (private/IP/browser-internal URLs blocked locally).",
};

const KNOWN_EXTENSION_ERROR_EN_TO_ZH: Readonly<Record<string, string>> =
  Object.fromEntries(
    Object.entries(KNOWN_EXTENSION_ERROR_TO_EN).flatMap(([zh, en]) => {
      const normalized = en.trim();
      const withoutPeriod = normalized.replace(/\.$/, "");
      return withoutPeriod && withoutPeriod !== normalized
        ? [
            [normalized, zh],
            [withoutPeriod, zh],
          ]
        : [[normalized, zh]];
    }),
  );

const ERROR_CODE_FALLBACK_EN: Readonly<Record<string, string>> =
  SHARED_EXT_ERROR_CODE_TO_EN;

function translateErrorLabelPrefix(rawLabel: string): string {
  const s = rawLabel.trim();
  if (!s || s === "媒体源") return "Media source";
  if (s === "视频轨") return "Video track";
  if (s === "音频轨") return "Audio track";
  return s;
}

/**
 * Dynamically localizes known extension/backend/transfer errors between
 * `zh-CN` and `en` while strictly preserving HTTP status codes, byte counts,
 * and unknown upstream diagnostics verbatim.
 */
export function localizeExtensionError(
  rawError: string | undefined | null,
  locale?: string | null,
  errorCode?: string | null,
): string {
  const raw = typeof rawError === "string" ? rawError.trim() : "";
  if (normalizeEffectiveExtensionLocale(locale) !== "en") {
    if (!raw) return "";
    return KNOWN_EXTENSION_ERROR_EN_TO_ZH[raw] ?? raw;
  }
  const code = String(errorCode || "").trim().toUpperCase();
  if (!raw) return (code && ERROR_CODE_FALLBACK_EN[code]) || "";
  if (KNOWN_EXTENSION_ERROR_TO_EN[raw]) return KNOWN_EXTENSION_ERROR_TO_EN[raw];
  if (!CJK_RE.test(raw)) return raw;

  let m: RegExpMatchArray | null;
  if ((m = raw.match(/^请求失败（HTTP\s*(\d+)）$/))) {
    return `Request failed (HTTP ${m[1]}).`;
  }
  if ((m = raw.match(/^接口返回无效\s*JSON（HTTP\s*(\d+)）$/))) {
    return `API returned invalid JSON (HTTP ${m[1]}).`;
  }
  if ((m = raw.match(/^浏览器保存中断（([^）]+)）$/))) {
    return `Browser save interrupted (${m[1]}).`;
  }
  if ((m = raw.match(/^域名\s+(\S+)\s+不在扩展安全白名单内$/))) {
    return `Host ${m[1]} is outside the extension security allowlist.`;
  }
  if ((m = raw.match(/^(.+?)签名链接已过期（HTTP\s*(\d+)）$/))) {
    return `${translateErrorLabelPrefix(m[1])} signed link expired (HTTP ${m[2]}).`;
  }
  if ((m = raw.match(/^(.+?)续传返回\s*HTTP\s*(\d+)$/))) {
    return `${translateErrorLabelPrefix(m[1])} resume returned HTTP ${m[2]}.`;
  }
  if ((m = raw.match(/^(.+?)分块返回\s*HTTP\s*(\d+)$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk returned HTTP ${m[2]}.`;
  }
  if ((m = raw.match(/^(.+?)返回\s*HTTP\s*(\d+)$/))) {
    return `${translateErrorLabelPrefix(m[1])} returned HTTP ${m[2]}.`;
  }
  if ((m = raw.match(/^(.+?)分块返回了非媒体错误页$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk returned an HTML/error page instead of media.`;
  }
  if ((m = raw.match(/^(.+?)返回了非媒体错误页$/))) {
    return `${translateErrorLabelPrefix(m[1])} returned an HTML/error page instead of media.`;
  }
  if ((m = raw.match(/^(.+?)分块下载总字节数不完整（(\d+)\s*\/\s*(\d+)）$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunked transfer incomplete (${m[2]} / ${m[3]} bytes).`;
  }
  if ((m = raw.match(/^(.+?)下载字节数不完整（(\d+)\s*\/\s*(\d+)）$/))) {
    return `${translateErrorLabelPrefix(m[1])} download incomplete (${m[2]} / ${m[3]} bytes).`;
  }
  if ((m = raw.match(/^(.+?)所有下载线路均失败$/))) {
    return `${translateErrorLabelPrefix(m[1])}: all download routes failed.`;
  }
  if ((m = raw.match(/^(.+?)分块缺少有效的 Content-Range 响应头$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk missing valid Content-Range header.`;
  }
  if ((m = raw.match(/^(.+?)分块返回了非 identity 压缩编码$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk returned non-identity encoding.`;
  }
  if ((m = raw.match(/^(.+?)分块返回了不匹配的字节区间$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk returned mismatched byte range.`;
  }
  if ((m = raw.match(/^(.+?)分块总长度不一致（(\d+)\s*!=\s*(\d+)）$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk total length mismatch (${m[2]} != ${m[3]}).`;
  }
  if ((m = raw.match(/^(.+?)分块(?:未完整写入|写入字节数不完整)$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk write incomplete.`;
  }
  if ((m = raw.match(/^(.+?)分块响应次数超出上限$/))) {
    return `${translateErrorLabelPrefix(m[1])} chunk retry limit exceeded.`;
  }
  if ((m = raw.match(/^(.+?)分块下载缺少可用线路$/))) {
    return `${translateErrorLabelPrefix(m[1])} has no available routes for chunked download.`;
  }
  if ((m = raw.match(/^YouTube 返回不可播放状态（([^）]+)）$/))) {
    return `YouTube reported this video as unplayable (${m[1]}).`;
  }
  if ((m = raw.match(/^所选第\s*(\d+)\s*个视频不存在或不可用$/))) {
    return `Selected video #${m[1]} does not exist or is unavailable.`;
  }
  if ((m = raw.match(/^所选第\s*(\d+)\s*张图片不存在或不可用$/))) {
    return `Selected image #${m[1]} does not exist or is unavailable.`;
  }
  if (/上游服务暂时响应异常，已触发快速保护/.test(raw)) {
    return "Upstream service is temporarily degraded (fast-fail protection active) — please retry shortly.";
  }
  if (/已超过\s*500\s*MB\s*ZIP\s*打包上限|超过\s*500\s*MB/.test(raw)) {
    return "Selected items exceed the 500 MB ZIP limit — switch to Subfolder mode to stream-save without limits.";
  }
  if (/包含非白名单域名|不在扩展白名单内.*无法打包\s*ZIP/.test(raw)) {
    return "ZIP packing requires allowlisted hosts — switch to Subfolder mode for native browser downloads.";
  }
  if (/音视频分离流.*无法直接打包\s*ZIP|DASH.*无法.*ZIP/.test(raw)) {
    return "Split audio/video streams require lossless muxing and cannot be packed into ZIP — use Subfolder mode.";
  }
  if (code && ERROR_CODE_FALLBACK_EN[code]) {
    return ERROR_CODE_FALLBACK_EN[code];
  }
  // Strictly preserve unknown upstream diagnostic text verbatim.
  return raw;
}

export function localizeExtensionFilenameWarning(
  rawWarning: string | undefined | null,
  locale?: string | null,
): string {
  const raw = typeof rawWarning === "string" ? rawWarning.trim() : "";
  if (!raw) return "";
  if (normalizeEffectiveExtensionLocale(locale) !== "en") return raw;
  if (!CJK_RE.test(raw)) return raw;
  if (
    raw.includes("其他下载类扩展改写了保存文件名") &&
    (raw.includes("下载时询问保存位置") || raw.includes("停用冲突"))
  ) {
    return SHARED_FILENAME_WARNING_EN;
  }
  return raw;
}
