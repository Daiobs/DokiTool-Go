/**
 * Lightweight parse-stage & API error localization module.
 * Kept strictly separate from `downloadI18n.ts` so the initial landing bundle
 * never pulls in download lifecycle copy, and lazy-loaded on first parse/error.
 */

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
  "暂不支持该平台链接解析": "This platform is not currently supported.",
  "请输入对应平台的有效分享链接": "Please enter a valid share link for a supported platform.",
  "请输入有效的公网分享链接": "Please enter a valid public share link.",
  "链接与所选平台不匹配，请切换对应平台或选择自动识别":
    'Link does not match the selected platform. Switch to the matching platform or choose "All".',
  "当前凭据无权访问该平台": "Your current credentials do not have access to this platform.",
  "认证凭据无效": "Authentication credentials are invalid.",
  "缺少有效的媒体条目标识": "Missing a valid media item ID.",
  "解析服务未配置完成": "This parsing service is not enabled on this server.",
  "请求的媒体条目暂时不可用": "The requested media item is currently unavailable.",
  "作品未提供可用媒体": "No downloadable media was found in this post.",
  "未找到可下载的媒体内容": "No downloadable media was found in this post.",
  "作品不存在或已删除": "This post was deleted or is unavailable.",
  "作品已删除或不可见": "This post was deleted or is unavailable.",
  "内容不存在或已删除": "This content was deleted or is unavailable.",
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
  "解析请求过于频繁，请稍后重试": "Too many parse requests — please retry shortly.",
  "请求过于频繁，请稍后重试": "Too many requests — please retry shortly.",
  "解析器返回格式异常": "Upstream parser returned an unexpected response format.",
  "YouTube 助手服务尚未配置": "YouTube helper service is not configured on this server.",
  "player_id 不在缓存中或已过期，请重新获取上下文":
    "YouTube helper session expired — please retry parsing.",
  "媒体流条目数量超出限制": "Media stream count exceeds the allowed limit.",
  "YouTube 媒体签名挑战解密失败": "Failed to decode YouTube media signature challenge.",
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
  UNAUTHORIZED: "Authentication credentials are invalid or lack permission.",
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

  // Preserve unknown upstream diagnostic messages verbatim rather than masking real detail.
  return raw;
}
