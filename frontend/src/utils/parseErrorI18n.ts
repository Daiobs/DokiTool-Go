/**
 * Lightweight parse-stage & API error localization module.
 * Kept strictly separate from `downloadI18n.ts` so the initial landing bundle
 * never pulls in download lifecycle copy, and lazy-loaded on first parse/error.
 */

import { SHARED_BACKEND_API_ERROR_TO_EN } from "../core/media/sharedErrorI18n";

const CJK_RE = /[\u4e00-\u9fff]/;

export type ParseErrorLocale = "zh-CN" | "en";

export function normalizeParseLocale(locale?: string | null): ParseErrorLocale {
  return locale === "en" ? "en" : "zh-CN";
}

export type ParseErrorMessageKey =
  | "err_parse_invalid_url"
  | "err_parse_timeout"
  | "err_parse_invalid_json"
  | "err_parse_http_failed"
  | "err_parse_failed"
  | "err_resolve_url_invalid"
  | "err_refresh_url_invalid"
  | "err_resolve_missing_entry"
  | "err_resolve_missing_attachment"
  | "err_resolve_missing_item";

export interface ParseLocalizedMessage {
  key: ParseErrorMessageKey;
  params?: Record<string, string | number>;
}

const PARSE_MESSAGES: Record<ParseErrorMessageKey, { zh: string; en: string }> = {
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
};

export function createParseErrorMessage(
  key: ParseErrorMessageKey,
  params?: Record<string, string | number>,
): ParseLocalizedMessage {
  return params ? { key, params } : { key };
}

export function formatParseErrorText(
  key: ParseErrorMessageKey,
  locale?: string | null,
  params?: Record<string, string | number>,
): string {
  const entry = PARSE_MESSAGES[key];
  const template = normalizeParseLocale(locale) === "en" ? entry.en : entry.zh;
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : match,
  );
}

export function formatParseErrorMessage(
  message: ParseLocalizedMessage,
  locale?: string | null,
): string {
  return formatParseErrorText(message.key, locale, message.params);
}

