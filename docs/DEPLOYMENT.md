# 生产发布、静态缓存与本地验证

本文档说明当前线上 Go + 静态前端站点的生产发布标准流程、Caddy 静态与流式转发要求，以及本地验证方法。所有启动参数与环境变量定义见 [CONFIGURATION.md](CONFIGURATION.md)，PHP 时期与早期迁移部署归档见 [HISTORY.md](HISTORY.md)（完整旧迁移手册封存于永久标签 `archive/php-oracle-final`）。

> **公开仓库安全声明**：本文档及 `ops/examples/` 仅描述通用架构与流程规范，不包含任何服务器地址、主机名、远程连接细节、入站限制规则或生产密钥。仓库代码合入 `main` 不会自动触发线上变更。

---

## 一、生产发布标准流程

线上严禁任何自动跟随 `main` 分支的轮询或 Webhook，也严禁在正在对外提供服务的目录上原地编译覆盖。所有生产环境变更一律遵循以下受控闭环：

**发布 Issue → 只读预检 → 服务器干净构建 → 清单对齐核验 → 追加静态资源 → systemd drop-in 与软链原子切换 → 冒烟门禁 → 回执归档 → 线上复测**。

### 1. 发布 Issue 与只读预检

1. 新建专用**发布 Issue**，写明目标完整 40 位提交 SHA、包含的已合并 PR、是否涉及配置或辅助服务变更（**新增接口路径时必须同时修改 Caddy 白名单**）、冒烟检查项以及回退预案。
2. 确认目标提交在 GitHub Actions 的代码门禁与发布构建工作流（`.github/workflows/release-build.yml`）均已通过，取得对应的 `release-manifest.json` 清单摘要。
3. 在目标环境执行只读预检：记录当前生效的 `dokitool-go.service` `ExecStart` 与 drop-in 列表、当前静态目录软链指向的目标版本目录，以及磁盘可用空间。

### 2. 服务器干净目录构建

在与线上运行目录隔离的干净源码检出目录执行确定性构建：

1. **精确检出源码树**：执行 `git fetch` 并 `git checkout --detach <40位目标SHA>`，强校验 `git rev-parse HEAD` 与 `git rev-parse HEAD^{tree}` 与目标提交完全一致，且工作区无未跟踪或修改文件。
2. **后端编译**：使用 `backend/go.mod` 锁定的 Go `1.27.4`（`GOTOOLCHAIN=local`），以 `CGO_ENABLED=0 go build -trimpath -ldflags "-X main.version=<40位目标SHA>"` 构建 `./cmd/dokitool`（涉及上海解析端变更时同步构建 `./cmd/shanghai-resolver`），并执行 `<binary> version` 核对输出版本一致。
3. **前端编译**：在 `frontend/` 执行 `npm ci --ignore-scripts` 与同源模式 `npm run build`（勿单独运行 `vite build`，完整 `npm run build` 会同时产出客户端资源、预渲染首页 HTML 及 SEO 静态文件）。

### 3. 构建清单与关键产物核验

将干净构建产出的二进制与 `frontend/dist/` 同 CI 生成的 `release-manifest.json` 逐项核对：

- 核对 `frontend_dist_files` 的文件集合无缺失或多余项；
- 核对 `index.html`、`downloads/worker.js`、`downloads/bridge.html`、运行态扩展版本清单 `helper/extension-version.json` 以及 Chrome 扩展安装包 `helper/dokitool-chrome-extension.zip` 的 SHA-256 摘要与预期完全一致；
- 执行 `./dokitool catalog` 离线自检，确认平台目录 JSON 结构合法。

### 4. 不可变目录落盘与追加哈希静态资源

1. 创建新版本独立不可变目录 `<releases_root>/<target_sha>/`，放入编译通过的二进制与 `frontend/dist/`，规范化目录（`0755`）、普通静态文件（`0644`）与可执行文件（`0755`）权限。
2. **不覆盖并入上一版带哈希静态资源**：执行 `cp -n <prev_release>/frontend/dist/assets/* <new_release>/frontend/dist/assets/`，将上一活动版本的 `/assets/*` 带哈希 chunk 追加到新版本目录中（绝不覆盖新版本同名文件），保证已打开旧页面的浏览器在切换后按需懒加载旧 chunk 时不会遇到 `404`。

### 5. systemd 编号 drop-in 与静态软链原子切换

