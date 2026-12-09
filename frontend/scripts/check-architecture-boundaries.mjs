#!/usr/bin/env node
/**
 * Automated Architecture Boundary Gate (Post-Issue-33).
 *
 * Enforces:
 * 1. Zero platform-name / CDN-host hardcoding in Web business layers
 *    (`src/components/**`, `src/composables/**`, `src/downloads/**`, `src/services/**`).
 * 2. Solid `background-color` fallback + `forced-colors` gate for all white-text
 *    `linear-gradient` / `bg-gradient-to-*` CSS rules and Vue templates (plus `--check-dist`).
 * 3. Static ESM/TS import direction & host-purity boundaries for `src/extension/planning/**`,
 *    `src/extension/bg/**`, and pure SFC view models (`monitorViewModel.ts`, `sidePanelResultModel.ts`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(scriptDir, "..");
const srcRoot = path.join(frontendRoot, "src");

const BUSINESS_SCAN_DIRS = [
  "components",
  "composables",
  "downloads",
  "services",
  "extension/planning",
];

const KNOWN_PLATFORM_LITERALS =
  "bilibili|youtube|douyin|xiaohongshu|weibo|kuaishou|pipixia|pipigx|zuiyou|pinterest|tiktok|jimeng|doubao|x|instagram|facebook|tumblr|toutiao";

const PLATFORM_HARDCODE_PATTERNS = [
  {
    name: "platform-equality-branch",
    regex: new RegExp(
      `\\b[a-zA-Z0-9_]*[pP]latform(?:\\.value)?\\s*[!=]==?\\s*["'](?:${KNOWN_PLATFORM_LITERALS})["']`,
      "i",
    ),
  },
  {
    name: "platform-switch-case",
    regex: new RegExp(
      `\\bcase\\s+["'](?:${KNOWN_PLATFORM_LITERALS})["']\\s*:`,
      "i",
    ),
  },
  {
    name: "platform-array-includes",
    regex: new RegExp(
      `\\[[^\\]]*["'](?:${KNOWN_PLATFORM_LITERALS})["'][^\\]]*\\]\\s*\\.includes\\s*\\(`,
      "i",
    ),
  },
  {
    name: "cdn-host-suffix-hardcode",
    regex:
      /\.endsWith\(\s*["']\.(?:bilivideo|googlevideo|toutiaovod|douyinvod|weibocdn|xhscdn|rednotecdn|twimg|kwimgs|ppxvod|pinimg|tiktokcdn|tiktokv)/i,
  },
];

const EXTENSION_TBVIDEO_HARDCODE_RE =
  /\b[a-zA-Z0-9_]*[pP]latform(?:\.value)?\s*[!=]==?\s*["'](?:zuiyou|pipigx)["']/i;

const PLANNING_FORBIDDEN_TARGETS = new Set([
  "extension/extensionDownload",
  "extension/offscreen",
  "extension/transport",
  "extension/dashMuxDownload",
  "extension/youtubeMuxDownload",
  "extension/opfsStreamTransfer",
  "extension/youtubeExtensionBridge",
  "extension/sidePanelHost",
  "extension/uiTargetHelpers",
  "extension/targetSpecBuilder",
]);

const BG_FORBIDDEN_TARGETS = new Set([
  "extension/extensionDownload",
  "extension/offscreen",
  "extension/transport",
  "extension/sidePanelHost",
]);

const PURE_VIEW_MODEL_FILES = [
  path.join("monitor", "monitorViewModel.ts"),
  path.join("extension", "sidePanelResultModel.ts"),
];

const PURE_EXTENSION_HELPER_FILES = [
  {
    relPath: path.join("extension", "targetContext.ts"),
    forbiddenTargets: new Set([
      "extension/sidePanelHost",
      "extension/uiTargetHelpers",
      "extension/targetSpecBuilder",
      "extension/extensionDownload",
      "extension/offscreen",
      "extension/transport",
    ]),
    forbidComponents: true,
  },
  {
    relPath: path.join("extension", "uiTargetHelpers.ts"),
    forbiddenTargets: new Set([
      "extension/sidePanelHost",
      "extension/targetSpecBuilder",
      "extension/extensionDownload",
      "extension/offscreen",
      "extension/transport",
    ]),
    forbidComponents: false,
  },
];

const VIEW_MODEL_FORBIDDEN_PACKAGES = new Set(["vue", "pinia", "jszip"]);

const VIEW_MODEL_FORBIDDEN_TARGETS = new Set([
  "extension/extensionDownload",
  "extension/offscreen",
  "extension/transport",
  "extension/dashMuxDownload",
  "extension/youtubeMuxDownload",
  "extension/opfsStreamTransfer",
  "extension/youtubeExtensionBridge",
  "extension/sidePanelHost",
  "extension/uiTargetHelpers",
  "extension/storage",
  "monitor/monitorStorage",
]);

const PLANNING_HOST_SIDE_EFFECT_PATTERNS = [
  { name: "chrome-api", regex: /\bchrome\s*\./ },
  { name: "navigator-storage", regex: /\bnavigator\s*\.\s*storage\b/ },
  { name: "navigator-locks", regex: /\bnavigator\s*\.\s*locks\b/ },
  { name: "window-global", regex: /\bwindow\s*\./ },
  { name: "document-global", regex: /\bdocument\s*\./ },
  { name: "fetch-call", regex: /\bfetch\s*\(/ },
];

const VIEW_MODEL_HOST_SIDE_EFFECT_PATTERNS = [
  ...PLANNING_HOST_SIDE_EFFECT_PATTERNS,
  { name: "web-storage", regex: /\b(?:localStorage|sessionStorage)\b/ },
];

function toPosixRel(baseDir, absPath) {
  return path.relative(baseDir, absPath).split(path.sep).join("/");
}

function walkFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      results.push(...walkFiles(abs, exts));
    } else if (ent.isFile() && exts.includes(path.extname(ent.name))) {
      results.push(abs);
    }
  }
  return results.sort();
}

function stripCommentsPreserveLines(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_m, prefix) => prefix);
}

/**
 * Extracts static and dynamic ESM/TypeScript module specifiers from
 * comment-stripped source (`import ... from "..."`, `export ... from "..."`,
 * side-effect `import "..."`, and `import("...")`).
 */
