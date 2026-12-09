import type {
  CorePlatformId,
  PlatformLandingEntry,
} from "./platformLandingTypes";

export const PLATFORM_LANDING_EN: Readonly<
  Record<CorePlatformId, PlatformLandingEntry>
> = {
  douyin: {
    id: "douyin",
    locale: "en",
    displayName: "Douyin",
    title: "Douyin 4K Watermark-Free Video, Album & Live Photo Parser | DokiTool",
    metaDescription:
      "Free zero-cookie Douyin 4K watermark-free downloader — pure web ready with zero extension required. Extract Douyin 4K videos, HD photo albums, Live Photos, and original audio straight from share text or v.douyin.com links.",
    metaKeywords:
      "Douyin 4K downloader,Douyin watermark-free video,Douyin album downloader,Douyin Live Photo,v.douyin.com,DokiTool",
    ogDescription:
      "Pure-web Douyin 4K watermark-free downloader: zero install, zero cookie, supporting 4K videos, HD photo albums, Live Photos, and original audio.",
    heroBadge: "Douyin · 4K Watermark-Free · Pure Web Ready",
    heroH1: "Douyin 4K Watermark-Free Video & Photo Parser",
    heroDesc:
      "Works directly in your browser with zero installation and zero login. Paste a Douyin share message or v.douyin.com link to extract watermark-free 4K original videos, HD photo albums, Live Photos, and audio tracks via browser-direct CDN downloads.",
    inputPlaceholder: "Paste Douyin share text or a v.douyin.com / douyin.com URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Ready · No Extension Required",
    maxQualityBadge: "Up to 4K Watermark-Free Original",
    mediaTypesLabel: "4K Video / HD Albums / Live Photos / Audio",
    supportedDomainsNote:
      "Supports douyin.com, iesdouyin.com, v.douyin.com short links, and raw share text copied from the Douyin app.",
    highlights: [
      {
        title: "Parallel 4K Watermark-Free Source Discovery",
        detail:
          "Automatically probes watermark-free 4K original streams in parallel for public Douyin videos and surfaces true high-bitrate masters without re-encoding.",
      },
      {
        title: "Pure Web Out of the Box — Paste Raw Share Text",
        detail:
          "Zero login, zero cookies, and zero extension setup needed. Paste the entire share snippet copied from the Douyin app and download directly from upstream CDNs.",
      },
      {
        title: "Albums, Live Photos & Original Audio Included",
        detail:
          "Beyond single videos, extract multi-image Douyin albums with streaming ZIP packing, paired Live Photos (still image + motion clip), and standalone original audio.",
      },
    ],
    honestLimits:
      "Supports public Douyin posts only (private or friends-only accounts are unsupported). All media streams directly from upstream CDNs to your browser with zero server media proxying.",
    steps: [
      "Open a public Douyin post and tap Share -> Copy Link (keeping the surrounding share text is completely fine).",
      "Paste the link or share text above and click Start Parsing to inspect watermark-free 4K and other available variants.",
      "Choose your preferred 4K video, individual images, Live Photo clips, or streaming ZIP archive to save directly.",
    ],
    faqs: [
      {
        q: "Do I need a Chrome extension to download Douyin 4K watermark-free videos?",
        a: "No. Douyin 4K videos, watermark-free photo albums, Live Photos, and audio all work directly in the web app with no extension required. The free Chrome MV3 extension is optional for background queues and folder organization.",
      },
      {
        q: "Why don't all Douyin videos show a 4K option?",
        a: "DokiTool reports only real streams published by the platform and never upscales video. A 4K variant appears only when the creator uploaded a 4K master retained by Douyin; otherwise the highest original watermark-free stream (such as 1080p) is shown.",
      },
      {
        q: "Can I paste the full share text copied from the Douyin app without trimming it?",
        a: "Yes. Paste the entire share message directly — DokiTool automatically extracts the valid v.douyin.com or douyin.com link.",
      },
      {
        q: "Why are Douyin downloads slower when a global VPN or proxy is active?",
        a: "Global proxy routing detours domestic Chinese CDN traffic through overseas nodes. Switching your proxy client to rule-based split routing restores full direct speed.",
      },
    ],
    relatedPlatformIds: ["kuaishou", "xiaohongshu", "bilibili", "tiktok", "youtube"],
  },

  youtube: {
    id: "youtube",
    locale: "en",
    displayName: "YouTube",
    title: "YouTube 4K60 Lossless Muxing & Bilingual Subtitle Downloader | DokiTool",
    metaDescription:
      "Download YouTube HD, 4K60, and 8K videos losslessly plus VTT/SRT bilingual subtitles using the free zero-cookie DokiTool Chrome MV3 extension (no userscript). Two-stage OPFS + Mediabunny remuxing with zero server media proxying.",
    metaKeywords:
      "YouTube 4K60 downloader,YouTube lossless mux,YouTube bilingual subtitles,Chrome MV3 extension,youtu.be,DokiTool",
    ogDescription:
      "Official zero-cookie Chrome MV3 extension (no userscript) for YouTube 4K60 / 8K lossless OPFS + Mediabunny muxing and pure-client VTT/SRT bilingual subtitles.",
    heroBadge: "YouTube · 4K60 Lossless Mux · Official MV3 Extension",
    heroH1: "YouTube 4K60 Lossless Muxing & Bilingual Subtitles",
    heroDesc:
      "Use the free, zero-cookie DokiTool Chrome MV3 side panel extension (no userscript required) to download and losslessly mux YouTube 1080p, 4K60, and 8K streams into MP4/WebM locally, plus export VTT/SRT single or bilingual subtitles.",
    inputPlaceholder: "Paste a youtube.com/watch, Shorts, or youtu.be URL…",
    deliveryMode: "extension-required",
    deliveryBadge: "Requires Desktop Chrome MV3 Extension (No Userscript)",
    maxQualityBadge: "Up to 4K60 / 8K Lossless Mux + Bilingual Subtitles",
    mediaTypesLabel: "4K60/8K Video (MP4/WebM) / Audio / VTT & SRT Subtitles",
    supportedDomainsNote:
      "Supports www.youtube.com, m.youtube.com, music.youtube.com (/watch, /shorts/, /embed/) and youtu.be short links.",
    highlights: [
      {
        title: "No-Userscript Two-Stage OPFS Lossless Muxing",
        detail:
          "The official MV3 extension downloads adaptive video and audio chunks in an isolated Offscreen OPFS sandbox and remuxes them via Mediabunny with zero re-encoding — patching AV1 MP4 av1C boxes for native Apple QuickTime/iOS playback.",
      },
      {
        title: "Pure-Client VTT / SRT & Bilingual Subtitle Export",
        detail:
          "Lists every manual and auto-generated caption track returned by the video. Export standalone .vtt/.srt files or merge any two languages into a timeline-aligned bilingual subtitle locally.",
      },
      {
        title: "Zero Cookies, Zero Server Proxy & Low-Quota Fallback",
        detail:
          "Runs strictly without reading your Google cookies. If browser OPFS quota headroom drops below 2.2x, the extension seamlessly falls back to a 1x single-pass download mode without failing.",
      },
    ],
    honestLimits:
      "Because YouTube adaptive streams are IP-bound, standard production deployments require desktop Chrome or Edge with the official DokiTool MV3 extension (no server media proxy). Mobile browsers and age-restricted, members-only, or private videos are not supported.",
    steps: [
      "Download and load the free DokiTool Chrome MV3 extension in desktop Chrome or Edge (includes step-by-step offline install guide; no userscript manager needed).",
      "Paste any public YouTube Watch or Shorts link here or in the extension side panel, or press Alt+Shift+D on a YouTube tab.",
      "Pick your desired 4K60 / 1080p / audio-only format for local lossless muxing, or open the Subtitles panel to export single or bilingual .srt/.vtt tracks.",
    ],
    faqs: [
      {
        q: "Why does YouTube require the official Chrome MV3 extension?",
        a: "High-resolution YouTube streams are split adaptive tracks bound to the client IP, and DokiTool strictly performs zero server media proxying. Running local chunked downloads and Mediabunny lossless muxing inside our least-privilege MV3 extension delivers reliable 4K60/8K downloads without userscript managers.",
      },
      {
        q: "Does lossless muxing re-encode video quality or break Apple QuickTime playback?",
        a: "Never. Mediabunny performs forced stream-copy remuxing with zero re-encoding, and AV1 MP4 outputs automatically patch av1C configOBUs so macOS QuickTime, Finder, and iOS play them natively.",
      },
      {
        q: "Can I export bilingual YouTube subtitles?",
        a: "Yes. Whenever a video provides multiple caption languages (manual or auto), the extension lets you export single-language .vtt/.srt files or merge primary + secondary languages into one bilingual subtitle file locally.",
      },
      {
        q: "Are members-only, age-restricted, or private YouTube videos supported?",
        a: "No. DokiTool operates strictly in zero-cookie anonymous mode and never accesses your Google account session, so only public YouTube videos and Shorts are supported.",
      },
    ],
    relatedPlatformIds: ["bilibili", "tiktok", "x", "instagram", "douyin"],
  },

  bilibili: {
    id: "bilibili",
    locale: "en",
    displayName: "Bilibili",
    title: "Bilibili Login-Free 1080p DASH & Multi-Part Downloader | DokiTool",
    metaDescription:
      "Zero-cookie Bilibili video parser supporting BV/av URLs, b23.tv short links, multi-part episodes (?p=), and collections. Download progressive MP4 directly in web or unlock login-free 1080p DASH lossless muxing & background multi-part queues via the Chrome MV3 extension.",
    metaKeywords:
      "Bilibili downloader,Bilibili 1080p DASH,Bilibili multi-part downloader,b23.tv,DokiTool",
    ogDescription:
      "Login-free Bilibili parser: web progressive MP4 plus Chrome MV3 extension 1080p DASH lossless muxing (AVC/HEVC/AV1 + 30280 AAC) and multi-part background queues.",
    heroBadge: "Bilibili · Login-Free 1080p DASH · Multi-Part",
    heroH1: "Bilibili Login-Free 1080p DASH & Multi-Part Parser",
    heroDesc:
      "Parse BV/av links, b23.tv short links, multi-part episodes (?p=), and collections with zero login and zero cookies. Download progressive MP4 in the web app, or pair with the official Chrome MV3 extension for login-free 1080p DASH lossless muxing and multi-part streaming queues.",
    inputPlaceholder: "Paste a bilibili.com/video/BV… or b23.tv URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Web Progressive MP4 · Extension for 1080p DASH & Multi-Part Queue",
    maxQualityBadge: "Login-Free 1080p DASH (AVC/HEVC/AV1)",
    mediaTypesLabel: "1080p DASH Video / Standalone M4A Audio / Multi-Part / Collections",
    supportedDomainsNote:
      "Supports bilibili.com (/video/BV…, ?p= episodes, playlists/collections) and b23.tv short links.",
    highlights: [
      {
        title: "Login-Free 1080p DASH Lossless Muxing",
        detail:
          "With the Chrome MV3 extension, isolated zero-cookie DNR rules fetch 1080p video streams (AVC, HEVC, or AV1) plus 30280 AAC audio directly into OPFS and remux them into MP4 with zero re-encoding — or save standalone .m4a audio.",
      },
      {
        title: "Lazy Multi-Part & Collection Background Queues",
        detail:
          "Multi-episode series and collections resolve episodes on demand. Select the exact episodes you want and stream-save them to a subfolder in the background even after closing the side panel.",
      },
      {
        title: "Official CDN Preference Over Slow PCDN",
        detail:
          "Filters unknown third-party PCDN nodes in favor of official CDN mirrors and accelerates transfers with bounded 4-way range workers inside the extension.",
      },
    ],
    honestLimits:
      "Operates strictly without user cookies or Bilibili login; VIP/login-gated 4K, Dolby, HDR, and region-locked bangumi streams are intentionally out of scope.",
    steps: [
      "Copy a Bilibili BV/av video URL, multi-part episode link, or b23.tv mobile share link.",
      "Paste it above and click Start Parsing to inspect episodes, codecs (H.264 / HEVC / AV1), and audio tracks.",
      "Save progressive MP4 directly in web, or delegate 1080p DASH lossless muxing and multi-part batches to the Chrome MV3 extension.",
    ],
    faqs: [
      {
        q: "What is the maximum Bilibili resolution available without logging in?",
        a: "With the official Chrome MV3 extension and DASH enabled, login-free zero-cookie parsing delivers up to 1080p (AVC/HEVC/AV1) video muxed losslessly with 30280 AAC audio. Login/VIP-only 4K or Dolby streams are not promised in anonymous mode.",
      },
      {
        q: "Why is the Chrome extension faster than plain web downloads for Bilibili?",
        a: "Bilibili throttles single-connection progressive streams and enforces Referer checks on DASH tracks. The extension applies zero-cookie scoped Referer rules and concurrent range fetching for reliable full-speed 1080p muxing.",
      },
      {
        q: "Can I selectively download specific episodes from a multi-part video or collection?",
        a: "Yes. Check or uncheck individual episodes; the extension subfolder queue resolves and muxes each selected episode sequentially in the background with no memory ZIP cap.",
      },
      {
        q: "Can I extract audio only from a Bilibili video?",
        a: "Yes. Select Audio Only or the audio attachment track to save the standalone 30280 AAC (.m4a) file directly.",
      },
    ],
    relatedPlatformIds: ["douyin", "youtube", "xiaohongshu", "kuaishou", "weibo"],
  },

  xiaohongshu: {
    id: "xiaohongshu",
    locale: "en",
    displayName: "Xiaohongshu",
    title: "Xiaohongshu (RedNote) Watermark-Free Video, Photo & Live Photo Parser | DokiTool",
    metaDescription:
      "Free pure-web Xiaohongshu (RedNote) downloader with zero cookies. Extract watermark-free videos, full-resolution photo albums, and paired Live Photos (still + motion clip) from xhslink.com, xiaohongshu.com, and rednote.com.",
    metaKeywords:
      "Xiaohongshu downloader,RedNote downloader,Xiaohongshu Live Photo,xhslink.com,watermark-free,DokiTool",
    ogDescription:
      "Pure-web Xiaohongshu (RedNote) parser for watermark-free videos, HD photo albums, and Live Photos with streaming ZIP downloads.",
    heroBadge: "Xiaohongshu (RedNote) · Live Photos · Pure Web",
    heroH1: "Xiaohongshu (RedNote) Video, Album & Live Photo Parser",
    heroDesc:
      "Works straight in your browser with zero login or cookies. Extract watermark-free videos, full-resolution multi-image notes, and paired Live Photos (still + motion video) with streaming ZIP packaging.",
    inputPlaceholder: "Paste an xhslink.com short link or Xiaohongshu / RedNote URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Ready · No Extension Required",
    maxQualityBadge: "Watermark-Free Video / HD Photos / Live Photos",
    mediaTypesLabel: "Video / HD Photo Albums / Live Photos",
    supportedDomainsNote:
      "Supports xiaohongshu.com, xhslink.com mobile share links, and rednote.com public notes.",
    highlights: [
      {
        title: "Paired Live Photo Extraction (Still + Motion)",
        detail:
          "Detects every Live Photo inside a note and separates the high-res still cover from its watermark-free motion clip, letting you save video, still, or both together.",
      },
      {
        title: "Deterministic Fast CDN Mirror Ordering",
        detail:
          "Prioritizes fast direct xhscdn.com mirrors ahead of slower fallback hosts for reliable browser preview and streaming ZIP album downloads.",
      },
      {
        title: "Smart Body-Text Naming for Untitled Notes",
        detail:
          "Automatically derives clean filenames and archive folder names from the opening line of untitled text notes while trimming trailing hashtag clutter.",
      },
    ],
    honestLimits:
      "Desktop web links typically require a valid xsec_token query parameter; copying the xhslink.com share link directly from the Xiaohongshu / RedNote mobile app includes the token automatically. Public notes only.",
    steps: [
      "Open a public note in the Xiaohongshu or RedNote app and copy its xhslink.com share link.",
      "Paste the link above and click Start Parsing to list all videos, photos, and Live Photo pairs.",
      "Download items individually or use streaming ZIP packing directly in your browser.",
    ],
    faqs: [
      {
        q: "Why do some desktop xiaohongshu.com links fail if copied from the address bar?",
        a: "Xiaohongshu validates an xsec_token query token on desktop detail URLs. Mobile app xhslink.com share links embed a valid token automatically and give the highest success rate.",
      },
      {
        q: "How are Xiaohongshu Live Photos saved?",
        a: "Each Live Photo exposes both its full-resolution still image and watermark-free MP4 motion video so you can save either component or download the complete pair.",
      },
      {
        q: "Do I need a browser extension for Xiaohongshu photo albums?",
        a: "No. Pure web streaming ZIP downloads handle full multi-image notes directly; the Chrome MV3 extension is optional if you prefer direct subfolder downloads.",
      },
      {
        q: "Does DokiTool support rednote.com links too?",
        a: "Yes — rednote.com, xiaohongshu.com, and xhslink.com links are all supported with zero login or cookies.",
      },
    ],
    relatedPlatformIds: ["douyin", "kuaishou", "pinterest", "instagram", "bilibili"],
  },

  kuaishou: {
    id: "kuaishou",
    locale: "en",
    displayName: "Kuaishou",
    title: "Kuaishou Watermark-Free Video & Photo Album Parser | DokiTool",
    metaDescription:
      "Pure-web zero-cookie Kuaishou video and photo album downloader. Automatically resolves v.kuaishou.com short links and mobile share text for watermark-free browser-direct downloads.",
    metaKeywords:
      "Kuaishou downloader,Kuaishou watermark-free video,v.kuaishou.com,DokiTool",
    ogDescription:
      "Pure-web Kuaishou parser for watermark-free HD videos and photo albums with automatic v.kuaishou.com short-link resolution.",
    heroBadge: "Kuaishou · Watermark-Free · Pure Web Ready",
    heroH1: "Kuaishou Watermark-Free Video & Album Parser",
    heroDesc:
      "Zero installation and zero login required. Paste Kuaishou app share text, v.kuaishou.com short links, or web URLs to extract watermark-free HD videos and multi-image albums straight to your browser.",
    inputPlaceholder: "Paste Kuaishou share text or a v.kuaishou.com / kuaishou.com URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Ready · No Extension Required",
    maxQualityBadge: "Watermark-Free HD Video & Photo Albums",
    mediaTypesLabel: "Watermark-Free Video / Photo Albums",
    supportedDomainsNote:
      "Supports kuaishou.com, v.kuaishou.com short links, and standard mobile share redirects.",
    highlights: [
      {
        title: "Automatic Short-Link & Share-Text Extraction",
        detail:
          "Paste the raw share snippet copied from Kuaishou mobile; DokiTool automatically extracts the URL and normalizes mobile redirect hosts safely.",
      },
      {
        title: "Direct Browser Downloads & Streaming ZIP",
        detail:
          "Preview and download watermark-free MP4 videos directly or pack entire Kuaishou photo albums into a streaming ZIP archive in memory-safe pure web mode.",
      },
      {
        title: "Zero Cookies, Zero Server Media Proxy",
        detail:
          "Media transfers run straight from upstream CDNs to your browser without touching user accounts or cookies.",
      },
    ],
    honestLimits:
      "Supports public Kuaishou posts only; private posts, live replays, and login-gated content are excluded.",
    steps: [
      "Copy the share link or share text from any public Kuaishou video or photo post.",
      "Paste it above and click Start Parsing to resolve redirects and fetch watermark-free links.",
      "Download the video directly or pack all album photos into a ZIP file.",
    ],
    faqs: [
      {
        q: "Can I download Kuaishou videos in the browser without installing an extension?",
        a: "Yes. Both watermark-free videos and photo albums download directly in the web app without an extension or account login.",
      },
      {
        q: "Are v.kuaishou.com mobile share links supported?",
        a: "Yes. Mobile short links and surrounding share text are automatically detected and safely resolved.",
      },
      {
        q: "Can multi-image Kuaishou posts be downloaded all at once?",
        a: "Yes. Click Download All to pack every high-resolution photo into a streaming ZIP archive locally.",
      },
      {
        q: "Why might a Kuaishou link fail to parse?",
        a: "Verify the post is public and has not been removed. If routing through an overseas VPN, switch to split routing for domestic CDNs.",
      },
    ],
    relatedPlatformIds: ["douyin", "xiaohongshu", "bilibili", "toutiao", "pipixia"],
  },

  toutiao: {
    id: "toutiao",
    locale: "en",
    displayName: "Toutiao",
    title: "Toutiao Public Video Parser & MP4 Downloader | DokiTool",
    metaDescription:
      "Zero-cookie Toutiao video parser extracting public video qualities with automatic .mp4 filename inference. Open and save in web or use the Chrome MV3 extension for one-click named downloads.",
    metaKeywords: "Toutiao video downloader,toutiao.com parser,DokiTool",
    ogDescription:
      "Parse public Toutiao videos with ephemeral anonymous sessions, automatic .mp4 naming, and one-click Chrome extension downloads.",
    heroBadge: "Toutiao · Public Video Parser · Zero Cookie",
    heroH1: "Toutiao Public Video Parser & Downloader",
    heroDesc:
      "Parses public Toutiao videos using ephemeral zero-user-cookie sessions and automatically assigns .mp4 filenames for extensionless CDN URLs. Open directly in web or use the official Chrome MV3 extension for one-click named saves.",
    inputPlaceholder: "Paste a toutiao.com/video/… share URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Web Direct Save · Extension for One-Click Auto-Named MP4",
    maxQualityBadge: "Multi-Quality Original MP4",
    mediaTypesLabel: "Public Video (MP4)",
    supportedDomainsNote:
      "Supports toutiao.com, m.toutiao.com video pages, and toutiaoimg.com public video shares.",
    highlights: [
      {
        title: "Ephemeral Anonymous Parsing (Zero User Cookies)",
        detail:
          "Extracts public Toutiao video variants without requiring a Toutiao login or collecting any browser cookies.",
      },
      {
        title: "Automatic .mp4 Filename Inference",
        detail:
          "Toutiao video CDN paths often omit file extensions; DokiTool detects the media container and outputs clean .mp4 filenames automatically.",
      },
      {
        title: "One-Click Background Save via Chrome Extension",
        detail:
          "Because toutiaovod.com omits cross-origin CORS headers, installing the free Chrome MV3 extension turns manual browser save-as into a single named download click.",
      },
    ],
    honestLimits:
      "Supports public Toutiao video posts only; text-only news articles and paywalled columns are not supported.",
    steps: [
      "Copy the share URL of a public video from the Toutiao app or website.",
      "Paste it above and click Start Parsing to inspect available video qualities.",
      "Save via browser tab or click download with the Chrome MV3 extension connected for automatic .mp4 naming.",
    ],
    faqs: [
      {
        q: "Why does downloading a Toutiao video in plain web open a browser tab instead of auto-saving?",
        a: "Toutiao's CDN (toutiaovod.com) does not send CORS headers, so browsers restrict direct scripted saves. With the official Chrome MV3 extension installed, downloads save directly in one click with proper .mp4 filenames.",
      },
      {
        q: "Are text-only Toutiao news articles supported?",
        a: "No. This parser covers public Toutiao video posts only.",
      },
      {
        q: "Do I need a Toutiao account to use DokiTool?",
        a: "No. Parsing runs with ephemeral anonymous sessions and never touches user cookies.",
      },
      {
        q: "What if a manually saved video lacks the .mp4 extension?",
        a: "Rename the saved file to end in .mp4, or use the Chrome MV3 extension which applies clean .mp4 filenames automatically.",
      },
    ],
    relatedPlatformIds: ["douyin", "kuaishou", "bilibili", "weibo", "pipixia"],
  },

  weibo: {
    id: "weibo",
    locale: "en",
    displayName: "Weibo",
    title: "Weibo Video Parser & Zero-Cookie Extension Direct Downloader | DokiTool",
    metaDescription:
      "Parse public Weibo videos (weibo.com, weibo.cn, /tv/show) without login. Download referer-protected weibocdn.com streams directly via the official zero-cookie Chrome MV3 extension with zero server media proxying.",
    metaKeywords: "Weibo video downloader,weibo.com parser,weibo.cn,DokiTool",
    ogDescription:
      "Login-free Weibo video parser with zero-cookie Chrome MV3 extension DNR rules for referer-protected direct downloads.",
    heroBadge: "Weibo · Zero-Cookie Extension Direct Download",
    heroH1: "Weibo Video Parser & Zero-Cookie Direct Downloader",
    heroDesc:
      "Parse public weibo.com, weibo.cn, and /tv/show video variants with zero user login. Because Weibo enforces strict Referer checks on weibocdn.com, the free Chrome MV3 extension downloads streams directly with zero cookies and zero server media proxying.",
    inputPlaceholder: "Paste a weibo.com, weibo.cn, or /tv/show/… video URL…",
    deliveryMode: "extension-required",
    deliveryBadge: "Requires Chrome MV3 Extension for Referer-Protected Direct Download",
    maxQualityBadge: "Multi-Quality Public Original MP4",
    mediaTypesLabel: "Public Video (Multi-Quality MP4)",
    supportedDomainsNote:
      "Supports weibo.com, m.weibo.cn, weibo.cn, and /tv/show public video links.",
    highlights: [
      {
        title: "Login-Free Anonymous Visitor Parsing",
        detail:
          "Resolves public Weibo video metadata and all available resolutions via an in-memory ephemeral visitor session — zero user cookies required.",
      },
      {
        title: "Scoped DNR Rule 1003 Direct Downloads",
        detail:
          "Weibo media hosts reject plain browser fetches with HTTP 403. The official MV3 extension attaches the expected Referer strictly to its own requests while stripping Cookie and Origin headers.",
      },
      {
        title: "Honest Pure-Web Guidance Without Broken Previews",
        detail:
          "Without the extension, the web page avoids feeding guaranteed-403 links into video tags and clearly lists parsed qualities alongside a one-click extension install guide.",
      },
    ],
    honestLimits:
      "Supports public Weibo video posts only (not image-only galleries or private/follower-only posts). Downloading video files requires the desktop Chrome MV3 extension because DokiTool never proxies media through its server.",
    steps: [
      "Copy a public Weibo video URL (weibo.com, weibo.cn, or /tv/show).",
      "Paste it above and click Start Parsing to inspect available video resolutions.",
      "With the official Chrome MV3 extension connected, click Download for fast zero-cookie direct saving.",
    ],
    faqs: [
      {
        q: "Why does downloading Weibo videos require the Chrome MV3 extension?",
        a: "Weibo's CDN (weibocdn.com) blocks direct cross-origin downloads without its Referer header. Rather than proxying media on a server, DokiTool uses scoped zero-cookie DNR rules inside the official MV3 extension to download directly from your browser.",
      },
      {
        q: "Does the extension use my logged-in Weibo session?",
        a: "Never. DNR Rule 1003 explicitly strips Cookie and Origin headers and applies only to requests initiated by the extension itself.",
      },
      {
        q: "Are /tv/show links and mobile m.weibo.cn URLs supported?",
        a: "Yes. Standard weibo.com status links, /tv/show pages, and mobile weibo.cn links are all supported.",
      },
      {
        q: "Does this support Weibo image-only posts?",
        a: "No. The Weibo parser currently focuses strictly on public video posts.",
      },
    ],
    relatedPlatformIds: ["douyin", "bilibili", "xiaohongshu", "kuaishou", "x"],
  },

  pipixia: {
    id: "pipixia",
    locale: "en",
    displayName: "Pipixia",
    title: "Pipixia Watermark-Free Video & Image Parser | DokiTool",
    metaDescription:
      "Free pure-web Pipixia downloader with zero login or cookies. Extract watermark-free videos and full-resolution images from pipix.com and h5.pipix.com public posts.",
    metaKeywords: "Pipixia downloader,pipix.com,watermark-free video,DokiTool",
    ogDescription:
      "Pure-web Pipixia parser for watermark-free videos and high-resolution images with streaming ZIP support.",
    heroBadge: "Pipixia · Watermark-Free · Pure Web Ready",
    heroH1: "Pipixia Watermark-Free Video & Image Parser",
    heroDesc:
      "Paste a public pipix.com or h5.pipix.com share link to preview and download watermark-free videos and full-resolution images straight in your browser with zero cookies.",
    inputPlaceholder: "Paste an h5.pipix.com or pipix.com share URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Ready · No Extension Required",
    maxQualityBadge: "Watermark-Free Video & HD Images",
    mediaTypesLabel: "Watermark-Free Video / HD Images",
    supportedDomainsNote: "Supports pipix.com and h5.pipix.com public share links.",
    highlights: [
      {
        title: "Direct Watermark-Free Video Extraction",
        detail:
          "Extracts clean original video streams for direct browser preview and one-click saving on desktop or mobile.",
      },
      {
        title: "Streaming ZIP Packing for Image Posts",
        detail:
          "Multi-image Pipixia posts can be saved individually or packed into a local streaming ZIP archive.",
      },
      {
        title: "Zero Cookies, Zero Server Proxy",
        detail:
          "Requires no account login and fetches media directly from upstream CDNs to your device.",
      },
    ],
    honestLimits: "Supports public Pipixia share posts only; deleted or restricted posts cannot be parsed.",
    steps: [
      "Tap Share -> Copy Link on a public Pipixia post.",
      "Paste the URL above and click Start Parsing.",
      "Save the watermark-free video or images directly from the result card.",
    ],
    faqs: [
      {
        q: "Are Pipixia downloads watermark-free?",
        a: "DokiTool selects watermark-free original streams whenever provided by the source; legacy posts with burned-in watermarks return the unmodified source file.",
      },
      {
        q: "Does it support Pipixia multi-image posts?",
        a: "Yes. All images in a post are listed for individual download or streaming ZIP archiving.",
      },
      {
        q: "Is the Chrome extension required for Pipixia?",
        a: "No. Both videos and images download directly in the web app.",
      },
      {
        q: "Can I paste share text containing extra Chinese commentary?",
        a: "Yes. DokiTool automatically extracts the public pipix.com URL from the pasted snippet.",
      },
    ],
    relatedPlatformIds: ["pipigx", "zuiyou", "douyin", "kuaishou", "xiaohongshu"],
  },

  pipigx: {
    id: "pipigx",
    locale: "en",
    displayName: "Pipigx",
    title: "Pipigx Public Short-Video Parser & Downloader | DokiTool",
    metaDescription:
      "Parse public Pipigx short videos from pipigx.com and ippzone.com with multi-route candidate fallbacks. Zero cookies, zero login, web direct save or one-click Chrome extension downloads.",
    metaKeywords: "Pipigx downloader,pipigx.com,ippzone.com,DokiTool",
    ogDescription:
      "Zero-cookie Pipigx video parser supporting pipigx.com and ippzone.com with multi-route direct downloads.",
    heroBadge: "Pipigx · Short Video Parser · Multi-Route",
    heroH1: "Pipigx Public Short-Video Parser & Downloader",
    heroDesc:
      "Supports public pipigx.com and ippzone.com video share links with automatic candidate route fallbacks. Save directly in your browser or use the Chrome MV3 extension for one-click named downloads.",
    inputPlaceholder: "Paste a pipigx.com or ippzone.com share URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Web Direct / Save-As · Extension One-Click Multi-Route",
    maxQualityBadge: "Original Public MP4 Video",
    mediaTypesLabel: "Public Short Video (MP4)",
    supportedDomainsNote:
      "Supports pipigx.com and ippzone.com public mobile and web share links.",
    highlights: [
      {
        title: "Supports Both pipigx.com and ippzone.com",
        detail:
          "Recognizes both primary Pipigx URLs and mobile ippzone.com share links automatically.",
      },
      {
        title: "Multi-Route Candidate Fallbacks",
        detail:
          "Attaches verified fallback routes automatically to keep downloads resilient when an upstream mirror stalls.",
      },
      {
        title: "Zero-Cookie Browser-Direct Architecture",
        detail:
          "No login required and zero server media proxying across web and extension paths.",
      },
    ],
    honestLimits:
      "Supports public video posts only (not image-only posts). In-memory ZIP packing is disabled for this platform; download single videos directly or via extension subfolder saving.",
    steps: [
      "Copy a public video share link from the Pipigx app.",
      "Paste it above and click Start Parsing.",
      "Download the MP4 directly or use the connected Chrome MV3 extension for one-click fallback saving.",
    ],
    faqs: [
      {
        q: "Are ippzone.com mobile links supported?",
        a: "Yes. ippzone.com is an official Pipigx share domain and is supported natively.",
      },
      {
        q: "Why is ZIP packing unavailable for Pipigx videos?",
        a: "Pipigx video hosts enforce cross-origin restrictions that make browser-memory ZIP packing unreliable; direct file download or Chrome extension saving works cleanly instead.",
      },
      {
        q: "Are image-only Pipigx posts supported?",
        a: "No. Currently only public video posts are parsed.",
      },
      {
        q: "Do I need to log in to parse Pipigx links?",
        a: "No. Parsing is completely anonymous and cookie-free.",
      },
    ],
    relatedPlatformIds: ["pipixia", "zuiyou", "douyin", "kuaishou", "toutiao"],
  },

  zuiyou: {
    id: "zuiyou",
    locale: "en",
    displayName: "Zuiyou",
    title: "Zuiyou Public Video & Image Parser | DokiTool",
    metaDescription:
      "Zero-cookie Zuiyou media parser supporting izuiyou.com and share.xiaochuankeji.cn public posts. Automatically upgrades media links to HTTPS with pure-web image downloads and video saving.",
    metaKeywords: "Zuiyou downloader,izuiyou.com,share.xiaochuankeji.cn,DokiTool",
    ogDescription:
      "Parse public Zuiyou videos and images from izuiyou.com and share.xiaochuankeji.cn with automatic HTTPS upgrade and zero cookies.",
    heroBadge: "Zuiyou · Video & Images · Auto HTTPS",
    heroH1: "Zuiyou Public Video & Image Parser",
    heroDesc:
      "Extract videos and high-resolution images from public izuiyou.com and share.xiaochuankeji.cn links with automatic HTTPS media upgrades. Download images straight in web and videos via browser save or the Chrome MV3 extension.",
    inputPlaceholder: "Paste an izuiyou.com or share.xiaochuankeji.cn share URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Web Direct Images · Video via Save-As or Chrome Extension",
    maxQualityBadge: "HD Images & Original Public Video",
    mediaTypesLabel: "Public Video / HD Images",
    supportedDomainsNote:
      "Supports izuiyou.com and the exact share host share.xiaochuankeji.cn.",
    highlights: [
      {
        title: "Automatic HTTPS Media Upgrade",
        detail:
          "Upgrades legacy HTTP media URLs returned by Zuiyou to HTTPS cleanly so modern browsers preview and download without mixed-content warnings.",
      },
      {
        title: "Exact Share Host Allowlist",
        detail:
          "Matches izuiyou.com and exact share.xiaochuankeji.cn links while preserving tight anti-SSRF host boundaries.",
      },
      {
        title: "Optimal Delivery for Photos & Videos",
        detail:
          "Preview, save, or ZIP-pack images directly in the web app, and save videos cleanly in web or one-click via the Chrome MV3 extension.",
      },
    ],
    honestLimits:
      "Supports public Zuiyou posts on izuiyou.com and exact share.xiaochuankeji.cn only; private or deleted posts are unavailable.",
    steps: [
      "Copy a public share link from the Zuiyou app (izuiyou.com or share.xiaochuankeji.cn).",
      "Paste it above and click Start Parsing.",
      "Save images directly or download videos via browser save / Chrome extension.",
    ],
    faqs: [
      {
        q: "Are share.xiaochuankeji.cn links from the Zuiyou app supported?",
        a: "Yes. share.xiaochuankeji.cn is explicitly supported as an exact official share host.",
      },
      {
        q: "How do image and video downloads differ on Zuiyou?",
        a: "Images support direct pure-web download and ZIP packing; videos can be saved directly or one-click downloaded with automatic naming via the Chrome MV3 extension.",
      },
      {
        q: "Does parsing Zuiyou require an account?",
        a: "No. Everything runs without login or cookies.",
      },
      {
        q: "Are multi-image Zuiyou posts fully extracted?",
        a: "Yes. Every image attached to the post is returned in order for single or ZIP download.",
      },
    ],
    relatedPlatformIds: ["pipixia", "pipigx", "douyin", "kuaishou", "xiaohongshu"],
  },

  pinterest: {
    id: "pinterest",
    locale: "en",
    displayName: "Pinterest",
    title: "Pinterest Original Image, Story Pin & Adaptive HLS Video Downloader | DokiTool",
    metaDescription:
      "Parse public Pinterest pins across pinterest.com, pin.it, and 9 regional domains. Extract full-resolution originals, multi-page Story/Idea Pins, progressive MP4s, and lossless MP4 remuxed from v1.pinimg.com adaptive HLS via the Chrome MV3 extension.",
    metaKeywords:
      "Pinterest image downloader,Pinterest video downloader,Pinterest HLS to MP4,pin.it,DokiTool",
    ogDescription:
      "Extract Pinterest originals, multi-page Story Pins, and lossless adaptive HLS MP4 videos across pin.it and 9 regional domains.",
    heroBadge: "Pinterest · Originals / Story Pins / HLS MP4",
    heroH1: "Pinterest Original Image, Story Pin & Video Parser",
    heroDesc:
      "Extract full-resolution originals images, multi-page Story/Idea Pins, and videos from pinterest.com, pin.it, and 9 regional domains. Pair with the free Chrome MV3 extension to remux adaptive HLS streams losslessly into MP4 and batch-save images.",
    inputPlaceholder: "Paste a pinterest.com/pin/… or pin.it short URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Web Single Save · Extension for HLS Lossless MP4 & Batch Images",
    maxQualityBadge: "Full Originals / Lossless HLS-to-MP4",
    mediaTypesLabel: "Original Images / Progressive MP4 / Adaptive HLS / Story Pins",
    supportedDomainsNote:
      "Supports pinterest.com, pin.it, and 9 regional domains (.co.uk, .ca, .jp, .de, .fr, .es, .it, .com.au, .com.mx).",
    highlights: [
      {
        title: "True Originals Resolution — Never Thumbnails",
        detail:
          "Targets Pinterest's full-resolution originals assets and expands multi-page Story/Idea Pins into every individual image or clip.",
      },
      {
        title: "Lossless Adaptive HLS-to-MP4 Remuxing",
        detail:
          "Many Pinterest videos deliver adaptive HLS segments (MPEG-TS / .cmfv on v1.pinimg.com). The official Chrome MV3 extension remuxes them locally via Mediabunny into standard MP4 with zero re-encoding.",
      },
      {
        title: "Global Regional Domains & pin.it Short Links",
        detail:
          "Handles pin.it and 9 regional country domains out of the box with zero login or cookies.",
      },
    ],
    honestLimits:
      "Supports public Pins only (secret boards are unsupported). Because pinimg.com omits CORS headers, batch image downloads and HLS-only video remuxing require the desktop Chrome MV3 extension.",
    steps: [
      "Copy a public Pin URL from pinterest.com, a regional Pinterest site, or a pin.it share link.",
      "Paste it above and click Start Parsing to reveal originals images, Story Pin pages, or video streams.",
      "Save standalone images/MP4s in web, or delegate HLS video remuxing and batch image downloads to the Chrome MV3 extension.",
    ],
    faqs: [
      {
        q: "Why do some Pinterest videos ask for the Chrome MV3 extension?",
        a: "HLS-only Pinterest videos and Idea Pins stream segmented playlists (.m3u8 + TS/.cmfv) rather than a single MP4 file. The official Chrome MV3 extension downloads those segments locally and remuxes them losslessly into a playable MP4.",
      },
      {
        q: "Does DokiTool download full-size Pinterest images or compressed thumbnails?",
        a: "DokiTool extracts Pinterest's full-resolution originals URLs rather than feed thumbnails.",
      },
      {
        q: "Are regional Pinterest URLs like pinterest.jp or pinterest.co.uk supported?",
        a: "Yes — pinterest.com, pin.it, and 9 major regional domains (.co.uk, .ca, .jp, .de, .fr, .es, .it, .com.au, .com.mx) are supported.",
      },
      {
        q: "Can secret boards or private Pins be parsed?",
        a: "No. DokiTool is strictly zero-cookie and parses public Pins only.",
      },
    ],
    relatedPlatformIds: ["instagram", "xiaohongshu", "x", "tumblr", "tiktok"],
  },

  tiktok: {
    id: "tiktok",
    locale: "en",
    displayName: "TikTok",
    title: "TikTok Watermark-Free Video & Photo Mode Parser (Zero-Cookie) | DokiTool",
    metaDescription:
      "Zero-cookie TikTok downloader for watermark-free videos (H.264/HEVC), Photo Mode carousels, and audio across tiktok.com and vm/vt.tiktok.com. Dual native + Chrome MV3 cooperative parsing with DNR direct downloads.",
    metaKeywords:
      "TikTok watermark-free downloader,TikTok Photo Mode downloader,vm.tiktok.com,vt.tiktok.com,DokiTool",
    ogDescription:
      "Watermark-free TikTok video, Photo Mode album, and audio parser with native + Chrome MV3 zero-cookie cooperative parsing.",
    heroBadge: "TikTok · Watermark-Free & Photo Mode · Zero-Cookie",
    heroH1: "TikTok Watermark-Free Video & Photo Mode Parser",
    heroDesc:
      "Extract watermark-free TikTok videos (H.264/HEVC), Photo Mode slideshows, and background audio from tiktok.com, vm.tiktok.com, and vt.tiktok.com. Download Photo Mode albums straight in web, and pair with the free Chrome MV3 extension for zero-cookie cooperative parsing and direct video saves.",
    inputPlaceholder: "Paste a tiktok.com/@…/video/… or vm/vt.tiktok.com URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Web Direct Photos · Chrome Extension Recommended for Video & Co-Parse",
    maxQualityBadge: "Watermark-Free H.264/HEVC & Photo Mode",
    mediaTypesLabel: "Watermark-Free Video / Photo Mode Albums / Audio",
    supportedDomainsNote:
      "Supports tiktok.com (/video/, /photo/, /t/), m.tiktok.com, vm.tiktok.com, and vt.tiktok.com.",
    highlights: [
      {
        title: "Dual Native + Zero-Cookie Extension Cooperative Parsing",
        detail:
          "Parses natively on the server first and seamlessly hands off to the Chrome MV3 extension's isolated zero-cookie co-parser when upstream anti-bot walls throttle datacenter traffic.",
      },
      {
        title: "Zero-Proxy Direct Video Downloads via DNR Rule 1009",
        detail:
          "TikTok video CDNs enforce strict Referer headers. The official MV3 extension injects only the required Referer on its own requests while stripping cookies and Origin — zero server media proxying.",
      },
      {
        title: "Full Photo Mode Carousels & Background Music",
        detail:
          "Extracts every high-resolution image plus the backing audio track from TikTok Photo Mode slideshows, downloadable directly or as a streaming ZIP in pure web.",
      },
    ],
    honestLimits:
      "Supports public TikTok posts only (never bypasses private accounts or login walls). Extension cooperative parsing and direct video downloads require your local network to be able to reach TikTok, and run strictly without user cookies.",
    steps: [
      "Copy any public TikTok video or Photo Mode link (full URL or vm/vt short link).",
      "Paste it above and click Start Parsing to inspect watermark-free qualities or slideshow photos.",
      "Save Photo Mode images directly or as a ZIP in web; connect the free Chrome MV3 extension for one-click direct video downloads.",
    ],
    faqs: [
      {
        q: "Why is the Chrome MV3 extension recommended for TikTok video downloads?",
        a: "TikTok media CDNs block cross-origin browser downloads without a TikTok Referer, and datacenter IPs face periodic WAF blocks. Our zero-cookie MV3 extension handles both cooperative parsing and direct CDN downloads locally with zero server proxying.",
      },
      {
        q: "Does DokiTool support TikTok Photo Mode slideshows?",
        a: "Yes. Photo Mode posts extract every full-resolution watermark-free image along with the audio track, ready for direct browser download or streaming ZIP packing.",
      },
      {
        q: "Does cooperative parsing touch my logged-in TikTok account?",
        a: "Never. All extension co-parse and download rules enforce credentials: omit and strip Cookie and Origin headers.",
      },
      {
        q: "Are vm.tiktok.com and vt.tiktok.com short links supported?",
        a: "Yes — mobile short links and /t/ links are resolved automatically.",
      },
    ],
    relatedPlatformIds: ["douyin", "youtube", "instagram", "x", "pinterest"],
  },

  jimeng: {
    id: "jimeng",
    locale: "en",
    displayName: "Jimeng",
    title: "Jimeng (Dreamina) Original Video & Lossless PNG Parser | DokiTool",
    metaDescription:
      "Zero-cookie Jimeng & Dreamina public media parser supporting jimeng.jianying.com /s/ short links, work detail pages, and dreamina.capcut.com share pages. Download original-quality videos and lossless PNG images directly in pure web.",
    metaKeywords:
      "Jimeng video downloader,Jimeng original PNG,Dreamina downloader,jimeng.jianying.com,dreamina.capcut.com,DokiTool",
    ogDescription:
      "Pure-web zero-cookie parser for Jimeng (Dreamina) public original videos and lossless PNG image sets with automatic /s/ short-link expansion.",
    heroBadge: "Jimeng (Dreamina) · Original Video & Lossless PNG · Pure Web",
    heroH1: "Jimeng & Dreamina Original Video and Lossless Image Parser",
    heroDesc:
      "Parse public Jimeng (jimeng.jianying.com) template videos, AI showcase clips, short videos, single images, and multi-image collections alongside overseas Dreamina (dreamina.capcut.com) share pages. Locks onto highest-quality original video streams and lossless PNGs directly in your browser with no extension required.",
    inputPlaceholder: "Paste a jimeng.jianying.com/s/… or dreamina.capcut.com share URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Direct Download · Zero Login",
    maxQualityBadge: "Original MP4 Video & Lossless PNG",
    mediaTypesLabel: "Original MP4 Video / Lossless PNG / Multi-Image Sets",
    supportedDomainsNote:
      "Exact support for jimeng.jianying.com (/s/ short links, /ai-tool/work-detail/, /activities/ shares) and overseas dreamina.capcut.com share pages.",
    highlights: [
      {
        title: "All 5 Public Work Types & Automatic /s/ Short-Link Expansion",
        detail:
          "Covers template videos, showcase videos, AI short clips, single images, and multi-image collections, automatically expanding /s/ short links into canonical work IDs.",
      },
      {
        title: "Original Quality First with Intact Native Bytes",
        detail:
          "Prioritizes lossless full-resolution PNG images over lossy thumbnails and highest-quality origin video streams with backup CDN failover — zero re-encoding and native metadata preserved untouched.",
      },
      {
        title: "Overseas Dreamina Compatibility in Pure Web",
        detail:
          "Supports dreamina.capcut.com share pages alongside Jimeng CN, delivering direct browser downloads via no-referrer + CORS and streaming ZIP packing with zero extension required.",
      },
    ],
    honestLimits:
      "Supports publicly accessible Jimeng and Dreamina share links only (private drafts and removed items fail closed). Original platform metadata and native content identifiers are preserved untouched; no watermark or AI-label stripping is performed.",
    steps: [
      "Copy any public Jimeng work URL, /s/ short link, or overseas Dreamina share URL.",
      "Paste it above and click Start Parsing to extract original videos or lossless PNG sets.",
      "Preview and save individual files directly in your browser or pack multi-image sets as a ZIP.",
    ],
    faqs: [
      {
        q: "Do I need the Chrome extension or a Jimeng account to download?",
        a: "No. Both Jimeng CN and overseas Dreamina CDNs allow direct browser no-referrer CORS downloads, so pure web works out of the box with zero login.",
      },
      {
        q: "Are Jimeng images downloaded as thumbnails or full lossless PNGs?",
        a: "DokiTool extracts the full-resolution lossless PNG originals returned by the upstream API rather than compressed feed thumbnails.",
      },
      {
        q: "Does it support overseas Dreamina (dreamina.capcut.com) links?",
        a: "Yes. Public dreamina.capcut.com share pages are parsed natively into direct MP4 and cover downloads in the browser.",
      },
      {
        q: "Why do deleted or private draft links return an unavailable notice?",
        a: "DokiTool operates strictly without user login and only parses publicly accessible works, failing closed cleanly when a work is private or removed.",
      },
    ],
    relatedPlatformIds: ["doubao", "douyin", "xiaohongshu", "pinterest", "tiktok"],
  },

  doubao: {
    id: "doubao",
    locale: "en",
    displayName: "Doubao",
    title: "Doubao Public Share Image & AI Video Downloader | DokiTool",
    metaDescription:
      "Login-free Doubao /thread/ share parser for watermark-free original PNG images, vertical posters, Seedance AI videos, and mixed image+video threads. Pure-web direct downloads with user reference isolation and expired signature refresh.",
    metaKeywords:
      "Doubao image downloader,Doubao watermark-free PNG,Doubao video downloader,doubao.com thread,DokiTool",
    ogDescription:
      "Parse public Doubao /thread/ shares into watermark-free PNG originals, Seedance videos, and mixed media albums directly in pure web.",
    heroBadge: "Doubao · Watermark-Free PNG & AI Video · Pure Web",
    heroH1: "Doubao Public Share Image & Video Parser",
    heroDesc:
      "Extract watermark-free original PNG images (including multi-image grids and vertical posters), Seedance AI videos, and mixed image+video creations from public www.doubao.com/thread/ links. Strictly isolates user-uploaded reference images and refreshes expired video URLs automatically in pure web.",
    inputPlaceholder: "Paste a https://www.doubao.com/thread/… public share URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Direct Download · Zero User Login",
    maxQualityBadge: "Native Watermark-Free PNG / 720p–1080p MP4",
    mediaTypesLabel: "Watermark-Free PNG / Seedance Video / Mixed Albums",
    supportedDomainsNote:
      "Exact support for public /thread/ share links on doubao.com and www.doubao.com (excludes document, drive, and podcast share paths).",
    highlights: [
      {
        title: "Watermark-Free Original PNGs & User Reference Isolation",
        detail:
          "Targets native watermark-free PNG originals (image_ori_raw) for AI-generated images and structurally filters out human-uploaded reference attachments so only AI creations are exported.",
      },
      {
        title: "Automatic Expired-Signature & Cold-Node Recovery",
        detail:
          "When historical share snapshots carry expired video URLs, expired posters, or slow cold-node image hosts, the server refreshes fresh direct CDN routes using an isolated anonymous visitor session — zero user login required.",
      },
      {
        title: "Mixed Media Albums & One-Click ZIP Downloads in Pure Web",
        detail:
          "Captures multi-turn mixed image and video threads (up to 30 items), places playable videos first, and supports browser-direct saving or streaming ZIP archiving without installing an extension.",
      },
    ],
    honestLimits:
      "Supports active public /thread/ shares only (expired, revoked, enterprise-internal, text-only, and non-thread document/drive/podcast shares fail closed). When upstream only provides platform-marked video streams, DokiTool delivers the original stream as-is without stripping or altering native marks.",
    steps: [
      "Open a public Doubao share page and copy its https://www.doubao.com/thread/... link.",
      "Paste the link above and click Start Parsing to inspect all AI-generated images and videos.",
      "Download individual watermark-free PNGs and MP4 videos directly in your browser or export the whole set as a ZIP.",
    ],
    faqs: [
      {
        q: "Do I need to log into a Doubao account to use this parser?",
        a: "No. End users never log in and DokiTool never reads browser cookies. Refreshing expired video URLs or cold-node images uses a per-request isolated anonymous visitor session on the server.",
      },
      {
        q: "Will my uploaded reference images in image-to-image threads be included?",
        a: "No. The parser restricts extraction strictly to AI creation blocks and skips human-role attachment blocks and local reference items.",
      },
      {
        q: "Do downloaded Doubao images or videos have watermarks?",
        a: "AI images prioritize native watermark-free PNG originals. Videos follow a native-unmarked-first policy: if upstream only provides platform-marked streams, the original video is delivered as-is without re-encoding or mark removal.",
      },
      {
        q: "Why does a link report that the Doubao share has expired or is unavailable?",
        a: "Revoked or expired shares, enterprise-only links, pure-text threads, and non-/thread/ routes (such as documents, drive files, or podcasts) fail closed with a clear status message.",
      },
    ],
    relatedPlatformIds: ["jimeng", "douyin", "xiaohongshu", "kuaishou", "pinterest"],
  },

  x: {
    id: "x",
    locale: "en",
    displayName: "X (Twitter)",
    title: "X (Twitter) Video, Original Photo & Adaptive HLS MP4 Downloader | DokiTool",
    metaDescription:
      "Zero-cookie X (Twitter) media parser for x.com, twitter.com, and t.co public posts. Download multi-bitrate MP4 videos and original photos in pure web, or remux adaptive HLS (video.twimg.com fMP4) losslessly with the Chrome MV3 extension.",
    metaKeywords: "X video downloader,Twitter video downloader,x.com,twitter.com,DokiTool",
    ogDescription:
      "Parse X (Twitter) multi-bitrate videos, original photos, and adaptive HLS lossless MP4 streams with zero cookies.",
    heroBadge: "X (Twitter) · Video / Photos / HLS MP4",
    heroH1: "X (Twitter) Video & Original Photo Parser",
    heroDesc:
      "Extract multi-bitrate MP4 videos, original multi-photo attachments, and adaptive HLS streams from public x.com, twitter.com, and t.co posts. Progressive MP4s and photos download directly in web; the Chrome MV3 extension unlocks lossless fMP4 HLS remuxing.",
    inputPlaceholder: "Paste an x.com/…/status/…, twitter.com, or t.co URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Pure Web MP4 & Photos · Extension for Adaptive HLS MP4",
    maxQualityBadge: "Highest Bitrate MP4 / Original Photos / Lossless HLS",
    mediaTypesLabel: "Multi-Bitrate Video / Original Photos / Adaptive HLS",
    supportedDomainsNote:
      "Supports x.com, twitter.com public status URLs, and controlled single-hop t.co links.",
    highlights: [
      {
        title: "Fast Two-Tier Zero-Cookie Parsing",
        detail:
          "Uses a fast login-free Syndication path first for instant metadata and falls back to structured extraction for longer or complex media posts.",
      },
      {
        title: "Full Bitrate Selection & Multi-Photo Streaming ZIP",
        detail:
          "Lists every available MP4 resolution/bitrate variant cleanly and packs multi-photo posts into a browser-local streaming ZIP archive.",
      },
      {
        title: "Lossless fMP4 HLS Remuxing & Strict DRM Refusal",
        detail:
          "When video.twimg.com delivers split audio/video fMP4 HLS tracks, the Chrome MV3 extension remuxes them losslessly into MP4 while explicitly rejecting DRM-protected streams.",
      },
    ],
    honestLimits:
      "Supports public posts with native media only; protected accounts, text-only posts, login-gated media, and DRM-encrypted streams are explicitly unsupported.",
    steps: [
      "Copy the URL of a public X (Twitter) post containing video or images.",
      "Paste it above and click Start Parsing to inspect all video bitrates and original photos.",
      "Download progressive MP4s or photos directly in web, or click extension delegation for adaptive HLS lossless MP4 remuxing.",
    ],
    faqs: [
      {
        q: "Can I download X (Twitter) videos and photos without installing an extension?",
        a: "Yes for most posts — progressive MP4 videos and original photos download directly in the web app. Only split audio/video adaptive HLS posts require the free Chrome MV3 extension for local lossless MP4 remuxing.",
      },
      {
        q: "Do legacy twitter.com links and t.co short links work?",
        a: "Yes. Both x.com and twitter.com status links plus single-hop t.co links pointing to public posts are supported.",
      },
      {
        q: "Why does a post say no media was found?",
        a: "Text-only tweets, polls, and external link previews carry no native media attachments. Protected accounts also cannot be accessed in zero-cookie mode.",
      },
      {
        q: "Does DokiTool bypass DRM on encrypted streams?",
        a: "Never. DRM-protected HLS playlists are detected and refused cleanly.",
      },
    ],
    relatedPlatformIds: ["youtube", "instagram", "tiktok", "pinterest", "facebook"],
  },

  instagram: {
    id: "instagram",
    locale: "en",
    displayName: "Instagram",
    title: "Instagram Reels, Carousel & DASH Lossless Downloader | DokiTool",
    metaDescription:
      "Three-tier zero-cookie Instagram parser for public Posts, Reels, and multi-item Carousels. Download original photos and progressive MP4 directly in web, or remux high-res DASH Reels losslessly via the Chrome MV3 extension.",
    metaKeywords:
      "Instagram downloader,Instagram Reels downloader,Instagram carousel downloader,instagram.com,DokiTool",
    ogDescription:
      "Zero-cookie Instagram parser for public Posts, Reels, and Carousels — pure web direct saves plus Chrome MV3 DASH lossless muxing.",
    heroBadge: "Instagram · Reels / Carousels / DASH Mux",
    heroH1: "Instagram Reels & Carousel Media Parser",
    heroDesc:
      "Parse public Instagram Posts, Reels, and multi-item Carousels through a three-tier zero-cookie engine. Download photos and progressive MP4s directly in your browser, or use the official Chrome MV3 extension for lossless DASH video+audio muxing.",
    inputPlaceholder: "Paste an instagram.com/p/…, /reel/…, or instagr.am URL…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "Pure Web Photos & MP4 · Extension for Split DASH Lossless Mux",
    maxQualityBadge: "Original Photos / Reels MP4 / Lossless DASH",
    mediaTypesLabel: "Reels Video / Single & Carousel Photos / Split DASH Mux",
    supportedDomainsNote:
      "Supports instagram.com (/p/, /reel/, /reels/, /tv/) and instagr.am public links.",
    highlights: [
      {
        title: "Three-Tier Zero-Cookie Extraction Engine",
        detail:
          "Combines structured extraction, public embed, and GraphQL fallbacks without ever requesting your Instagram login or session cookies.",
      },
      {
        title: "Complete Multi-Item Carousel Expansion",
        detail:
          "Unpacks mixed photo-and-video Carousel posts in order with single-item downloads and browser-native streaming ZIP archiving.",
      },
      {
        title: "Automatic Split DASH Audio+Video Lossless Muxing",
        detail:
          "When high-resolution Reels arrive as separate video and audio DASH streams, the Chrome MV3 extension pairs and muxes them losslessly into MP4 locally in OPFS.",
      },
    ],
    honestLimits:
      "Supports public Posts and Reels only. Private accounts and Stories require authenticated Instagram cookies and are intentionally unsupported under DokiTool's zero-cookie guarantee.",
    steps: [
      "Copy the URL of a public Instagram Post or Reel.",
      "Paste it above and click Start Parsing to inspect all Carousel photos and video tracks.",
      "Save photos, ZIP archives, or progressive MP4s directly in web, or delegate split DASH Reels to the Chrome MV3 extension.",
    ],
    faqs: [
      {
        q: "Are Instagram Stories or private accounts supported?",
        a: "No. Instagram requires authenticated account cookies for Stories and private accounts, and DokiTool operates strictly in zero-cookie mode for public Posts and Reels only.",
      },
      {
        q: "Can a mixed photo-and-video Carousel post be extracted completely?",
        a: "Yes. Every image and video slide in a public Carousel is listed for individual or archive download.",
      },
      {
        q: "When is the Chrome MV3 extension needed for Instagram?",
        a: "Photos and progressive MP4 videos download directly in pure web. When a Reel exposes higher-quality split DASH video and audio tracks, the extension remuxes them losslessly in your browser.",
      },
      {
        q: "Will parsing Instagram links put my personal IG account at risk?",
        a: "No. DokiTool never logs in or reads your Instagram cookies, keeping your account completely isolated.",
      },
    ],
    relatedPlatformIds: ["tiktok", "x", "pinterest", "youtube", "facebook"],
  },

  facebook: {
    id: "facebook",
    locale: "en",
    displayName: "Facebook",
    title: "Facebook Public Video & Reels Downloader (Pure Web) | DokiTool",
    metaDescription:
      "Zero-cookie Facebook public video and Reels parser supporting facebook.com, m.facebook.com, web.facebook.com, and fb.watch. Browser-direct MP4 downloads from fbcdn.net with zero server media proxying.",
    metaKeywords: "Facebook video downloader,Facebook Reels downloader,fb.watch,DokiTool",
    ogDescription:
      "Parse public Facebook videos and Reels with zero cookies and browser-direct MP4 downloads.",
    heroBadge: "Facebook · Public Videos & Reels · Pure Web",
    heroH1: "Facebook Public Video & Reels Parser",
    heroDesc:
      "Parse public videos and Reels from www.facebook.com, m.facebook.com, web.facebook.com, and fb.watch without logging in, and save progressive MP4 files directly from fbcdn.net in your browser.",
    inputPlaceholder: "Paste a facebook.com/watch, /reel/…, or fb.watch URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Ready · Optional Extension Queue",
    maxQualityBadge: "Public HD / SD MP4",
    mediaTypesLabel: "Public Videos / Reels (MP4)",
    supportedDomainsNote:
      "Supports exact hosts www.facebook.com, facebook.com, m.facebook.com, web.facebook.com, and fb.watch.",
    highlights: [
      {
        title: "Public Watch Videos & Reels Quality Selection",
        detail:
          "Surfaces available progressive MP4 variants (HD/SD) with audio included for direct preview and browser download.",
      },
      {
        title: "Exact-Host Security Allowlist",
        detail:
          "Strictly scopes parsing to official entry hosts without opening arbitrary wildcard subdomains.",
      },
      {
        title: "Pure Web Direct Saves With Zero Media Proxying",
        detail:
          "Downloads stream directly from fbcdn.net to your browser; connect the optional Chrome MV3 extension for background queuing.",
      },
    ],
    honestLimits:
      "Supports public videos and Reels only (private groups and friends-only posts are unsupported). If an fb.watch short link hits a regional redirect gate, open it once in your browser and paste the expanded facebook.com URL instead.",
    steps: [
      "Copy the URL of a public Facebook video or Reel.",
      "If an fb.watch short link is blocked upstream, open it in a tab and copy the expanded facebook.com URL.",
      "Click Start Parsing, choose your quality, and download the MP4 directly.",
    ],
    faqs: [
      {
        q: "Why should I expand fb.watch links if parsing is blocked?",
        a: "Some fb.watch short links redirect anonymous cross-region requests to a login wall. Opening the link in your browser and pasting the canonical facebook.com video URL usually resolves cleanly.",
      },
      {
        q: "Can private group or friends-only Facebook videos be downloaded?",
        a: "No. DokiTool runs strictly without user cookies and only parses public Facebook videos and Reels.",
      },
      {
        q: "Do I need an extension to download Facebook videos?",
        a: "No. Public progressive MP4 videos download directly in pure web.",
      },
      {
        q: "Do downloaded Facebook videos include audio?",
        a: "Yes — DokiTool prioritizes audible complete progressive MP4 files by default.",
      },
    ],
    relatedPlatformIds: ["instagram", "x", "youtube", "tiktok", "tumblr"],
  },

  tumblr: {
    id: "tumblr",
    locale: "en",
    displayName: "Tumblr",
    title: "Tumblr Public Video Post Parser & MP4 Downloader | DokiTool",
    metaDescription:
      "Zero-cookie Tumblr video downloader supporting tumblr.com and custom *.tumblr.com blog subdomains (up to 4 videos per post). Pure-web browser-direct MP4 downloads with zero server proxying.",
    metaKeywords: "Tumblr video downloader,tumblr.com parser,DokiTool",
    ogDescription:
      "Parse public Tumblr video posts across tumblr.com and custom blog subdomains with browser-direct MP4 downloads.",
    heroBadge: "Tumblr · Public Video Posts · Pure Web",
    heroH1: "Tumblr Public Video Post Parser & Downloader",
    heroDesc:
      "Extract MP4 videos from public tumblr.com and custom *.tumblr.com blog posts (up to 4 videos per post) with zero login, zero cookies, and browser-direct downloads.",
    inputPlaceholder: "Paste a tumblr.com or <blog>.tumblr.com public video post URL…",
    deliveryMode: "pure-web",
    deliveryBadge: "Pure Web Ready · Optional Extension Queue",
    maxQualityBadge: "Original Public MP4 (Multi-Video Posts)",
    mediaTypesLabel: "Public Video (MP4)",
    supportedDomainsNote:
      "Supports tumblr.com and public custom blog subdomains (*.tumblr.com).",
    highlights: [
      {
        title: "Supports Main Domain & Custom Blog Subdomains",
        detail:
          "Recognizes both modern tumblr.com/<blog>/<id> URLs and classic <blog>.tumblr.com/post/<id> links cleanly.",
      },
      {
        title: "Multi-Video Post Extraction (Up to 4 Clips)",
        detail:
          "Lists every embedded public MP4 video in a multi-video Tumblr post in order for preview and download.",
      },
      {
        title: "Zero-Cookie Direct MP4 Saves",
        detail:
          "Streams original MP4 files straight from media.tumblr.com to your browser with zero server proxying.",
      },
    ],
    honestLimits:
      "Supports public Tumblr video posts only; login-gated blogs and image-only posts are not supported.",
    steps: [
      "Copy a public Tumblr video post URL (main site or custom blog subdomain).",
      "Paste it above and click Start Parsing.",
      "Preview and download each MP4 clip directly in your browser.",
    ],
    faqs: [
      {
        q: "Are custom <blog>.tumblr.com subdomain links supported?",
        a: "Yes. Both tumblr.com paths and *.tumblr.com custom blog URLs are supported.",
      },
      {
        q: "What if a single Tumblr post contains multiple videos?",
        a: "DokiTool extracts up to 4 public MP4 videos per post so you can preview and save each clip.",
      },
      {
        q: "Is an extension required for Tumblr downloads?",
        a: "No. Public MP4 videos download straight from media.tumblr.com in pure web.",
      },
      {
        q: "Can login-restricted Tumblr blogs be parsed?",
        a: "No. DokiTool runs strictly without cookies and parses public video posts only.",
      },
    ],
    relatedPlatformIds: ["x", "pinterest", "instagram", "facebook", "youtube"],
  },
};
