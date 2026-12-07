#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(frontendRoot, "..");
const catalogPath = path.join(repoRoot, "backend", "config", "platforms.json");
const sitemapPath = path.join(frontendRoot, "public", "sitemap.xml");
const SITE_ORIGIN = "https://snap.dokitool.com";

export function buildSitemapXml(platformIds) {
  const entries = [
    {
      zh: `${SITE_ORIGIN}/`,
      en: `${SITE_ORIGIN}/en/`,
    },
    {
      zh: `${SITE_ORIGIN}/batch/`,
      en: `${SITE_ORIGIN}/en/batch/`,
    },
    {
      zh: `${SITE_ORIGIN}/extension/`,
      en: `${SITE_ORIGIN}/en/extension/`,
    },
    ...platformIds.map((id) => ({
      zh: `${SITE_ORIGIN}/${id}/`,
      en: `${SITE_ORIGIN}/en/${id}/`,
    })),
  ];

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
  ];

  for (const pair of entries) {
    for (const loc of [pair.zh, pair.en]) {
      lines.push("  <url>");
      lines.push(`    <loc>${loc}</loc>`);
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="zh-CN" href="${pair.zh}" />`,
      );
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="en" href="${pair.en}" />`,
      );
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="x-default" href="${pair.en}" />`,
      );
      lines.push("  </url>");
    }
  }

  lines.push("</urlset>");
  lines.push("");
  return lines.join("\n");
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const platforms = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const ids = platforms.map((p) => String(p.id).trim().toLowerCase());
  const expected = buildSitemapXml(ids);

  if (checkOnly) {
    const actual = fs.existsSync(sitemapPath)
      ? fs.readFileSync(sitemapPath, "utf8")
      : "";
    if (actual !== expected) {
      console.error(
        "frontend/public/sitemap.xml is out of sync with backend/config/platforms.json. Run `node scripts/generate-sitemap.mjs`.",
      );
      process.exit(1);
    }
    console.log(`sitemap.xml check PASSED (${(ids.length + 3) * 2} URLs)`);
    return;
  }

  fs.writeFileSync(sitemapPath, expected, "utf8");
  console.log(`Generated ${sitemapPath} (${(ids.length + 3) * 2} URLs)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