export function extractModuleSpecifiers(strippedSource) {
  const results = [];
  const patterns = [
    {
      re: /\b(?:import|export)\s+(type\s+)?([^;'"`]*?)\bfrom\s*["']([^"'\n]+)["']/g,
      kind: "from",
    },
    {
      re: /(?:^|[;\n])\s*import\s*["']([^"'\n]+)["']/g,
      kind: "side-effect",
    },
    {
      re: /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
      kind: "dynamic",
    },
  ];
  for (const { re, kind } of patterns) {
    let match;
    while ((match = re.exec(strippedSource)) !== null) {
      const lineNo =
        strippedSource.slice(0, match.index).split("\n").length;
      if (kind === "from") {
        const typeKeyword = Boolean(match[1]);
        const clause = String(match[2] || "").trim();
        const specifier = match[3];
        // Recognize both `import type ... from "..."` and inline all-type named
        // imports like `import { type Foo, type Bar } from "..."`.
        const inlineAllTypeNamed =
          !typeKeyword &&
          /^\{\s*(?:type\s+[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s*,?\s*)+\}$/.test(
            clause,
          );
        results.push({
          specifier,
          lineNo,
          isTypeOnly: typeKeyword || inlineAllTypeNamed,
        });
      } else {
        results.push({ specifier: match[1], lineNo, isTypeOnly: false });
      }
    }
  }
  return results;
}

const EXTENSION_FORBIDDEN_TARGETS = new Set([
  "core/extensionRelease",
  "core/extensionReleaseMeta",
  "core/extensionReleaseMeta.json",
  "core/extensionReleaseBaseline",
  "core/extensionReleaseBaseline.json",
  "core/capabilityHub",
]);

function normalizeResolvedModuleTarget(targetSrcRoot, filePath, specifier) {
  if (specifier.startsWith("@/")) {
    const absResolved = path.resolve(targetSrcRoot, specifier.slice(2));
    const relPosix = toPosixRel(targetSrcRoot, absResolved).replace(
      /\.(?:mts|cts|tsx|ts|mjs|cjs|jsx|js|vue)$/i,
      "",
    );
    return { isRelative: true, isAlias: true, normalized: relPosix };
  }
  if (!specifier.startsWith(".")) {
    return { isRelative: false, isAlias: false, normalized: specifier };
  }
  const absResolved = path.resolve(path.dirname(filePath), specifier);
  const relPosix = toPosixRel(targetSrcRoot, absResolved).replace(
    /\.(?:mts|cts|tsx|ts|mjs|cjs|jsx|js|vue)$/i,
    "",
  );
  return { isRelative: true, isAlias: false, normalized: relPosix };
}

function checkExtensionImportDirections(
  targetFrontendRoot,
  targetSrcRoot,
  violations,
) {
  let checked = 0;

  // 4a. src/extension/planning/** must stay pure (no offscreen/bg/JSZip imports or host side effects)
  const planningDir = path.join(targetSrcRoot, "extension", "planning");
  for (const filePath of walkFiles(planningDir, [".ts", ".js"])) {
    checked++;
    const rel = toPosixRel(targetFrontendRoot, filePath);
    const stripped = stripCommentsPreserveLines(fs.readFileSync(filePath, "utf8"));
    for (const { specifier, lineNo } of extractModuleSpecifiers(stripped)) {
      const target = normalizeResolvedModuleTarget(
        targetSrcRoot,
        filePath,
        specifier,
      );
      const isForbidden =
        (!target.isRelative &&
          (target.normalized === "jszip" ||
            target.normalized.startsWith("jszip/"))) ||
        (target.isRelative &&
          (PLANNING_FORBIDDEN_TARGETS.has(target.normalized) ||
            target.normalized.startsWith("extension/transport/") ||
            target.normalized === "extension/bg" ||
            target.normalized.startsWith("extension/bg/") ||
            target.normalized === "components" ||
            target.normalized.startsWith("components/")));
      if (isForbidden) {
        violations.push(
          `[import-direction] ${rel}:${lineNo}: planning module must not import "${specifier}" (${target.normalized})`,
        );
      }
    }
    const lines = stripped.split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const rule of PLANNING_HOST_SIDE_EFFECT_PATTERNS) {
        if (rule.regex.test(lines[i])) {
          violations.push(
            `[planning-host-side-effect] ${rel}:${i + 1} (${rule.name}): pure planning module must not access browser/host side-effect globals`,
          );
        }
      }
    }
  }

  // 4b. src/extension/bg/** must never pull in extensionDownload / offscreen / jszip
  const bgDir = path.join(targetSrcRoot, "extension", "bg");
  for (const filePath of walkFiles(bgDir, [".ts", ".js"])) {
    checked++;
    const rel = toPosixRel(targetFrontendRoot, filePath);
    const stripped = stripCommentsPreserveLines(fs.readFileSync(filePath, "utf8"));
    for (const { specifier, lineNo } of extractModuleSpecifiers(stripped)) {
      const target = normalizeResolvedModuleTarget(
        targetSrcRoot,
        filePath,
        specifier,
      );
      const isForbidden =
        (!target.isRelative &&
          (target.normalized === "jszip" ||
            target.normalized.startsWith("jszip/"))) ||
        (target.isRelative &&
          (BG_FORBIDDEN_TARGETS.has(target.normalized) ||
            target.normalized.startsWith("extension/transport/") ||
            target.normalized === "components" ||
            target.normalized.startsWith("components/")));
      if (isForbidden) {
        violations.push(
          `[import-direction] ${rel}:${lineNo}: background module must not import "${specifier}" (${target.normalized}); import from ../planning/* instead`,
        );
      }
    }
  }

  // 4c. Pure extracted SFC view models (monitorViewModel.ts, sidePanelResultModel.ts)
  // must remain strictly unidirectional and host-pure (no .vue/vue/side-effect imports or DOM/Chrome globals)
  for (const relModel of PURE_VIEW_MODEL_FILES) {
    const filePath = path.join(targetSrcRoot, relModel);
    if (!fs.existsSync(filePath)) continue;
    checked++;
    const rel = toPosixRel(targetFrontendRoot, filePath);
    const stripped = stripCommentsPreserveLines(fs.readFileSync(filePath, "utf8"));
    for (const { specifier, lineNo } of extractModuleSpecifiers(stripped)) {
      const target = normalizeResolvedModuleTarget(
        targetSrcRoot,
        filePath,
        specifier,
      );
      const isVueSfc = /\.vue$/i.test(specifier);
      const pkgRoot = !target.isRelative ? target.normalized.split("/")[0] : "";
      const isForbidden =
        isVueSfc ||
        (!target.isRelative && VIEW_MODEL_FORBIDDEN_PACKAGES.has(pkgRoot)) ||
        (target.isRelative &&
          (VIEW_MODEL_FORBIDDEN_TARGETS.has(target.normalized) ||
            target.normalized.startsWith("extension/transport/") ||
            target.normalized === "extension/bg" ||
            target.normalized.startsWith("extension/bg/")));
      if (isForbidden) {
        violations.push(
          `[view-model-import-direction] ${rel}:${lineNo}: pure view-model must not import "${specifier}" (${target.normalized})`,
        );
      }
    }
    const lines = stripped.split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const rule of VIEW_MODEL_HOST_SIDE_EFFECT_PATTERNS) {
        if (rule.regex.test(lines[i])) {
          violations.push(
            `[view-model-host-side-effect] ${rel}:${i + 1} (${rule.name}): pure view-model must not access browser/DOM/Chrome side-effect globals`,
          );
        }
      }
    }
  }

  // 4d. Pure extension helper modules (targetContext.ts, uiTargetHelpers.ts)
  // must stay host-pure (zero DOM/Chrome/localStorage) and strictly acyclic (no sidePanelHost / targetSpecBuilder)
  for (const helperSpec of PURE_EXTENSION_HELPER_FILES) {
    const filePath = path.join(targetSrcRoot, helperSpec.relPath);
    if (!fs.existsSync(filePath)) continue;
    checked++;
    const rel = toPosixRel(targetFrontendRoot, filePath);
    const stripped = stripCommentsPreserveLines(fs.readFileSync(filePath, "utf8"));
    for (const { specifier, lineNo } of extractModuleSpecifiers(stripped)) {
      const target = normalizeResolvedModuleTarget(
        targetSrcRoot,
        filePath,
        specifier,
      );
      const isForbidden =
        target.isRelative &&
        (helperSpec.forbiddenTargets.has(target.normalized) ||
          target.normalized.startsWith("extension/transport/") ||
          (helperSpec.forbidComponents &&
            (target.normalized === "components" ||
              target.normalized.startsWith("components/"))));
      if (isForbidden) {
        violations.push(
          `[extension-helper-import-direction] ${rel}:${lineNo}: pure helper must not import "${specifier}" (${target.normalized})`,
        );
      }
    }
    const lines = stripped.split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const rule of VIEW_MODEL_HOST_SIDE_EFFECT_PATTERNS) {
        if (rule.regex.test(lines[i])) {
          violations.push(
            `[extension-helper-host-side-effect] ${rel}:${i + 1} (${rule.name}): pure extension helper must not access browser/DOM/Chrome side-effect globals (move host calls to sidePanelHost.ts)`,
          );
        }
      }
    }
  }

  // 4e. Zero circular static imports across src/extension/**/*.{ts,js}.
  // Explicit scope boundary: inspects relative static ESM `import`/`export ... from`
  // edges between `.ts`/`.js` files rooted under `src/extension/` (resolved via
  // extension-stripped relative paths). Does not parse `.vue` SFC `<script>` blocks,
  // path aliases, dynamic `import()`, or indirect cycles that leave `src/extension/`
  // (e.g. through `src/core/`) and re-enter it.
  const extensionDir = path.join(targetSrcRoot, "extension");
  const extFiles = walkFiles(extensionDir, [".ts", ".js"]);
  const nodeMap = new Map();
  for (const filePath of extFiles) {
    const norm = toPosixRel(targetSrcRoot, filePath).replace(
      /\.(?:mts|cts|tsx|ts|mjs|cjs|jsx|js)$/i,
      "",
    );
    nodeMap.set(norm, filePath);
  }
  const adjacency = new Map();
  for (const [norm, filePath] of nodeMap.entries()) {
    const stripped = stripCommentsPreserveLines(fs.readFileSync(filePath, "utf8"));
    const deps = new Set();
    for (const { specifier } of extractModuleSpecifiers(stripped)) {
      const target = normalizeResolvedModuleTarget(
        targetSrcRoot,
        filePath,
        specifier,
      );
      if (target.isRelative && nodeMap.has(target.normalized) && target.normalized !== norm) {
        deps.add(target.normalized);
      }
    }
    adjacency.set(norm, [...deps].sort());
  }
  const visitState = new Map(); // 0/undef=unvisited, 1=visiting, 2=done
  const stack = [];
  const reportedCycles = new Set();
  const dfs = (node) => {
    visitState.set(node, 1);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const st = visitState.get(next) ?? 0;
      if (st === 1) {
        const startIdx = stack.indexOf(next);
        const cyclePath = [...stack.slice(startIdx), next];
        const minNode = [...cyclePath.slice(0, -1)].sort()[0];
        const minIdx = cyclePath.indexOf(minNode);
        const canonical = [
          ...cyclePath.slice(minIdx, -1),
          ...cyclePath.slice(0, minIdx),
          minNode,
        ].join(" -> ");
        if (!reportedCycles.has(canonical)) {
          reportedCycles.add(canonical);
          violations.push(
            `[extension-import-cycle] circular static import detected in src/extension: ${canonical}`,
          );
        }
      } else if (st === 0) {
        dfs(next);
      }
    }
    stack.pop();
    visitState.set(node, 2);
  };
  for (const node of [...nodeMap.keys()].sort()) {
    if ((visitState.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }

  // 4f. Extension release & monitor runtime-isolation gate:
  // Blocks ONLY runtime value imports from `src/extension/**/*.{ts,js,vue}` that
  // pull in `/monitor` dashboard implementation (`src/monitor/**`) or compile-time
  // release version metadata (`core/extensionRelease`, `core/extensionReleaseMeta.json`,
  // and compatibility barrel `core/capabilityHub`), whether via relative paths or
  // the `@/` Vite alias. Zero-runtime `import type` / `export type` statements are
  // exempt, and pure shared cross-end contracts/algorithms under `src/core/` (e.g.
  // `core/extensionRuntimeContract`, `core/extensionIdentity`, `core/extensionBridgeContract`,
  // `core/media/*`) and `src/types/` remain explicitly allowed and encouraged.
  const allExtensionSourceFiles = walkFiles(extensionDir, [".ts", ".js", ".vue"]);
  for (const filePath of allExtensionSourceFiles) {
    const rel = toPosixRel(targetFrontendRoot, filePath);
    const stripped = stripCommentsPreserveLines(fs.readFileSync(filePath, "utf8"));
    for (const { specifier, lineNo, isTypeOnly } of extractModuleSpecifiers(
      stripped,
    )) {
      if (isTypeOnly) continue;
      const target = normalizeResolvedModuleTarget(
        targetSrcRoot,
        filePath,
        specifier,
      );
      if (!target.isRelative) continue;
      if (target.normalized === "monitor" || target.normalized.startsWith("monitor/")) {
        violations.push(
          `[extension-monitor-isolation] ${rel}:${lineNo}: extension runtime code must not import "${specifier}" (${target.normalized}); keep /monitor dashboard code isolated and place shared pure logic in src/core/ or src/extension/ownerStatsCapsule.ts`,
        );
      } else if (EXTENSION_FORBIDDEN_TARGETS.has(target.normalized)) {
        violations.push(
          `[extension-version-isolation] ${rel}:${lineNo}: extension runtime code must not import compile-time version module "${specifier}" (${target.normalized}); import shared runtime contracts from src/core/ (e.g. core/extensionRuntimeContract, core/extensionIdentity, core/extensionBridgeContract) and read chrome.runtime.getManifest().version at runtime`,
        );
      }
    }
  }

  return checked;
}

function extractStyleBlocks(filePath, source) {
  if (!filePath.endsWith(".vue")) {
    return [{ css: source, baseLine: 1, scoped: false }];
  }
  const blocks = [];
  const re = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(source)) !== null) {
    const prefix = source.slice(0, match.index);
    const baseLine = prefix.split("\n").length;
    const scoped = /\bscoped\b/i.test(match[1]);
    blocks.push({ css: match[2], baseLine, scoped });
  }
  return blocks;
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

