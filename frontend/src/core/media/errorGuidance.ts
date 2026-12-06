/**
 * Unified-v1 Error Classification & Honest Next-Step Guidance (SSOT).
 *
 * Pure module: zero DOM, zero `chrome.*`, zero platform-name hardcoding.
 * Shared across Web SPA (`HeroSection` / `useVideoParser`), Chrome MV3
 * Extension (`SidePanelApp`), and `/monitor` error diagnostics.
 * Cross-language parity with `tools/dokitool-agent/api_client.py` is enforced
 * by shared golden fixtures (`frontend/tests/fixtures/phase5-unified-ux-golden.json`).
 */

export type ErrorGuidanceCategory =
  | "upstream_blocked"
  | "rate_limited"
  | "timeout_or_network"
  | "content_unavailable"
  | "auth_error"
  | "service_unavailable"
  | "invalid_input"
  | "unknown";

export interface ErrorGuidanceInput {
  code?: string | null;
  status?: number | null;
  message?: string | null;
  retryable?: boolean | null;
  retryAfterSeconds?: number | null;
  locale?: string;
  client?: "web" | "extension";
  extensionAction?: "" | "install" | "upgrade";
  platformMismatch?: boolean;
}

export interface ErrorGuidance {
  category: ErrorGuidanceCategory;
  title: string;
  hint: string;
  retryRecommended: boolean;
  openOriginalRecommended: boolean;
  checkAuthRecommended: boolean;
}

const CODE_SHORT_LABELS_ZH: Readonly<Record<string, string>> = {
  UPSTREAM_BLOCKED: "上游风控/出口受限",
  LOGIN_REQUIRED: "需要登录或人机验证",
  RATE_LIMITED: "触发频率限制",
  UPSTREAM_TIMEOUT: "上游响应超时",
  BRIDGE_TIMEOUT: "扩展桥接超时",
  NETWORK_ERROR: "网络连接异常",
  CONTENT_UNAVAILABLE: "内容不可访问/已删除",
  NO_MEDIA: "未检测到可下载媒体",
  UNAUTHORIZED: "凭据无效或已过期",
  FORBIDDEN: "当前凭据权限不足或平台未授权",
  NOT_FOUND: "请求的接口路径不存在",
  METHOD_NOT_ALLOWED: "不支持的 HTTP 请求方法",
  SCHEMA_VERSION_MISMATCH: "接口契约版本不匹配，请刷新页面",
  ENDPOINT_GONE: "旧版接口已下线，请刷新页面",
  PAYLOAD_TOO_LARGE: "请求体体积超出上限",
  UNSUPPORTED_MEDIA_TYPE: "请求 Content-Type 不受支持",
  SERVICE_NOT_CONFIGURED: "服务端该能力未启用",
  UPSTREAM_UNAVAILABLE: "上游服务暂不可用",
  UPSTREAM_INVALID_RESPONSE: "上游返回异常结构",
  INVALID_INPUT: "输入链接或参数无效",
  PLATFORM_MISMATCH: "链接与所选平台不匹配",
  UNSUPPORTED_PLATFORM: "暂不支持该平台",
  INTERNAL_ERROR: "服务内部错误",
};

const CODE_SHORT_LABELS_EN: Readonly<Record<string, string>> = {
  UPSTREAM_BLOCKED: "Upstream risk/egress block",
  LOGIN_REQUIRED: "Login or verification required",
  RATE_LIMITED: "Rate limited",
  UPSTREAM_TIMEOUT: "Upstream timeout",
  BRIDGE_TIMEOUT: "Extension bridge timeout",
  NETWORK_ERROR: "Network error",
  CONTENT_UNAVAILABLE: "Content unavailable or private",
  NO_MEDIA: "No downloadable media found",
  UNAUTHORIZED: "Invalid or expired credentials",
  FORBIDDEN: "Insufficient role or platform scope",
  NOT_FOUND: "API endpoint not found",
  METHOD_NOT_ALLOWED: "HTTP method not allowed",
  SCHEMA_VERSION_MISMATCH: "API schema version mismatch",
  ENDPOINT_GONE: "Deprecated API endpoint retired",
  PAYLOAD_TOO_LARGE: "Request payload too large",
  UNSUPPORTED_MEDIA_TYPE: "Unsupported Content-Type",
  SERVICE_NOT_CONFIGURED: "Server capability disabled",
  UPSTREAM_UNAVAILABLE: "Upstream temporarily unavailable",
  UPSTREAM_INVALID_RESPONSE: "Unexpected upstream response",
  INVALID_INPUT: "Invalid link or parameters",
  PLATFORM_MISMATCH: "Link does not match selected platform",
  UNSUPPORTED_PLATFORM: "Unsupported platform",
  INTERNAL_ERROR: "Internal service error",
};

