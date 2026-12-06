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
  // Instagram
  "需要登录，暂不支持":
    "Login is required to view this post; DokiTool stays zero-cookie and cannot access login-only content.",
  "请输入有效的 Instagram 帖子或 Reels 链接":
    "Please enter a valid Instagram post or Reels link.",
  "当前平台解析服务暂不可用":
    "Parsing service for this platform is temporarily unavailable.",
  "当前平台解析服务暂不可用，请稍后重试":
    "Parsing service for this platform is temporarily unavailable — please retry shortly.",
  "该内容未包含可解析的媒体":
    "This post does not contain downloadable media.",
  // X (Twitter)
  "该内容受年龄或敏感内容限制，无法解析":
    "This post is age-restricted or marked sensitive and cannot be parsed in zero-cookie mode.",
  "未找到可用的媒体或该推文已不可访问":
    "No downloadable media found, or this post is unavailable.",
  "未找到可用的视频或该推文已不可访问":
    "No downloadable video found, or this post is unavailable.",
  "请输入有效的 X (Twitter) 推文链接":
    "Please enter a valid X (Twitter) post link.",
  "该 t.co 短链未指向有效的 X / Twitter 帖子":
    "This t.co short link does not point to a valid X / Twitter post.",
  "短链不存在或已失效": "This short link does not exist or has expired.",
  "该短链受访问限制，无法解析":
    "This short link is access-restricted and cannot be resolved.",
  "该内容受访问限制，无法无凭据解析":
    "This content is access-restricted and cannot be parsed without credentials.",
  "上游访问频率受限，请稍后重试":
    "Upstream rate limit reached — please retry shortly.",
  "上游短链展开超时，请稍后重试":
    "Short link expansion timed out — please retry shortly.",
  "上游解析超时，请稍后重试":
    "Upstream parse timed out — please retry shortly.",
  "上游连接超时，请稍后重试":
    "Upstream connection timed out — please retry shortly.",
  // Facebook / ytgeneric / ytengine
  "fb.watch 短链需要登录才能展开，请在浏览器中打开后复制 facebook.com 的完整视频链接":
    "fb.watch short links require login to expand. Open it in your browser and copy the full facebook.com video URL.",
  "该内容需要登录或受访问限制，无法无凭据解析":
    "This content requires login or is access-restricted and cannot be parsed in zero-cookie mode.",
  "该内容受 DRM 数字版权保护，无法解析下载":
    "This content is DRM-protected and cannot be downloaded.",
  "暂不支持该视频的非 fMP4（TS-HLS）流媒体格式":
    "Non-fMP4 (TS-HLS) streams for this video are not currently supported.",
  "该内容未包含可解析的视频或音频媒体":
    "No downloadable video or audio media was found in this content.",
  "该内容未包含可解析的视频媒体":
    "No downloadable video media was found in this content.",
  "该内容存在地区访问限制，当前服务节点无法解析":
    "This content is geo-restricted and cannot be accessed from the current server region.",
  "暂不支持直播中、已下播或尚未开播的内容解析":
    "Live, upcoming, or ended livestreams are not supported.",
  "上游触发人机验证或风控拦截，暂无法无凭据解析":
    "Upstream triggered bot verification or risk control and blocked this anonymous request.",
  "该内容受访问限制（如私密账号或年龄限制），无法无凭据解析":
    "This content is restricted (e.g. private account or age-gated) and cannot be parsed in zero-cookie mode.",
  "未找到可用的媒体，或该内容已不可访问":
    "No downloadable media found, or this content is unavailable.",
  "未找到可用的作品内容": "No available post content found.",
  "解析请求已取消或超时": "Parse request was cancelled or timed out.",
  "解析超时，请稍后重试": "Parse request timed out — please retry shortly.",
  "目标地址解析到受限网络，已拒绝访问":
    "Target address resolved to a restricted network and was blocked.",
  "目标地址或重定向跳点超出安全出站边界，已拒绝访问":
    "Target address or redirect exceeded outbound safety boundaries and was blocked.",
  "目标地址不在受控出站白名单内":
    "Target host is outside the controlled outbound allowlist.",
  // TikTok (server + extension)
  "请输入有效的 TikTok 视频或图文链接":
    "Please enter a valid TikTok video or photo post link.",
  "TikTok 当前触发登录或区域访问验证，请稍后重试":
    "TikTok requested login or regional verification — please retry later.",
  "TikTok 当前触发访问验证，请稍后重试":
    "TikTok requested verification — please retry later.",
  "该 TikTok 作品已删除、设为私密或当前区域不可见":
    "This TikTok post was deleted, is private, or is unavailable in your region.",
  "该 TikTok 作品不可见或已被删除":
    "This TikTok post is unavailable or has been deleted.",
  "该 TikTok 分享短链已失效或作品不可见":
    "This TikTok short link has expired or the post is unavailable.",
  "TikTok 直连解析频率受限，请稍后重试":
    "TikTok rate limit reached — please retry shortly.",
  "TikTok 上游连接超时，请稍后重试":
    "TikTok upstream connection timed out — please retry shortly.",
  "TikTok 短链跳转超时，请稍后重试":
    "TikTok short-link expansion timed out — please retry shortly.",
  "TikTok 短链解析失败，请稍后重试":
    "Failed to resolve TikTok short link — please retry shortly.",
  "TikTok 短链请求过于频繁，请稍后重试":
    "TikTok short-link rate limit reached — please retry shortly.",
  "TikTok 短链上游服务暂时不可用，请稍后重试":
    "TikTok short-link upstream is temporarily unavailable — please retry shortly.",
  "TikTok 页面请求失败，请稍后重试":
    "Failed to fetch TikTok page — please retry shortly.",
  "TikTok 上游服务暂时不可用，请稍后重试":
    "TikTok upstream service is temporarily unavailable — please retry shortly.",
  "TikTok 暂未返回作品数据，请稍后重试":
    "TikTok did not return post data — please retry shortly.",
  "TikTok 页面数据格式异常，请稍后重试":
    "TikTok returned an unexpected page structure — please retry shortly.",
  "TikTok 水合数据解析失败，请稍后重试":
    "Failed to parse TikTok page data — please retry shortly.",
  "TikTok 视频直链解析失败，请稍后重试":
    "Failed to resolve TikTok video stream URL — please retry shortly.",
  "该 TikTok 作品未提供可解析的视频流":
    "No downloadable video stream was found in this TikTok post.",
  "该 TikTok 作品未找到可下载的媒体资源":
    "No downloadable media was found in this TikTok post.",
  "该 TikTok 图文未提供可用的公开图片资源":
    "No downloadable public images were found in this TikTok photo post.",
  "TikTok 解析超时，请稍后重试":
    "TikTok parse timed out — please retry shortly.",
  "TikTok 解析器尚未配置":
    "TikTok parser is not configured on this server.",
  // YouTube (extension cooperative parse)
  "该 YouTube 视频受年龄限制，需登录账号验证；DokiTool 坚持零 Cookie 边界，暂不支持解析受限视频":
    "This YouTube video is age-restricted and requires sign-in. DokiTool stays zero-cookie and cannot parse restricted videos.",
  "该 YouTube 视频仅限频道会员观看；DokiTool 坚持零 Cookie 边界，暂不支持解析会员专属视频":
    "This YouTube video is members-only. DokiTool stays zero-cookie and cannot parse member-exclusive videos.",
  "该 YouTube 视频为私密视频，无法公开访问":
    "This YouTube video is private and cannot be accessed publicly.",
  "当前网络出口被 YouTube 要求验证，请更换节点后重试":
    "YouTube requested verification on your current network exit — switch nodes and retry.",
};

export const SHARED_FILENAME_WARNING_EN =
  'Another download extension rewrote the saved filename. Enable "Ask where to save each file" in DokiTool settings or disable conflicting download extensions.';
