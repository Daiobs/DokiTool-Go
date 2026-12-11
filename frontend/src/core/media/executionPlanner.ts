import {
  OFFSCREEN_KIND_BRIDGE_MATRIX,
  hasClientExtensionCapability,
  type ClientCapabilityEnvironment,
} from "../extensionRuntimeContract";

/**
 * Strictly async-only pre-action & runtime execution planner.
 *
 * Guarded by `frontend/scripts/check-load-budget.mjs` (`executionPlanner` MUST
 * stay outside the `index.html` initial static import graph).
 */

export interface ExecutionPlanInput {
  /** Delivery kind from unified-v1 contract (`file`, `mux`, `hls`, `segments`, `pair`, etc.) */
  deliveryKind: string;
  /** HLS manifest scope (`"single"` vs `"adaptive"`), used when `deliveryKind === "hls"` */
  hlsScope?: "single" | "adaptive";
  /** True when the variant is a silent split video (`has_audio === false`) with a compatible audio pair */
  hasSplitMuxPair?: boolean;
  /** True when the media requires a client-side session/helper (e.g. `extra.youtube_helper`) */
  requiresClientSession?: boolean;
  /** True when the option's routes are covered by the extension's static host whitelist */
  whitelistedForExtension?: boolean;
  /** True when upstream requires Referer/Origin header injection or blocks browser fetch */
  requiresRefererOrBlockedFetch?: boolean;
  /** True when the unified-v1 source explicitly marks `browser_fetch: "blocked"` (hard Referer/anti-hotlink protection) */
  browserFetchBlocked?: boolean;
  /** True when the item carries `item.tbvideo` browser-only download hints */
  hasTbvideo?: boolean;
  /** True when upstream CDN blocks cross-origin browser fetch (e.g. CORS-blocked direct URL) */
  corsBlockedDirect?: boolean;
  /** True when direct progressive stream is known to benefit from extension 4-way OPFS acceleration */
  preferExtensionDirectAcceleration?: boolean;
}

export type ExecutionChannel =
  | "extension_youtube_mux"
  | "extension_mux"
  | "extension_hls"
  | "extension_direct"
  | "web_sw_stream"
  | "browser_direct"
  | "external_link"
  | "blocked";

export type PreActionDeliveryNoticeKind =
  | "cors_manual_save"
  | "extension_direct_required"
  | "extension_mux_required"
  | "extension_hls_required"
  | "hls_browser_cors_notice";

export interface ExecutionPlan {
  channel: ExecutionChannel;
  canDownload: boolean;
  usesExtension: boolean;
  requiresUpgradeNotice: boolean;
  /** True when pure-Web execution cannot stream-save directly due to upstream CORS and must open source / manual save. */
  manualSaveRequired?: boolean;
  /** Structured pre-action disclosure hint for Web UI cards (never over-promises runtime-only outcomes). */
  preActionNotice?: PreActionDeliveryNoticeKind;
  reason?: string;
}

/**
 * Unified execution plan resolver for any media option across all platforms.
 * Priority: Connected Extension > Web SW Stream > Native Direct / Manual Save.
 */
