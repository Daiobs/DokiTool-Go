# DokiTool L3 On-Demand Benchmark Suite

Standalone, external, **on-demand** L3 benchmark CLI for measuring end-to-end `/api/parse` latency, `X-DokiTool-Cache` cold/warm behavior, CDN `Content-Range` exposure, and direct vs. proxy exit comparisons across all 18 core platforms and 3 Tier-B platforms (21 scenarios total).

## Design Boundaries

- **Strictly external & on-demand**: Never wired into online cron jobs, `/monitor`, or production server code.
- **Independent corpus**: Uses `scripts/l3-benchmark/corpus.json` (21 scenarios) and never modifies or couples to `scripts/prod-smoke/samples.json`.
- **Single-concurrency backend-aligned pacing**: Uses the same 4 independent rate-limit pools as the backend (`parse: 5s`, `slow_parse: 5s`, `youtube_slow: 5s`, `generic_slow: 10s`) with cross-pool interleaving so runs never exhaust server burst buckets or trigger `429`.
- **Fail-closed output sanitization**: Before writing JSON or Markdown reports, a strict redaction scanner rejects any local paths, proxy URLs/ports, raw IP literals, tokens, or signed media query strings (only sanitized CDN hostnames are recorded).

## Usage

```bash
# Dry-run schedule & corpus validation (no network traffic)
python3 -B scripts/l3-benchmark/benchmark.py --dry-run

# Direct-exit cold/warm parse benchmark
python3 -B scripts/l3-benchmark/benchmark.py \
  --base-url https://snap.dokitool.com \
  --profile direct \
  --rounds 2 \
  --output-json /path/to/l3-report.json \
  --output-md /path/to/l3-report.md

# Dual-exit (direct + proxy) comparison with bounded CDN Range probe (proxy URL is never written to reports)
python3 -B scripts/l3-benchmark/benchmark.py \
  --base-url https://snap.dokitool.com \
  --profile dual \
  --proxy-url "$L3_PROXY_URL" \
  --probe-cdn \
  --rounds 2 \
  --output-json /path/to/l3-dual.json \
  --output-md /path/to/l3-dual.md
```

Pass `--token-env DOKITOOL_API_TOKEN` when testing with a bearer token from an environment variable (never pass tokens as CLI flags).
