# 上游来源与运行时锁定维护

> **架构说明**：DokiTool 早期源自 PHP 后端与 Vue 3/Vite 前端的初始快照整合，现已由 Go 后端（`backend/`，统一媒体 v1 `schema_version=1.0`、18 核心平台 + 可选长尾具名提取器）全面接管；历史 PHP 后端源码已永久封存于标签 `archive/php-oracle-final`（见 [HISTORY.md](HISTORY.md)）。本文档前半部分保留原始上游归属与许可证记录，后半部分说明现役 `DokiTool-Go` 运行时（`yt-dlp`、`Deno`、`yt-dlp/ejs`）的锁定与升级流程。

## 一、原始上游来源与版权归属（历史基线留存）

| 组件 | 上游及采用的初始提交 | 快照信息 | 许可证与版权声明 |
| --- | --- | --- | --- |
| 初始后端参考 | [jiuhunwl/short_videos](https://github.com/jiuhunwl/short_videos)，[72e5b6e72ab21e695d510e1c4c45213ce9a25f0f](https://github.com/jiuhunwl/short_videos/commit/72e5b6e72ab21e695d510e1c4c45213ce9a25f0f) | 早期解析参考基线（现役后端已由 Go 重写） | [MIT 原文](../backend/LICENSE)，版权行保留为 `Copyright <2025> <jiuhunwl>` |
| 初始前端基线 | [jiuhunwl/shortvideo-html](https://github.com/jiuhunwl/shortvideo-html)，[cd16011960fe90b53dd87f57714d1a096e986e5a](https://github.com/jiuhunwl/shortvideo-html/commit/cd16011960fe90b53dd87f57714d1a096e986e5a) | 该快照的 `package.json` 版本为 **4.1.0** | [MIT 原文](../frontend/LICENSE)，版权行保留为 `Copyright (c) 2025 JH` |

两份上游许可证、版权声明及源码中的作者署名随采用的代码保留。DokiTool 的整合和演进不改变原代码的版权归属，也不表示由上游作者维护或背书。前端字体、Mediabunny 及其他第三方依赖分别遵循各自许可证，声明位于 [NOTICE](../NOTICE) 与 `frontend/public/licenses/`。

[UPSTREAM.json](../UPSTREAM.json) 与历史初始快照 `.github/upstream-watch-baseline.json` 仅记录初始来源仓库与归属，不代表当前 DokiTool 的发行版本；本项目不是上游镜像，上游后续提交不会自动进入本仓库。

## 二、现役仓库纳入边界

公开仓库仅收录可审查的源码、依赖锁定与许可声明、离线回归测试及脱敏运维/架构文档：

- **现役核心平台真值源**：`backend/config/platforms.json` 注册全部 18 个核心平台（13 默认 + 5 `optional`），可选通过 `DOKITOOL_YTDLP_GENERIC_ENABLED` 启用受控 Tier-2 具名提取器隔离池（严禁盲抓 `generic`）；新平台准入流程见 [PLATFORM-ARCHITECTURE.md](PLATFORM-ARCHITECTURE.md)。
- **严格排除项**：绝不纳入真实 Cookie、账号凭据、API Token、私有环境文件、服务器地址或个人运维记录；开放媒体代理、Cookie 主页入口与非受控代理脚本均不属于本项目范围。

## 三、现役 Go 期上游运行时锁定与升级（`yt-dlp` / `Deno` / `yt-dlp/ejs`）

进入 `DokiTool-Go` 阶段后，GitHub Actions 每日定时任务（[`.github/workflows/upstream-watch.yml`](../.github/workflows/upstream-watch.yml)）监控以下三个上游运行时仓库的官方正式版 Release 变化并通过专用受管 Issue 通知（只检测，不自动改写代码或触发部署）：

- **`yt-dlp/yt-dlp`**：锁定版本与官方产物 SHA-256（`backend/internal/ytengine/engine.go` 与 `.github/workflows/gateway-isolation.yml`）；
- **`denoland/deno`**：锁定版本与解压后 `deno` 二进制本体的 SHA-256（`backend/internal/platform/youtube/ejs_sandbox.go`、`.github/workflows/release-build.yml`、`.github/workflows/upstream-canary.yml`、`scripts/requirements-validation.txt`）；
- **`yt-dlp/ejs`**：锁定 `PinnedEJSVersion` 与仓库内置 `yt.solver.{lib,core}.min.js` 资产 SHA-256（`backend/internal/platform/youtube/ejs_sandbox.go`）。

升级 `yt-dlp` 或 `Deno` 时，维护者可使用纯标准库辅助脚本 [`scripts/bump-runtime-pins.py`](../scripts/bump-runtime-pins.py) 一键同步更新全仓 6 处锁定文件中的版本号与官方 SHA-256 摘要（Deno 校验归档内 `deno` 可执行文件本体的 SHA-256，绝不混用 `.zip` 归档哈希，且脚本绝不执行任何二进制）：

```bash
# 离线模式预览（零网络请求、零文件改写）
python3 -B scripts/bump-runtime-pins.py \
  --ytdlp-version 2026.11.15 \
  --ytdlp-sums-file /path/to/SHA2-256SUMS \
  --dry-run

# 受控在线拉取模式同步更新（仅限 GitHub Release 官方 HTTPS 白名单宿主；去掉 --dry-run 后原子落盘并完成闭环自检）
python3 -B scripts/bump-runtime-pins.py \
  --ytdlp-version 2026.11.15 \
  --deno-version 2.10.1 \
  --fetch-official
```

该脚本不会自动提交、推送、发起 PR 或触发部署；生成变更后须由维护者人工审查（含按需核对 `ejs_sandbox.go` 中的 `PinnedEJSVersion` 与 solver 资产摘要），经 PR 通过完整 CI 门禁（`.github/workflows/ci.yml` 与 `scripts/check-ssot-consistency.py` 强制执行的 `python3 -B scripts/check-upstream-updates.py --check-local-pins`）合入 `main`，最终通过经 OpenSSH Ed25519 / SLSA v1 签名的正式 Release 受控部署（详见 [DEPLOYMENT.md](DEPLOYMENT.md)）。

> **宿主机协同升级与离线回滚护栏**：当发布包含 `runtime_pins=true` 变更时，宿主机侧**严禁原地覆盖**旧版 `yt-dlp` / `Deno` / `yt-dlp/ejs` 资产。应按版本独立目录保留上一版与新版运行时，切换前通过 `<new_binary> runtime-pins --verify-env` 离线确认所有资产哈希与新版二进制编译锁完全匹配，并在 `/etc/dokitool/release.conf` 开启 `EXPECTED_PLATFORMS=16` 与 `EXPECT_YOUTUBE_HELPER=1`；如需回滚旧版，先原子切回旧版运行时软链再执行 `ops/release/rollback.sh`（完整步骤见 [DEPLOYMENT.md](DEPLOYMENT.md) §4）。

更多离线参数、PR 门禁与每日巡检职责切分见 [上游运行时版本每日检查](UPSTREAM-WATCH.md)。