export function resolveExecutionPlan(
  option: ExecutionPlanInput,
  env: ClientCapabilityEnvironment,
): ExecutionPlan {
  const extDashMux = hasClientExtensionCapability(
    env,
    OFFSCREEN_KIND_BRIDGE_MATRIX.dash_mux.requiredCapability,
  );
  const extYouTubeMux = hasClientExtensionCapability(
    env,
    OFFSCREEN_KIND_BRIDGE_MATRIX.youtube_mux.requiredCapability,
  );
  const extDirect = hasClientExtensionCapability(
    env,
    OFFSCREEN_KIND_BRIDGE_MATRIX.direct_file.requiredCapability,
  );
  const extHls = hasClientExtensionCapability(
    env,
    OFFSCREEN_KIND_BRIDGE_MATRIX.hls.requiredCapability,
  );

  // 1. Standard `delivery.kind === "mux"` (any platform: Bilibili, Vimeo, Reddit, Tier-2)
  if (option.deliveryKind === "mux") {
    if (extDashMux && option.whitelistedForExtension !== false) {
      return {
        channel: OFFSCREEN_KIND_BRIDGE_MATRIX.dash_mux.executionChannel,
        canDownload: true,
        usesExtension: true,
        requiresUpgradeNotice: false,
      };
    }
    return {
      channel: "blocked",
      canDownload: false,
      usesExtension: false,
      requiresUpgradeNotice: option.whitelistedForExtension !== false,
      preActionNotice: "extension_mux_required",
      reason:
        option.whitelistedForExtension === false
          ? "mux_unwhitelisted"
          : "extension_mux_required",
    };
  }

  // 2. Split silent video + audio pair (YouTube 4K60/1080p adaptive or Instagram/non-YT split DASH)
  if (option.hasSplitMuxPair) {
    if (option.requiresClientSession) {
      if (extYouTubeMux && option.whitelistedForExtension !== false) {
        return {
          channel: OFFSCREEN_KIND_BRIDGE_MATRIX.youtube_mux.executionChannel,
          canDownload: true,
          usesExtension: true,
          requiresUpgradeNotice: false,
        };
      }
      return {
        channel: "blocked",
        canDownload: false,
        usesExtension: false,
        requiresUpgradeNotice: option.whitelistedForExtension !== false,
        preActionNotice: "extension_mux_required",
        reason: "client_mux_required",
      };
    }
    if (extDashMux && option.whitelistedForExtension !== false) {
      return {
        channel: OFFSCREEN_KIND_BRIDGE_MATRIX.dash_mux.executionChannel,
        canDownload: true,
        usesExtension: true,
        requiresUpgradeNotice: false,
      };
    }
    // Fail-closed precedence: hard referer-blocked (`browser_fetch: "blocked"`)
    // and CORS-blocked streams must NEVER be downgraded to `web_sw_stream`
    // simply because they also have a split audio track.
    if (option.browserFetchBlocked === true) {
      return {
        channel: "blocked",
        canDownload: false,
        usesExtension: false,
        requiresUpgradeNotice: option.whitelistedForExtension !== false,
        preActionNotice:
          option.whitelistedForExtension === false
            ? "extension_direct_required"
            : "extension_mux_required",
        reason:
          option.whitelistedForExtension === false
            ? "direct_unwhitelisted"
            : "extension_direct_required",
      };
    }
    if (option.corsBlockedDirect && !option.hasTbvideo) {
      return {
        channel: "browser_direct",
        canDownload: true,
        usesExtension: false,
        requiresUpgradeNotice: option.whitelistedForExtension !== false,
        manualSaveRequired: true,
        preActionNotice:
          option.whitelistedForExtension === false
            ? "cors_manual_save"
            : "extension_mux_required",
        reason: "cors_manual_save",
      };
    }
    return {
      channel:
        env.swMultiRangeAvailable !== false
          ? "web_sw_stream"
          : "browser_direct",
      canDownload: true,
      usesExtension: false,
      requiresUpgradeNotice: option.whitelistedForExtension !== false,
      preActionNotice: "extension_mux_required",
      reason:
        option.whitelistedForExtension === false
          ? "mux_unwhitelisted"
          : "extension_mux_required",
    };
  }

  // 3. Client-session-only direct files (e.g. YouTube audio-only / progressive 360p)
  if (option.requiresClientSession) {
    if (extDirect && option.whitelistedForExtension !== false) {
      return {
        channel: OFFSCREEN_KIND_BRIDGE_MATRIX.direct_file.executionChannel,
        canDownload: true,
        usesExtension: true,
        requiresUpgradeNotice: false,
      };
    }
    return {
      channel: "blocked",
      canDownload: false,
      usesExtension: false,
      requiresUpgradeNotice: true,
      reason: "client_session_required",
    };
  }

  // 4. Protected, CORS-blocked, tbvideo, slow-CDN, or SW-unavailable whitelisted direct files via connected extension
  if (
    option.deliveryKind === "file" &&
    extDirect &&
    option.whitelistedForExtension !== false &&
    (option.browserFetchBlocked ||
      option.requiresRefererOrBlockedFetch ||
      option.preferExtensionDirectAcceleration ||
      option.corsBlockedDirect ||
      option.hasTbvideo ||
      env.swMultiRangeAvailable === false)
  ) {
    return {
      channel: OFFSCREEN_KIND_BRIDGE_MATRIX.direct_file.executionChannel,
      canDownload: true,
      usesExtension: true,
      requiresUpgradeNotice: false,
    };
  }

  // 4b. Hard referer-protected (`browser_fetch: "blocked"`) direct files cannot be fetched in a Web tab without the extension
  if (option.deliveryKind === "file" && option.browserFetchBlocked === true) {
    return {
      channel: "blocked",
      canDownload: false,
      usesExtension: false,
      requiresUpgradeNotice: option.whitelistedForExtension !== false,
      preActionNotice: "extension_direct_required",
      reason:
        option.whitelistedForExtension === false
          ? "direct_unwhitelisted"
          : "extension_direct_required",
    };
  }

  // 4c. HLS streams (adaptive & single-stream VOD) via connected extension with `hls_download` capability
  if (option.deliveryKind === "hls") {
    if (extHls && option.whitelistedForExtension !== false) {
      return {
        channel: OFFSCREEN_KIND_BRIDGE_MATRIX.hls.executionChannel,
        canDownload: true,
        usesExtension: true,
        requiresUpgradeNotice: false,
      };
    }
    if (option.hlsScope === "adaptive") {
      if (option.whitelistedForExtension !== false) {
        return {
          channel: "blocked",
          canDownload: false,
          usesExtension: false,
          requiresUpgradeNotice: true,
          preActionNotice: "extension_hls_required",
          reason: "extension_hls_required",
        };
      }
      return {
        channel: "blocked",
        canDownload: false,
        usesExtension: false,
        requiresUpgradeNotice: false,
        preActionNotice: "hls_browser_cors_notice",
        reason: "hls_unwhitelisted",
      };
    }
    return {
      channel: "browser_direct",
      canDownload: true,
      usesExtension: false,
      requiresUpgradeNotice: false,
      preActionNotice: "hls_browser_cors_notice",
      reason: "hls_browser_cors_notice",
    };
  }

  // 5. Web Service Worker multi-Range stream vs browser direct / manual save / segments
  if (
    option.deliveryKind === "file" ||
    option.deliveryKind === "segments" ||
    option.deliveryKind === "pair"
  ) {
    if (option.corsBlockedDirect && !option.hasTbvideo) {
      return {
        channel: "browser_direct",
        canDownload: true,
        usesExtension: false,
        requiresUpgradeNotice: option.whitelistedForExtension !== false,
        manualSaveRequired: true,
        preActionNotice: "cors_manual_save",
        reason: "cors_manual_save",
      };
    }
    if (env.swMultiRangeAvailable !== false && option.deliveryKind === "file") {
      return {
        channel: "web_sw_stream",
        canDownload: true,
        usesExtension: false,
        requiresUpgradeNotice: false,
      };
    }
    return {
      channel: "browser_direct",
      canDownload: true,
      usesExtension: false,
      requiresUpgradeNotice: false,
    };
  }

  return {
    channel: "external_link",
    canDownload: false,
    usesExtension: false,
    requiresUpgradeNotice: false,
  };
}

