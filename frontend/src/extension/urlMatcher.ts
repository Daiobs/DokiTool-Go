// Local 18-platform URL matcher & batch text extractor (privacy firewall).
//
// Parity contract:
// Matches ONLY the exact 18 platforms registered in `backend/internal/catalog/catalog.go`
// (`backend/config/platforms.json`, including `zuiyou` exact `share.xiaochuankeji.cn`,
// `jimeng` exact `jimeng.jianying.com` / `dreamina.capcut.com`, `doubao` exact
// `doubao.com` / `www.doubao.com`, `x`, `youtube`, `instagram`, `facebook` exact hosts,
// and `tumblr`).
//
// Any non-supported website, browser internal scheme (`chrome://`, `file://`, `about:`),
// IP literal, userinfo URL, non-standard port, or `snap.dokitool.com` strictly returns `null`
// so browsing history never leaves the browser.

import {
  PLATFORM_DOMAIN_SPECS,
  SUPPORTED_PLATFORM_IDS,
  type PlatformDomainSpec,
  type PlatformId,
} from "../core/platformDomains";
import {
  extractUrlCandidatesFromLine,
  healHardWrappedShareText,
  stripTrailingPunctuation,
} from "../core/urlExtractor";

export {
  PLATFORM_DOMAIN_SPECS,
  SUPPORTED_PLATFORM_IDS,
  type PlatformDomainSpec,
  type PlatformId,
};

export interface MatchedPlatformUrl {
  platform: PlatformId | "generic" | string;
  platformLabel: string;
  url: string;
  dedupeKey: string;
  youtubeVideoId?: string;
  isLikelyFeedOrHome: boolean;
  isGeneric?: boolean;
}

export interface BatchUrlExtractResult {
  items: MatchedPlatformUrl[];
  ignoredLineCount: number;
  duplicateCount: number;
}

const HOSTNAME_SYNTAX = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export const TRACKING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "spm",
  "spm_id_from",
  "vd_source",
  "from_spmid",
  "from",
  "seid",
  "share_source",
  "share_medium",
  "share_plat",
  "share_from",
  "share_session_id",
  "share_tag",
  "share_copy_link",
  "uniquekey",
  "timestamp",
  "fbclid",
  "gclid",
  "igshid",
  "igsh",
  "si",
  "pp",
  "feature",
  "s",
  "t",
  "ref_src",
  "ref_url",
  "app",
  "is_from_webapp",
  "sender_device",
  "web_id",
  "ug_source",
  "ug_btm",
  "enter_from",
  "xsec_source",
]);

function isTrackingParam(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower);
}

function isIpLiteralOrInvalidHost(host: string): boolean {
  if (!host || host.length > 253) return true;
  if (host.startsWith("[") || host.includes(":") || host.includes("..")) {
    return true;
  }
  if (!HOSTNAME_SYNTAX.test(host)) {
    return true;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || /^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  return false;
}

function validateAndParseHttpUrl(raw: string): URL | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return null;

  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x5c /* '\\' */) {
      return null;
    }
  }

  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx <= 0) return null;
  const rawScheme = trimmed.slice(0, schemeIdx).toLowerCase();
  if (rawScheme !== "http" && rawScheme !== "https") {
    return null;
  }

  const afterScheme = trimmed.slice(schemeIdx + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart >= 0 ? afterScheme.slice(0, pathStart) : afterScheme;
  if (!authority || authority.includes("@") || authority.endsWith(":")) {
    return null;
  }

  // Enforce standard port if explicitly written in raw authority
  const colonIdx = authority.lastIndexOf(":");
  if (colonIdx >= 0) {
    const portStr = authority.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (
      (rawScheme === "https" && portNum !== 443) ||
      (rawScheme === "http" && portNum !== 80)
    ) {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password || parsed.port !== "") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (isIpLiteralOrInvalidHost(host) || host === "snap.dokitool.com") {
    return null;
  }

  // Strip fragment so normalized URLs never trip backend fragment checks
  parsed.hash = "";
  return parsed;
}

function lookupPlatformSpec(host: string): PlatformDomainSpec | null {
  for (const spec of PLATFORM_DOMAIN_SPECS) {
    if (spec.exactDomains?.includes(host)) {
      return spec;
    }
    if (
      spec.domains?.some(
        (domain) => host === domain || host.endsWith(`.${domain}`),
      )
    ) {
      return spec;
    }
  }
  return null;
}

function splitPathSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractYouTubeId(url: URL): string | undefined {
  const host = url.hostname.toLowerCase();
  const segments = splitPathSegments(url.pathname);
  let candidate = "";

  if (host === "youtu.be" || host === "www.youtu.be") {
    if (segments.length >= 1) {
      candidate = segments[0];
    }
  } else if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    if (segments.length === 1 && segments[0].toLowerCase() === "watch") {
      candidate = url.searchParams.get("v") ?? "";
    } else if (
      segments.length >= 2 &&
      ["shorts", "embed", "live", "v"].includes(segments[0].toLowerCase())
    ) {
      candidate = segments[1];
    }
  }

  return YOUTUBE_VIDEO_ID_RE.test(candidate) ? candidate : undefined;
}

