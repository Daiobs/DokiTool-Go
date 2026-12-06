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
        "仅在开启侧边栏自动跟随或切换 DokiTool 页面时读取活动标签页地址；本地隐私防火墙严格限定 16 个核心平台白名单，其余网址在本地直接丢弃且绝不上传。",
      purposeEn:
        "Used for optional side-panel active-tab sync and focusing DokiTool tabs; a local privacy firewall strictly filters URLs to the 16 whitelisted platforms and discards all other tabs locally without transmission.",
    },
    {
      name: "declarativeNetRequestWithHostAccess",
      purposeZh:
        "仅对扩展自身发起的防盗链媒体下载请求附加来源头，绝不影响日常网页浏览。",
      purposeEn:
        "Applies strict Referer/Origin headers exclusively to extension-initiated media downloads (never to normal browsing).",
    },
  ]);