1. **后端平滑切换**：在 `dokitool-go.service.d/` 下新增更高编号的 drop-in 配置文件（先以空 `ExecStart=` 清空旧定义，再指向 `<releases_root>/<target_sha>/bin/dokitool` 并保持原有启动参数不变；既有环境变量、密钥引用与运行时隔离 drop-in 保持原状不触碰）。执行 `systemctl daemon-reload`，排空在途请求后停止旧进程、确认本地回环监听端口释放，再启动新服务并确认处于 `active (running)`。
   - 若本次发布涉及上海端 `dokitool-sh-pull.service` 的二进制或守护策略更新（如 `Restart=on-failure` drop-in），同样以独立编号 drop-in 更新并执行 `daemon-reload` 与重启。
   - **多密钥鉴权与运行时热配置 `SIGHUP` 热重载（可选）**：若启用 `DOKITOOL_API_KEYS_FILE`（脱敏示例见 `ops/examples/api-keys.example.json`，建议宿主机文件权限设为 `0600`，并通过 `printf '%s' "$TOKEN" | ./dokitool hash-token` 离线从标准输入生成 SHA-256 摘要）或 `DOKITOOL_RUNTIME_CONFIG_FILE`（脱敏示例见 `ops/examples/runtime.example.json`，控制 `yt-dlp` 三舱并发、`YouTubeEJS` 池、快池单平台舱壁、平台熔断与 `disabled_platforms` 秒级止血、YouTube 短缓存与 `stale-if-error` 窗口，完整规范见 [CONFIGURATION.md](CONFIGURATION.md)），可在 systemd unit / drop-in 中配置可选的 `ExecReload=/bin/kill -HUP $MAINPID`。日常调整密钥或动态策略时，执行 `systemctl reload dokitool-go`（或 `kill -HUP <MainPID>`）即可原地无损热重载，不重启主进程、不中断在途请求且不丢失活跃并发租约（两份配置文件按文件独立校验，校验失败的那份仅记录脱敏告警并完整保留其原内存生效策略）。`GET /api/stats` 保持 100% 只读定位，`/monitor` 当前只读展示当前生效策略与状态（不暴露任何本地文件路径或密钥；Monitor 统一观测与巡检管理演进边界见 [PLATFORM-ARCHITECTURE.md](PLATFORM-ARCHITECTURE.md)）。
2. **前端软链原子切换**：在同一父目录下创建指向 `<new_release>/frontend/dist` 的临时符号链接，再通过 `ln -sfn <new_dist> <frontend_symlink>.tmp && mv -T <frontend_symlink>.tmp <frontend_symlink>` 原子替换 Caddy 静态根目录软链。整个切换过程不清空站点存储、不强制注销客户端已激活的下载 Service Worker。
3. 若任一环节异常，立即移除新增 drop-in 并原子切回上一版软链（参见 `ops/release/` 回滚脚本与 [RELEASE-RECEIPT.md](RELEASE-RECEIPT.md)）。

### 6. 冒烟门禁、发布回执与线上复测

1. **切换后即时冒烟**：
   - 本地回环与公网 `GET /api/platforms?schema_version=1.0` 均返回 HTTP `200`、`code: "OK"`，且启用平台数量与列表符合预期（当前为 16 个核心平台）；
   - 公网首页返回 HTTP `200`，首页引用的全部新 `/assets/*` chunk 及至少一个保留的上一版 `/assets/*` chunk 均返回 HTTP `200`，不存在的 `/assets/*` 路径返回 `404`（不回退 SPA HTML）；
   - `/downloads/worker.js` 返回正确 JavaScript MIME 与 `Cache-Control: no-cache`；精确 `/downloads/bridge.html` 返回唯一 `X-Frame-Options: SAMEORIGIN` 与 `Cache-Control: no-store`；`/` 与 `/helper/extension-version.json` 返回 `Cache-Control: no-store`（剥离条件请求头及 `ETag`/`Last-Modified`，携带 `If-Modified-Since: Thu, 01 Jan 2026 00:00:00 GMT` 仍返回完整 `200` 严禁 `304`）；`/helper/dokitool-chrome-extension.zip` 状态码（HTTP `200`）与 SHA-256 摘要正确。
2. **发布回执与线上复测**：
   - 在发布 Issue 中如实记录切换前后 SHA、二进制与关键静态资源摘要、服务状态与冒烟结果（不含任何敏感环境信息）；
   - 针对本次上线涉及的平台或前端交互在真实线上站点完成端到端复测，验证通过后关闭发布单与对应问题单。