const KNOWN_API_ERROR_TO_EN: Readonly<Record<string, string>> = {
  ...SHARED_BACKEND_API_ERROR_TO_EN,
  "接口已更新，请等待当前下载结束后刷新页面":
    "The API has been updated — please refresh the page once active downloads finish.",
  "接口版本已更新，请等待当前下载结束后刷新页面":
    "The API version has been updated — please refresh the page once active downloads finish.",
  "接口不存在": "API endpoint not found.",
  "仅支持 GET 请求": "Only GET requests are supported.",
  "仅支持 POST 请求": "Only POST requests are supported.",
  "不支持的查询参数": "Unsupported query parameter.",
  "请求体不能为空": "Request body cannot be empty.",
  "请求体超出 512 KiB 限制": "Request body exceeds the 512 KiB limit.",
  "读取请求体失败": "Failed to read request body.",
  "请求体大小超出限制或为空": "Request body is empty or exceeds the size limit.",
  "请求体格式无效或包含未允许的字段": "Request body is invalid or contains disallowed fields.",
  "YouTube 助手服务尚未配置": "YouTube helper service is not configured on this server.",
  "player_id 不在缓存中或已过期，请重新获取上下文":
    "YouTube helper session expired — please retry parsing.",
  "媒体流条目数量超出限制": "Media stream count exceeds the allowed limit.",
  "YouTube 媒体签名挑战解密失败": "Failed to decode YouTube media signature challenge.",
  // Jimeng / Dreamina backend error messages (pure-Web EN localization)
  "请输入有效的即梦（Jimeng / Dreamina）作品链接或 /s/ 短链":
    "Please enter a valid Jimeng / Dreamina work link or /s/ short link.",
  "即梦作品 ID 无效": "Invalid Jimeng work ID.",
  "即梦作品参数无效": "Invalid Jimeng work parameters.",
  "该即梦作品未提供可下载的视频或图片":
    "No downloadable video or image was found in this Jimeng work.",
  "该即梦作品不存在或已下架": "This Jimeng work does not exist or has been removed.",
  "该即梦作品不存在、已删除或不可公开访问":
    "This Jimeng work does not exist, was deleted, or is not publicly accessible.",
  "该即梦作品为私密内容，无法公开解析":
    "This Jimeng work is private and cannot be parsed publicly.",
  "该即梦作品需要登录权限或受限访问":
    "This Jimeng work requires sign-in or has restricted access.",
  "该即梦短链已失效或作品不存在":
    "This Jimeng short link has expired or the work does not exist.",
  "该即梦短链已失效或未指向公开作品":
    "This Jimeng short link has expired or does not point to a public work.",
  "无法从即梦短链识别有效作品 ID，可能已失效":
    "Could not identify a valid work ID from this Jimeng short link; it may have expired.",
  "即梦短链解析超时，请稍后重试":
    "Jimeng short link resolution timed out — please retry shortly.",
  "即梦短链暂时无法解析，请稍后重试":
    "Jimeng short link could not be resolved right now — please retry shortly.",
  "即梦短链服务暂时不可用，请稍后重试":
    "Jimeng short link service is temporarily unavailable — please retry shortly.",
  "即梦短链返回异常状态，请稍后重试":
    "Jimeng short link returned an unexpected status — please retry shortly.",
  "即梦短链返回空响应（可能触发风控限制），请稍后重试":
    "Jimeng short link returned an empty response (possible risk-control restriction) — please retry later.",
  "即梦短链跳转目标无效或缺失":
    "Jimeng short link redirect target is missing or invalid.",
  "即梦短链跳转目标异常": "Jimeng short link returned an invalid redirect target.",
  "即梦短链跳转次数超过限制": "Jimeng short link exceeded the redirect limit.",
  "即梦触发访问验证，请稍后重试":
    "Jimeng triggered an access verification challenge — please retry later.",
  "即梦请求过于频繁，请稍后重试":
    "Jimeng rate limit reached — please retry shortly.",
  "即梦暂时拒绝访问，请稍后重试":
    "Jimeng temporarily blocked access — please retry later.",
  "即梦上游请求超时，请稍后重试":
    "Jimeng upstream request timed out — please retry shortly.",
  "即梦上游暂时不可用，请稍后重试":
    "Jimeng upstream is temporarily unavailable — please retry shortly.",
  "即梦上游服务暂时不可用，请稍后重试":
    "Jimeng upstream service is temporarily unavailable — please retry shortly.",
  "即梦上游返回空响应（可能触发风控限制），请稍后重试":
    "Jimeng upstream returned an empty response (possible risk-control restriction) — please retry later.",
  "即梦作品元数据解析失败，请稍后重试":
    "Failed to parse Jimeng work metadata — please retry shortly.",
  "即梦社区作品元数据解析失败，请稍后重试":
    "Failed to parse Jimeng community work metadata — please retry shortly.",
  "即梦业务接口返回异常格式，请稍后重试":
    "Jimeng API returned an unexpected format — please retry shortly.",
  "即梦业务接口返回异常，请稍后重试":
    "Jimeng API returned an error — please retry shortly.",
  "该 Dreamina 分享页未提供可下载媒体":
    "No downloadable media was found on this Dreamina share page.",
  "该 Dreamina 作品未提供可用视频流":
    "No downloadable video stream was found in this Dreamina work.",
  "该 Dreamina 作品不存在或已下架":
    "This Dreamina work does not exist or has been removed.",
  "该 Dreamina 作品不存在或暂不支持此分享页形态":
    "This Dreamina work does not exist or this share page format is not yet supported.",
  "该 Dreamina 作品已失效或不可公开访问":
    "This Dreamina work has expired or is not publicly accessible.",
  "Dreamina 请求过于频繁，请稍后重试":
    "Dreamina rate limit reached — please retry shortly.",
  "Dreamina 暂时拒绝访问，请稍后重试":
    "Dreamina temporarily blocked access — please retry later.",
  "Dreamina 上游请求超时，请稍后重试":
    "Dreamina upstream request timed out — please retry shortly.",
  "Dreamina 上游暂时不可用，请稍后重试":
    "Dreamina upstream is temporarily unavailable — please retry shortly.",
  "Dreamina 上游服务暂时不可用，请稍后重试":
    "Dreamina upstream service is temporarily unavailable — please retry shortly.",
  "Dreamina 上游返回空响应（可能触发风控限制），请稍后重试":
    "Dreamina upstream returned an empty response (possible risk-control restriction) — please retry later.",
  "Dreamina 分享页未包含有效作品数据":
    "Dreamina share page did not include valid work data.",
  "Dreamina 分享页数据解析失败":
    "Failed to parse Dreamina share page data.",
  // Doubao backend error messages (pure-Web EN localization)
  "请输入有效的豆包（Doubao）公开分享链接（https://www.doubao.com/thread/...）":
    "Please enter a valid public Doubao share link (https://www.doubao.com/thread/...).",
  "该豆包分享中未包含可下载的 AI 生成图片或视频":
    "No downloadable AI-generated images or videos were found in this Doubao share.",
  "该豆包分享中的媒体地址已过期或暂不可用，请稍后重试":
    "Media links in this Doubao share have expired or are temporarily unavailable — please retry shortly.",
  "该豆包分享已失效": "This Doubao share link has expired.",
  "该豆包分享不存在或已失效":
    "This Doubao share link does not exist or has expired.",
  "该豆包分享不存在、已失效或暂不支持公开解析":
    "This Doubao share does not exist, has expired, or is not supported for public parsing.",
  "该豆包分享不存在、已撤回或暂不支持公开访问":
    "This Doubao share does not exist, was withdrawn, or is not publicly accessible.",
  "该豆包分享不存在或未返回公开内容":
    "This Doubao share does not exist or returned no public content.",
  "该豆包分享未包含公开对话内容或类型暂不支持":
    "This Doubao share has no public thread content or its format is not supported.",
  "该豆包分享当前不可公开访问或已失效":
    "This Doubao share is currently not publicly accessible or has expired.",
  "该豆包分享属于企业内部内容，无法公开解析":
    "This Doubao share belongs to an internal enterprise workspace and cannot be parsed publicly.",
  "豆包请求过于频繁，请稍后重试":
    "Doubao rate limit reached — please retry shortly.",
  "豆包暂时拒绝访问，请稍后重试":
    "Doubao temporarily blocked access — please retry later.",
  "豆包上游访问受限，请稍后重试":
    "Doubao upstream access is restricted — please retry later.",
  "豆包上游请求超时，请稍后重试":
    "Doubao upstream request timed out — please retry shortly.",
  "豆包上游暂时不可用，请稍后重试":
    "Doubao upstream is temporarily unavailable — please retry shortly.",
  "豆包上游返回异常状态，请稍后重试":
    "Doubao upstream returned an unexpected status — please retry shortly.",
  "豆包分享数据解析失败，请稍后重试":
    "Failed to parse Doubao share data — please retry shortly.",
  "豆包页面请求超时，请稍后重试":
    "Doubao page request timed out — please retry shortly.",
  "豆包页面暂时无法访问，请稍后重试":
    "Doubao page is temporarily unreachable — please retry shortly.",
  "豆包页面返回异常，请稍后重试":
    "Doubao page returned an unexpected response — please retry shortly.",
  "豆包业务接口返回异常，请稍后重试":
    "Doubao API returned an error — please retry shortly.",
};

