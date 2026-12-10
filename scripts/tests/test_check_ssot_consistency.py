"""Controlled-failure unit tests for scripts/check-ssot-consistency.py."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts/check-ssot-consistency.py"
WATCH_TEST_PATH = ROOT / "scripts/tests/test_upstream_updates.py"


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


SSOT = _load_module("dokitool_test_ssot_mod", SCRIPT_PATH)
WATCH_TESTS = _load_module("dokitool_test_watch_fixture_mod", WATCH_TEST_PATH)


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _create_valid_repo(repo: Path) -> None:
    WATCH_TESTS.write_synthetic_lock_files(repo)

    ext_id = "ihamkldlkdibleacagiejklpfofapkpo"
    _write(repo / "VERSION", "0.1.0\n")
    _write(
        repo / "frontend/src/core/extensionReleaseMeta.json",
        json.dumps({"version": "0.1.0", "extensionId": ext_id}, indent=2) + "\n",
    )
    _write(
        repo / "frontend/src/core/extensionReleaseBaseline.json",
        json.dumps(
            {
                "schema_version": 1,
                "released_extension_version": "0.1.0",
                "released_tag": "v0.1.0",
                "released_source_sha": "a" * 40,
                "released_zip_sha256": "b" * 64,
                "content_sha256": "c" * 64,
                "logic_sha256": "d" * 64,
            },
            indent=2,
        )
        + "\n",
    )
    _write(
        repo / "frontend/package.json",
        json.dumps(
            {
                "name": "dokitool-web",
                "version": "0.1.0",
                "dependencies": {
                    "@fortawesome/fontawesome-free": "6.7.2",
                    "mediabunny": "1.65.2",
                },
                "devDependencies": {"vite": "^5.0.0"},
            },
            indent=2,
        )
        + "\n",
    )
    _write(
        repo / "frontend/package-lock.json",
        json.dumps(
            {
                "name": "dokitool-web",
                "version": "0.1.0",
                "lockfileVersion": 3,
                "packages": {"": {"name": "dokitool-web", "version": "0.1.0"}},
            },
            indent=2,
        )
        + "\n",
    )
    _write(
        repo / "frontend/public/llms.txt",
        "# DokiTool\nChrome MV3 Extension v0.1.0\nPlatforms: douyin, pinterest, x\nCLI: platforms inspect bundle\n",
    )
    _write(
        repo / "frontend/public/llms-full.txt",
        "# DokiTool Full Reference\nChrome MV3 Extension v0.1.0\nPlatforms: douyin, pinterest, x\n"
        "CLI: platforms inspect bundle\nMCP: dokitool_inspect_media dokitool_build_bundle\n",
    )
    _write(
        repo / "README.md",
        "# DokiTool\nGo 1.27.4 | Chrome MV3 v0.1.0 | Mediabunny 1.65.2\nPlatforms: 抖音、Pinterest、X\nSee [Guide](docs/EXTENSION.md#extension-v010)\n",
    )
    _write(repo / "SECURITY.md", "# Security Policy\n")
    _write(repo / "CHANGELOG.md", "# Changelog\n\n## [0.1.0]\n")
    _write(repo / ".github/PULL_REQUEST_TEMPLATE.md", "## Summary\n")
    _write(repo / ".github/ISSUE_TEMPLATE/bug_report.yml", "name: Bug report\n")
    _write(repo / "docs/EXTENSION.md", "# Extension v0.1.0\n")
    _write(repo / "docs/RELEASE-RECEIPT.md", f"# Receipt v0.1.0 id={ext_id}\n")
    _write(
        repo / "docs/openapi.json",
        json.dumps({"openapi": "3.1.0", "paths": {"/api/platforms": {}, "/api/monitor/patrol": {}}}, indent=2) + "\n",
    )
    _write(repo / "docs/API.md", "# API\n- `GET /api/platforms`\n- `GET /api/monitor/patrol`\n")
    _write(repo / "docs/PLATFORM-ARCHITECTURE.md", "# Architecture\nPlatforms: douyin, pinterest, x\n")
    _write(repo / "docs/HISTORY.md", "# History\nHistorical archive mentioning backend/lib/gateway.php and mux_download.\n")
    _write(
        repo / "scripts/check-upstream-updates.py",
        (ROOT / "scripts/check-upstream-updates.py").read_text(encoding="utf-8"),
    )
    _write(repo / "docs/UPSTREAM-WATCH.md", "# Upstream Watch\nMarker: `<!-- dokitool-upstream-watch-state:v3:`\n")
    _write(repo / "docs/UPSTREAM-CANARY.md", "# Upstream Canary\nIsolated from `dokitool-upstream-watch-state:v3:`\n")
    _write(repo / "scripts/prod-smoke/README.md", "# Prod Smoke\nSafe doc.\n")
    _write(
        repo / "NOTICE",
        "Mediabunny 1.65.2 https://github.com/Vanilagy/mediabunny/tree/v1.65.2\n",
    )
    _write(
        repo / "frontend/public/licenses/mediabunny-MPL-2.0.txt",
        "Mozilla Public License Version 2.0\n",
    )
    _write(
        repo / "backend/go.mod",
        "module example.com/dokitool/backend\n\ngo 1.27.0\n\ntoolchain go1.27.4\n",
    )
    # Enrich release-build.yml fixture with required Go/CGO/ref/ancestor & OpenSSH signing guards
    rel_wf = repo / ".github/workflows/release-build.yml"
    rel_wf.write_text(
        rel_wf.read_text(encoding="utf-8")
        + "    if: github.repository == 'Daiobs/DokiTool-Go' && github.ref == 'refs/heads/main'\n"
        + "          git merge-base --is-ancestor \"$TARGET_SHA\" refs/remotes/origin/main\n"
        + "          go-version-file: backend/go.mod\n"
        + "          CGO_ENABLED: '0'\n"
        + "          REPO_PRIVATE: ${{ github.event.repository.private }}\n"
        + "          ssh-keygen -Y sign -f \"$KEY_FILE\" -n dokitool-release release-manifest.json\n"
        + "          python3 -B scripts/verify-release-signature.py --mode openssh\n",
        encoding="utf-8",
    )
    _write(
        repo / "ops/release/allowed_signers",
        "# DokiTool Release Signing Public Keys\n"
        "# release@dokitool.com namespaces=\"dokitool-release\" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA...\n",
    )
    _write(
        repo / "tools/dokitool-agent/security.py",
        'AGENT_VERSION = "0.1.0"\n'
        'import urllib.parse\n'
        'def is_bilibili_media_host(url):\n'
        '    p = urllib.parse.urlsplit(url)\n'
        '    h = (p.hostname or "").lower().rstrip(".")\n'
        '    parts = h.split(".")\n'
        '    if len(parts) >= 3 and h.endswith((".bilivideo.com", ".bilivideo.cn", ".hdslb.com")):\n'
        '        return True\n'
        '    if len(parts) >= 3 and h.endswith(".akamaized.net"):\n'
        '        return h.startswith("upos-") or "bili" in ".".join(parts[:-2]) or "/upgcxcode/" in p.path.lower()\n'
        '    return False\n'
        'def is_weibo_media_host(url):\n'
        '    p = urllib.parse.urlsplit(url)\n'
        '    h = (p.hostname or "").lower().rstrip(".")\n'
        '    return p.scheme == "https" and len(h.split(".")) >= 3 and h.endswith((".weibocdn.com", ".sinaimg.cn"))\n'
        'def is_tiktok_media_host(url):\n'
        '    p = urllib.parse.urlsplit(url)\n'
        '    h = (p.hostname or "").lower().rstrip(".")\n'
        '    return p.scheme == "https" and "tt_chain_token" not in p.query and len(h.split(".")) >= 3 and h.endswith((".tiktokcdn.com", ".tiktokcdn-us.com", ".tiktokcdn-eu.com", ".tiktokv.com"))\n'
        'def build_media_headers(url):\n'
        '    if is_bilibili_media_host(url): return {"Referer": "https://www.bilibili.com/"}\n'
        '    if is_tiktok_media_host(url): return {"Referer": "https://www.tiktok.com/"}\n'
        '    if is_weibo_media_host(url): return {"Referer": "https://weibo.com/"}\n'
        '    return {}\n',
    )
    _write(repo / "tools/dokitool-agent/dokitool_agent.py", "from security import AGENT_VERSION\n__version__ = AGENT_VERSION\n")
    _write(
        repo / "tools/dokitool-agent/cli.py",
        'def build_parser(subparsers):\n'
        '    subparsers.add_parser("platforms")\n'
        '    subparsers.add_parser("inspect")\n'
        '    subparsers.add_parser("bundle")\n',
    )
    _write(
        repo / "tools/dokitool-agent/mcp_server.py",
        'from security import AGENT_VERSION\n'
        'INFO = {"version": AGENT_VERSION}\n'
        'TOOLS = [{"name": "dokitool_inspect_media"}, {"name": "dokitool_build_bundle"}]\n',
    )
    _write(
        repo / "tools/dokitool-agent/README.md",
        "# Agent\nCommands: `platforms`, `inspect`, `bundle`\nTools: `dokitool_inspect_media`, `dokitool_build_bundle`\n",
    )
    _write(
        repo / "tools/dokitool-agent/SKILL.md",
        "---\n"
        "name: dokitool-agent\n"
        "description: Zero-dependency DokiTool Agent CLI and stdio MCP skill.\n"
        "---\n\n"
        "# Skill\nTools: `dokitool_inspect_media`, `dokitool_build_bundle`\n",
    )
    _write(
        repo / "AGENTS.md",
        "# DokiTool-Go AI Agent Governance\n\n"
        "Public-repo AI rules only; grants zero authority.\n"
        "See `SECURITY.md` and `docs/PLATFORM-ARCHITECTURE.md`.\n",
    )
    _write(
        repo / ".agents/references/high-risk-boundaries.md",
        "# High-Risk Guardrails\n\nShared single source of truth for high-risk subsystems.\n",
    )
    _write(
        repo / ".agents/skills/dokitool-dev-delivery/SKILL.md",
        "---\n"
        "name: dokitool-dev-delivery\n"
        "description: >-\n"
        "  Autonomous development and delivery workflow\n"
        "  for DokiTool-Go.\n"
        "---\n\n"
        "# Dev Delivery\n"
        "See [references/task-contracts.md](references/task-contracts.md) and "
        "[../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md).\n",
    )
    _write(
        repo / ".agents/skills/dokitool-dev-delivery/references/task-contracts.md",
        "# Task Contracts\n\n3+1 contract reference.\n",
    )
    _write(
        repo / ".agents/skills/dokitool-independent-review/SKILL.md",
        "---\n"
        "name: dokitool-independent-review\n"
        "description: |-\n"
        "  Read-only independent cross-review workflow\n"
        "  for DokiTool-Go pull requests.\n"
        "---\n\n"
        "# Independent Review\n"
        "See [references/review-rubric.md](references/review-rubric.md) and "
        "[../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md).\n",
    )
    _write(
        repo / ".agents/skills/dokitool-independent-review/references/review-rubric.md",
        "# Review Rubric\n\n5-tuple SHA binding reference.\n",
    )
    _write(
        repo / "tools/dokitool-agent/pyproject.toml",
        '[project]\nname = "dokitool-agent"\ndynamic = ["version"]\nrequires-python = ">=3.9"\ndependencies = []\n'
        '[project.scripts]\ndokitool-agent = "dokitool_agent.cli:main"\n'
        '[tool.setuptools.dynamic]\nversion = { attr = "dokitool_agent.security.AGENT_VERSION" }\n',
    )
    _write(
        repo / "backend/config/platforms.json",
        json.dumps(
            [
                {"id": "douyin", "name": "抖音"},
                {"id": "pinterest", "name": "Pinterest"},
                {"id": "x", "name": "X"},
            ],
            indent=2,
        ) + "\n",
    )
    _write(
        repo / "frontend/index.html",
        '<!DOCTYPE html><html><head>\n'
        '<meta name="description" content="已接入抖音、Pinterest 和 X">\n'
        '<meta name="keywords" content="DokiTool,抖音,Pinterest,X">\n'
        '<script type="application/ld+json">'
        '{"@context":"https://schema.org","@graph":[{"@type":"WebApplication","description":"支持抖音、Pinterest 和 X"}]}'
        '</script></head><body></body></html>\n',
    )
    _write(
        repo / "scripts/prod-smoke/samples.json",
        json.dumps(
            {
                "schema_version": "1.0",
                "expected_platforms": ["douyin", "pinterest", "x"],
                "platforms": {
                    "douyin": {"url": "https://www.douyin.com/video/1"},
                    "pinterest": {"url": "https://www.pinterest.com/pin/1/"},
                    "x": {"url": "https://x.com/i/status/1"},
                },
            },
            indent=2,
        )
        + "\n",
    )
    _write(
        repo / "backend/internal/platform/ytgeneric/generic_named.go",
        'package ytgeneric\n'
        'var args = []string{"-douyin.*", "-pinterest.*", "-twitter.*"}\n'
        'var blockedCoreExtractorFamilies = []string{"douyin", "pinterest", "twitter",}\n'
        'var blockedNormalizedPlatforms = map[string]bool{"douyin": true, "pinterest": true, "x": true, "twitter": true}\n',
    )
    _write(
        repo / "scripts/cdn-host-policy.json",
        json.dumps(
            {
                "schema_version": "1.0",
                "g6_host_classification": {
                    "pure_media_cdn_suffixes": [
                        "bilivideo.com", "bilivideo.cn", "hdslb.com", "akamaized.net",
                        "weibocdn.com", "sinaimg.cn", "pinimg.com",
                        "tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "tiktokv.com",
                    ],
                    "pure_media_cdn_exact_hosts": ["ci.xiaohongshu.com"],
                    "page_capable_redirect_hosts": ["douyin.com"],
                },
                "referer_policies": {
                    "bilibili": {
                        "referer": "https://www.bilibili.com/",
                        "dnr_domains": ["bilivideo.com", "bilivideo.cn", "hdslb.com"],
                        "akamai_dnr_filters": [
                            "||upos-*.akamaized.net/",
                            "://*bili*.akamaized.net/",
                            "/upgcxcode/",
                        ],
                        "ts_protected_suffixes": [".bilivideo.com", ".bilivideo.cn"],
                        "go_dash_suffixes": [".bilivideo.com", ".bilivideo.cn", ".akamaized.net"],
                    },
                    "weibo": {
                        "referer": "https://weibo.com/",
                        "dnr_domains": ["weibocdn.com", "sinaimg.cn"],
                        "ts_image_blocked_suffixes": [".sinaimg.cn", ".weibocdn.com"],
                        "go_video_suffixes": [".weibocdn.com"],
                    },
                    "tiktok": {
                        "referer": "https://www.tiktok.com/",
                        "dnr_domains": ["tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "tiktokv.com"],
                        "go_media_suffixes": [".tiktokcdn.com", ".tiktokcdn-us.com", ".tiktokcdn-eu.com", ".tiktokv.com"],
                    },
                },
                "parity_vectors": {
                    "bilibili_positive": [
                        "https://upos-sz.bilivideo.com/upgcxcode/a.m4s",
                        "https://sub.bili.akamaized.net/a.m4s",
                        "https://edge.akamaized.net/mirror/upgcxcode/a.m4s",
                    ],
                    "bilibili_negative": [
                        "https://bilivideo.com/upgcxcode/apex.m4s",
                        "https://vod-progressive.akamaized.net/vimeo/a.mp4",
                    ],
                    "weibo_positive": ["https://f.video.weibocdn.com/o0/a.mp4"],
                    "weibo_negative": ["https://weibocdn.com/o0/apex.mp4"],
                    "tiktok_positive": ["https://v16.tiktokcdn.com/video/tos/a.mp4"],
                    "tiktok_negative": [
                        "https://tiktokcdn.com/apex.mp4",
                        "https://v16.tiktokcdn.com/a.mp4?tk=tt_chain_token",
                    ],
                },
            },
            indent=2,
        ) + "\n",
    )
    _write(
        repo / "frontend/src/extension/hostWhitelist.ts",
        'const PLATFORM_CDN_GROUPS = [\n'
        '  { group: "b", httpsHosts: ["*.bilivideo.com", "*.bilivideo.cn", "*.hdslb.com", "*.akamaized.net"] },\n'
        '  { group: "w", httpsHosts: ["*.weibocdn.com", "*.sinaimg.cn"] },\n'
        '  { group: "p", httpsHosts: ["*.pinimg.com", "ci.xiaohongshu.com", "*.douyin.com"] },\n'
        '  { group: "t", httpsHosts: ["*.tiktokcdn.com", "*.tiktokcdn-us.com", "*.tiktokcdn-eu.com", "*.tiktokv.com"] },\n'
        '] as const;\n',
    )
    _write(
        repo / "frontend/src/extension/bg/taskHistoryStore.ts",
        'const BLOCKED_CDN_HOST_SUFFIXES: readonly string[] = [\n'
        '  "bilivideo.com", "bilivideo.cn", "hdslb.com", "akamaized.net",\n'
        '  "weibocdn.com", "sinaimg.cn", "pinimg.com",\n'
        '  "tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "tiktokv.com",\n'
        '];\n'
        'const BLOCKED_CDN_EXACT_HOSTS = new Set<string>(["ci.xiaohongshu.com"]);\n',
    )
    _write(
        repo / "frontend/src/extension/dnrRules.ts",
        'const RULE_1003_WEIBO_DOMAINS = ["weibocdn.com", "sinaimg.cn"] as const;\n'
        'const RULE_1004_BILIBILI_DOMAINS = ["bilivideo.com", "bilivideo.cn", "hdslb.com"] as const;\n'
        'const RULE_1009_TIKTOK_DOMAINS = ["tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "tiktokv.com"] as const;\n'
        'const RULE_1006_1008_BILIBILI_AKAMAI_RULES = [\n'
        '  { id: 1006, urlFilter: "||upos-*.akamaized.net/" },\n'
        '  { id: 1007, urlFilter: "://*bili*.akamaized.net/" },\n'
        '  { id: 1008, urlFilter: "/upgcxcode/" },\n'
        '] as const;\n',
    )
    _write(
        repo / "frontend/src/core/media/cdnTransportHints.ts",
        'const REFERER_PROTECTED_AUDIO_HOST_SUFFIXES = [".bilivideo.com", ".bilivideo.cn"] as const;\n'
        'const REFERER_BLOCKED_WEB_IMAGE_HOST_SUFFIXES = [".sinaimg.cn", ".weibocdn.com"] as const;\n'
        'const ok = host.startsWith("upos-") || host.includes("bili") || lowerPath.includes("/upgcxcode/");\n',
    )
    _write(
        repo / "backend/internal/platform/bilibili/adapter.go",
        'package bilibili\nvar _ = []string{".bilivideo.com", ".bilivideo.cn", ".akamaized.net"}\n',
    )
    _write(
        repo / "backend/internal/platform/weibo/public_media.go",
        'package weibo\nconst _ = ".weibocdn.com"\n',
    )
    _write(
        repo / "backend/internal/platform/tiktok/play302.go",
        'package tiktok\nvar _ = []string{".tiktokcdn.com", ".tiktokcdn-us.com", ".tiktokcdn-eu.com", ".tiktokv.com"}\n',
    )


class CheckSSOTConsistencyTests(unittest.TestCase):
    def test_valid_synthetic_repo_passes_library_and_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            report = SSOT.run_all_checks(repo)
            self.assertTrue(report["passed"], msg=report["violations"])
            self.assertEqual(report["checks"], 12)
            self.assertEqual(report["summary"]["core_platforms"], 3)
            self.assertEqual(report["summary"]["product_version"], "0.1.0")
            self.assertEqual(report["summary"]["extension_version"], "0.1.0")
            self.assertEqual(report["summary"]["mediabunny_version"], "1.65.2")
            self.assertEqual(report["summary"]["go_toolchain"], "1.27.4")
            self.assertEqual(report["summary"]["runtime_lock_files"], 6)
            self.assertEqual(report["summary"]["agent_version"], "0.1.0")

            proc = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(repo)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            self.assertTrue(json.loads(proc.stdout)["passed"])

    def test_controlled_failures_detect_each_ssot_drift(self) -> None:
        mutations = [
            (
                "package-json-version-drift",
                "frontend/package.json",
                lambda s: s.replace('"0.1.0"', '"0.0.9"'),
                "[ext-ssot]",
            ),
            (
                "package-json-name-drift",
                "frontend/package.json",
                lambda s: s.replace('"dokitool-web"', '"bk-sv-vue3"'),
                "[ext-ssot]",
            ),
            (
                "mediabunny-notice-drift",
                "NOTICE",
                lambda s: s.replace("1.65.2", "1.64.0"),
                "[mediabunny-ssot]",
            ),
            (
                "release-build-hardcoded-go-version",
                ".github/workflows/release-build.yml",
                lambda s: s.replace("go-version-file: backend/go.mod", "go-version: '1.27.4'"),
                "[go-ssot]",
            ),
            (
                "release-build-auto-push-main-drift",
                ".github/workflows/release-build.yml",
                lambda s: "on:\n  push:\n    branches: [main]\n" + s,
                "[go-ssot]",
            ),
            (
                "upstream-canary-deno-drift",
                ".github/workflows/upstream-canary.yml",
                lambda s: s.replace("/download/v2.9.8/", "/download/v2.9.7/"),
                "[runtime-pins]",
            ),
            (
                "hardcoded-mcp-version",
                "tools/dokitool-agent/mcp_server.py",
                lambda s: s.replace("AGENT_VERSION", '"0.1.0"'),
                "[agent-ssot]",
            ),
            (
                "agent-version-product-drift",
                "tools/dokitool-agent/security.py",
                lambda s: s.replace('"0.1.0"', '"1.0.0"'),
                "[agent-ssot]",
            ),
            (
                "agent-pyproject-nonempty-deps",
                "tools/dokitool-agent/pyproject.toml",
                lambda s: s.replace("dependencies = []", 'dependencies = ["requests"]'),
                "[agent-ssot]",
            ),
            (
                "agent-pyproject-hardcoded-version",
                "tools/dokitool-agent/pyproject.toml",
                lambda s: s.replace('dynamic = ["version"]', 'version = "0.1.0"'),
                "[agent-ssot]",
            ),
            (
                "readme-mv3-badge-version-drift",
                "README.md",
                lambda s: s + "\n![Chrome MV3](https://img.shields.io/badge/Chrome_MV3-v0.0.9-10b981)\n",
                "[ext-ssot]",
            ),
            (
                "extension-doc-title-version-drift",
                "docs/EXTENSION.md",
                lambda s: "# DokiTool Chrome MV3 侧边栏原生扩展（`v0.0.9`）\n" + s,
                "[ext-ssot]",
            ),
            (
                "extension-doc-current-version-drift",
                "docs/EXTENSION.md",
                lambda s: s + "\n当前版本 **`v0.0.9`**\n",
                "[ext-ssot]",
            ),
            (
                "docs-broken-relative-link",
                "README.md",
                lambda s: s + "\nSee [missing guide](docs/DOES-NOT-EXIST.md)\n",
                "[docs-links]",
            ),
            (
                "docs-link-escapes-repo-root",
                "README.md",
                lambda s: s + "\nSee [outside](../../outside.md)\n",
                "[docs-links]",
            ),
            (
                "docs-home-path-leak",
                "docs/EXTENSION.md",
                lambda s: s + "\nSee /Users/alice/dev/repo for details\n",
                "[docs-desensitize]",
            ),
            (
                "issue-template-path-leak",
                ".github/ISSUE_TEMPLATE/bug_report.yml",
                lambda s: s + "\n# /Users/alice/secret\n",
                "[docs-desensitize]",
            ),
            (
                "docs-local-proxy-leak",
                "README.md",
                lambda s: s + "\nProxy: http://127.0.0.1:7897\n",
                "[docs-desensitize]",
            ),
            (
                "samples-expected-platforms-drift",
                "scripts/prod-smoke/samples.json",
                lambda s: s.replace('"pinterest", ', "").replace('"pinterest",\n', ""),
                "[platform-ssot]",
            ),
            (
                "generic-named-missing-core-exclusion",
                "backend/internal/platform/ytgeneric/generic_named.go",
                lambda s: s.replace('"-pinterest.*", ', ""),
                "[platform-ssot]",
            ),
            (
                "index-html-missing-core-platform",
                "frontend/index.html",
                lambda s: s.replace("Pinterest", ""),
                "[platform-ssot]",
            ),
            (
                "index-html-single-letter-x-boundary",
                "frontend/index.html",
                lambda s: s.replace("和 X", "和 EXIF").replace(",X", ",EXIF"),
                "[platform-ssot]",
            ),
            (
                "index-html-missing-jsonld-webapp-desc",
                "frontend/index.html",
                lambda s: s.replace('"description":"支持抖音、Pinterest 和 X"', '"description":""'),
                "[platform-ssot]",
            ),
            (
                "cdn-unclassified-whitelist-host",
                "frontend/src/extension/hostWhitelist.ts",
                lambda s: s.replace('"*.pinimg.com"', '"*.pinimg.com", "*.newcdn.example"'),
                "[cdn-ssot]",
            ),
            (
                "cdn-g6-missing-pure-suffix",
                "frontend/src/extension/bg/taskHistoryStore.ts",
                lambda s: s.replace('"pinimg.com",', ""),
                "[cdn-ssot]",
            ),
            (
                "cdn-g6-overblocks-page-capable-host",
                "frontend/src/extension/bg/taskHistoryStore.ts",
                lambda s: s.replace('"pinimg.com",', '"pinimg.com", "douyin.com",'),
                "[cdn-ssot]",
            ),
            (
                "cdn-ts-akamai-path-drift",
                "frontend/src/core/media/cdnTransportHints.ts",
                lambda s: s.replace('lowerPath.includes("/upgcxcode/")', 'lowerPath.startsWith("/upgcxcode/")'),
                "[cdn-ssot]",
            ),
            (
                "cdn-agent-bilibili-apex-regression",
                "tools/dokitool-agent/security.py",
                lambda s: s.replace('len(parts) >= 3 and h.endswith((".bilivideo.com"', 'h == "bilivideo.com" or h.endswith((".bilivideo.com"'),
                "[cdn-ssot]",
            ),
            (
                "docs-broken-heading-anchor",
                "README.md",
                lambda s: s + "\nSee [Bad Anchor](docs/EXTENSION.md#does-not-exist)\n",
                "[docs-links]",
            ),
            (
                "docs-broken-intra-file-anchor",
                "README.md",
                lambda s: s + "\nJump to [Missing](#no-such-heading)\n",
                "[docs-links]",
            ),
            (
                "scripts-readme-path-leak",
                "scripts/prod-smoke/README.md",
                lambda s: s + "\nDebug path: /Users/bob/private\n",
                "[docs-desensitize]",
            ),
            (
                "api-doc-missing-openapi-route",
                "docs/API.md",
                lambda s: s.replace("/api/monitor/patrol", "/api/other"),
                "[docs-facts]",
            ),
            (
                "agent-readme-missing-cli-subcommand",
                "tools/dokitool-agent/README.md",
                lambda s: s.replace("`bundle`", "`other`"),
                "[docs-facts]",
            ),
            (
                "agent-skill-missing-mcp-tool",
                "tools/dokitool-agent/SKILL.md",
                lambda s: s.replace("dokitool_build_bundle", "dokitool_other"),
                "[docs-facts]",
            ),
            (
                "llms-missing-core-platform",
                "frontend/public/llms.txt",
                lambda s: s.replace("pinterest, ", ""),
                "[docs-facts]",
            ),
            (
                "llms-full-missing-core-platform",
                "frontend/public/llms-full.txt",
                lambda s: s.replace("pinterest, ", ""),
                "[docs-facts]",
            ),
            (
                "llms-full-missing-mcp-tool",
                "frontend/public/llms-full.txt",
                lambda s: s.replace("dokitool_build_bundle", "dokitool_other"),
                "[docs-facts]",
            ),
            (
                "active-doc-retired-php-path",
                "docs/API.md",
                lambda s: s + "\nLegacy entry: backend/lib/gateway.php\n",
                "[docs-facts]",
            ),
            (
                "active-doc-retired-userscript-mux",
                "docs/EXTENSION.md",
                lambda s: s + "\nCalls mux_download via userscript.\n",
                "[docs-facts]",
            ),
            (
                "active-doc-phantom-mcp-tool",
                "tools/dokitool-agent/README.md",
                lambda s: s + "\nAlso exposes prepare_media_bundle.\n",
                "[docs-facts]",
            ),
            (
                "active-doc-stale-repo-owner",
                "README.md",
                lambda s: s + "\nRepo: https://github.com/Brilliant666/DokiTool-Go\n",
                "[docs-facts]",
            ),
            (
                "active-doc-retired-release-issue",
                "docs/EXTENSION.md",
                lambda s: s + "\n通过正式发布 Issue 部署。\n",
                "[docs-facts]",
            ),
            (
                "openapi-empty-paths-fail-closed",
                "docs/openapi.json",
                lambda _s: json.dumps({"openapi": "3.1.0", "paths": {}}),
                "[docs-facts]",
            ),
            (
                "cli-parser-extraction-empty-fail-closed",
                "tools/dokitool-agent/cli.py",
                lambda _s: "def build_parser():\n    return None\n",
                "[docs-facts]",
            ),
            (
                "cli-subcommand-renamed-fail-closed",
                "tools/dokitool-agent/cli.py",
                lambda s: s.replace('"bundle"', '"package"'),
                "[docs-facts]",
            ),
            (
                "mcp-extraction-empty-fail-closed",
                "tools/dokitool-agent/mcp_server.py",
                lambda _s: 'from security import AGENT_VERSION\nINFO = {"version": AGENT_VERSION}\nTOOLS = []\n',
                "[docs-facts]",
            ),
            (
                "mcp-phantom-tool-in-skill-doc-fail-closed",
                "tools/dokitool-agent/SKILL.md",
                lambda s: s + "\nDeprecated tool: `dokitool_removed_tool`\n",
                "[docs-facts]",
            ),
            (
                "platforms-json-empty-fail-closed",
                "backend/config/platforms.json",
                lambda _s: "[]\n",
                "[docs-facts]",
            ),
            (
                "watch-marker-missing-fail-closed",
                "scripts/check-upstream-updates.py",
                lambda _s: "# refactored without MARKER\n",
                "[docs-facts]",
            ),
            (
                "watch-doc-stale-marker-fail-closed",
                "docs/UPSTREAM-WATCH.md",
                lambda s: s.replace(":v3:", ":v2:"),
                "[docs-facts]",
            ),
            (
                "allowed-signers-private-key-leak-fail-closed",
                "ops/release/allowed_signers",
                lambda _s: ("-----BEGIN OPENSSH " + "PRIVATE KEY-----\nabc\n-----END OPENSSH " + "PRIVATE KEY-----\n"),
                "[release-signing]",
            ),
            (
                "allowed-signers-non-ed25519-key-fail-closed",
                "ops/release/allowed_signers",
                lambda _s: 'release@dokitool.com namespaces="dokitool-release" ssh-rsa ' + ("A" * 68) + "\n",
                "[release-signing]",
            ),
            (
                "allowed-signers-missing-namespace-fail-closed",
                "ops/release/allowed_signers",
                lambda _s: "release@dokitool.com ssh-ed25519 " + ("A" * 68) + "\n",
                "[release-signing]",
            ),
            (
                "allowed-signers-wildcard-principal-fail-closed",
                "ops/release/allowed_signers",
                lambda _s: '* namespaces="dokitool-release" ssh-ed25519 ' + ("A" * 68) + "\n",
                "[release-signing]",
            ),
            (
                "allowed-signers-domain-wildcard-principal-fail-closed",
                "ops/release/allowed_signers",
                lambda _s: '*@dokitool.com namespaces="dokitool-release" ssh-ed25519 ' + ("A" * 68) + "\n",
                "[release-signing]",
            ),
            (
                "allowed-signers-comma-multi-principal-fail-closed",
                "ops/release/allowed_signers",
                lambda _s: 'release@dokitool.com,other@dokitool.com namespaces="dokitool-release" ssh-ed25519 ' + ("A" * 68) + "\n",
                "[release-signing]",
            ),
            (
                "allowed-signers-overlong-principal-fail-closed",
                "ops/release/allowed_signers",
                lambda _s: ("a" * 129) + ' namespaces="dokitool-release" ssh-ed25519 ' + ("A" * 68) + "\n",
                "[release-signing]",
            ),
        ]
        for label, rel, mutate, expected_tag in mutations:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _create_valid_repo(repo)
                target = repo / rel
                target.write_text(mutate(target.read_text(encoding="utf-8")), encoding="utf-8")
                report = SSOT.run_all_checks(repo)
                self.assertFalse(report["passed"], f"expected failure for {label}")
                self.assertTrue(
                    any(expected_tag in v for v in report["violations"]),
                    msg=f"{label}: expected {expected_tag} in {report['violations']}",
                )
        with self.subTest(case="allowed-signers-symlink-fail-closed"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            real_target = repo / "ops/release/real_signers"
            real_target.write_text((repo / "ops/release/allowed_signers").read_text(encoding="utf-8"), encoding="utf-8")
            (repo / "ops/release/allowed_signers").unlink()
            (repo / "ops/release/allowed_signers").symlink_to(real_target)
            report = SSOT.run_all_checks(repo)
            self.assertFalse(report["passed"], "expected symlinked allowed_signers to fail closed")
            self.assertTrue(
                any("[release-signing]" in v and "symlink" in v for v in report["violations"]),
                msg=f"expected symlink violation in {report['violations']}",
            )

    def test_check10_fail_closed_on_missing_required_sources_or_docs(self) -> None:
        required_files = [
            "docs/openapi.json",
            "docs/API.md",
            "tools/dokitool-agent/cli.py",
            "tools/dokitool-agent/mcp_server.py",
            "tools/dokitool-agent/README.md",
            "tools/dokitool-agent/SKILL.md",
            "frontend/public/llms.txt",
            "frontend/public/llms-full.txt",
            "backend/config/platforms.json",
            "docs/PLATFORM-ARCHITECTURE.md",
            "scripts/check-upstream-updates.py",
            "docs/UPSTREAM-WATCH.md",
            "docs/UPSTREAM-CANARY.md",
        ]
        for rel in required_files:
            with self.subTest(missing=rel), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _create_valid_repo(repo)
                (repo / rel).unlink()
                _, violations = SSOT.check_docs_fact_and_capability_parity(repo)
                self.assertTrue(
                    any("[docs-facts]" in v for v in violations),
                    msg=f"deleting {rel} must fail Check #10 closed, got {violations}",
                )

    def test_narrative_docs_without_literal_versions_still_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            # Narrative Markdown prose should NOT be coupled to patch-level literal versions.
            _write(repo / "README.md", "# DokiTool\nZero-Cookie Media Downloader: 抖音, Pinterest, X\n")
            _write(repo / "docs/EXTENSION.md", "# Chrome MV3 Extension\n")
            _write(repo / "docs/RELEASE-RECEIPT.md", "# Release Receipt Template\n")
            _write(repo / "frontend/public/llms.txt", "# DokiTool\ndouyin pinterest x | platforms inspect bundle\n")
            _write(
                repo / "frontend/public/llms-full.txt",
                "# DokiTool Full\ndouyin pinterest x | platforms inspect bundle | dokitool_inspect_media dokitool_build_bundle\n",
            )
            report = SSOT.run_all_checks(repo)
            self.assertTrue(report["passed"], msg=report["violations"])

    def test_real_repo_passes_ssot_consistency(self) -> None:
        report = SSOT.run_all_checks(ROOT)
        self.assertTrue(report["passed"], msg=report["violations"])
        agents_lf = (ROOT / "AGENTS.md").read_bytes().replace(b"\r\n", b"\n")
        agents_crlf = agents_lf.replace(b"\n", b"\r\n")
        self.assertLessEqual(
            len(agents_crlf),
            SSOT.MAX_AGENTS_MD_BYTES,
            msg=f"AGENTS.md exceeds {SSOT.MAX_AGENTS_MD_BYTES} bytes under Windows CRLF ({len(agents_crlf)} bytes)",
        )

    def test_independent_product_and_extension_versions_ssot(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            # Bump product version to 0.2.0 while keeping extension_version pinned at 0.1.0 -> MUST PASS
            _write(repo / "VERSION", "0.2.0\n")
            for rel in ("frontend/package.json", "frontend/package-lock.json", "tools/dokitool-agent/security.py"):
                p = repo / rel
                p.write_text(p.read_text(encoding="utf-8").replace("0.1.0", "0.2.0"), encoding="utf-8")
            report = SSOT.run_all_checks(repo)
            self.assertTrue(report["passed"], msg=report["violations"])
            self.assertEqual(report["summary"]["product_version"], "0.2.0")
            self.assertEqual(report["summary"]["extension_version"], "0.1.0")
            self.assertEqual(report["summary"]["agent_version"], "0.2.0")

            # Missing or invalid VERSION fails closed
            _write(repo / "VERSION", "v0.2.0\n")
            bad_ver = SSOT.run_all_checks(repo)
            self.assertFalse(bad_ver["passed"])
            self.assertTrue(any("[product-ssot]" in v for v in bad_ver["violations"]))

            # Restore VERSION, break README Chrome_MV3 badge against extension_version -> fails closed
            _write(repo / "VERSION", "0.2.0\n")
            readme = repo / "README.md"
            readme.write_text(readme.read_text(encoding="utf-8") + "\n![Chrome](Chrome_MV3-v0.2.0-blue)\n", encoding="utf-8")
            bad_ext_badge = SSOT.run_all_checks(repo)
            self.assertFalse(bad_ext_badge["passed"])
            self.assertTrue(any("Chrome_MV3 badge" in v for v in bad_ext_badge["violations"]))

            # Baseline version higher than extensionReleaseMeta.json -> fails closed (regression guard)
            _create_valid_repo(repo)
            base_path = repo / "frontend/src/core/extensionReleaseBaseline.json"
            base_obj = json.loads(base_path.read_text(encoding="utf-8"))
            base_obj["released_extension_version"] = "0.1.5"
            base_path.write_text(json.dumps(base_obj, indent=2) + "\n", encoding="utf-8")
            regressed = SSOT.run_all_checks(repo)
            self.assertFalse(regressed["passed"])
            self.assertTrue(any("[ext-baseline-ssot]" in v for v in regressed["violations"]))

    def test_agent_governance_agents_md_and_frontmatter_fail_closed(self) -> None:
        # 1. AGENTS.md boundary failures
        with self.subTest(case="agents-md-missing"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            (repo / "AGENTS.md").unlink()
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("[agent-governance]" in e and "AGENTS.md" in e for e in errs), msg=errs)

        with self.subTest(case="agents-md-oversized"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            _write(repo / "AGENTS.md", "# Oversized\n" + ("a" * 4100) + "\n")
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("outside allowed range" in e for e in errs), msg=errs)

        with self.subTest(case="agents-md-inline-at-expansion"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            _write(repo / "AGENTS.md", "# Bad\nInclude " + "@" + "[sec](SECURITY.md)\n")
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("expansion syntax" in e for e in errs), msg=errs)

        with self.subTest(case="agents-md-symlink"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            real = repo / "REAL_AGENTS.md"
            real.write_text((repo / "AGENTS.md").read_text(encoding="utf-8"), encoding="utf-8")
            (repo / "AGENTS.md").unlink()
            (repo / "AGENTS.md").symlink_to(real)
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("symlink" in e for e in errs), msg=errs)

        with self.subTest(case="agents-md-non-utf8"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            (repo / "AGENTS.md").write_bytes(b"\xff\xfe# bad utf8\n")
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("invalid UTF-8" in e for e in errs), msg=errs)

        # 2. Frontmatter parser fail-closed matrix (pure Python stdlib)
        bad_frontmatters = [
            ("missing-opening", "name: dokitool-dev-delivery\ndescription: x\n---\n# Body\n"),
            ("missing-closing", "---\nname: dokitool-dev-delivery\ndescription: x\n# Body\n"),
            ("utf8-bom", "\ufeff---\nname: dokitool-dev-delivery\ndescription: x\n---\n"),
            ("duplicate-name", "---\nname: dokitool-dev-delivery\nname: other\ndescription: x\n---\n"),
            ("duplicate-description", "---\nname: dokitool-dev-delivery\ndescription: a\ndescription: b\n---\n"),
            ("empty-description-quoted", '---\nname: dokitool-dev-delivery\ndescription: "   "\n---\n'),
            ("empty-block-scalar", "---\nname: dokitool-dev-delivery\ndescription: >-\n\n---\n"),
            ("name-dir-mismatch", "---\nname: wrong-name\ndescription: valid\n---\n"),
            ("missing-space-after-colon", "---\nname:dokitool-dev-delivery\ndescription:ok\n---\n"),
            ("tab-after-colon", "---\nname:\tdokitool-dev-delivery\ndescription: ok\n---\n"),
            ("comment-only-description", "---\nname: dokitool-dev-delivery\ndescription: # just a comment\n---\n"),
            ("unquoted-null-lower", "---\nname: dokitool-dev-delivery\ndescription: null\n---\n"),
            ("unquoted-null-upper", "---\nname: dokitool-dev-delivery\ndescription: NULL\n---\n"),
            ("unquoted-null-tilde", "---\nname: dokitool-dev-delivery\ndescription: ~\n---\n"),
            ("unquoted-null-with-comment", "---\nname: dokitool-dev-delivery\ndescription: null # empty\n---\n"),
            ("unquoted-bool-description", "---\nname: dokitool-dev-delivery\ndescription: true\n---\n"),
            ("trailing-colon-plain-scalar", "---\nname: dokitool-dev-delivery\ndescription: bad:\n---\n"),
            ("tab-indent", "---\nname: dokitool-dev-delivery\ndescription: >-\n\tindented\n---\n"),
            ("inconsistent-block-indent", "---\nname: dokitool-dev-delivery\ndescription: >-\n    line1\n  line2\n---\n"),
            ("bad-block-header", "---\nname: dokitool-dev-delivery\ndescription: >- bogus\n  line1\n---\n"),
            ("malformed-no-colon", "---\nname: dokitool-dev-delivery\nnot_a_kv_pair\ndescription: ok\n---\n"),
            ("nested-mapping-rejected", "---\nname: dokitool-dev-delivery\ndescription:\n  nested: bad\n---\n"),
            ("unquoted-colon-space", "---\nname: dokitool-dev-delivery\ndescription: bad: value\n---\n"),
        ]
        skill_rel = "dokitool-dev-delivery/SKILL.md"
        for label, fm_text in bad_frontmatters:
            with self.subTest(frontmatter=label), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _create_valid_repo(repo)
                _write(repo / ".agents/skills" / skill_rel, fm_text)
                _, errs = SSOT.check_agent_governance_ssot(repo)
                self.assertTrue(any("[agent-governance]" in e for e in errs), msg=f"{label}: {errs}")

        # Valid quoted & multiline styles pass
        valid_frontmatters = [
            '---\nname: "dokitool-dev-delivery"\ndescription: \'Single quoted \'\'ok\'\' text\'\n---\n',
            "---\n# comment\nname: dokitool-dev-delivery\ndescription: |\n  Line 1\n\n  Line 2\n---\n",
            "---\nname: dokitool-dev-delivery\ndescription: Valid plain scalar # trailing comment\n---\n",
            '---\nname: dokitool-dev-delivery\ndescription: "null"\n---\n',
        ]
        for idx, fm_head in enumerate(valid_frontmatters):
            with self.subTest(valid_fm=idx), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _create_valid_repo(repo)
                _write(
                    repo / ".agents/skills" / skill_rel,
                    fm_head
                    + "[references/task-contracts.md](references/task-contracts.md) "
                    + "[../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md)\n",
                )
                _, errs = SSOT.check_agent_governance_ssot(repo)
                self.assertEqual(errs, [], msg=errs)

    def test_agent_governance_auto_exec_allowlist_and_aliases_fail_closed(self) -> None:
        forbidden_files = [
            ".agents/rules/high-risk-boundaries.md",
            ".agents/hooks.json",
            ".agents/mcp_config.json",
            ".agents/agents/custom-worker.md",
            ".agents/skills/dokitool-dev-delivery/scripts/run.py",
            ".agents/skills/dokitool-dev-delivery/extra.txt",
            ".agents/workflows.json",
            ".agents/workflow.json",
            ".agents/plugins.json",
            ".agents/skills.json",
            ".agents/rules.json",
            ".agents/sidecars/demo/sidecar.json",
            ".mcp.json",
            "hooks.json",
            "mcp_config.json",
            "workflows.json",
            "workflow.json",
            "plugins.json",
            "skills.json",
            "rules.json",
            "gemini-extension.json",
            "sidecars/demo/sidecar.json",
            "plugins/demo/plugin.json",
            ".antigravity-plugin/plugin.json",
            ".gemini-plugin/plugin.json",
            ".claude-plugin/plugin.json",
            ".agent/rules.md",
            "_agents/rules.md",
            "_agent/rules.md",
        ]
        for rel in forbidden_files:
            with self.subTest(forbidden=rel), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _create_valid_repo(repo)
                _write(repo / rel, "{}\n")
                _, errs = SSOT.check_agent_governance_ssot(repo)
                self.assertTrue(any("[agent-governance]" in e for e in errs), msg=f"{rel}: {errs}")

        # Even an empty .agents/rules/ directory must fail closed in synthetic check
        with self.subTest(forbidden="empty-.agents/rules"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            (repo / ".agents/rules").mkdir(parents=True)
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any(".agents/rules/" in e for e in errs), msg=errs)

    def test_agent_governance_skill_uniqueness_and_build_artifact_immunity(self) -> None:
        # Duplicate skill name colliding with tools/dokitool-agent/SKILL.md fails closed
        with self.subTest(case="duplicate-with-tools-skill"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            _write(
                repo / ".agents/skills/dokitool-agent/SKILL.md",
                "---\nname: dokitool-agent\ndescription: Duplicate skill name\n---\n",
            )
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("duplicate skill name 'dokitool-agent'" in e for e in errs), msg=errs)

        # Presence of untracked build artifact tools/dokitool-agent/build/lib/dokitool_agent/SKILL.md MUST NOT false-positive
        with self.subTest(case="build-artifact-skill-ignored"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            _write(
                repo / "tools/dokitool-agent/build/lib/dokitool_agent/SKILL.md",
                (repo / "tools/dokitool-agent/SKILL.md").read_text(encoding="utf-8"),
            )
            report = SSOT.run_all_checks(repo)
            self.assertTrue(report["passed"], msg=report["violations"])
            self.assertEqual(report["summary"]["repo_unique_skills"], 3)

    def test_agent_governance_references_scope_symlinks_and_shared_truth(self) -> None:
        skill_path = Path(".agents/skills/dokitool-dev-delivery/SKILL.md")
        bad_ref_injections = [
            ("broken-md-link", "\nSee [missing](references/does-not-exist.md)\n"),
            ("broken-backtick-ref", "\nSee `references/does-not-exist.md`\n"),
            ("backslash-md-link", "\nSee [win](references\\task-contracts.md)\n"),
            ("backslash-backtick", "\nSee `references\\task-contracts.md`\n"),
            ("abs-posix-md-link", "\nSee [abs](/AGENTS.md)\n"),
            ("abs-win-md-link", "\nSee [win](C:/temp/task-contracts.md)\n"),
            ("abs-backtick-ref", "\nSee `/abs/references/task-contracts.md`\n"),
            ("directory-md-link", "\nSee [dir](references)\n"),
            ("directory-backtick", "\nSee `../../references`\n"),
            ("escape-root-link", "\nSee [escape](../../../../outside.md)\n"),
            ("cross-skill-private-ref", "\nSee [other](../dokitool-independent-review/references/review-rubric.md)\n"),
            ("cross-skill-backtick-ref", "\nSee `../dokitool-independent-review/references/review-rubric.md`\n"),
        ]
        for label, snippet in bad_ref_injections:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _create_valid_repo(repo)
                target = repo / skill_path
                target.write_text(target.read_text(encoding="utf-8") + snippet, encoding="utf-8")
                _, errs = SSOT.check_agent_governance_ssot(repo)
                self.assertTrue(any("[agent-governance]" in e for e in errs), msg=f"{label}: {errs}")

        # Symlink target file inside references/
        with self.subTest(case="symlink-ref-file"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            link_path = repo / ".agents/skills/dokitool-dev-delivery/references/alias.md"
            link_path.symlink_to(repo / ".agents/references/high-risk-boundaries.md")
            target = repo / skill_path
            target.write_text(target.read_text(encoding="utf-8") + "\nSee [alias](references/alias.md)\n", encoding="utf-8")
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("symlink" in e for e in errs), msg=errs)

        # Symlink ancestor directory crossed via `..`
        with self.subTest(case="symlink-ancestor-traversal"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            sym_dir = repo / ".agents/skills/dokitool-dev-delivery/references/linkdir"
            sym_dir.symlink_to(repo / ".agents/references")
            target = repo / skill_path
            target.write_text(
                target.read_text(encoding="utf-8") + "\nSee [sneaky](references/linkdir/high-risk-boundaries.md)\n",
                encoding="utf-8",
            )
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("symlink" in e for e in errs), msg=errs)

        # Missing shared high-risk reference in one skill fails closed
        with self.subTest(case="missing-shared-ref-in-skill"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            target = repo / skill_path
            target.write_text(
                target.read_text(encoding="utf-8").replace(
                    "[../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md)",
                    "none",
                ),
                encoding="utf-8",
            )
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("must reference shared high-risk truth source" in e for e in errs), msg=errs)

        # Duplicating high-risk-boundaries.md inside a skill's references/ fails closed
        with self.subTest(case="duplicated-high-risk-ref"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            _write(
                repo / ".agents/skills/dokitool-dev-delivery/references/high-risk-boundaries.md",
                "# Copy\n",
            )
            _, errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("duplicated high-risk reference" in e for e in errs), msg=errs)

    def test_desensitization_patterns_positive_and_benign_zero_false_positives(self) -> None:
        # Assemble synthetic tokens/paths at runtime so static secret scanners do not false-positive.
        auth_hdr = "Authorization: " + "Bearer " + ("AbCdEf123456" * 3)
        standalone_jwt = "Bearer " + "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6y"
        standalone_tok = "Bearer " + "dkt_" + ("9a8b7c6d" * 3)
        fake_uuid = "12345678-1234-5678-9abc-def012345678"

        positive_cases = [
            ("macos-home-slash", "/Users/alice/workspace/repo", "macos-home-path"),
            ("macos-home-bare", "cd /Users/alice", "macos-home-path"),
            ("macos-home-after-colon", "1:/Users/alice/bin", "macos-home-path"),
            ("linux-home-slash", "/home/bob/work/repo", "linux-home-path"),
            ("linux-home-bare", "cd /home/bob", "linux-home-path"),
            ("linux-home-after-colon", "PATH=/usr/bin:/home/bob/bin", "linux-home-path"),
            ("win-user-backslash", "C:\\Users\\alice\\repo", "windows-user-path"),
            ("win-user-json-escaped", '"C:\\\\Users\\\\alice\\\\repo"', "windows-user-path"),
            ("win-user-slash", "D:/Users/alice/repo", "windows-user-path"),
            ("win-unc-user", "\\\\HOST01\\Users\\alice\\repo", "windows-user-path"),
            ("win-unc-no-trailing-slash", "\\\\HOST01\\Users\\alice", "windows-user-path"),
            ("win-unc-json-escaped", '"\\\\\\\\HOST01\\\\Users\\\\alice"', "windows-user-path"),
            ("file-uri-triple-slash", "file" + ":///etc/passwd", "file-uri"),
            ("file-uri-localhost", "file" + "://localhost/tmp/secret.txt", "file-uri"),
            ("file-uri-bare-localhost", "file" + "://localhost", "file-uri"),
            ("file-uri-tilde", "file" + "://~/secret.txt", "file-uri"),
            ("file-uri-encoded-slash", "file" + "://%2Fetc%2Fpasswd", "file-uri"),
            ("file-uri-win-drive", "file" + "://C:/temp/secret.txt", "file-uri"),
            ("file-uri-smb-host", "file" + "://fileserver/share/secret.txt", "file-uri"),
            ("file-uri-unc-backslash", "file" + "://server\\share\\secret.txt", "file-uri"),
            ("gemini-dir-unix", "~/.gemini/config/settings.json", "gemini-dir"),
            ("gemini-dir-win", "C:\\temp\\.gemini\\antigravity", "gemini-dir"),
            ("session-brain-uuid", f"brain/{fake_uuid}/notes.md", "agent-session-path"),
            ("session-brain-win", f"brain\\{fake_uuid}\\notes.md", "agent-session-path"),
            ("session-sys-logs", "/tmp/.system_generated/logs/transcript.jsonl", "agent-session-path"),
            ("session-ag-brain", "/tmp/antigravity/brain/session", "agent-session-path"),
            ("private-dir-ops", "see ops-private/notes.md", "local-private-dir"),
            ("private-dir-loopback", "load dev-loopback-extension/", "local-private-dir"),
            ("local-proxy-port", "http://127.0.0.1:7897", "local-proxy-port"),
            ("auth-bearer-secret", auth_hdr, "raw-bearer-token"),
            ("standalone-jwt-bearer", standalone_jwt, "raw-bearer-token"),
            ("standalone-alnum-bearer", standalone_tok, "raw-bearer-token"),
        ]
        target_files = (
            "AGENTS.md",
            ".agents/references/high-risk-boundaries.md",
            ".agents/skills/dokitool-dev-delivery/SKILL.md",
        )
        for idx, (label, payload, expected_pattern) in enumerate(positive_cases):
            rel = target_files[idx % len(target_files)]
            with self.subTest(case=label, file=rel), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp)
                _create_valid_repo(repo)
                path = repo / rel
                path.write_text(path.read_text(encoding="utf-8") + f"\nLeak: {payload}\n", encoding="utf-8")
                _, errs = SSOT.check_public_docs_desensitization(repo)
                self.assertTrue(
                    any(expected_pattern in e and rel in e for e in errs),
                    msg=f"{label} ({rel}): expected {expected_pattern} in {errs}",
                )

        # Benign normal content (mirroring real tracked docs) must have ZERO false positives
        with self.subTest(case="benign-docs-zero-false-positives"), tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            _create_valid_repo(repo)
            _write(
                repo / "docs/EXTENSION.md",
                "# Extension v0.1.0\n拒绝 `chrome://`、`file://`、IP、内网主机名。\n",
            )
            _write(
                repo / "scripts/prod-smoke/README.md",
                "# Prod Smoke\n扫描 `/Users/`、`/home/`、`C:\\Users\\` 本机路径与 `Bearer` 令牌。\n",
            )
            _write(
                repo / "docs/API.md",
                "# API\n- `GET /api/platforms`\n- `GET /api/monitor/patrol`\n"
                "- `Authorization: Bearer <DOKITOOL_API_TOKEN>`\n"
                "- `Authorization: Bearer $DOKITOOL_API_TOKEN`\n"
                "- `Authorization: Bearer YOUR_TOKEN_PLACEHOLDER_VALUE`\n"
                "- Supports Bearer token authentication and https://example.com/home/page links.\n",
            )
            _, errs = SSOT.check_public_docs_desensitization(repo)
            self.assertEqual(errs, [], msg=errs)

    def test_desensitization_and_governance_real_git_repo_worktree_and_forced_ds_store(self) -> None:
        def _git(cwd: Path, *args: str) -> str:
            proc = subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True)
            return proc.stdout.strip()

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / "repo"
            repo.mkdir()
            _create_valid_repo(repo)
            _write(repo / ".gitignore", ".DS_Store\ntools/dokitool-agent/build/\n")
            _git(repo, "init", "-b", "main")
            _git(repo, "config", "user.name", "Test")
            _git(repo, "config", "user.email", "test@example.invalid")
            _git(repo, "add", ".")
            _git(repo, "commit", "-m", "init")

            # 1) Untracked .gitignore junk (.DS_Store + build/lib/.../SKILL.md) MUST NOT fail
            (repo / ".agents/.DS_Store").write_bytes(b"\x00\x00\x00\x01Bud1\xff\xfe")
            _write(
                repo / "tools/dokitool-agent/build/lib/dokitool_agent/SKILL.md",
                (repo / "tools/dokitool-agent/SKILL.md").read_text(encoding="utf-8"),
            )
            report = SSOT.run_all_checks(repo)
            self.assertTrue(report["passed"], msg=report["violations"])

            # 2) Git worktree support: check runs cleanly inside a real git worktree
            wt = base / "wt"
            _git(repo, "worktree", "add", "-b", "wt-branch", str(wt), "HEAD")
            try:
                wt_report = SSOT.run_all_checks(wt)
                self.assertTrue(wt_report["passed"], msg=wt_report["violations"])
                # Leak inside worktree AGENTS.md is caught
                (wt / "AGENTS.md").write_text(
                    (wt / "AGENTS.md").read_text(encoding="utf-8") + "\nSee /Users/mallory/secret\n",
                    encoding="utf-8",
                )
                _, wt_errs = SSOT.check_public_docs_desensitization(wt)
                self.assertTrue(any("macos-home-path" in e and "AGENTS.md" in e for e in wt_errs), msg=wt_errs)
            finally:
                _git(repo, "worktree", "remove", "--force", str(wt))

            # 3) Nested non-Git synthetic directory inside a Git repo does NOT inherit parent's index
            nested = repo / "tmp-nested-synthetic"
            nested.mkdir()
            _create_valid_repo(nested)
            _write(nested / "AGENTS.md", "# Nested\nLeak: /Users/nested/private\n")
            _, nested_errs = SSOT.check_public_docs_desensitization(nested)
            self.assertTrue(any("macos-home-path" in e and "AGENTS.md" in e for e in nested_errs), msg=nested_errs)

            # 4) Force-tracking .agents/.DS_Store via `git add -f` MUST fail closed (never silently skipped!)
            _git(repo, "add", "-f", ".agents/.DS_Store")
            _, ds_desens_errs = SSOT.check_public_docs_desensitization(repo)
            _, ds_gov_errs = SSOT.check_agent_governance_ssot(repo)
            self.assertTrue(any("NUL byte" in e and ".DS_Store" in e for e in ds_desens_errs), msg=ds_desens_errs)
            self.assertTrue(any("allowlist" in e and ".DS_Store" in e for e in ds_gov_errs), msg=ds_gov_errs)
            _git(repo, "rm", "--cached", "-f", ".agents/.DS_Store")

            # 5) Tracked non-UTF-8 file under .agents/ MUST fail closed in desensitization
            bad_utf8 = repo / ".agents/notes.txt"
            bad_utf8.write_bytes(b"\xff\xfe\xfdnot-utf8")
            _git(repo, "add", "-f", ".agents/notes.txt")
            _, utf8_errs = SSOT.check_public_docs_desensitization(repo)
            self.assertTrue(any("invalid UTF-8" in e and "notes.txt" in e for e in utf8_errs), msg=utf8_errs)

            # 6) Tracked text file of non-.md extension with leak MUST be scanned & fail closed
            bad_utf8.write_text("hidden ops-private reference\n", encoding="utf-8")
            _, txt_errs = SSOT.check_public_docs_desensitization(repo)
            self.assertTrue(any("local-private-dir" in e and "notes.txt" in e for e in txt_errs), msg=txt_errs)

            # 7) Tracked file deleted from working tree MUST fail closed (not silently skipped)
            bad_utf8.unlink()
            _, missing_errs = SSOT.check_public_docs_desensitization(repo)
            self.assertTrue(any("missing from working tree" in e and "notes.txt" in e for e in missing_errs), msg=missing_errs)


if __name__ == "__main__":
    unittest.main()