3. **Monitor 持续低频平台巡检闭环（可选，推荐东京主站启用）**：
   - **唯一生产写入源**：在东京宿主机部署只读脚本包 `/opt/dokitool/prod-smoke/{patrol.py,smoke.py,samples.json}`（`0644 root:root`），并参照 `ops/examples/dokitool-patrol.service.example` 与 `ops/examples/dokitool-patrol.timer.example` 启用每日离峰单次巡检（`03:45 UTC` + `15m` 随机抖动 + `Persistent=true`）。单元以与 `dokitool-go.service` **完全相同的非特权 `User`/`Group`** 及 `UMask=0077` 运行（不加载 `owner.env` 或任何密钥，仅发匿名无 Cookie 1-shot `GET`），通过 `--snapshot /var/lib/dokitool/patrol-snapshot.json --out /var/lib/dokitool/patrol-snapshot.json` 原地持锁合并并原子替换落盘，自动继承各平台 `last_ok_at`、`consecutive_failures` 与轮转 Tier-B 历史记录，保持快照持续处于 `48h` 新鲜窗口内。
   - **主服务只读消费与 Caddy 白名单**：确保 `/etc/caddy/snap.caddy` 的 `@api` 白名单包含 `/api/monitor/patrol`（与 `ops/examples/snap.caddy` 对齐），并在 `dokitool-go.service` drop-in 中配置 `DOKITOOL_PATROL_SNAPSHOT_PATH=/var/lib/dokitool/patrol-snapshot.json`（文件属主与服务用户一致、权限 `0600`）。发版冒烟后可通过 `sudo -u <service-user> /usr/bin/python3 -B /opt/dokitool/prod-smoke/patrol.py --import-smoke <smoke.json> --source smoke --snapshot /var/lib/dokitool/patrol-snapshot.json --out /var/lib/dokitool/patrol-snapshot.json --format none` 零额外请求即时回填首份快照。
   - **避免重复放大海外出口限流**：仓库内 `.github/workflows/platform-patrol.yml` 仅保留手动 `workflow_dispatch` 诊断用途，不配置 `schedule` 定时触发，避免与东京宿主机 `dokitool-patrol.timer` 双重请求叠加触发 Instagram/TikTok 429 冷却。

---

## 静态资源缓存与首次加载

Caddy 站点配置（通用示例见 `ops/examples/snap.caddy`）需满足以下静态资源与下载 Worker 边界：

- **带哈希静态资源缓存与固定 `mtime` 防 `304` 碰撞**：现存的 `/assets/*` 带 8 位内容哈希文件设置一年 `immutable` 缓存；其余所有未带哈希静态入口（`/`、`/index.html`、`/helper/*`、`/downloads/*`、`/monitor` 及 SEO 文件）在反向代理层统一剥离 `If-None-Match` 与 `If-Modified-Since` 条件请求头，并对 HTML 入口与 `/helper/extension-version.json` 施加 `Cache-Control: no-store` 及移除 `ETag`/`Last-Modified`，防止确定性构建固定 `mtime` 在跨版本字节数不变时触发 Caddy `304 Not Modified` 旧页缓存碰撞。缺失的 `/assets/*`、`/downloads/*`、`robots.txt`、`sitemap.xml` 与 `social/dokitool-share-v1.png` 必须返回精确 `404`，严禁回退并返回 SPA 首页 HTML。
- **下载 Worker 与同源 Bridge 头策略**：
  - `/downloads/worker.js` 及其同目录模块仅注册 `/downloads/` 作用域，返回有效 JavaScript MIME 与 `Cache-Control: no-cache`；
  - 仅精确路径 `/downloads/bridge.html` 允许同源 iframe 嵌入（返回唯一 `X-Frame-Options: SAMEORIGIN` 与 `Cache-Control: no-store`，并在反向代理层剥离条件请求头 `If-None-Match` / `If-Modified-Since` 以避免 Chromium `304` 合并旧 `DENY` 头）；首页、Worker 与其他路径保持 `X-Frame-Options: DENY`。可用 `python3 scripts/check-download-headers.py --base-url https://snap.example.com --output /tmp/headers.json` 检查公开响应头契约。