export function formatPreActionNoticeMessage(
  notice: PreActionDeliveryNoticeKind | undefined,
  locale?: string | null,
  options?: {
    isExtensionConnected?: boolean;
    whitelistedForExtension?: boolean;
    isMobile?: boolean;
  },
): string {
  if (!notice) return "";
  const en = locale === "en";
  const mobile = Boolean(options?.isMobile);
  if (notice === "cors_manual_save") {
    if (options?.whitelistedForExtension === false) {
      return en
        ? "This CDN blocks direct browser fetch (CORS) — clicking opens or requires manual Save As."
        : "源站 CDN 限制浏览器跨域直连（CORS），点击后需通过源链接右键另存。";
    }
    if (mobile) {
      return en
        ? "This CDN blocks direct browser fetch (CORS) — on mobile it opens for manual saving; one-click direct saving requires desktop Chrome/Edge with the DokiTool extension."
        : "源站限制浏览器跨域直连（CORS），手机端需打开源链接另存；一键后台保存需在桌面端 Chrome/Edge 安装 DokiTool 扩展。";
    }
    return en
      ? "This CDN blocks direct browser fetch (CORS) — Web opens/requires manual Save As; install the Chrome extension for one-click direct saving."
      : "源站限制浏览器跨域直连（CORS），网页端需打开源链接另存；安装 Chrome 扩展可一键后台保存。";
  }
  if (notice === "extension_direct_required") {
    if (options?.whitelistedForExtension === false) {
      return en
        ? "This Referer-protected CDN host is outside the extension download allowlist — copy the link or open the original post instead."
        : "该防盗链媒体域名不在官方扩展下载白名单内，请复制直链或打开原作品保存。";
    }
    if (mobile) {
      return en
        ? "This stream requires Referer protection — saving it directly requires the desktop Chrome/Edge DokiTool extension."
        : "该媒体受防盗链 Referer 保护，直接保存需在桌面端 Chrome/Edge 使用 DokiTool 扩展。";
    }
    return options?.isExtensionConnected
      ? en
          ? "This stream requires Referer protection — upgrade your DokiTool Chrome extension to the latest version to save directly."
          : "该媒体受防盗链 Referer 保护，请升级 DokiTool Chrome 扩展至最新版即可直接保存。"
      : en
          ? "This stream requires Referer protection — install the DokiTool Chrome extension to save directly."
          : "该媒体受防盗链 Referer 保护，安装 DokiTool Chrome 扩展即可直接保存。";
  }
  if (notice === "extension_mux_required") {
    if (options?.whitelistedForExtension === false) {
      return en
        ? "This split audio/video host is outside the extension mux allowlist — download separate tracks or open the original post instead."
        : "该音视频分离流域名不在官方扩展合流白名单内，请分开下载音视频或打开原作品。";
    }
    if (mobile) {
      return en
        ? "Split audio/video streams require the desktop Chrome/Edge DokiTool extension for local lossless muxing."
        : "音视频分离高画质需在桌面端 Chrome/Edge 使用 DokiTool 扩展进行本地无损合流保存。";
    }
    return options?.isExtensionConnected
      ? en
          ? "Split audio/video streams require upgrading your DokiTool Chrome extension to the latest version for local lossless muxing."
          : "当前已连接的 DokiTool 扩展版本暂不支持本地无损合流，请升级至最新版后保存音视频分离高画质。"
      : en
          ? "Split audio/video streams require the DokiTool Chrome extension for local lossless muxing."
          : "音视频分离高画质需通过 DokiTool Chrome 扩展本地无损合流保存。";
  }
  if (notice === "extension_hls_required") {
    if (mobile) {
      return en
        ? "Adaptive HLS streams require the desktop Chrome/Edge DokiTool extension for local lossless MP4 remuxing."
        : "自适应 HLS 流需在桌面端 Chrome/Edge 使用 DokiTool 扩展进行本地无损封装为 MP4 后保存。";
    }
    return options?.isExtensionConnected
      ? en
          ? "Adaptive HLS lossless MP4 remuxing requires upgrading your DokiTool Chrome extension to the latest version."
          : "当前已连接的 DokiTool 扩展版本暂不支持网页端自适应 HLS 委托，请升级扩展至最新版即可一键本地无损封装 MP4。"
      : en
          ? "Adaptive HLS streams require the DokiTool Chrome extension for local lossless MP4 remuxing."
          : "自适应 HLS 流需通过 DokiTool Chrome 扩展本地无损封装为 MP4 后保存。";
  }
  if (notice === "hls_browser_cors_notice") {
    if (options?.whitelistedForExtension === false) {
      return en
        ? "HLS segmented stream — this CDN is outside the extension whitelist and browser fetch may be blocked by CORS; try direct download or copy the stream URL."
        : "当前为 HLS 分片流，该站点域名不在扩展白名单内且网页直拉可能受源站 CORS 限制；建议直接尝试或复制流链接使用外部播放器保存。";
    }
    if (mobile) {
      return en
        ? "HLS segmented stream — browser fetch on mobile may be blocked if the CDN omits CORS headers; copy the stream URL or use desktop Chrome/Edge with the DokiTool extension."
        : "当前为 HLS 分片流，若源站未开放 CORS 手机端网页可能无法直拉；可复制流链接或在桌面端 Chrome/Edge 使用 DokiTool 扩展保存。";
    }
    return options?.isExtensionConnected
      ? en
          ? "HLS segmented stream — upgrade your DokiTool Chrome extension for one-click background HLS saving, or open it in the SidePanel / copy the stream URL."
          : "当前为 HLS 分片流，升级 DokiTool 扩展至最新版即可一键后台保存，也可在扩展侧边栏中流式保存或复制流链接。"
      : en
          ? "HLS segmented stream — browser fetch may be blocked if the CDN omits CORS headers; install the Chrome extension or copy the stream URL if needed."
          : "当前为 HLS 分片流，若源站未开放 CORS 网页可能无法直拉；必要时可改用 Chrome 扩展或复制流链接。";
  }
  return "";
}
