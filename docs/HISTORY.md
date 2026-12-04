# 历史演进、PHP 迁移与早期验收记录

本文档归档原 `README.md` 与 `docs/DEPLOYMENT.md` 中的 PHP 时期说明、Go 迁移过程及早期验收记录，供追溯参考。当前线上架构、16 平台支持矩阵、配置项与发布流程请以根 [README.md](../README.md)、[CONFIGURATION.md](CONFIGURATION.md) 和 [DEPLOYMENT.md](DEPLOYMENT.md) 为准。

---

## 一、原 README 历史说明与迁移记录

### 早期 Go 迁移基线与九平台阶段状态

DokiTool 最初为基于 PHP 后端与 Vue 3 + Vite 前端的短视频/图文去水印解析工具，早期聚焦以下 9 个国内平台：

- 抖音（视频 / 图集 / 实况）
- 快手（视频 / 图集）
- 哔哩哔哩（单视频 / 多 P 选集）
- 小红书 / rednote（视频 / 图集 / 实况）
- 今日头条（视频）
- 微博（视频）
- 皮皮虾（视频 / 图集）
- 皮皮搞笑（视频）
- 最右（视频 / 图集）

Go 后端替代完成后，初期线上以「日本 Go 主服务 + 上海 `pull` worker」承载九平台解析与下载（参见 [下载说明](DOWNLOADS.md#production-download-capabilities) 与 [部署指南](DEPLOYMENT.md)，早期抖音上海通道迁移文档已封存于标签 `archive/php-oracle-final`），随后在 Go 单栈基础上陆续接入海外平台，并在下线仅提供无 CORS HLS 流的 Dailymotion 后收敛至 14 个可真实落盘保存的平台。

Go 构建、同源启动与当前开发命令见根 [README.md](../README.md) 与 [部署指南](DEPLOYMENT.md)（早期 `docs/go-migration/` 迁移过程档案已随历史 PHP Oracle 一并封存于标签 `archive/php-oracle-final`）。仓库根目录历史 PHP `api/` 及过渡期对拍基准源码树在迁移阶段曾用于离线基线对照与语法门禁，现已从主干正式移除并归档至附注标签 `archive/php-oracle-final`，完整退役路径清单、快照检出方式与后续常驻黄金夹具守护机制见下文 [已退役 PHP Oracle 源码树正式归档记录](#已退役-php-oracle-源码树正式归档记录)。

### 已退役 PHP Oracle 源码树正式归档记录

- **正式退役时间与批次**：2026-11，`v4.5.0` 发版前减重提速 PR `#77`（分支 `chore/v450-repo-diet-and-dx-simplification`）；剩余 29 篇 `docs/go-migration/` 迁移过程文档与孤立中文旧档 `backend/docs/视频解析统一JSON格式3.0.md` 已于封板 PR `#78` 一并清理（同样完整保留于下述归档标签快照中）。
- **永久可检出 Git 快照标签**：[`archive/php-oracle-final`](https://github.com/Daiobs/DokiTool-Go/tree/archive/php-oracle-final)（指向删除任何 PHP 文件前的完整主干提交 `8b09d4277dfa6406cffc3d7530dc40d6a7f121bf`）。如需追溯或重放历史 PHP 源码，可直接检出：
  ```bash
  git fetch --tags origin
  git checkout archive/php-oracle-final
  ```
- **已从主干移除的退役路径清单**（上述文件均不参与 Go 生产运行，现永久封存于标签快照）：
  - 历史 PHP 后端源码与入口：`backend/api/`、`backend/lib/`、`backend/public/index.php`、`backend/internal/index.php`、`backend/bin/catalog.php`
  - 历史 PHP 测试与校验脚本：`backend/tests/*.php`、`backend/tests/validate.py`
  - 迁移对拍生成与验证脚本：`scripts/go-migration/`（`produce*.php`、`produce*.py`、`verify*.py`、`check.py`、`xhs_transport.py`；其中 `public_projection.py` 与 `test-public-projection.py` 已收敛至 `scripts/public_projection.py` 与 `scripts/tests/test_public_projection.py`）、`scripts/tests/test_weibo_direct_url_oracle.py`、`backend/internal/platform/douyin/testdata/produce_integer.py`
  - 过渡期 CI、PHP-FPM 示例配置与迁移过程文档：`.github/workflows/php-oracle.yml`、`ops/examples/snap-fpm.conf`、`docs/go-migration/`（29 篇）、`backend/docs/视频解析统一JSON格式3.0.md`
- **退役后持续回归守护机制**：仓库主干完整保留全部静态 JSON 黄金夹具（`backend/testdata/**/*.json`、`backend/internal/**/testdata/*.json(.gz)`）；原需 `-tags=phporacle` 触发的 17 个 Go 黄金基线测试已全部移除构建约束并晋升为日常 `go test -race ./...` 常驻回归门禁，持续以纯 Go 秒级守护历史行为契约。

### 已退役 YouTube 油猴用户脚本正式归档记录

- **正式退役时间与批次**：2026-11，`v4.5.0` 终极黄金基线封板 PR `#78`（分支 `chore/v450-final-baseline-polish`）。
- **永久可检出 Git 快照标签**：[`archive/youtube-userscript-final`](https://github.com/Daiobs/DokiTool-Go/tree/archive/youtube-userscript-final)（指向删除任何油猴脚本文件前的完整主干提交 `ef0baee30e4e0e8f9999be9cb459db4e9389b4ef`）。如需追溯或取回独立 Tampermonkey 油猴用户脚本及构建脚手架，可直接检出：
  ```bash
  git fetch --tags origin
  git checkout archive/youtube-userscript-final -- frontend/public/helper/dokitool-youtube.user.js frontend/scripts/build-youtube-helper.mjs frontend/src/utils/youtubeHelperEntry.js
  ```
- **已从主干移除的退役路径清单**：
  - 独立油猴脚本打包产物、入口与构建脚本：`frontend/public/helper/dokitool-youtube.user.js`、`frontend/src/utils/youtubeHelperEntry.js`、`frontend/scripts/build-youtube-helper.mjs`
  - Web 主站面向 Tampermonkey 的双轨引导与状态机：`CapabilityUpgradeNotice.vue` 折叠油猴兜底区、`useVideoParser.ts` 油猴刷新等待状态机、`youtubeMux.ts` / `parseHelpers.ts` 油猴直连与解析分支
- **退役后现役路径与复用边界**：YouTube 4K60/8K 音画无损合流与 VTT/SRT 双语字幕现统一由官方 **Chrome MV3 扩展**原生承载（免油猴依赖、内置 `Mediabunny` MPL-2.0 合流引擎）；扩展直接复用的核心模块 `frontend/src/utils/youtubeHelperCore.js`、`frontend/src/utils/youtube/*`，以及后端 `GET /api/youtube/context`、`POST /api/youtube/finalize` 与 `/monitor` 观测指标均 100% 完整保留。

### 来源与许可历史记录

项目最初参考并整合以下 MIT 开源项目：

- 后端解析逻辑来源：[jiuhunwl/short_videos](https://github.com/jiuhunwl/short_videos)
- 前端界面基础来源：[jiuhunwl/shortvideo-html](https://github.com/jiuhunwl/shortvideo-html)

在此基础上完成了前后端工程化整理、统一返回结构、前端构建链收敛、安全加固、Go 后端重写、下载可靠性改进与自动化测试建设。仓库根目录许可证见 [LICENSE](../LICENSE)，完整第三方许可说明见 [NOTICE](../NOTICE)；当前上游维护与版本对齐流程见 [上游维护指南](UPSTREAM-MAINTENANCE.md)（早期迁移维护文档已归档于标签 `archive/php-oracle-final`）。

### 迁移过渡期目录结构

```text
.
├── api/                 # 历史 PHP 解析与兼容辅助实现（仅供离线基线对照）
├── backend/             # Go 后端与离线契约测试
├── frontend/            # Vue 3 + Vite 前端源码、静态资源构建与回归测试
├── scripts/             # 本地与 CI 校验脚本
├── docs/                # API、部署、下载、历史与故障复盘文档
├── index.html           # 历史兼容跳转页
└── router.php           # PHP 内置开发服务器路由（仅供历史对照）
```

### 统一媒体 v1 合同（PR #7 / PR #11 验收归档）

新前端默认使用统一媒体 v1 接口，必须显式传入 `schema_version=1.0`；兼容路由仍保留给旧调用方。接口说明见 [API 合同](API.md)，JSON Schema 与校验命令见 [schema 与验证](schema/unified-v1/README.md)，前后端成套切换要求见 [成套切换要求](DEPLOYMENT.md#统一媒体-v1-切换)。

- `GET /api/platforms?schema_version=1.0`
- `GET /api/parse?schema_version=1.0&url=<编码后的分享链接>&platform=all`
- `GET /api/resolve?schema_version=1.0&url=<编码后的分享链接>&platform=<平台>&item_id=<条目标识>`
- `GET /api/media/weibo?ticket=<短期签名票据>&intent=play|download`

默认下载只依赖统一响应里的标准 `delivery`、来源 `access` / `browser_fetch` 事实和所需能力，不在前端写死具体平台 CDN 域名；仅在平台直链没有跨域读取权限且上游未声明附件下载时，才启用针对该平台的附加校验或中继入口（例如皮皮搞笑 `tbvideo` 同路径候选校验、今日头条附件直下、微博短期签名票据中转）。详见 [下载说明](DOWNLOADS.md)。

PR #11 已按当时维护者拍板收尾：在 `fe405f8` 基线上完成真实单图回归与下载传输整理，补入小红书笔记页独立 TLS ClientHello 传输并默认保持 `stdlib`；未继续处理当时本地代理出口在快手 `txmov2` 上的环境差异。详见 [统一媒体验收记录](UNIFIED-MEDIA-ACCEPTANCE.md#pr11-closeout)。

### 历史 PHP 环境要求与本地校验命令

迁移过渡期曾同时维护的前后端与离线基线环境：

- Node.js `20+`
- Go `1.27.4`（Go 后端开发、构建与离线契约测试）
- PHP `8.1+`（仅用于历史 PHP 对照与语法检查，启用 `curl`、`json`、`mbstring`）
- Python `3.10+`（运行仓库门禁与统一媒体 Schema 校验脚本）

过渡期曾记载的补充开发与门禁命令：

- 跨域调试构建说明：`frontend` 默认使用同源 PHP 路由模式（`VITE_API_MODE=php` 且 `VITE_API_BASE_URL` 为空，Go 后端复用同一套同源 `/api/*` 路径）；`VITE_API_MODE=secure` 为保留的独立安全接口模式，构建时必须显式提供完整 `http(s)` `VITE_API_BASE_URL`。
- 静态预渲染资源检查：`frontend/dist` 产出首页静态 HTML、`dist/robots.txt`、`dist/sitemap.xml` 和 `dist/social/dokitool-share-v1.png`；缓存与预加载预算见 [静态资源缓存与首次加载](DEPLOYMENT.md#静态资源缓存与首次加载)。
- 历史 PHP 语法与迁移门禁：

```bash
find api -name '*.php' -print0 | xargs -0 -n1 php -l
php -l router.php
python3 -B scripts/check-public-files.py
python3 scripts/validate-unified-schema.py
```

- 历史 PHP 本地 HTTP 冒烟、微博/TikTok 零中转防盗链直连与状态收敛说明分别见 [本地 HTTP 验证](DEPLOYMENT.md#本地-http-验证)、[零服务端媒体中转与防盗链视频直连](DEPLOYMENT.md#零服务端媒体中转与防盗链视频直连微博--tiktok) 与 [下载验收记录](DOWNLOADS.md#state-and-admission-consolidation-2026-10-30)。
- 上游变更自动观察工作流位于 [`.github/workflows/upstream-watch.yml`](../.github/workflows/upstream-watch.yml)，仅提交观察报告或提醒 Issue，不自动合入上游代码（详见 [UPSTREAM-WATCH.md](UPSTREAM-WATCH.md)）。

---

## 二、PHP 时期与早期方式 B 部署切换归档

1. **早期过渡期发布 Issue + 服务器干净检出直编阶段（已由 `v0.1.0+` SLSA v1 正式 Release 流程替代）**：
   在 Go 迁移过渡期（Issue `#99` 及之前），项目曾采用发布 Issue 驱动 + 服务器干净目录直编 + systemd drop-in 覆盖 `ExecStart` 的过渡方案。自 `v0.1.0` 发布治理完成起，线上已全面切换回 `.github/workflows/release-build.yml`（显式 `workflow_dispatch` on `refs/heads/main`）产出 SLSA v1 签名 GitHub Release（`release-manifest.json`）+ `ops/release/deploy.sh --release <tag>` 受控部署闭环，不再使用公开部署 Issue 或服务器原地编译（现役规范见 [DEPLOYMENT.md](DEPLOYMENT.md)）。
2. **PHP 时期 Nginx / Apache / PHP-FPM 部署说明**：
   PHP 时期由 `frontend/dist` 承载静态首页，`/api/*` 交由 PHP-FPM 执行 `api/*.php`（如 `api/platforms.php`、`api/parse.php`、`api/resolve.php`、`api/media/weibo.php`），并通过 FastCGI 参数或进程环境注入 `SNAP_MEDIA_SIGNING_KEY`。自 Go 后端全量接管后，线上统一由 Caddy 托管静态资源并将 `/api/*` 反代至本机回环 Go 服务，不再运行 PHP-FPM。