const BARE_DARK_FORBIDDEN_PROPS = new Set([
  "background",
  "background-color",
  "background-image",
  "color",
  "box-shadow",
  "border",
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
]);

const NESTED_AT_RULES = new Set([
  "media",
  "supports",
  "layer",
  "container",
  "document",
  "scope",
]);

function findMatchingBrace(css, openIdx) {
  let depth = 0;
  let quote = "";
  for (let i = openIdx; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCss(input, delimiter) {
  const parts = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function walkCssStyleRules(css, startOffset = 0, endOffset = css.length, out = []) {
  let preludeStart = startOffset;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = "";

  for (let i = startOffset; i < endOffset; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (parenDepth > 0 || bracketDepth > 0) continue;

    if (ch === ";") {
      preludeStart = i + 1;
    } else if (ch === "{") {
      const closeIdx = findMatchingBrace(css, i);
      if (closeIdx === -1 || closeIdx >= endOffset) break;
      const prelude = css.slice(preludeStart, i).trim();
      if (prelude.startsWith("@")) {
        const atMatch = /^@([a-zA-Z-]+)/.exec(prelude);
        const atName = atMatch ? atMatch[1].toLowerCase() : "";
        if (NESTED_AT_RULES.has(atName)) {
          walkCssStyleRules(css, i + 1, closeIdx, out);
        }
      } else if (prelude) {
        out.push({
          selectorText: prelude,
          body: css.slice(i + 1, closeIdx),
          index: preludeStart,
        });
      }
      i = closeIdx;
      preludeStart = closeIdx + 1;
    }
  }
  return out;
}

function checkScopedGlobalDarkTruncation(targetFrontendRoot, filePath, rawSource, violations) {
  if (!filePath.endsWith(".vue")) return;
  const rel = toPosixRel(targetFrontendRoot, filePath);
  const blocks = extractStyleBlocks(filePath, rawSource);
  for (const { css, baseLine, scoped } of blocks) {
    if (!scoped) continue;
    const cleaned = stripCssComments(css);
    const re = /:global\(\s*([^)]+)\)\s*(?=[>+~.#:\[\w*-])/g;
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      const inner = match[1].trim();
      const lineOffset = cleaned.slice(0, match.index).split("\n").length - 1;
      const lineNo = baseLine + lineOffset;
      violations.push(
        `[css-scoped-global-truncation] ${rel}:${lineNo}: Vue <style scoped> truncates ":global(${inner}) ..." into a bare global selector; write "${inner} <selector>" directly instead`,
      );
    }
  }
}

function checkDistBareDarkVisualRules(targetFrontendRoot, filePath, rawSource, violations) {
  const rel = toPosixRel(targetFrontendRoot, filePath);
  const cleaned = stripCssComments(rawSource);
  const rules = walkCssStyleRules(cleaned);
  for (const rule of rules) {
    const selectors = splitTopLevelCss(rule.selectorText, ",").map((s) =>
      s.trim().replace(/\s+/g, " "),
    );
    const hasBareDark = selectors.some(
      (sel) => sel === ".dark" || /^:(?:is|where)\(\s*\.dark\s*\)$/.test(sel),
    );
    if (!hasBareDark) continue;

    const badProps = [];
    for (const decl of splitTopLevelCss(rule.body, ";")) {
      const colonIdx = decl.indexOf(":");
      if (colonIdx === -1) continue;
      const prop = decl.slice(0, colonIdx).trim().toLowerCase();
      if (!prop || prop.startsWith("--")) continue;
      if (BARE_DARK_FORBIDDEN_PROPS.has(prop)) {
        badProps.push(prop);
      }
    }
    if (badProps.length > 0) {
      const lineNo = cleaned.slice(0, rule.index).split("\n").length;
      violations.push(
        `[css-bare-dark-visual-rule] ${rel}:${lineNo}: bare ".dark" rule sets visual property (${[...new Set(badProps)].join(", ")}); scope under a target element/descendant (e.g. "html.dark" or ".dark .target")`,
      );
    }
  }
}

function checkWhiteGradientCssRules(filePath, rawSource, violations) {
  const rel = path.relative(frontendRoot, filePath);
  const blocks = extractStyleBlocks(filePath, rawSource);
  for (const { css, baseLine } of blocks) {
    const cleaned = stripCssComments(css);
    const ruleRe = /([^{}@][^{}]*)\{([^{}]+)\}/g;
    let match;
    while ((match = ruleRe.exec(cleaned)) !== null) {
      const selector = match[1].trim().replace(/\s+/g, " ");
      const body = match[2];
      if (/background-clip\s*:\s*text/i.test(body)) continue;
      const hasGradient = /linear-gradient\s*\(/i.test(body);
      const hasWhiteText =
        /(?:^|[;\s])color\s*:\s*(?:#fff(?:\b|;)|#ffffff(?:\b|;)|white(?:\b|;)|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/i.test(
          body,
        );
      if (!hasGradient || !hasWhiteText) continue;

      const lineOffset = cleaned.slice(0, match.index).split("\n").length - 1;
      const lineNo = baseLine + lineOffset;

      const bgColorMatches = [
        ...body.matchAll(
          /(?:^|[;\s])background-color\s*:\s*([^;]+)/gi,
        ),
      ];
      const hasSolidBgColor = bgColorMatches.some((m) => {
        const val = m[1].trim().toLowerCase();
        return (
          val !== "" &&
          val !== "transparent" &&
          val !== "none" &&
          val !== "inherit" &&
          val !== "initial" &&
          val !== "unset"
        );
      });

      if (!hasSolidBgColor) {
        violations.push(
          `[css-solid-fallback] ${rel}:${lineNo} (${selector}): white text with linear-gradient lacks non-transparent background-color fallback`,
        );
        continue;
      }

      // Ensure no subsequent `background:` shorthand resets `background-color` back to transparent
      const lastBgColorIdx = Math.max(
        ...bgColorMatches.map((m) => m.index ?? -1),
      );
      const shorthandMatches = [
        ...body.matchAll(/(?:^|[;\s])background\s*:\s*([^;]+)/gi),
      ];
      const overwrittenByShorthand = shorthandMatches.some(
        (m) =>
          (m.index ?? -1) > lastBgColorIdx &&
          /linear-gradient\s*\(/i.test(m[1]),
      );
      if (overwrittenByShorthand) {
        violations.push(
          `[css-solid-fallback] ${rel}:${lineNo} (${selector}): \`background: linear-gradient(...)\` shorthand resets earlier \`background-color\` to transparent; use \`background-image: linear-gradient(...)\``,
        );
      }
    }
  }
}

function checkTailwindGradientWhiteText(filePath, rawSource, violations) {
  const rel = path.relative(frontendRoot, filePath);
  const lines = rawSource.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes("bg-gradient-to-")) continue;
    if (!line.includes("text-white")) continue;
    if (line.includes("bg-clip-text")) continue;
    const hasSolidTailwindBg =
      /\bbg-(?:indigo|purple|violet|blue|sky|emerald|green|teal|slate|gray|zinc|neutral|stone|rose|pink|red|amber|orange|black|\[#[^\]]+\])(?:-\d{2,3})?(?:\b|\/)/.test(
        line,
      );
    if (!hasSolidTailwindBg) {
      violations.push(
        `[css-tailwind-solid-fallback] ${rel}:${i + 1}: \`bg-gradient-to-*\` with \`text-white\` lacks solid Tailwind \`bg-<color>\` fallback`,
      );
    }
  }
}

export function runArchitectureBoundaryCheck(options = {}) {
  const checkDist = Boolean(options.checkDist);
  const targetFrontendRoot = options.frontendRoot
    ? path.resolve(options.frontendRoot)
    : frontendRoot;
  const targetSrcRoot = path.join(targetFrontendRoot, "src");

  const violations = [];
  let businessFilesChecked = 0;
  let cssFilesChecked = 0;

  // 1. Zero platform/CDN-host hardcoding in Web business layers
  for (const relDir of BUSINESS_SCAN_DIRS) {
    const dir = path.join(targetSrcRoot, relDir);
    for (const filePath of walkFiles(dir, [".ts", ".js", ".vue"])) {
      businessFilesChecked++;
      const raw = fs.readFileSync(filePath, "utf8");
      const stripped = stripCommentsPreserveLines(raw);
      const lines = stripped.split("\n");
      const rel = toPosixRel(targetFrontendRoot, filePath);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const rule of PLATFORM_HARDCODE_PATTERNS) {
          if (rule.regex.test(line)) {
            violations.push(
              `[${rule.name}] ${rel}:${i + 1}: ${line.trim().slice(0, 120)}`,
            );
          }
        }
      }
    }
  }

  // 1b. Zero scattered tbvideo platform literals (`zuiyou`/`pipigx`) in `src/extension/**`
  // (must use `platformUsesTbvideo()` from `src/core/media/cdnTransportHints.ts`).
  const extensionDir = path.join(targetSrcRoot, "extension");
  for (const filePath of walkFiles(extensionDir, [".ts", ".js", ".vue"])) {
    const rel = toPosixRel(targetFrontendRoot, filePath);
    if (rel === "src/extension/urlMatcher.ts") continue;
    const raw = fs.readFileSync(filePath, "utf8");
    const stripped = stripCommentsPreserveLines(raw);
    const lines = stripped.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (EXTENSION_TBVIDEO_HARDCODE_RE.test(lines[i])) {
        violations.push(
          `[extension-tbvideo-hardcode] ${rel}:${i + 1}: use platformUsesTbvideo() instead of hardcoding zuiyou/pipigx (${lines[i].trim().slice(0, 100)})`,
        );
      }
    }
  }

  // 2. CSS solid-fallback + scoped :global() truncation + forced-colors gate across src/** and dist/assets/*.css
  for (const filePath of walkFiles(targetSrcRoot, [".css", ".vue"])) {
    cssFilesChecked++;
    const raw = fs.readFileSync(filePath, "utf8");
    checkWhiteGradientCssRules(filePath, raw, violations);
    checkTailwindGradientWhiteText(filePath, raw, violations);
    checkScopedGlobalDarkTruncation(targetFrontendRoot, filePath, raw, violations);
  }

  const styleCssPath = path.join(targetSrcRoot, "style.css");
  const styleCss = fs.readFileSync(styleCssPath, "utf8");
  if (!/@media\s*\(\s*forced-colors\s*:\s*active\s*\)/i.test(styleCss)) {
    violations.push(
      "[css-forced-colors] src/style.css: missing `@media (forced-colors: active)` adaptation for primary buttons",
    );
  }
  const designCssPath = path.join(targetSrcRoot, "assets", "design-system.css");
  const designCss = fs.readFileSync(designCssPath, "utf8");
  if (!/@media\s*\(\s*forced-colors\s*:\s*active\s*\)/i.test(designCss)) {
    violations.push(
      "[css-forced-colors] src/assets/design-system.css: missing `@media (forced-colors: active)` adaptation for .ux-btn-primary",
    );
  }

  // Optionally scan built dist/assets/*.css when --check-dist is requested (post-build gate)
  const distAssetsDir = path.join(targetFrontendRoot, "dist", "assets");
  let distCssFilesChecked = 0;
  if (checkDist) {
    for (const filePath of walkFiles(distAssetsDir, [".css"])) {
      distCssFilesChecked++;
      const raw = fs.readFileSync(filePath, "utf8");
      checkWhiteGradientCssRules(filePath, raw, violations);
      checkDistBareDarkVisualRules(targetFrontendRoot, filePath, raw, violations);
    }
  }

  // 4. Static ESM/TS import direction & planning host-purity gate
  const importDirectionFilesChecked = checkExtensionImportDirections(
    targetFrontendRoot,
    targetSrcRoot,
    violations,
  );

  return {
    passed: violations.length === 0,
    businessFilesChecked,
    cssFilesChecked,
    distCssFilesChecked,
    importDirectionFilesChecked,
    violations,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const checkDist = process.argv.includes("--check-dist");
  const result = runArchitectureBoundaryCheck({ checkDist });
  if (!result.passed) {
    console.error(
      `Architecture boundary check FAILED (${result.violations.length} violation(s)):`,
    );
    for (const v of result.violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log(
    `Architecture boundary check PASSED (business=${result.businessFilesChecked}, css=${result.cssFilesChecked}, distCss=${result.distCssFilesChecked}, importDir=${result.importDirectionFilesChecked})`,
  );
}
