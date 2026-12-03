import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as coreMedia from "../src/core/media/index.ts";
import { buildExtensionDnrRules } from "../src/extension/dnrRules.ts";
import {
  sanitizeCanonicalSourcePageUrl,
  sanitizePersistedText,
} from "../src/extension/bg/taskHistoryStore.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const POLICY = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "scripts/cdn-host-policy.json"), "utf8"),
);

test("PR-4 [Cross-surface CDN Parity]: TS cdnTransportHints matches Bilibili Akamai multi-label & nested /upgcxcode/ and rejects apex/public Akamai", () => {
  const positiveVideoAudioVectors = [
    "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/video.m4s",
    "https://cn-sh-cm-01.bilivideo.cn/upgcxcode/12/34/video.m4s",
    "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/12/34/video.m4s",
    "https://bili-overseas.akamaized.net/video.m4s",
    "https://sub.bili.akamaized.net/video.m4s",
    "https://edge-node.akamaized.net/upgcxcode/99/88/audio.m4s",
    "https://edge-node.akamaized.net/mirror/upgcxcode/99/88/audio.m4s",
  ];
  for (const url of positiveVideoAudioVectors) {
    assert.equal(
      coreMedia.isRefererProtectedMediaRoute(url),
      true,
      `expected isRefererProtectedMediaRoute(${url}) === true`,
    );
    assert.equal(
      coreMedia.prefersExtensionDirectAcceleration(url),
      true,
      `expected prefersExtensionDirectAcceleration(${url}) === true`,
    );
  }

  for (const url of POLICY.parity_vectors.bilibili_negative) {
    assert.equal(
      coreMedia.isRefererProtectedMediaRoute(url),
      false,
      `expected isRefererProtectedMediaRoute(${url}) === false`,
    );
    assert.equal(
      coreMedia.prefersExtensionDirectAcceleration(url),
      false,
      `expected prefersExtensionDirectAcceleration(${url}) === false`,
    );
  }
});

test("PR-4 [Cross-surface DNR Parity]: Extension DNR rules align strictly with scripts/cdn-host-policy.json", () => {
  const rules = buildExtensionDnrRules("ihamkldlkdibleacagiejklpfofapkpo");
  const byId = new Map(rules.map((r) => [r.id, r]));

  assert.deepEqual(
    [...(byId.get(1003)?.condition.requestDomains || [])].sort(),
    [...POLICY.referer_policies.weibo.dnr_domains].sort(),
  );
  assert.deepEqual(
    [...(byId.get(1004)?.condition.requestDomains || [])].sort(),
    [...POLICY.referer_policies.bilibili.dnr_domains].sort(),
  );
  assert.deepEqual(
    [...(byId.get(1009)?.condition.requestDomains || [])].sort(),
    [...POLICY.referer_policies.tiktok.dnr_domains].sort(),
  );
  const akamaiFilters = [1006, 1007, 1008].map(
    (id) => byId.get(id)?.condition.urlFilter,
  );
  assert.deepEqual(
    akamaiFilters,
    POLICY.referer_policies.bilibili.akamai_dnr_filters,
  );
});

test("PR-4 [Guardrail G6]: taskHistoryStore blocks all pure media CDN suffixes/exact hosts while NEVER blocking canonical page-capable redirect hosts", () => {
  const newlyAddedPureCdnUrls = [
    "https://i.pinimg.com/originals/aa/bb/cc/sample",
    "https://v1.pinimg.com/videos/mc/720p/a/b/c",
    "https://v16-web-newkey.tiktokcdn.com/video/tos/useast2a/123",
    "https://v16m-default.tiktokcdn-us.com/video/tos/useast5/123",
    "https://v19-web-newkey.tiktokcdn-eu.com/video/tos/no1a/123",
    "https://v16-webapp.tiktokv.com/video/tos/alisg/123",
    "https://txmov2.a.chenzhongtech.com/upic/2026/01/01/sample",
    "https://sf1-cdn.bytedgame.com/obj/media/123",
    "https://ci.xiaohongshu.com/spectrum/abcdef",
  ];
  for (const cdnUrl of newlyAddedPureCdnUrls) {
    assert.equal(
      sanitizeCanonicalSourcePageUrl(cdnUrl),
      undefined,
      `G6 must reject pure media CDN URL as sourcePageUrl: ${cdnUrl}`,
    );
    const scrubbed = sanitizePersistedText(`Download failed on ${cdnUrl}`);
    assert.equal(
      scrubbed?.includes("[URL_REDACTED]"),
      true,
      `G6 must redact pure media CDN URL in persisted text: ${cdnUrl} -> ${scrubbed}`,
    );
  }

  // CRITICAL G6 SAFETY: canonical public work-page URLs on page_capable_redirect_hosts MUST remain accepted!
  const canonicalPageUrls = [
    "https://www.douyin.com/video/7123456789012345678",
    "https://www.iesdouyin.com/share/video/7123456789012345678/",
    "https://www.toutiao.com/video/7123456789012345678/",
    "https://www.ixigua.com/7123456789012345678",
    "https://h5.pipix.com/item/7123456789012345678",
    "https://www.kuaishou.com/short-video/3xabcdef123456",
    "https://share.izuiyou.com/hybrid/share/post?pid=123456789",
    "https://h5.pipigx.com/pp/post/123456789",
    "https://www.instagram.com/p/CxAbCdEfGhI/",
    "https://www.tumblr.com/demo-blog/712345678901234567",
    "https://www.xiaohongshu.com/explore/65a1b2c3d4e5f60718293a4b",
    "https://www.pinterest.com/pin/123456789012345678/",
    "https://www.tiktok.com/@demo/video/7123456789012345678",
  ];
  for (const pageUrl of canonicalPageUrls) {
    const sanitized = sanitizeCanonicalSourcePageUrl(pageUrl);
    assert.ok(
      sanitized,
      `G6 MUST preserve canonical work-page URL: ${pageUrl}`,
    );
  }
});

test("PR-4 [Dead Code Removal]: unused normalizeSplitMuxSpec is removed from core/media barrel", () => {
  assert.equal("normalizeSplitMuxSpec" in coreMedia, false);
});