const KNOWN_API_CODE_FALLBACK_EN: Readonly<Record<string, string>> = {
  UNSUPPORTED_PLATFORM: "This platform is not currently supported.",
  INVALID_INPUT: "Please enter a valid share link.",
  PLATFORM_MISMATCH:
    'Link does not match the selected platform. Please switch back to "All".',
  RATE_LIMITED: "Too many requests — please retry shortly.",
  SERVICE_NOT_CONFIGURED: "This parsing service is not enabled on this server.",
  NO_MEDIA: "No downloadable media was found in this post.",
  CONTENT_UNAVAILABLE: "This post was deleted or is unavailable.",
  UPSTREAM_BLOCKED: "The platform restricted access to this request.",
  UPSTREAM_TIMEOUT: "Upstream request timed out — please retry shortly.",
  UPSTREAM_UNAVAILABLE: "Upstream service is temporarily unavailable — please retry shortly.",
  UPSTREAM_INVALID_RESPONSE: "Upstream returned an unexpected response.",
  UNAUTHORIZED: "Authentication credentials are invalid or expired.",
  FORBIDDEN: "Current credential lacks permission or platform access.",
  NOT_FOUND: "API endpoint not found.",
  METHOD_NOT_ALLOWED: "HTTP method is not allowed for this endpoint.",
  SCHEMA_VERSION_MISMATCH: "API schema version mismatch — please refresh the page.",
  ENDPOINT_GONE: "This deprecated API endpoint has been retired — please refresh.",
  PAYLOAD_TOO_LARGE: "Request body exceeds the maximum allowed size.",
  UNSUPPORTED_MEDIA_TYPE: "Unsupported Content-Type (expected application/json).",
  INTERNAL_ERROR: "Internal service error — please retry shortly.",
};

