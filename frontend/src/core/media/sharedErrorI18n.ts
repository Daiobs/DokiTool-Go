/**
 * Cross-surface i18n Single Source of Truth (SSOT) shared between Web
 * (`utils/downloadI18n.ts`, `utils/parseErrorI18n.ts`) and Chrome MV3 Extension
 * (`extension/i18n.ts`).
 *
 * Intentionally NOT re-exported from `core/media/index.ts` so these error
 * dictionaries never leak into the initial landing bundle or `ResultSection`
 * parse-phase chunk closure.
 */

export const SHARED_EXT_ERROR_CODE_TO_EN: Readonly<Record<string, string>> = {
  MEDIA_URL_EXPIRED:
    "Signed media link expired — retry to refresh or parse again.",
  UNWHITELISTED_CDN:
    "Media host is outside the extension security allowlist.",
  OPFS_QUOTA_EXCEEDED: "Insufficient browser storage space for this download.",
  DRM_NOT_SUPPORTED:
    "This HLS stream is DRM-protected and cannot be downloaded.",
  HLS_LIVE_NOT_SUPPORTED:
    "Live HLS streams are not supported — only complete VOD streams can be saved.",
  HLS_DURATION_LIMIT:
    "HLS stream exceeds the maximum supported VOD duration limit (4 hours).",
  HLS_INSECURE_KEY_URI:
    "Blocked insecure non-HTTPS AES-128 HLS decryption key URL.",
  HLS_KEY_INVALID: "HLS AES-128 decryption key response is invalid.",
  HLS_LOSSLESS_COPY_UNSUPPORTED:
    "This HLS stream codec cannot be losslessly remuxed into MP4.",
  HLS_NO_COPYABLE_TRACKS:
    "No copyable audio/video tracks were found in this HLS stream.",
  HLS_REQUEST_LIMIT:
    "HLS stream exceeded the per-task HTTP request safety budget.",
  HLS_SIZE_LIMIT: "HLS stream exceeded the per-task download size safety budget.",
  HLS_RANGE_MISMATCH: "HLS CDN returned an unexpected byte range response.",
  HLS_TRUNCATED_RESPONSE:
    "HLS media segment response was truncated before completion.",
  HLS_TIMEOUT:
    "HLS stream stalled and timed out while waiting for media data.",
  HLS_INVALID_MANIFEST: "HLS playlist manifest is invalid or unreadable.",
  HLS_ENGINE_UNAVAILABLE: "Adaptive HLS remux engine failed to initialize.",
};

export const SHARED_BACKEND_API_ERROR_TO_EN: Readonly<Record<string, string>> = {
  "暂不支持该平台链接解析": "This platform is not currently supported.",
  "请输入对应平台的有效分享链接":
    "Please enter a valid share link for a supported platform.",
  "请输入有效的公网分享链接": "Please enter a valid public share link.",
  "链接与所选平台不匹配，请切换对应平台或选择自动识别":
    'Link does not match the selected platform. Switch platforms or choose "All".',
  "当前凭据无权访问该平台":
    "Your current credentials do not have access to this platform.",
  "认证凭据无效": "Authentication credentials are invalid.",
  "缺少有效的媒体条目标识": "Missing a valid media item ID.",
  "解析服务未配置完成": "This parsing service is not enabled on this server.",
  "请求的媒体条目暂时不可用":
    "The requested media item is currently unavailable.",
  "作品未提供可用媒体": "No downloadable media was found in this post.",
  "未找到可下载的媒体内容": "No downloadable media was found in this post.",
  "作品不存在或已删除": "This post was deleted or is unavailable.",
  "作品已删除或不可见": "This post was deleted or is unavailable.",
  "内容不存在或已删除": "This content was deleted or is unavailable.",
  "解析请求过于频繁，请稍后重试":
    "Too many parse requests — please retry shortly.",
  "请求过于频繁，请稍后重试": "Too many requests — please retry shortly.",
  "解析器返回格式异常": "Upstream parser returned an unexpected format.",
};

export const SHARED_FILENAME_WARNING_EN =
  'Another download extension rewrote the saved filename. Enable "Ask where to save each file" in DokiTool settings or disable conflicting download extensions.';
