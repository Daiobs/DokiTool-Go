# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub Issue for security vulnerabilities, credential leaks, SSRF bypasses, extension permission escapes, or active abuse vectors.

Instead, report security issues privately using **GitHub Private Vulnerability Reporting** under this repository's **Security** tab (`Security -> Advisories -> Report a vulnerability`), or contact the repository maintainer privately.

Please include:
- A clear description of the vulnerability and affected component (Backend Go API, Caddy gateway, Web SPA, Chrome MV3 Extension, Agent CLI/MCP, or CI/Release pipeline);
- Minimal sanitized reproduction steps (strip all real tokens, cookies, signed media URLs, server IPs, and local paths);
- Expected impact and any suggested mitigation.

## Security Boundaries & Invariants

DokiTool enforces the following non-negotiable security boundaries:

1. **Zero User Login / Zero Cookie Collection**: Neither the server nor any client collects, reads, or forwards user third-party platform cookies or session credentials.
2. **Zero Server Media Relay**: Media bytes are fetched directly from upstream platform CDNs by the user's browser, extension, or local Agent CLI. The server does not proxy or relay full media streams.
3. **Anti-SSRF & Direct IP Pinning**: Server outbound fetches and `tools/dokitool-agent` validate public DNS resolution, reject loopback/private/link-local/CGNAT/metadata IPs and non-standard ports, re-validate every redirect hop, and pin resolved IPs to mitigate DNS rebinding TOCTOU.
4. **Least-Privilege Chrome MV3 Extension**: Zero `<all_urls>`, zero `content_scripts`, zero `cookies`/`webRequest`/`scripting`/`debugger` permissions, physical separation of parse-page host permissions (`CLIENT_PARSE_PAGE_HOST_PERMISSIONS`) from media download host allowlists, and `initiatorDomains: [chrome.runtime.id]` scoping on all dynamic DNR rules.
5. **Immutable Cryptographically Signed Releases (OpenSSH Ed25519 & SLSA v1)**: Official Linux binaries, frontend bundles, extension ZIPs, and `release-manifest.json` are produced exclusively from `refs/heads/main` via `.github/workflows/release-build.yml` with `CGO_ENABLED=0`, signed via OpenSSH Ed25519 (`release-manifest.json.sig` verified against `ops/release/allowed_signers` with `namespaces="dokitool-release"`, offline & GitHub Free private-repo compatible) and/or GitHub Build Provenance Attestations (SLSA v1 on public repos). See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the release signing key lifecycle SOP (offline generation, encrypted backup, dual-key rotation, and emergency leak revocation).
6. **Public Repository Zero-Leak Policy**: Never post Bearer tokens, API keys, server IP addresses, SSH hostnames, systemd secret environment values, signed media URLs, or local workstation paths in public issues, pull requests, comments, or documentation.