- **首屏体积与预渲染检查**：生产前端构建会自动输出中文预渲染首页 HTML 与 SEO 资源；可通过 `cd frontend && npm run build && npm run check:load-budget` 校验首屏 JS/CSS 体积预算（结果区与 ZIP 打包模块保持按需动态加载，不进入首屏静态依赖）。详细历史下载收尾背景见 [下载说明](DOWNLOADS.md#state-and-admission-consolidation-2026-10-30) 与 [统一验收收尾](UNIFIED-MEDIA-ACCEPTANCE.md#pr11-closeout)。

---

## 零服务端媒体中转与防盗链视频直连（微博 / TikTok）

自 `v4.6.0` 起，历史 `/api/media/weibo` 签名媒体中转路由与 `SNAP_MEDIA_SIGNING_KEY` 已彻底移除，主后端不再执行任何视频流式转发：

1. 微博（`*.weibocdn.com`）与 TikTok（`*.tiktokcdn.com` / `*.tiktokcdn-us.com` / `*.tiktokcdn-eu.com` / `*.tiktokv.com`）视频均在公开边界完成官方 CDN 白名单校验后直接输出 `access: "direct"` + `browser_fetch: "blocked"`；
2. 桌面浏览器通过 Chrome MV3 官方扩展（`v4.6.0`）的隔离 DNR 规则（`RULE 1003` / `RULE 1009`，严格绑定 `initiatorDomains: [extensionId]` 且移除 `Cookie` 与 `Origin`）完成零中转直连下载；
3. 针对 TikTok 元数据水合页的规模化放量场景，主后端预留了单环境变量 `DOKITOOL_TIKTOK_PROXY_URL`（仅作用于 `tiktok-page` 与 `tiktok-shortlink`，永不承载 `tiktok-play-302` 或任何媒体流）及可选启动参数 `-tiktok-page-transport=standard|chrome131|chrome146|chrome150`（默认 `standard`）。

---

## 统一媒体 v1 切换

前后端统一围绕 `schema_version=1.0` 契约协同发布：

- 每次发布或回滚必须同时对齐同一源码提交的后端二进制（内嵌 `backend/config/platforms.json` 目录）与 `frontend/dist/`；公开路由固定为 `/api/platforms`、`/api/parse`、`/api/resolve`、`/api/stats`（严格仅限 `owner` 角色 Bearer 凭据访问；`agent` / `friend` 角色凭据及密钥未授权平台请求均返回 HTTP `401 INVALID_INPUT`，通过鉴权的新鲜缓存命中走零槽位缓存快路径，详见 [API.md](API.md) 与 [AGENT-API.md](AGENT-API.md)）、`/api/downloads/tbvideo-result` 及可选启用的 `/api/youtube/context`、`/api/youtube/finalize`。
- **Caddy 路径白名单同步**：线上 Caddy 与仓库示例 `ops/examples/snap.caddy` 通过本地回环 `reverse_proxy`（附带 `X-DokiTool-Client-IP` 与 `X-DokiTool-Edge-Key` 边缘认证头；Caddy 直连访客时传 `{remote_host}`，若前置 CDN 或负载均衡器则须在全局 `servers` 块配置 `trusted_proxies` 并改传 `{client_ip}`，避免所有访客共享代理节点限流配额）向 `dokitool` 转发显式白名单路由（公开接口采用 `@api path ...` 逐条列举，上海拉取控制面 `@shanghai path /internal/shanghai/claim /internal/shanghai/result` 置于 `@source` 拦截 `/internal/*` 之前），未列入白名单的 `/api/*` 路径（包括已退役的 `/api/media/weibo`）会被 Caddy 直接返回 HTTP `404` JSON（`接口不存在`）。**新增接口路径时必须同时修改 Caddy 的路径白名单**，经 `caddy validate` 校验通过后执行 `systemctl reload caddy`。
- 已退役的旧 `/api/short_videos`、`/api/douyin` 等兼容路径固定返回 JSON 版本提示错误（`410`），不得回退为 SPA HTML。接口契约与 Schema 校验规则详见 [API.md](API.md) 与 [schema/unified-v1/README.md](schema/unified-v1/README.md)。

---

## 本地 HTTP 验证

本地开发或验证不访问公网生产配置，全部绑定本机回环地址运行：

```sh
# 1. 运行后端全量离线契约与 HTTP 路由单测
cd backend
go test ./...

# 2. 在本机回环端口启动隔离测试实例（仅作本地验证示例）
./dokitool serve -listen 127.0.0.1:19186

# 3. 另一终端验证平台目录契约响应
curl --get 'http://127.0.0.1:19186/api/platforms' --data-urlencode 'schema_version=1.0'
```

验证完毕后终止本地测试进程即可。

---

## 历史

- **早期 GitHub Release 附件拉取脚本方案（方式 B 草案）**：早期文档曾记录通过 `ops/release/deploy.sh` 在主机侧调用 `gh release download` 与 `gh attestation verify` 拉取预编译包的方案；现网实际运行流程已统一收敛为上文「发布 Issue + 服务器干净检出直编 + `release-manifest.json` 校验 + systemd 编号 drop-in 与软链原子切换」。
- **PHP-FPM 多池部署与本地 PHP Mock 验证**：Go 全量接管前的三池 PHP-FPM（公开解析池、内部叶子池、媒体池）配置说明及 `php -S` 本地网关验证记录已归档至 [HISTORY.md](HISTORY.md)。