export function describeUnifiedErrorCode(
  rawCode: string | null | undefined,
  locale = "zh-CN",
): string {
  const code = String(rawCode || "")
    .trim()
    .toUpperCase();
  if (!code) return "";
  const map = locale === "en" ? CODE_SHORT_LABELS_EN : CODE_SHORT_LABELS_ZH;
  return map[code] || code;
}

export function classifyErrorCategory(params: {
  code?: string | null;
  status?: number | null;
  message?: string | null;
  platformMismatch?: boolean;
}): ErrorGuidanceCategory {
  if (params.platformMismatch) return "invalid_input";
  const code = String(params.code || "")
    .trim()
    .toUpperCase();
  const status = typeof params.status === "number" ? params.status : undefined;
  const msg = String(params.message || "");

  if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || status === 401) {
    return "auth_error";
  }
  if (code === "RATE_LIMITED" || status === 429) {
    return "rate_limited";
  }
  if (code === "UPSTREAM_BLOCKED" || code === "LOGIN_REQUIRED" || status === 403) {
    return "upstream_blocked";
  }
  if (
    code === "UPSTREAM_TIMEOUT" ||
    code === "BRIDGE_TIMEOUT" ||
    code === "NETWORK_ERROR" ||
    code === "IPC_ERROR" ||
    status === 504 ||
    status === 0
  ) {
    return "timeout_or_network";
  }
  if (
    code === "INVALID_INPUT" ||
    code === "PLATFORM_MISMATCH" ||
    code === "UNSUPPORTED_PLATFORM" ||
    code === "NOT_FOUND" ||
    code === "METHOD_NOT_ALLOWED" ||
    code === "SCHEMA_VERSION_MISMATCH" ||
    code === "ENDPOINT_GONE" ||
    code === "PAYLOAD_TOO_LARGE" ||
    code === "UNSUPPORTED_MEDIA_TYPE" ||
    status === 400 ||
    status === 405 ||
    status === 409 ||
    status === 410 ||
    status === 413 ||
    status === 415
  ) {
    return "invalid_input";
  }
  if (code === "CONTENT_UNAVAILABLE" || code === "NO_MEDIA" || status === 404) {
    return "content_unavailable";
  }
  if (
    code === "SERVICE_NOT_CONFIGURED" ||
    code === "UPSTREAM_UNAVAILABLE" ||
    code === "UPSTREAM_INVALID_RESPONSE" ||
    status === 503 ||
    status === 502
  ) {
    return "service_unavailable";
  }
  if (
    /超时|timeout|timed out|网络|network|fetch failed|failed to fetch|load failed/i.test(
      msg,
    )
  ) {
    return "timeout_or_network";
  }
  return "unknown";
}

