export interface ExtensionPermissionEntry {
  readonly name: string;
  readonly purposeZh: string;
  readonly purposeEn: string;
}

/**
 * Single source of truth for the minimal Chrome MV3 permissions displayed on
 * `/extension/` and `/en/extension/`. Kept in exact 1:1 parity with
 * `EXPECTED_PERMISSIONS` in `frontend/scripts/build-extension.mjs` and the
 * shipped `manifest.json` via automated unit tests.
 */
export const EXTENSION_DECLARED_PERMISSIONS: readonly ExtensionPermissionEntry[] =
  Object.freeze([
    {
      name: "sidePanel",
      purposeZh: "提供原生 Chrome 侧边栏界面，与当前浏览标签页并行工作。",
      purposeEn:
        "Renders the native Chrome side panel UI next to your current tab.",
    },
    {
      name: "offscreen",
      purposeZh:
        "在后台独立上下文中执行 OPFS + Mediabunny 无损合流与 HLS 封装，关闭侧边栏不断流。",
      purposeEn:
        "Runs OPFS + Mediabunny lossless muxing and HLS remuxing reliably in the background.",
    },
    {
      name: "downloads",
      purposeZh:
        "将直连或本地无损合流后的 MP4/WebM/M4A 写入浏览器默认下载目录，并支持「在文件夹中显示」定位已下载文件。",
      purposeEn:
        "Saves direct or locally muxed MP4/WebM/M4A files to your Downloads folder and powers 'Show in folder'.",
    },
    {
      name: "storage",
      purposeZh: "本地保存扩展语言、设置偏好与脱敏任务历史（不上传云端）。",
      purposeEn:
        "Stores your local preferences and sanitized task history inside browser storage (never uploaded).",
    },
    {
      name: "contextMenus",
      purposeZh: "提供右键选中链接/文本「使用 DokiTool 解析」快捷入口。",
      purposeEn:
        "Adds the optional right-click 'Parse link with DokiTool' menu entry.",
    },
    {
      name: "tabs",
      purposeZh:
        "仅在开启侧边栏自动跟随或切换 DokiTool 页面时读取活动标签页地址；本地隐私防火墙严格限定 18 个核心平台白名单，其余网址在本地直接丢弃且绝不上传。",
      purposeEn:
        "Used for optional side-panel active-tab sync and focusing DokiTool tabs; a local privacy firewall strictly filters URLs to the 18 whitelisted platforms and discards all other tabs locally without transmission.",
    },
    {
      name: "declarativeNetRequestWithHostAccess",
      purposeZh:
        "全部 11 条 DNR 规则（1001–1011）均锁定为扩展自身发起，主动剥离 Cookie，仅作用于防盗链媒体下载与零 Cookie YouTube/TikTok 解析请求，绝不影响日常网页浏览。",
      purposeEn:
        "All 11 scoped DNR rules (1001–1011) are initiator-locked to the extension, strip cookies, and apply exclusively to extension-initiated media downloads and zero-cookie YouTube/TikTok parse requests (never to normal browsing).",
    },
  ]);

export type DesktopGuideOs = "macos" | "windows";

/**
 * Pure SSR-safe desktop OS detector for `/extension/` install & upgrade guides.
 * Always defaults to `"windows"` when `navigator` is unavailable (SSR) or on
 * non-macOS systems so SSR HTML and initial client render stay deterministic.
 */
export function detectDesktopGuideOs(
  nav?: {
    platform?: string;
    userAgent?: string;
    userAgentData?: { platform?: string; mobile?: boolean };
  } | null,
): DesktopGuideOs {
  const source =
    nav !== undefined
      ? nav
      : typeof navigator !== "undefined"
        ? (navigator as {
            platform?: string;
            userAgent?: string;
            userAgentData?: { platform?: string; mobile?: boolean };
          })
        : null;
  if (!source) return "windows";
  const uadPlatform = String(source.userAgentData?.platform || "").toLowerCase();
  if (uadPlatform) {
    return uadPlatform.includes("mac") && !source.userAgentData?.mobile
      ? "macos"
      : "windows";
  }
  const ua = String(source.userAgent || "");
  if (/\b(?:iphone|ipad|ipod|android)\b/i.test(ua)) {
    return "windows";
  }
  const platform = String(source.platform || "").toLowerCase();
  if (platform.includes("mac") || /\bmacintosh\b|\bmac os x\b/i.test(ua)) {
    return "macos";
  }
  return "windows";
}