/**
 * Localizes known structured DokiTool API error messages in EN mode while
 * strictly preserving unknown upstream diagnostic messages verbatim.
 */
export function localizeApiErrorMessage(
  rawMessage: string | undefined | null,
  options?: {
    code?: string | null;
    status?: number | null;
    retryAfterSeconds?: number | null;
    locale?: string | null;
  },
): string {
  const raw = typeof rawMessage === "string" ? rawMessage.trim() : "";
  const isEn = normalizeParseLocale(options?.locale) === "en";
  if (!isEn) return raw;

  const code = String(options?.code || "")
    .trim()
    .toUpperCase();
  const retryAfter =
    typeof options?.retryAfterSeconds === "number" &&
    Number.isFinite(options.retryAfterSeconds) &&
    options.retryAfterSeconds > 0
      ? Math.ceil(options.retryAfterSeconds)
      : null;

  if (!raw) {
    if (code === "RATE_LIMITED" && retryAfter) {
      return `Too many requests — please retry in ${retryAfter}s.`;
    }
    return KNOWN_API_CODE_FALLBACK_EN[code] || "";
  }
  if (!CJK_RE.test(raw)) return raw;

  if (KNOWN_API_ERROR_TO_EN[raw]) {
    if (
      (code === "RATE_LIMITED" || options?.status === 429) &&
      retryAfter &&
      raw.includes("过于频繁")
    ) {
      return `Too many requests — please retry in ${retryAfter}s.`;
    }
    return KNOWN_API_ERROR_TO_EN[raw];
  }

  // Known structured backend templates (circuit breaker, schema version, standard upstream phrasing)
  if (/上游服务暂时响应异常，已触发快速保护/.test(raw)) {
    return retryAfter
      ? `Upstream service is temporarily degraded (fast-fail protection active) — please retry in ${retryAfter}s.`
      : "Upstream service is temporarily degraded (fast-fail protection active) — please retry shortly.";
  }
  if (/schema_version=1\.0/.test(raw)) {
    return "Missing required query parameter schema_version=1.0.";
  }
  let m: RegExpMatchArray | null;
  if ((m = raw.match(/^该\s*([A-Za-z][A-Za-z0-9._-]{0,24})\s*作品未提供可用/))) {
    return `No downloadable media was found in this ${m[1]} post.`;
  }
  if ((m = raw.match(/^该\s*([A-Za-z][A-Za-z0-9._-]{0,24})\s*(?:作品不存在或不可访问|短链已失效或作品不存在)/))) {
    return `This ${m[1]} post does not exist or is unavailable.`;
  }
  if ((m = raw.match(/^([A-Za-z][A-Za-z0-9._-]{0,24})\s*暂时拒绝访问/))) {
    return `${m[1]} temporarily blocked access — please retry later.`;
  }
  if ((m = raw.match(/^([A-Za-z][A-Za-z0-9._-]{0,24})\s*请求过于频繁/))) {
    return retryAfter
      ? `${m[1]} rate limit reached — please retry in ${retryAfter}s.`
      : `${m[1]} rate limit reached — please retry shortly.`;
  }
  if ((m = raw.match(/^([A-Za-z][A-Za-z0-9._-]{0,24})\s*(?:短链)?(?:上游请求超时|短链解析超时)/))) {
    return `${m[1]} upstream request timed out — please retry shortly.`;
  }
  if ((m = raw.match(/^([A-Za-z][A-Za-z0-9._-]{0,24})\s*(?:短链)?(?:上游(?:服务)?暂时不可用|暂时无法解析|业务接口暂时异常)/))) {
    return `${m[1]} upstream service is temporarily unavailable — please retry shortly.`;
  }
  if ((m = raw.match(/^([A-Za-z][A-Za-z0-9._-]{0,24})\s*响应(?:解析失败|格式异常)/))) {
    return `Unexpected response from ${m[1]} — please retry shortly.`;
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

  // Preserve unknown upstream diagnostic messages verbatim rather than masking real detail.
  return raw;
}