export function resolveErrorGuidance(input: ErrorGuidanceInput): ErrorGuidance {
  const isEn = input.locale === "en";
  const client = input.client ?? "web";
  const code = String(input.code || "")
    .trim()
    .toUpperCase();
  const category = classifyErrorCategory(input);
  const retryAfter =
    typeof input.retryAfterSeconds === "number" &&
    Number.isFinite(input.retryAfterSeconds) &&
    input.retryAfterSeconds > 0
      ? Math.ceil(input.retryAfterSeconds)
      : null;

  switch (category) {
    case "auth_error":
      return {
        category,
        title: isEn ? "Authentication or Scope Rejected" : "凭据校验未通过",
        hint:
          client === "extension"
            ? isEn
              ? "Check your API Base URL and Bearer token in extension settings, or verify platform allowlist scope."
              : "请打开扩展设置核对服务地址、Bearer Token 及该凭据的平台白名单范围。"
            : isEn
              ? "Access credentials are missing, invalid, or do not cover this platform."
              : "当前访问凭据无效或未授权该平台，请检查授权配置后重试。",
        retryRecommended: false,
        openOriginalRecommended: false,
        checkAuthRecommended: true,
      };

    case "rate_limited":
      return {
        category,
        title: isEn ? "Too Many Requests" : "请求过于频繁",
        hint: retryAfter
          ? isEn
            ? `Temporarily rate limited. Wait about ${retryAfter}s and retry.`
            : `当前触发频率限制，建议等待约 ${retryAfter} 秒后重试。`
          : isEn
            ? "Temporarily rate limited. Pause briefly and retry."
            : "当前触发频率限制，请稍等片刻后重试。",
        retryRecommended: true,
        openOriginalRecommended: false,
        checkAuthRecommended: false,
      };

    case "upstream_blocked": {
      const rawMsg = String(input.message || "");
      if (input.extensionAction === "install" || input.extensionAction === "upgrade") {
        return {
          category,
          title: isEn ? "Server Egress Restricted" : "平台风控或出口受限",
          hint: isEn
            ? "Server-side parsing was blocked by the platform. Install/upgrade the official Chrome MV3 extension to parse locally via your browser network, or open the original post."
            : "当前服务器出口受平台风控拦截；建议安装或升级官方 Chrome 扩展改走本地网络解析，或直接打开原作品。",
          retryRecommended: false,
          openOriginalRecommended: true,
          checkAuthRecommended: false,
        };
      }
      if (/fb\.watch/i.test(rawMsg)) {
        return {
          category,
          title: isEn ? "Short Link Needs Browser Expansion" : "短链需在浏览器展开",
          hint: isEn
            ? "Open this fb.watch link in your browser first, copy the expanded facebook.com video URL from the address bar, and paste it here."
            : "请先在浏览器中打开该 fb.watch 短链，复制地址栏展开后的完整 facebook.com 视频链接再粘贴解析。",
          retryRecommended: Boolean(input.retryable),
          openOriginalRecommended: true,
          checkAuthRecommended: false,
        };
      }
      if (/\bDRM\b|数字版权保护/i.test(rawMsg)) {
        return {
          category,
          title: isEn ? "DRM-Protected Content" : "内容受 DRM 加密保护",
          hint: isEn
            ? "DokiTool strictly does not bypass DRM protection. Please watch this post directly on the original platform."
            : "DokiTool 严格不绕过 DRM 版权加密保护，请直接打开原平台观看。",
          retryRecommended: Boolean(input.retryable),
          openOriginalRecommended: true,
          checkAuthRecommended: false,
        };
      }
      if (/地区访问限制|geo[- ]?restricted|unavailable in your region/i.test(rawMsg)) {
        return {
          category,
          title: isEn ? "Region-Restricted Content" : "内容存在地区限制",
          hint: isEn
            ? "This post is restricted to specific regions and cannot be accessed from the current server exit. Open the original link to check availability."
            : "该内容仅限特定地区访问，当前服务出口节点无法读取；建议直接打开原作品查看。",
          retryRecommended: Boolean(input.retryable),
          openOriginalRecommended: true,
          checkAuthRecommended: false,
        };
      }
      const isHardPolicyRestriction =
        input.retryable === false &&
        (code === "LOGIN_REQUIRED" ||
          /年龄限制|age[- ]?restricted|会员|members[- ]?only|私密|private|敏感内容|marked sensitive|需要登录，暂不支持|无凭据解析|requires sign-in|login-only/i.test(
            rawMsg,
          ));
      const isPolicyMessage =
        /年龄限制|age[- ]?restricted|会员|members[- ]?only|私密视频|private video|敏感内容|marked sensitive|需要登录，暂不支持|login-only/i.test(
          rawMsg,
        );
      if (isHardPolicyRestriction || isPolicyMessage) {
        return {
          category,
          title: isEn ? "Account or Age Restriction" : "内容需登录或受权限限制",
          hint: isEn
            ? "DokiTool stays strictly zero-cookie and does not access private, age-gated, member-only, or login-only posts. Open the original link directly to view it."
            : "DokiTool 坚持零 Cookie 匿名边界，不支持解析私密、年龄限制、会员专属或仅登录可见的内容，请直接打开原作品查看。",
          retryRecommended: Boolean(input.retryable),
          openOriginalRecommended: true,
          checkAuthRecommended: false,
        };
      }
      return {
        category,
        title:
          code === "LOGIN_REQUIRED"
            ? isEn
              ? "Platform Verification Required"
              : "平台要求验证或登录"
            : isEn
              ? "Platform Access Restricted"
              : "平台风控或访问受限",
        hint:
          client === "extension"
            ? isEn
              ? "The platform blocked this anonymous request (risk control or verification wall). Try switching network/node, retrying later, or opening the original post directly."
              : "上游平台拦截了当前无 Cookie 请求（风控或人机验证）；可尝试更换网络节点、稍后重试，或直接打开原作品查看。"
            : input.retryable === false
              ? isEn
                ? "The platform restricted anonymous server access for this link. Check public visibility by opening the original post, or retry later."
                : "上游平台限制了当前无 Cookie 解析请求；建议先打开原作品确认公开可见性，或稍后再试。"
              : isEn
                ? "The platform restricted this anonymous server request. Try retrying shortly, use the Chrome MV3 extension if supported for this platform, or open the original post."
                : "上游平台限制了当前无 Cookie 解析请求；可稍后重试、在支持的平台使用官方 Chrome 扩展，或直接打开原作品。",
        retryRecommended: Boolean(input.retryable),
        openOriginalRecommended: true,
        checkAuthRecommended: false,
      };
    }

    case "timeout_or_network":
      return {
        category,
        title: isEn ? "Request Timed Out" : "请求超时或网络波动",
        hint: isEn
          ? "Upstream or network response timed out. This is usually temporary—please retry shortly."
          : "上游响应超时或网络瞬时波动，通常可恢复，请稍候片刻后重试。",
        retryRecommended: true,
        openOriginalRecommended: false,
        checkAuthRecommended: false,
      };

    case "content_unavailable": {
      const rawMsg = String(input.message || "");
      const isLiveUnsupported = /直播|livestream|live stream/i.test(rawMsg);
      return {
        category,
        title: isLiveUnsupported
          ? isEn
            ? "Livestreams Not Supported"
            : "暂不支持直播流解析"
          : code === "NO_MEDIA"
            ? isEn
              ? "No Downloadable Media Found"
              : "未检测到可下载媒体"
            : isEn
              ? "Post Unavailable or Private"
              : "作品不可访问或无可用媒体",
        hint: isLiveUnsupported
          ? isEn
            ? "Live, upcoming, and ended livestream pages cannot be downloaded. Wait until a published VOD replay is available, or open the original link."
            : "暂不支持直播中、尚未开播或刚下播的直播页；请等待生成正式回放视频后再试，或直接打开原作品。"
          : isEn
            ? "The post may be deleted, private, login-only, or text-only. Open the original link to verify public visibility."
            : "该链接可能已删除、设为私密/仅登录可见或不含音视频/图片媒体；建议先打开原作品确认公开可见性，重复重试通常无法恢复。",
        retryRecommended: false,
        openOriginalRecommended: true,
        checkAuthRecommended: false,
      };
    }

    case "service_unavailable":
      return {
        category,
        title:
          code === "SERVICE_NOT_CONFIGURED"
            ? isEn
              ? "Current Entry Point Unsupported"
              : "当前入口暂未开启此解析能力"
            : isEn
              ? "Upstream Service Temporarily Unavailable"
              : "上游或解析服务暂不可用",
        hint:
          code === "SERVICE_NOT_CONFIGURED"
            ? isEn
              ? "Server-side parsing for this platform is disabled here. Use the official Chrome MV3 extension if supported, or contact the instance operator."
              : "服务端未启用该平台的直接解析能力；如属扩展协同平台请安装官方 Chrome 扩展，或联系站点维护者。"
            : isEn
              ? "Upstream returned an unexpected or temporary service error. Please retry shortly or open the original post."
              : "上游服务暂不可用或返回异常数据结构，请稍后重试，或直接打开原作品。",
        retryRecommended: code !== "SERVICE_NOT_CONFIGURED",
        openOriginalRecommended: true,
        checkAuthRecommended: false,
      };

    case "invalid_input":
      return {
        category,
        title: input.platformMismatch
          ? isEn
            ? "Platform Filter Mismatch"
            : "链接与所选平台不匹配"
          : isEn
            ? "Invalid Share Link"
            : "链接格式无效或不受支持",
        hint: input.platformMismatch
          ? isEn
            ? 'Switch the platform selector back to "All" and retry.'
            : "请切回「所有平台」自动识别后重新解析。"
          : isEn
            ? "Paste a complete public http(s) share URL from a supported platform and retry."
            : "请粘贴完整的公开分享链接（http/https），避免粘贴私密、内网或截断文本。",
        retryRecommended: false,
        openOriginalRecommended: false,
        checkAuthRecommended: false,
      };

    default:
      return {
        category: "unknown",
        title: isEn ? "Parsing Failed" : "解析失败",
        hint: isEn
          ? "Check that the link is complete and publicly accessible, or retry in a moment."
          : "请检查链接是否完整、公开可访问，或稍后重试。",
        retryRecommended:
          typeof input.retryable === "boolean" ? input.retryable : true,
        openOriginalRecommended: true,
        checkAuthRecommended: false,
      };
  }
}