function fallbackDedupeKey(platform: PlatformId | "generic", url: URL): string {
  const host = url.hostname.toLowerCase();
  const cleanPath =
    url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : "/";
  const keptParams: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    // Strip tracking noise and volatile tokens like xsec_token ONLY in dedupeKey
    // (the full `matched.url` retains `xsec_token` intact for backend parsing).
    if (!isTrackingParam(key) && key !== "xsec_token") {
      keptParams.push([key, value]);
    }
  });
  keptParams.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  const queryPart = keptParams.length
    ? `?${keptParams
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&")}`
    : "";
  return `${platform}:url:${host}${cleanPath}${queryPart}`;
}

function analyzePlatformDetails(
  platform: PlatformId,
  url: URL,
): {
  dedupeKey: string;
  youtubeVideoId?: string;
  isLikelyFeedOrHome: boolean;
} {
  const host = url.hostname.toLowerCase();
  const segments = splitPathSegments(url.pathname);

  switch (platform) {
    case "youtube": {
      const youtubeVideoId = extractYouTubeId(url);
      if (youtubeVideoId) {
        return {
          dedupeKey: `youtube:video:${youtubeVideoId}`,
          youtubeVideoId,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "douyin": {
      const modalId = url.searchParams.get("modal_id")?.trim() ?? "";
      if (/^\d{1,25}$/.test(modalId)) {
        return {
          dedupeKey: `douyin:item:${modalId}`,
          isLikelyFeedOrHome: false,
        };
      }
      const vid = url.searchParams.get("vid")?.trim() ?? "";
      if (/^\d{1,25}$/.test(vid)) {
        return {
          dedupeKey: `douyin:item:${vid}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 2 &&
        ["video", "note", "slides"].includes(segments[0].toLowerCase())
      ) {
        const directMatch = /^(\d{1,25})(?:\.html)?$/i.exec(segments[1]);
        if (directMatch) {
          return {
            dedupeKey: `douyin:item:${directMatch[1]}`,
            isLikelyFeedOrHome: false,
          };
        }
      }
      if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "share" &&
        ["video", "note", "slides"].includes(segments[1].toLowerCase())
      ) {
        const shareMatch = /^(\d{1,25})(?:\.html)?$/i.exec(segments[2]);
        if (shareMatch) {
          return {
            dedupeKey: `douyin:item:${shareMatch[1]}`,
            isLikelyFeedOrHome: false,
          };
        }
      }
      if (host === "v.douyin.com" && segments.length >= 1) {
        return {
          dedupeKey: `douyin:short:${segments[0]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "bilibili": {
      if (host === "b23.tv" || host.endsWith(".b23.tv")) {
        if (segments.length >= 1) {
          return {
            dedupeKey: `bilibili:short:${segments[0]}`,
            isLikelyFeedOrHome: false,
          };
        }
        return {
          dedupeKey: fallbackDedupeKey(platform, url),
          isLikelyFeedOrHome: true,
        };
      }
      if (
        segments.length >= 2 &&
        segments[0].toLowerCase() === "video" &&
        /^(?:BV[A-Za-z0-9]{10}|av\d+)$/i.test(segments[1])
      ) {
        const rawId = segments[1].toLowerCase().startsWith("bv")
          ? `BV${segments[1].slice(2)}`
          : segments[1].toLowerCase();
        const rawPage = url.searchParams.get("p")?.trim() ?? "";
        const page = /^[1-9]\d*$/.test(rawPage) ? rawPage : "1";
        return {
          dedupeKey: `bilibili:video:${rawId}:p=${page}`,
          isLikelyFeedOrHome: false,
        };
      }
      const bvidParam = url.searchParams.get("bvid")?.trim() ?? "";
      if (/^BV[A-Za-z0-9]{10}$/i.test(bvidParam)) {
        const rawId = `BV${bvidParam.slice(2)}`;
        const rawPage = url.searchParams.get("p")?.trim() ?? "";
        const page = /^[1-9]\d*$/.test(rawPage) ? rawPage : "1";
        return {
          dedupeKey: `bilibili:video:${rawId}:p=${page}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "xiaohongshu": {
      if (host === "xhslink.com" || host.endsWith(".xhslink.com")) {
        if (segments.length >= 1) {
          return {
            dedupeKey: `xiaohongshu:short:${segments.join("/")}`,
            isLikelyFeedOrHome: false,
          };
        }
        return {
          dedupeKey: fallbackDedupeKey(platform, url),
          isLikelyFeedOrHome: true,
        };
      }
      // /explore/<noteId>, /note/<noteId>, /item/<noteId>, /discovery/item/<noteId>, or /user/profile/<uid>/<noteId>
      let noteId = "";
      if (
        segments.length >= 2 &&
        ["explore", "note", "item"].includes(segments[0].toLowerCase())
      ) {
        noteId = segments[1];
      } else if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "discovery" &&
        segments[1].toLowerCase() === "item"
      ) {
        noteId = segments[2];
      } else if (
        segments.length >= 4 &&
        segments[0].toLowerCase() === "user" &&
        segments[1].toLowerCase() === "profile"
      ) {
        noteId = segments[3];
      }
      if (/^[A-Za-z0-9_-]{4,40}$/.test(noteId)) {
        return {
          dedupeKey: `xiaohongshu:note:${noteId}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "weibo": {
      const fidParam = url.searchParams.get("fid")?.trim() ?? "";
      if (/^\d{1,8}:(?:\d{16,24}|[a-fA-F0-9]{32})$/.test(fidParam)) {
        return {
          dedupeKey: `weibo:video:${fidParam}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 3 &&
        segments[0] === "tv" &&
        (segments[1] === "show" || segments[1] === "v")
      ) {
        return {
          dedupeKey: `weibo:video:${segments[2]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length === 2 &&
        ((host === "m.weibo.cn" &&
          (segments[0] === "status" || segments[0] === "detail")) ||
          ((host === "weibo.com" || host === "www.weibo.com") &&
            /^\d+$/.test(segments[0]))) &&
        /^[A-Za-z0-9]{1,32}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `weibo:status:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "x": {
      if (host === "t.co" || host.endsWith(".t.co")) {
        if (segments.length >= 1) {
          return {
            dedupeKey: `x:short:${segments[0]}`,
            isLikelyFeedOrHome: false,
          };
        }
        return {
          dedupeKey: fallbackDedupeKey(platform, url),
          isLikelyFeedOrHome: true,
        };
      }
      const statusIdx = segments.findIndex(
        (seg) => seg.toLowerCase() === "status",
      );
      if (
        statusIdx >= 1 &&
        segments[statusIdx + 1] &&
        /^\d{1,25}$/.test(segments[statusIdx + 1])
      ) {
        return {
          dedupeKey: `x:status:${segments[statusIdx + 1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "instagram": {
      const kinds = new Set(["p", "reel", "reels", "tv"]);
      let shortcode = "";
      if (segments.length >= 2 && kinds.has(segments[0].toLowerCase())) {
        shortcode = segments[1];
      } else if (
        segments.length >= 3 &&
        kinds.has(segments[1].toLowerCase())
      ) {
        shortcode = segments[2];
      }
      if (/^[A-Za-z0-9_-]{3,40}$/.test(shortcode)) {
        return {
          dedupeKey: `instagram:post:${shortcode}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "kuaishou": {
      if (
        segments.length >= 2 &&
        ["short-video", "long-video", "photo"].includes(
          segments[0].toLowerCase(),
        ) &&
        /^[A-Za-z0-9_-]+$/.test(segments[1])
      ) {
        return {
          dedupeKey: `kuaishou:item:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "fw" &&
        segments[1].toLowerCase() === "photo" &&
        /^[A-Za-z0-9_-]+$/.test(segments[2])
      ) {
        return {
          dedupeKey: `kuaishou:item:${segments[2]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 2 &&
        (segments[0] === "f" || segments[0] === "s") &&
        /^[A-Za-z0-9_-]+$/.test(segments[1])
      ) {
        return {
          dedupeKey: `kuaishou:share:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (host === "v.kuaishou.com" && segments.length >= 1) {
        return {
          dedupeKey: `kuaishou:short:${segments[0]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "toutiao": {
      if (
        segments.length >= 2 &&
        ["video", "article", "w", "item", "group"].includes(
          segments[0].toLowerCase(),
        ) &&
        /^\d{1,25}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `toutiao:item:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (segments.length >= 1 && /^[ai]\d{1,25}$/i.test(segments[0])) {
        return {
          dedupeKey: `toutiao:item:${segments[0].slice(1)}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 2 &&
        segments[0].toLowerCase() === "is" &&
        /^[A-Za-z0-9_-]{3,40}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `toutiao:short:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      const toutiaoQueryId =
        url.searchParams.get("group_id")?.trim() ||
        url.searchParams.get("item_id")?.trim() ||
        "";
      if (/^\d{1,25}$/.test(toutiaoQueryId)) {
        return {
          dedupeKey: `toutiao:item:${toutiaoQueryId}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "pipixia": {
      if (
        segments.length >= 2 &&
        (segments[0] === "item" ||
          (segments[0] === "ppx" && segments[1] === "item"))
      ) {
        const id = segments[0] === "ppx" ? segments[2] : segments[1];
        if (id && /^\d{1,25}$/.test(id)) {
          return {
            dedupeKey: `pipixia:item:${id}`,
            isLikelyFeedOrHome: false,
          };
        }
      }
      const pipixiaItemId = url.searchParams.get("item_id")?.trim() ?? "";
      if (/^\d{1,25}$/.test(pipixiaItemId)) {
        return {
          dedupeKey: `pipixia:item:${pipixiaItemId}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (segments.length >= 2 && segments[0] === "s") {
        return {
          dedupeKey: `pipixia:short:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: segments.length === 0,
      };
    }

    case "pipigx": {
      const pid = url.searchParams.get("pid")?.trim() ?? "";
      if (/^\d{1,25}$/.test(pid)) {
        return {
          dedupeKey: `pipigx:post:${pid}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 3 &&
        segments[0] === "pp" &&
        segments[1] === "post" &&
        /^\d{1,25}$/.test(segments[2])
      ) {
        return {
          dedupeKey: `pipigx:post:${segments[2]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: segments.length === 0,
      };
    }

    case "zuiyou": {
      const pid = url.searchParams.get("pid")?.trim() ?? "";
      if (/^\d{1,25}$/.test(pid)) {
        return {
          dedupeKey: `zuiyou:post:${pid}`,
          isLikelyFeedOrHome: false,
        };
      }
      const detailIdx = segments.findIndex(
        (seg) => seg.toLowerCase() === "detail",
      );
      if (
        detailIdx >= 0 &&
        segments[detailIdx + 1] &&
        /^\d{1,25}$/.test(segments[detailIdx + 1])
      ) {
        return {
          dedupeKey: `zuiyou:post:${segments[detailIdx + 1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 2 &&
        segments[0].toLowerCase() === "post" &&
        /^\d{1,25}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `zuiyou:post:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: segments.length === 0,
      };
    }

    case "facebook": {
      if (host === "fb.watch") {
        return {
          dedupeKey:
            segments.length >= 1
              ? `facebook:short:${segments[0]}`
              : fallbackDedupeKey(platform, url),
          isLikelyFeedOrHome: segments.length === 0,
        };
      }
      const watchV = url.searchParams.get("v")?.trim() ?? "";
      if (
        segments.length >= 1 &&
        ["watch", "video.php"].includes(segments[0].toLowerCase()) &&
        /^\d{1,25}$/.test(watchV)
      ) {
        return {
          dedupeKey: `facebook:video:${watchV}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "share" &&
        ["v", "r"].includes(segments[1].toLowerCase()) &&
        /^[A-Za-z0-9_-]{3,64}$/.test(segments[2])
      ) {
        return {
          dedupeKey: `facebook:share:${segments[1].toLowerCase()}:${segments[2]}`,
          isLikelyFeedOrHome: false,
        };
      }
      const reelIdx = segments.findIndex((s) =>
        ["reel", "videos"].includes(s.toLowerCase()),
      );
      if (reelIdx >= 0 && segments[reelIdx + 1]) {
        const rawVideoSeg = segments[reelIdx + 1];
        const videoId =
          !/^\d+$/.test(rawVideoSeg) &&
          segments[reelIdx + 2] &&
          /^\d{1,25}$/.test(segments[reelIdx + 2])
            ? segments[reelIdx + 2]
            : rawVideoSeg;
        return {
          dedupeKey: `facebook:video:${videoId}`,
          isLikelyFeedOrHome: false,
        };
      }
      const postsIdx = segments.findIndex((s) => s.toLowerCase() === "posts");
      if (postsIdx >= 1 && segments[postsIdx + 1]) {
        return {
          dedupeKey: `facebook:post:${segments[postsIdx + 1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      const storyFbid = url.searchParams.get("story_fbid")?.trim() ?? "";
      if (
        segments.length >= 1 &&
        ["permalink.php", "story.php"].includes(segments[0].toLowerCase()) &&
        /^[A-Za-z0-9_-]{3,80}$/.test(storyFbid)
      ) {
        return {
          dedupeKey: `facebook:post:${storyFbid}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "pinterest": {
      if (host === "pin.it" || host.endsWith(".pin.it")) {
        if (segments.length >= 1 && /^[A-Za-z0-9_-]{3,32}$/.test(segments[0])) {
          return {
            dedupeKey: `pinterest:short:${segments[0]}`,
            isLikelyFeedOrHome: false,
          };
        }
        return {
          dedupeKey: fallbackDedupeKey(platform, url),
          isLikelyFeedOrHome: true,
        };
      }
      const pinMatch = /^\/pin\/(?:[^/?#]*--)?(\d{5,25})(?:\/|$)/.exec(
        url.pathname,
      );
      if (pinMatch) {
        return {
          dedupeKey: `pinterest:pin:${pinMatch[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "tiktok": {
      if (host === "vm.tiktok.com" || host === "vt.tiktok.com") {
        if (segments.length === 1 && /^[A-Za-z0-9_-]{4,64}$/.test(segments[0])) {
          return {
            dedupeKey: `tiktok:short:${host.slice(0, 2)}:${segments[0]}`,
            isLikelyFeedOrHome: false,
          };
        }
        return {
          dedupeKey: fallbackDedupeKey(platform, url),
          isLikelyFeedOrHome: true,
        };
      }
      if (
        segments.length === 2 &&
        segments[0].toLowerCase() === "t" &&
        /^[A-Za-z0-9_-]{4,64}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `tiktok:short:t:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      const cleanPath = url.pathname.replace(/\/+$/, "");
      const itemMatch =
        /^\/@[^/?#]+\/(?:video|photo)\/(\d{5,25})$/.exec(cleanPath) ||
        /^\/share\/(?:video|photo)\/(\d{5,25})$/.exec(cleanPath) ||
        /^\/(?:embed\/v2|player\/v1)\/(\d{5,25})$/.exec(cleanPath) ||
        /^\/v\/(\d{5,25})(?:\.html)?$/.exec(cleanPath);
      if (itemMatch) {
        return {
          dedupeKey: `tiktok:item:${itemMatch[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "jimeng": {
      const isValidJimengId = (candidate: string): boolean => {
        if (!/^[1-9]\d{14,18}$/.test(candidate)) return false;
        try {
          const parsedId = BigInt(candidate);
          return parsedId > 0n && parsedId <= 9223372036854775807n;
        } catch {
          return false;
        }
      };
      if (
        segments.length === 2 &&
        segments[0].toLowerCase() === "s" &&
        /^[A-Za-z0-9_-]{4,64}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `jimeng:short:${host}:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "ai-tool" &&
        segments[1].toLowerCase() === "work-detail" &&
        isValidJimengId(segments[2])
      ) {
        return {
          dedupeKey: `jimeng:item:${host}:${segments[2]}`,
          isLikelyFeedOrHome: false,
        };
      }
      const pathname = url.pathname;
      if (
        pathname.startsWith("/activities/") ||
        pathname.startsWith("/ai-tool/") ||
        pathname.startsWith("/share")
      ) {
        for (const key of ["id", "item_id", "work_id", "published_item_id"]) {
          const candidate = url.searchParams.get(key)?.trim() ?? "";
          if (isValidJimengId(candidate)) {
            return {
              dedupeKey: `jimeng:item:${host}:${candidate}`,
              isLikelyFeedOrHome: false,
            };
          }
        }
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "doubao": {
      if (
        segments.length === 2 &&
        segments[0].toLowerCase() === "thread" &&
        /^[A-Za-z0-9_-]{8,64}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `doubao:thread:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }

    case "tumblr": {
      const postIdx = segments.findIndex((s) => s.toLowerCase() === "post");
      if (
        postIdx >= 0 &&
        segments[postIdx + 1] &&
        /^\d{1,25}$/.test(segments[postIdx + 1])
      ) {
        return {
          dedupeKey: `tumblr:post:${segments[postIdx + 1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      if (
        segments.length >= 4 &&
        segments[0].toLowerCase() === "blog" &&
        segments[1].toLowerCase() === "view" &&
        /^\d{1,25}$/.test(segments[3])
      ) {
        return {
          dedupeKey: `tumblr:post:${segments[3]}`,
          isLikelyFeedOrHome: false,
        };
      }
      const tumblrReservedRoots = new Set([
        "dashboard",
        "explore",
        "following",
        "likes",
        "tagged",
        "search",
        "settings",
        "inbox",
        "messages",
        "login",
        "register",
        "blog",
        "communities",
        "activity",
        "page",
        "day",
        "archive",
      ]);
      if (
        (host === "tumblr.com" || host === "www.tumblr.com") &&
        segments.length >= 2 &&
        !tumblrReservedRoots.has(segments[0].toLowerCase()) &&
        /^\d{1,25}$/.test(segments[1])
      ) {
        return {
          dedupeKey: `tumblr:post:${segments[1]}`,
          isLikelyFeedOrHome: false,
        };
      }
      return {
        dedupeKey: fallbackDedupeKey(platform, url),
        isLikelyFeedOrHome: true,
      };
    }
  }
}

/**
 * Matches a candidate URL against the 18 supported core platforms locally.
 * Returns `null` for any non-supported domain, internal browser URL, IP literal,
 * userinfo URL, non-standard port, or `snap.dokitool.com`.
 */
export function matchSupportedPlatformUrl(
  rawUrl: string,
): MatchedPlatformUrl | null {
  const parsed = validateAndParseHttpUrl(rawUrl);
  if (!parsed) return null;

  const host = parsed.hostname.toLowerCase();
  const spec = lookupPlatformSpec(host);
  if (!spec) return null;

  const details = analyzePlatformDetails(spec.id, parsed);
  return {
    platform: spec.id,
    platformLabel: spec.label,
    url: parsed.toString(),
    dedupeKey: details.dedupeKey,
    ...(details.youtubeVideoId ? { youtubeVideoId: details.youtubeVideoId } : {}),
    isLikelyFeedOrHome: details.isLikelyFeedOrHome,
  };
}

function cleanCandidateToken(token: string): string {
  const hashIdx = token.indexOf("#");
  const withoutHash = hashIdx >= 0 ? token.slice(0, hashIdx) : token;
  return stripTrailingPunctuation(withoutHash).trim();
}

function isXiaohongshuMissingXsecToken(item: MatchedPlatformUrl): boolean {
  if (item.platform !== "xiaohongshu") return false;
  try {
    const parsed = new URL(item.url);
    const host = parsed.hostname.toLowerCase();
    if (host === "xhslink.com" || host.endsWith(".xhslink.com")) {
      return false;
    }
    return !(parsed.searchParams.get("xsec_token")?.trim());
  } catch {
    return false;
  }
}

/**
 * Mirrors Web `batchUrlExtractor.ts` duplicate preference policy:
 * when the same Xiaohongshu note appears first without `xsec_token` and later
 * with a non-empty `xsec_token`, upgrade the kept entry in place while keeping
 * original list ordering and counting the duplicate.
 */
function shouldPreferDuplicateMatch(
  existing: MatchedPlatformUrl,
  candidate: MatchedPlatformUrl,
): boolean {
  return (
    existing.platform === "xiaohongshu" &&
    candidate.platform === "xiaohongshu" &&
    isXiaohongshuMissingXsecToken(existing) &&
    !isXiaohongshuMissingXsecToken(candidate)
  );
}

function extractMatchedUrlsFromText(
  text: string,
  matcher: (rawUrl: string) => MatchedPlatformUrl | null,
): BatchUrlExtractResult {
  if (typeof text !== "string" || !text.trim()) {
    return { items: [], ignoredLineCount: 0, duplicateCount: 0 };
  }

  const { lines } = healHardWrappedShareText(text);
  if (lines.length === 0) {
    return { items: [], ignoredLineCount: 0, duplicateCount: 0 };
  }

  const items: MatchedPlatformUrl[] = [];
  const seenIndexByKey = new Map<string, number>();
  let ignoredLineCount = 0;
  let duplicateCount = 0;

  for (const line of lines) {
    const tokens = extractUrlCandidatesFromLine(line);
    if (tokens.length === 0) {
      ignoredLineCount++;
      continue;
    }

    let matchedAnyInLine = false;
    for (const rawToken of tokens) {
      const candidate = cleanCandidateToken(rawToken);
      const matched = matcher(candidate);
      if (!matched) continue;

      matchedAnyInLine = true;
      const existingIdx = seenIndexByKey.get(matched.dedupeKey);
      if (existingIdx !== undefined) {
        duplicateCount++;
        if (shouldPreferDuplicateMatch(items[existingIdx], matched)) {
          items[existingIdx] = matched;
        }
      } else {
        seenIndexByKey.set(matched.dedupeKey, items.length);
        items.push(matched);
      }
    }

    if (!matchedAnyInLine) {
      ignoredLineCount++;
    }
  }

  return { items, ignoredLineCount, duplicateCount };
}

/**
 * Extracts and deduplicates all supported 18-platform URLs from multi-line text
 * or mixed Chinese/English share copy for the SidePanel batch queue.
 */
export function extractSupportedUrlsFromText(
  text: string,
): BatchUrlExtractResult {
  return extractMatchedUrlsFromText(text, matchSupportedPlatformUrl);
}

/**
 * Extracts the first supported 18-platform URL from raw input or share text
 * through the full shared `core/urlExtractor.ts` cleaning pipeline (zero-width
 * stripping, hard-wrap healing, CJK/fullwidth boundary splitting, balanced
 * bracket trimming, and scheme-less platform recognition).
 */
export function extractFirstSupportedUrl(
  rawText: string,
): MatchedPlatformUrl | null {
  const extracted = extractSupportedUrlsFromText(rawText);
  return extracted.items[0] ?? null;
}

const MAX_ACTIVE_GENERIC_URL_LENGTH = 2048;

function isBlockedGenericHost(host: string): boolean {
  if (!host.includes(".")) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host === "home.arpa" ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".invalid") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".intranet") ||
    host.endsWith(".private") ||
    host === "dokitool.com" ||
    host.endsWith(".dokitool.com")
  ) {
    return true;
  }
  return false;
}

/**
 * Matches a user-initiated active parse URL (manual paste, batch queue,
 * right-click inspect/quick-download, or retry/refresh).
 *
 * 1. Tries `matchSupportedPlatformUrl(rawUrl)` first (exact 18 core platforms).
 * 2. Otherwise accepts a valid public HTTP/HTTPS media page URL (standard port,
 *    public multi-label DNS host, non-empty path or query, length <= 2048) while
 *    locally blocking browser schemes, IP literals, userinfo, `localhost` /
 *    `*.local` / `*.internal` / `*.localdomain` / `*.home.arpa` / `*.invalid` /
 *    `*.lan` / `*.corp` / `*.intranet` / `*.private`, and `dokitool.com`.
 *
 * NEVER used for passive tab sync (`autoFollowTab` / `evaluateTabSyncState`)!
 */
export function matchActiveParseUrl(rawUrl: string): MatchedPlatformUrl | null {
  const coreMatched = matchSupportedPlatformUrl(rawUrl);
  if (coreMatched) return coreMatched;

  if (typeof rawUrl !== "string" || rawUrl.length > MAX_ACTIVE_GENERIC_URL_LENGTH) {
    return null;
  }

  const parsed = validateAndParseHttpUrl(rawUrl);
  if (!parsed) return null;

  const host = parsed.hostname.toLowerCase();
  if (isBlockedGenericHost(host)) {
    return null;
  }

  // Require non-empty path or query so bare home/root domains are rejected locally
  if (parsed.pathname.replace(/\/+/g, "") === "" && parsed.search === "") {
    return null;
  }

  const platformLabel =
    host.startsWith("www.") && host.length > 4 ? host.slice(4) : host;

  return {
    platform: "generic",
    platformLabel,
    url: parsed.toString(),
    dedupeKey: fallbackDedupeKey("generic", parsed),
    isLikelyFeedOrHome: false,
    isGeneric: true,
  };
}

/**
 * Extracts and deduplicates all actively parseable URLs (18 core platforms plus
 * valid public long-tail media page URLs) from multi-line text or mixed share copy,
 * while ignoring plain text, browser schemes, IPs, local/private hosts, and `dokitool.com`.
 */
export function extractActiveParseUrlsFromText(
  text: string,
): BatchUrlExtractResult {
  return extractMatchedUrlsFromText(text, matchActiveParseUrl);
}

/**
 * Extracts the best actively parseable URL (preferring recognized 18-platform
 * links over unrelated generic URLs) from single-line or multi-line pasted text
 * via the full shared `core/urlExtractor.ts` cleaning pipeline.
 *
 * Intentionally never pre-short-circuits through `matchActiveParseUrl(rawText.trim())`,
 * so trailing zero-width chars, adjacent CJK text, fullwidth brackets, or trailing
 * ASCII punctuation are always sanitized instead of percent-encoded into the URL.
 */
export function extractFirstActiveParseUrl(
  rawText: string,
): MatchedPlatformUrl | null {
  const extracted = extractActiveParseUrlsFromText(rawText);
  return (
    extracted.items.find((item) => !item.isGeneric) ??
    extracted.items[0] ??
    null
  );
}
