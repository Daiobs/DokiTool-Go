# 启动参数与环境变量参考

本文档列出 `dokitool` 主服务、`shanghai-resolver` 辅助进程以及前端构建链支持的全部命令行参数与环境变量。

> **说明**：为遵循公开仓库安全规范并避免文档与代码漂移，本文档**不记录任何线上生产密钥或部署实例的私有覆盖取值**；环境变量表格记录参数名称、作用与敏感属性，多密钥鉴权注册表（`DOKITOOL_API_KEYS_FILE`）的结构约束、角色默认值与边界定义见文末第五节。

---

## 一、`dokitool` 子命令与启动参数

源码定义：`backend/cmd/dokitool/main.go`

### 1. 子命令

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `serve` | 启动主后端 HTTP API 解析、内部控制面与准入限流服务（支持 `SIGHUP` 原子热重载 Bearer 鉴权密钥表与运行时热配置 `DOKITOOL_RUNTIME_CONFIG_FILE`） | 否 |
| `hash-token` | 从标准输入读取单条原始令牌（严禁通过命令行位置参数传递），校验长度与可打印 ASCII 合法性后向标准输出打印 64 位小写 SHA-256 十六进制摘要 | 是（标准输入含敏感凭据） |
| `catalog` | 向标准输出打印当前内置平台目录的统一契约 JSON | 否 |
| `validate` | 从标准输入读取 JSON 载荷并按统一媒体契约结构执行校验 | 否 |
| `version` | 向标准输出打印编译阶段注入的程序版本标识 | 否 |

### 2. `dokitool serve` 命令行参数

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `-listen` | 指定主后端本地回环 HTTP 监听地址与端口 | 否 |
| `-xhs-page-transport` | 选择小红书分享页与笔记页的 HTTPS 抓取传输实现（`standard`、`chrome131`、`chrome146` 或 `chrome150`，默认 `standard`） | 否 |
| `-tiktok-page-transport` | 选择 TikTok 水合页（`tiktok-page`）的 HTTPS 抓取传输实现（`standard`、`chrome131`、`chrome146` 或 `chrome150`，默认 `standard`） | 否 |
| `-shared-browser-profile` | 为已验证安全的匿名接口目的（`pinterest-pin-resource`、`x_syndication_tweet`）可选启用共享浏览器 TLS+H2 传输画像（`standard`、`chrome131`、`chrome146` 或 `chrome150`，默认 `standard`） | 否 |
| `-x-tombstone-fallback` | 控制 X 受限推文（墓碑页）的回退行为（直接返回受限错误，或向公开第三方元数据接口查询） | 否 |
| `-client-identity` | 指定准入控制识别客户端地址的方式（仅接受本地回环直连对端，或校验前置反向代理转发的身份头） | 否 |

---

## 二、`shanghai-resolver` 启动参数

源码定义：`backend/cmd/shanghai-resolver/main.go`

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `-pull-origin` | 出站拉取模式下连接主后端领取国内解析任务（抖音 / B 站）与回传结果的 HTTPS 源站地址（与入站监听类参数互斥） | 否 |
| `-workers` | 出站拉取模式下并发运行的国内解析任务认领工作协程数量（仅在指定 `-pull-origin` 时生效） | 否 |
| `-node-id` | 可选，出站拉取模式下声明的节点低基数 ASCII 标识（如 `sh-1`、`sh-2`，须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；仅在指定 `-pull-origin` 时生效，供多节点负载均衡与 `/api/stats` 的 `connected_nodes` 统计使用；留空时保持向后兼容默认归入 `default`） | 否 |
| `-region` | 可选，出站拉取模式下声明的地域低基数 ASCII 标签（如 `cn-shanghai`，须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；仅在指定 `-pull-origin` 时生效） | 否 |
| `-listen` | 历史入站直连模式下的本地监听地址与端口 | 否 |
| `-tls-cert` | 历史入站直连 HTTPS 模式下的服务端证书链文件路径 | 否 |
| `-tls-key` | 历史入站直连 HTTPS 模式下的服务端私钥文件路径 | 是 |

---

## 三、后端环境变量

### 1. 密钥与鉴权凭据

源码定义：`backend/cmd/dokitool/main.go`、`backend/cmd/shanghai-resolver/main.go`、`backend/internal/bearer/bearer.go`、`backend/internal/api/apikeys.go`、`backend/internal/api/admission.go`、`backend/internal/api/admission_config.go`

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `SNAP_INGRESS_KEY` | 前置反向代理转发客户端真实地址时用于认证边缘请求头的共享密钥 | 是 |
| `DOKITOOL_TIKTOK_PROXY_URL` | 可选，TikTok 元数据水合页与短链跳转专用轮换出口代理地址（支持 `http://` / `https://` / `socks5://`；仅作用于 `tiktok-page` 与 `tiktok-shortlink`，永不承载 `tiktok-play-302` 或任何媒体流；代理凭据与主机名在错误日志中强制脱敏） | 是 |
| `DOKITOOL_TIKTOK_DIRECT_RPM` | 可选，TikTok 直连模式（未配置代理时）单出口令牌桶速率护栏（默认 `6` 次/分，设为 `0` 关闭） | 否 |
| `DOKITOOL_PROXY_POOL` | 可选，控制受控代理出站路径（`standardProxyRoundTrip` / `browserProxyRoundTrip`）是否启用有界 Keep-Alive 连接复用池（默认 `on`，按代理摘要 + 主机端口复用隧道，`IdleConnTimeout=90s`、`MaxIdleConnsPerHost=4`、`MaxConnsPerHost=16`，长连接隧道在空闲超时窗口内会保持会话级出口 IP 粘滞；若使用仅在新建连接时切换出口 IP 的轮换网关，设为 `off` / `false` / `0` 可回退至逐请求短连接并强制每次重建 TCP/CONNECT/TLS）。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效**（`shanghai-resolver` 不消费此变量） | 否 |
| `DOKITOOL_SHANGHAI_PULL_TOKEN` | 上海拉取模式下任务认领与结果回传内部路由专用的独立 Bearer 鉴权令牌（不得与其他密钥相同） | 是 |
| `DOKITOOL_SHANGHAI_TOKEN` | 历史上海入站直连模式下的请求 Bearer 鉴权令牌 | 是 |
| `DOKITOOL_OWNER_TOKEN` | 个人 `owner` 通道及只读统计接口（`/api/stats`）的私有 Bearer 鉴权令牌（非空时生成隐式 `id: "owner"`、`role: "owner"` 密钥，可与 `DOKITOOL_API_KEYS_FILE` 并存；须为独立凭据且不得与其他密钥或摘要冲突） | 是 |
| `DOKITOOL_API_KEYS_FILE` | 指定多密钥 SHA-256 鉴权注册表 JSON 配置文件路径（支持 `owner` / `agent` / `friend` 角色、按密钥独立并发池与速率限流、平台白名单及 `SIGHUP` 原子热重载；文件内仅存 SHA-256 摘要，建议宿主机权限设为 `0600`） | 是（含鉴权摘要与策略） |

### 2. 抖音上海通道、解析缓存、统计快照与平台启用开关

源码定义：`backend/cmd/dokitool/main.go`、`backend/cmd/shanghai-resolver/main.go`、`backend/internal/api/cache.go`、`backend/internal/api/stats_persistence.go`、`backend/internal/platform/ytgeneric/sites.go`

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `DOKITOOL_SHANGHAI_MODE` | 控制主后端上海解析通道的工作模式（禁用、历史直连模式或出站拉取模式） | 否 |
| `DOKITOOL_SHANGHAI_ENDPOINT` | 历史上海直连模式下主后端请求的远端解析端点地址（拉取模式下必须留空） | 否 |
| `DOKITOOL_SHANGHAI_PULL_MAX_WORKERS` | 可选，出站拉取模式下主后端允许同时在线的国内解析工作协程总容量上限（支持 `1..64`，默认 `16`，由抖音与 B 站共享；多节点扩容时应配置为 `>= Σ(各节点 -workers)` 以免 `/claim` 触发 `429` 或僵尸租约挤占配额，单出口节点上游并发仍由各自 `-workers`（`1..8`）封顶，单平台并发仍受主后端 `fast_pool.per_platform_max_concurrency` 默认 `24` 约束；支持与旧版无 `-node-id` 节点混布，但单次租约不提供在途断连重派）。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效**（`shanghai-resolver` 不消费此变量） | 否 |
| `DOKITOOL_SHANGHAI_PULL_QUEUE_WAIT` | 可选，出站拉取模式下所有国内工作协程短暂满载时的有界等待窗口（Go duration 格式如 `300ms`、`0s`、`600ms`，范围 `0s..1500ms`，默认 `300ms`；设为 `0s` 时仅走即时派发、满载立即回退）。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效**（`shanghai-resolver` 不消费此变量） | 否 |
| `DOKITOOL_SHANGHAI_BILIBILI` | 控制主后端在启用上海解析通道时是否开启哔哩哔哩国内线路并行解析与合并 | 否 |
| `DOKITOOL_BILIBILI_DASH` | 控制 `dokitool` 主后端与 `shanghai-resolver` 上海节点是否开启哔哩哔哩免登录 DASH（1080P 视频轨与独立 M4A 音频轨）并行解析与合并；默认关闭（`false`），关闭时两端均严格仅发送原有单次 `durl` 请求，传入非布尔值时进程在监听前即报错退出 | 否 |
| `DOKITOOL_PARSE_CACHE` | 控制主后端是否启用 `/api/parse` 与 `/api/resolve` 进程内短时结果缓存及同键并发请求合并 | 否 |
| `DOKITOOL_PARSE_CACHE_MAX_ENTRIES` | 可选，控制进程内解析缓存最大条目数（整数 `256..65536`，默认 `4096`；仅主服务启动期读取，10 万至百万日调用量场景可按内存预算上调至 `16384..32768`） | 否 |
| `DOKITOOL_PARSE_CACHE_MAX_BYTES` | 可选，控制进程内解析缓存总字节预算上限（整数 `4194304..536870912`，即 `4 MiB..512 MiB`，默认 `67108864` = `64 MiB`；仅主服务启动期读取） | 否 |
| `DOKITOOL_BILIBILI_VIEW_CACHE_MAX_ENTRIES` | 可选，控制 B 站匿名 `/x/web-interface/view` 静态元信息 LRU 缓存最大条目数（整数 `64..4096`，默认 `256`；仅主服务启动期读取） | 否 |
| `DOKITOOL_UPSTREAM_TRUSTED_ACTOR` | 可选，供外部海外监控 VPS 运行 `scripts/check-upstream-canary.py` / `scripts/check-upstream-updates.py` 时覆盖可信 Issue 作者登录名（默认严格锁定 `github-actions[bot]` 且要求 `type == "Bot"`；仅允许合法 GitHub 登录名） | 否 |
| `DOKITOOL_RUNTIME_CONFIG_FILE` | 指定统一运行时热配置 JSON 文件路径（体积上限 `64 KiB`，支持 `SIGHUP` 原地无损热更新 `yt-dlp` 三舱并发与队列、`YouTubeEJS` 助手池、快池单平台并发舱壁、平台级熔断器与手动止血列表 `disabled_platforms`、YouTube 短缓存 TTL、`stale-if-error` 窗口及 `UPSTREAM_BLOCKED` 短负缓存；未设置时保持现有环境变量与默认行为不变，详见文末第六节与 `ops/examples/runtime.example.json`） | 否 |
| `DOKITOOL_STATS_SNAPSHOT_PATH` | 指定 `/api/stats` 统计快照的本地持久化文件路径（默认为空，纯内存运行不执行磁盘读写）；配置路径后，启动时加载未过期的近 30 天（`Asia/Shanghai` UTC+8）日桶与近 24 小时时桶，文件不存在则冷启动，若文件损坏或快照版本不匹配则打印告警并以安全空状态启动、不阻塞主服务；运行期每 5 分钟及收到 `SIGINT`/`SIGTERM` 停机时通过同目录临时文件 + `Sync` + 原子重命名以 `0600` 权限落盘；仅存聚合统计元数据，绝不写入 URL、IP 或令牌 | 否 |
| `DOKITOOL_PATROL_SNAPSHOT_PATH` | 可选，指定由宿主机低频定时巡检（`dokitool-patrol.timer` -> `scripts/prod-smoke/patrol.py --out-mode 0640 --snapshot <path> --out <path>`，示例见 `ops/examples/dokitool-patrol.service.example` 与 `dokitool-patrol.timer.example`）原子原地写入的只读脱敏快照 JSON 路径（推荐独立巡检账号 `/var/lib/dokitool-patrol/patrol-snapshot.json`、`0640` 权限并由 `dokitool-go.service` 通过 `SupplementaryGroups=dokitool-patrol` 只读访问；无回环隔离的单用户环境亦可沿用 `0600`），供 `GET /api/monitor/patrol`（仅 `owner` 角色）与 `/monitor` 能力矩阵展示；默认为空（不读盘并返回 `enabled: false`）；读取时拒绝符号链接、限制体积 `<= 256 KiB` 并严格校验白名单字段与零敏感内容，绝不向响应泄漏本地路径或凭据，也不污染 `/api/stats` 计数 | 否 |
| `DOKITOOL_FEEDBACK_DIR` | 可选，指定站内问题反馈（`POST /api/feedback`）与 Owner 只读反馈面板（`GET /api/monitor/feedback`、`/api/monitor/feedback/screenshot`）使用的本机受控落盘目录（默认为空，不执行磁盘读写，冷启动无阻塞；生产推荐 `/var/lib/dokitool/feedback`，直接复用 `ops/examples/dokitool-sandbox.conf.example` 中已白名单的 `ReadWritePaths=/var/lib/dokitool`）。目录 `0700`、文件 `0600` 原子写入、读盘拒绝符号链接，截图强校验 JPG/PNG/WebP 真实格式与防像素炸弹并自动剥离 EXIF/XMP/ICC；强制 30 天到期自动清理及容量硬上限（500 条 / 256 MiB），绝不落盘用户 IP、Cookie 或解析链接，也不污染 `/api/stats` 计数 | 否 |
| `DOKITOOL_TBVIDEO_REWRITE_PIPIGX` | 控制是否为皮皮搞笑视频生成同路径跨域可读无水印候选附件信息 | 否 |
| `DOKITOOL_TBVIDEO_REWRITE_ZUIYOU` | 控制是否为最右视频生成同路径跨域可读无水印候选附件信息 | 否 |
| `DOKITOOL_YTDLP_X_ENABLED` | 控制是否注册并启用 X 平台解析适配器（默认关闭 `false`，传入非布尔值或并发参数越界时拒绝启动；启用后启动阶段严格校验官方 `yt-dlp` 版本与 SHA-256 摘要，若预检失败则记录告警并自动禁用 `yt-dlp` 平台路由、不阻塞纯 Go 国内平台启动，且 `/api/stats` 如实反映 `ytdlp_enabled: false`） | 否 |
| `DOKITOOL_YTDLP_YOUTUBE_ENABLED` | 控制是否注册并启用 YouTube 服务端解析路由适配器（默认关闭 `false`，传入非布尔值或并发参数越界时拒绝启动；启用后启动阶段严格校验官方 `yt-dlp` 版本与 SHA-256 摘要，若预检失败则记录告警并自动禁用 `yt-dlp` 平台路由、不阻塞纯 Go 国内平台启动，且 `/api/stats` 如实反映 `ytdlp_enabled: false`） | 否 |
| `DOKITOOL_YTDLP_INSTAGRAM_ENABLED` | 控制是否注册并启用 Instagram 平台解析适配器（默认关闭 `false`，传入非布尔值或并发参数越界时拒绝启动；启用后启动阶段严格校验官方 `yt-dlp` 版本与 SHA-256 摘要，若预检失败则记录告警并自动禁用 `yt-dlp` 平台路由、不阻塞纯 Go 国内平台启动，且 `/api/stats` 如实反映 `ytdlp_enabled: false`） | 否 |
| `DOKITOOL_YTDLP_SITES` | 按逗号分隔指定启用的长尾海外平台标识集合（含未知标识或空项时拒绝启动；已退役标识静默忽略） | 否 |
| `DOKITOOL_YTDLP_GENERIC_ENABLED` | 控制是否开启两级路由的第二级通用具名提取器兜底（仅响应 `GET /api/parse` 且 `platform=all` 或省略的非目录公网链接，严格禁用 `generic` 盲抓提取器；默认关闭 `false`，传入非布尔值或并发参数越界时拒绝启动；启用后启动阶段严格校验官方 `yt-dlp` 版本与 SHA-256 摘要，若预检失败则记录告警并自动禁用 `yt-dlp` 平台路由、不阻塞纯 Go 国内平台启动，且 `/api/stats` 如实反映 `ytdlp_enabled: false` 与 `ytdlp_generic_enabled: false`） | 否 |
| `DOKITOOL_YOUTUBE_HELPER` | 控制是否启用 YouTube 浏览器助手上下文与签名结算接口（启用时在启动阶段校验运行时与脚本文件摘要） | 否 |
| `DOKITOOL_STRICT_CONTRACT_VALIDATION` | 可选，控制解析出口是否启用严格多轮合同校验（默认 `false`，成功响应在 `PublicView` 前执行 O(1) 顶层信封头校验，允许 `PublicView` 规范化重算派生投影字段 `default` / `default_unavailable_reason` / `higher_quality_variants` / `generated_at`，并在 HTTP 出口无条件执行唯一权威 `ValidateEnvelopeAt` 全量校验，错误信封保持立即全量校验；设为 `true` / `1` / `on` 可恢复旧版 3 次中间全量校验以在 `PublicView` 之前拦截适配器派生投影漂移）。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效**（`shanghai-resolver` 不消费此变量） | 否 |

> **`DOKITOOL_BILIBILI_DASH` 灰度启用与回滚说明**：
> - **默认安全态（`false` 或未设置）**：`dokitool` 与 `shanghai-resolver` 均严格只发原有的单次 `html5 durl` 请求（零额外 `fnval=4048&try_look=1` 上游请求）；即使上海节点已先开启 `DOKITOOL_BILIBILI_DASH=true`，只要主后端仍为 `false`，主后端会自动忽略上海回传的 DASH 轨道、仅保留原有 `durl` 线路。
> - **灰度开启顺序**：若已启用 `DOKITOOL_SHANGHAI_BILIBILI=true`，可先在 `shanghai-resolver`（支持拉取模式与历史直连模式）或同步在 `dokitool` 与 `shanghai-resolver` 中设置 `DOKITOOL_BILIBILI_DASH=true` 并重启；仅部署单机主后端时只需在 `dokitool` 设置 `DOKITOOL_BILIBILI_DASH=true` 即可。当 `durl` 正常返回而并行 DASH 请求超时，系统会在短宽限窗口（主后端 `2.5s`、上海节点 `1.2s`）后自动取消慢速 DASH 请求并零报错回退至 `720P durl`。
> - **快速回滚**：将 `DOKITOOL_BILIBILI_DASH` 置为 `false`（或移除该环境变量）并重启对应进程即可立即恢复单次 `durl` 请求模式，无需回退代码版本。

### 3. 外部提取器、任务网关与签名解算沙箱

源码定义：`backend/internal/ytengine/engine.go`、`backend/internal/ytengine/gate_ports.go`、`backend/internal/platform/youtube/ejs_sandbox.go`

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `DOKITOOL_YTDLP_BINARY` | 指定受官方发布摘要锁定校验的外部提取器路径（支持官方单文件二进制与零解压 `yt-dlp` Python zipapp，均须匹配 `OfficialSHA256Sums` 中的锁定 SHA-256） | 否 |
| `DOKITOOL_YTDLP_PYTHON` | 可选，显式指定执行零解压 `yt-dlp` Python zipapp 的受控 Python 解释器绝对路径（例如 `/opt/dokitool/ytdlp-venv/bin/python3`）；启动阶段与每次子进程执行前均复验常规可执行权限、符号链接目标一致性及祖先目录链安全（禁止无 sticky 位的全局可写目录） | 否 |
| `DOKITOOL_YTDLP_CONCURRENCY` | 指定核心海外提取器平台（`PARSE_YOUTUBE` 与 `PARSE_SLOW` 未单独覆写时）默认继承的并发槽位数（`1..24`，且 `PARSE_YOUTUBE + PARSE_SLOW + PARSE_GENERIC` 三舱总和须 `<= 32`） | 否 |
| `DOKITOOL_YTDLP_GENERIC_CONCURRENCY` | 指定第二级通用具名提取器兜底独立隔离的最大并发子进程数（整数 `1..24`，默认 `2`；与核心慢解析池及核心 `yt-dlp` 槽位严格隔离，且三舱总和须 `<= 32`，非法或越界值在启动阶段即拒绝运行） | 否 |
| `DOKITOOL_YTDLP_TIMEOUT` | 指定单次外部提取器子进程调用的超时时长 | 否 |
| `DOKITOOL_YTDLP_GATE_PORTS` | 按逗号分隔指定本地回环多路复用任务网关监听端口池（支持单端口如 `23101` 或少量固定端口，通过每任务独立随机凭据在同一持久端口上并发多路复用全部 `yt-dlp` 分舱任务，无需与并发槽位数 1:1 匹配；若个别端口已被占用则记录告警日志并跳过） | 否 |
| `DOKITOOL_YTDLP_PROXY` | 外部提取器代理配置项（启用出站目标白名单策略时禁止设置；若携带代理凭据则属敏感信息） | 是 |
| `DOKITOOL_DENO_BINARY` | 指定用于无权限沙箱解算 YouTube 签名挑战且受摘要校验的 Deno 可执行文件路径 | 否 |
| `DOKITOOL_EJS_DIR` | 指定存放受摘要校验的 YouTube 签名解算脚本文件的目录路径 | 否 |
| `DOKITOOL_EJS_CONCURRENCY` | 指定 Deno 签名解算沙箱允许的最大并发子进程数 | 否 |
| `DOKITOOL_EJS_TIMEOUT` | 指定单次 Deno 签名解算子进程执行的超时时长 | 否 |
| `DOKITOOL_EJS_MODE` | 控制 YouTube 签名解算（`Solve`）执行模式：`pool`（默认，有界常驻零权限 Deno 工作池，单请求独占借出、单 Worker 绑定单一播放器版本以杜绝跨版本 `globalThis` 污染、常驻 1 个热 Worker、突发空闲自动回收、按请求数自动轮换、异常/空结果即刻 fail-closed 销毁、超时与停机 `SIGKILL` 进程组隔离；播放器 AST 预处理始终保持独立 `oneshot`。**语义边界**：同播放器版本最多复用 500 次已编译闭包与 `globalThis`，依赖同版本 `n`/`sig` 变换纯函数决定论，不等价于每次重建全新 V8 Isolate）或 `oneshot`（每次解算启动一次性全新 Isolate Deno 子进程，可作为上游引入跨调用有状态变更时的零代码回退开关）。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效**（`shanghai-resolver` 不消费此变量） | 否 |
| `PATH` | 系统可执行文件搜索路径，用于定位提取器或启动自检所需的运行时（注入子进程前会自动剥离相对路径与全局可写目录） | 否 |
| `SYSTEMROOT` | Windows 环境下向净化后的提取器子进程透传的系统根目录路径 | 否 |

> **`yt-dlp` 零解压 Python Zipapp 运维切换说明（推荐用于海外解析加速）**：
> - **消除每次冷启动约 35 MiB PyInstaller 解压开销**：官方 Release 同批次提供的 `yt-dlp`（Python zipapp，含 `#!/usr/bin/env python3` 与 ZIP 头）的 SHA-256 已同步锁定于 `backend/internal/ytengine/engine.go` 的 `OfficialSHA256Sums` 中（随 `scripts/bump-runtime-pins.py` 自动同步更新）。
> - **宿主机前置条件与 Python 运行时依赖**：
>   - 宿主机须具备符合该 `yt-dlp` 版本要求的 `python3`（通常 Python 3.10+）：既可使用位于安全 `PATH` 中的系统 `python3`，也推荐通过 `DOKITOOL_YTDLP_PYTHON` 显式指向独立受控虚拟环境解释器（例如 `/opt/dokitool/ytdlp-venv/bin/python3`），并保证可执行文件及其符号链接目标与各级祖先目录均非无 sticky 位的全局可写目录；
>   - 因为 `ytengine` 在子进程中强制注入 `PYTHONNOUSERSITE=1`（隔离 `~/.local` 用户目录），单文件 `yt-dlp_linux` 内置的可选运行库在切换为 zipapp 后需预装于对应的**系统级 `site-packages` 或 `DOKITOOL_YTDLP_PYTHON` 所指 venv** 中，推荐齐备以下 4 项依赖以保持与官方 PyInstaller 二进制一致的解析能力：
>     - `curl_cffi`（TLS 指纹模拟 / `--impersonate`，覆盖反爬较严的海外站点）
>     - `brotli`（Brotli `br` 响应体解压）
>     - `websockets`（部分长尾提取器的 WebSocket 通信支持）
>     - `pycryptodomex`（加密 HLS / AES-128 解密与签名运算，导入名 `Cryptodome`）
>   - 切换前建议以相同隔离环境变量执行一次依赖自检：
>     ```sh
>     PYTHONNOUSERSITE=1 "${DOKITOOL_YTDLP_PYTHON:-python3}" -c "import curl_cffi, brotli, websockets, Cryptodome; print('OK')"
>     ```
>     （缺失可选依赖不会导致启动期 `--version` 预检报错，但可能导致个别需要 TLS 指纹模拟或加密流解密的站点在运行期降级或解析失败。）
> - **切换与回滚步骤**：将与当前 `PinnedVersion` 匹配的官方 `yt-dlp` zipapp 放至受控目录（如 `0644` 或 `0755` 权限）并核对 `sha256sum`，确认上述 Python 依赖可用后，通过 systemd drop-in 将 `DOKITOOL_YTDLP_BINARY` 指向该 zipapp 路径（如使用独立 venv，同时配置 `DOKITOOL_YTDLP_PYTHON`）并重启 `dokitool-go.service`。启动时 `ytengine` 会自动校验 SHA-256、使用指定的受控 Python 解释器执行 `--version` 自检，并在每次子进程执行前复验解释器路径一致性与权限，同时固定开启 `PYTHONDONTWRITEBYTECODE=1` 与 `PYTHONNOUSERSITE=1`（零 `_MEI*` 临时解压、零 `.pyc` 写入）；如需回滚，只需将 `DOKITOOL_YTDLP_BINARY` 改回 `yt-dlp_linux`（并清空 `DOKITOOL_YTDLP_PYTHON`）后重启即可。

### 4. 准入控制限流与并发池

源码定义：`backend/internal/api/admission_config.go`

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `DOKITOOL_ADMISSION_MAX_CLIENTS` | 指定每个准入限流池内跟踪的独立客户端状态表容量上限 | 否 |
| `DOKITOOL_PARSE_CLIENT_BURST` | 快解析池（覆盖未命中缓存的纯 Go 国内平台 `/api/parse` 请求及历史兼容路由）单客户端令牌桶突发容量 | 否 |
| `DOKITOOL_PARSE_CLIENT_RPS` | 快解析池单客户端每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_PARSE_CLIENT_CONCURRENCY` | 快解析池单客户端允许同时在途的最大请求数 | 否 |
| `DOKITOOL_PARSE_GLOBAL_BURST` | 快解析池全局令牌桶突发容量 | 否 |
| `DOKITOOL_PARSE_GLOBAL_RPS` | 快解析池全局每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_PARSE_GLOBAL_CONCURRENCY` | 快解析池全局允许同时在途的最大请求数 | 否 |
| `DOKITOOL_PARSE_QUEUE_WAIT` | 快解析池在全局并发满载时允许请求进入 FIFO 队列等待的最长时长 | 否 |
| `DOKITOOL_PARSE_QUEUE_SIZE` | 快解析池 FIFO 等待队列的最大容量上限 | 否 |
| `DOKITOOL_RESOLVE_CLIENT_BURST` | 按需单集解析池（覆盖未命中缓存的纯 Go 国内平台 `/api/resolve` 请求，避免多 P 分集按需拉取挤占首次解析配额）单客户端令牌桶突发容量 | 否 |
| `DOKITOOL_RESOLVE_CLIENT_RPS` | 按需单集解析池单客户端每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_RESOLVE_CLIENT_CONCURRENCY` | 按需单集解析池单客户端允许同时在途的最大请求数 | 否 |
| `DOKITOOL_RESOLVE_GLOBAL_BURST` | 按需单集解析池全局令牌桶突发容量 | 否 |
| `DOKITOOL_RESOLVE_GLOBAL_RPS` | 按需单集解析池全局每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_RESOLVE_GLOBAL_CONCURRENCY` | 按需单集解析池全局允许同时在途的最大请求数 | 否 |
| `DOKITOOL_RESOLVE_QUEUE_WAIT` | 按需单集解析池在全局并发满载时允许请求进入 FIFO 队列等待的最长时长 | 否 |
| `DOKITOOL_RESOLVE_QUEUE_SIZE` | 按需单集解析池 FIFO 等待队列的最大容量上限 | 否 |
| `DOKITOOL_PARSE_SLOW_CLIENT_BURST` | 社交慢解析池（覆盖未命中缓存的 X / Instagram / Facebook / Tumblr 等海外提取器平台 `/api/parse` 与 `/api/resolve`）单客户端令牌桶突发容量 | 否 |
| `DOKITOOL_PARSE_SLOW_CLIENT_RPS` | 社交慢解析池单客户端每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_PARSE_SLOW_CLIENT_CONCURRENCY` | 社交慢解析池单客户端允许同时在途的最大请求数 | 否 |
| `DOKITOOL_PARSE_SLOW_GLOBAL_BURST` | 社交慢解析池全局令牌桶突发容量 | 否 |
| `DOKITOOL_PARSE_SLOW_GLOBAL_RPS` | 社交慢解析池全局每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_PARSE_SLOW_GLOBAL_CONCURRENCY` | 社交慢解析池全局允许同时在途的最大请求数（默认 `4`；未显式设置时跟随 `DOKITOOL_YTDLP_CONCURRENCY`） | 否 |
| `DOKITOOL_PARSE_SLOW_QUEUE_WAIT` | 社交慢解析池在全局并发满载时允许请求进入 FIFO 队列等待的最长时长（默认 `20s`） | 否 |
| `DOKITOOL_PARSE_SLOW_QUEUE_SIZE` | 社交慢解析池 FIFO 等待队列的最大容量上限（默认 `32`） | 否 |
| `DOKITOOL_PARSE_YOUTUBE_*` | YouTube 独立慢解析池（覆盖未命中缓存的 YouTube 服务端 `/api/parse` 与 `/api/resolve`，默认并发 `4`、队列 `32`、等待 `20s`；未显式设置并发时跟随 `DOKITOOL_YTDLP_CONCURRENCY`；支持与 `DOKITOOL_PARSE_SLOW_*` 相同的 8 个后缀） | 否 |
| `DOKITOOL_YOUTUBE_EJS_*` | YouTube 浏览器助手独立准入池（覆盖未命中缓存的 `/api/youtube/context` 与 `POST /api/youtube/finalize`，与 `yt-dlp` 慢池彻底解耦；默认并发 `4` 与内层 `DOKITOOL_EJS_CONCURRENCY` 1:1 对齐、`GlobalRPS=20`、`GlobalBurst=60`、`ClientConcurrency=1`、`ClientBurst=4`、`ClientRPS=12/min`、队列 `64`、等待 `10s`；支持与 `DOKITOOL_PARSE_SLOW_*` 相同的 8 个后缀） | 否 |
| `DOKITOOL_PARSE_PER_PLATFORM_RPS` / `DOKITOOL_PARSE_PER_PLATFORM_BURST` / `DOKITOOL_FAST_FAIR_RATE` | 快池（`/api/parse` 与 `/api/resolve` 各自独立追踪其全局桶与拥塞滞回）每平台公平速率上限（默认 `0` 按各自池的 `0.5 * GlobalRPS` / `0.5 * GlobalBurst` 自动派生，单平台独享时可借用本池空闲全局令牌并保留保护带，多平台触发本池全局拥塞时按本池活跃平台数自动按比例收敛）；`DOKITOOL_FAST_FAIR_RATE=off` 可回退至旧版共享全局桶。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效**（`shanghai-resolver` 不消费此变量） | 否 |
| `DOKITOOL_COALESCE_GLOBAL_*` / `DOKITOOL_COALESCE_MAX_WAITERS_PER_KEY` / `DOKITOOL_COALESCE_POOL` | 独立有界请求合并等待池（与目录池和上游解析槽物理隔离，绑定 `RuntimePolicySnapshot.Generation`，单 IP 并发与长期速率配额完全由目标解析池统一权威管控；默认全局并发 `128`、`GlobalRPS=200`、`GlobalBurst=256`、单键最大合并等待者 `64`）；`DOKITOOL_COALESCE_POOL=off` 可关闭。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效** | 否 |
| `DOKITOOL_SLOW_MUTUAL_FLOOR` | 慢池（`yt-dlp` 三舱与 YouTube EJS 沙箱）认证与匿名双向 1 槽互保底线开关（默认 `on`，闲时 100% 满载复用，竞争时互相防饿死；`off` 回退纯 FIFO）。**仅主服务启动期读取（不支持 `SIGHUP` 热重载），变更后须重启 `dokitool` 主服务生效** | 否 |
| `DOKITOOL_PARSE_GENERIC_CLIENT_BURST` | 独立通用长尾慢解析池（覆盖未命中缓存的第二级通用具名提取器 `/api/parse` 请求，与快解析池及核心慢解析池完全隔离）单客户端令牌桶突发容量 | 否 |
| `DOKITOOL_PARSE_GENERIC_CLIENT_RPS` | 独立通用长尾慢解析池单客户端每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_PARSE_GENERIC_CLIENT_CONCURRENCY` | 独立通用长尾慢解析池单客户端允许同时在途的最大请求数 | 否 |
| `DOKITOOL_PARSE_GENERIC_GLOBAL_BURST` | 独立通用长尾慢解析池全局令牌桶突发容量 | 否 |
| `DOKITOOL_PARSE_GENERIC_GLOBAL_RPS` | 独立通用长尾慢解析池全局每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_PARSE_GENERIC_GLOBAL_CONCURRENCY` | 独立通用长尾慢解析池全局允许同时在途的最大请求数（未显式设置时跟随 `DOKITOOL_YTDLP_GENERIC_CONCURRENCY`） | 否 |
| `DOKITOOL_PARSE_GENERIC_QUEUE_WAIT` | 独立通用长尾慢解析池在全局并发满载时允许请求进入 FIFO 队列等待的最长时长 | 否 |
| `DOKITOOL_PARSE_GENERIC_QUEUE_SIZE` | 独立通用长尾慢解析池 FIFO 等待队列的最大容量上限 | 否 |
| `DOKITOOL_OWNER_CONCURRENCY` | 隐式 `DOKITOOL_OWNER_TOKEN` 通道及未显式指定 `concurrency` 的 `owner` 角色密钥允许同时在途的最大并发请求数 | 否 |
| `DOKITOOL_OWNER_QUEUE_WAIT` | 隐式 `DOKITOOL_OWNER_TOKEN` 通道及未显式指定 `queue_wait` 的 `owner` 角色密钥在并发满载时允许进入 FIFO 队列等待的最长时长 | 否 |
| `DOKITOOL_OWNER_QUEUE_SIZE` | 隐式 `DOKITOOL_OWNER_TOKEN` 通道及未显式指定 `queue_size` 的 `owner` 角色密钥 FIFO 等待队列的最大容量上限 | 否 |
| `DOKITOOL_CATALOG_CLIENT_BURST` | 匿名目录池（覆盖匿名平台目录、匿名命中进程内新鲜缓存的 `/api/parse` 与 `/api/resolve` 请求，以及匿名命中缓存的 YouTube 上下文接口；已鉴权 Bearer 请求走各自密钥的零槽位快读速率桶）单客户端令牌桶突发容量 | 否 |
| `DOKITOOL_CATALOG_CLIENT_RPS` | 目录池单客户端每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_CATALOG_CLIENT_CONCURRENCY` | 目录池单客户端允许同时在途的最大请求数 | 否 |
| `DOKITOOL_CATALOG_GLOBAL_BURST` | 目录池全局令牌桶突发容量 | 否 |
| `DOKITOOL_CATALOG_GLOBAL_RPS` | 目录池全局每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_CATALOG_GLOBAL_CONCURRENCY` | 目录池全局允许同时在途的最大请求数 | 否 |
| `DOKITOOL_WEIBO_CLIENT_BURST` | 历史微博媒体中转池兼容保留参数（`v4.6.0` 起 `/api/media/weibo` 已退役，当前零路由消费） | 否 |
| `DOKITOOL_WEIBO_CLIENT_RPS` | 历史微博媒体中转池兼容保留参数（`v4.6.0` 起 `/api/media/weibo` 已退役，当前零路由消费） | 否 |
| `DOKITOOL_WEIBO_CLIENT_CONCURRENCY` | 历史微博媒体中转池兼容保留参数（`v4.6.0` 起 `/api/media/weibo` 已退役，当前零路由消费） | 否 |
| `DOKITOOL_WEIBO_GLOBAL_BURST` | 历史微博媒体中转池兼容保留参数（`v4.6.0` 起 `/api/media/weibo` 已退役，当前零路由消费） | 否 |
| `DOKITOOL_WEIBO_GLOBAL_RPS` | 历史微博媒体中转池兼容保留参数（`v4.6.0` 起 `/api/media/weibo` 已退役，当前零路由消费） | 否 |
| `DOKITOOL_WEIBO_GLOBAL_CONCURRENCY` | 历史微博媒体中转池兼容保留参数（`v4.6.0` 起 `/api/media/weibo` 已退役，当前零路由消费） | 否 |
| `DOKITOOL_REPORT_CLIENT_BURST` | 下载校验上报池单客户端令牌桶突发容量 | 否 |
| `DOKITOOL_REPORT_CLIENT_RPS` | 下载校验上报池单客户端每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_REPORT_CLIENT_CONCURRENCY` | 下载校验上报池单客户端允许同时在途的最大请求数 | 否 |
| `DOKITOOL_REPORT_GLOBAL_BURST` | 下载校验上报池全局令牌桶突发容量 | 否 |
| `DOKITOOL_REPORT_GLOBAL_RPS` | 下载校验上报池全局每秒补充的请求令牌速率 | 否 |
| `DOKITOOL_REPORT_GLOBAL_CONCURRENCY` | 下载校验上报池全局允许同时在途的最大请求数 | 否 |

---

## 四、前端构建与开发期环境变量

源码定义：`frontend/src/services/apiConfig.ts`、`frontend/vite.config.js`

| 名称 | 作用 | 是否敏感 |
| --- | --- | --- |
| `VITE_API_MODE` | 前端构建期选择接口路由模式（同源兼容路由模式或独立跨域安全路由模式） | 否 |
| `VITE_API_BASE_URL` | 前端构建期指定后端 API 基础源站地址（同源部署时留空） | 否 |
| `DEV_API_TARGET` | 本地前端开发服务器将同源接口请求代理转发至本地后端实例的目标源站地址 | 否 |

> **下载 Service Worker（`frontend/public/downloads/worker.js`）浏览器侧防护边界**：
> 下载 Service Worker 在接收下载目标以及主下载 `prepare()` / Range 分片 `fetchChunk()` 跟随公网 CDN 正常 `302` 重定向返回后，均会调用 `sourceUrl()` 对初始 URL 与最终 `response.url` 强制复检：拒绝私网/保留/变形 IPv4、非全局单播 IPv6、非标准端口（非 80/443）、内网后缀（`localhost` / `local` / `localdomain` / `internal` / `lan` / `corp` / `home.arpa`）及单标签主机名（如 `http://router/...`）；一旦落点违例立即 `body.cancel()` 并终止下载任务。由于浏览器 Service Worker 沙箱无法主动查询 DNS 解析记录，该校验属于 URL 字面量与最终重定向落点防护层（与后端出站解析的逐跳公网 IP 校验互补）。

---

## 五、多密钥鉴权配置文件（`DOKITOOL_API_KEYS_FILE`）与热重载

源码定义：`backend/internal/api/apikeys.go`、`backend/internal/bearer/bearer.go`、`backend/cmd/dokitool/main.go`  
脱敏配置模板：[ops/examples/api-keys.example.json](../ops/examples/api-keys.example.json)

### 1. 文件权限与离线摘要生成（`dokitool hash-token`）

- **文件大小与权限建议**：配置文件体积上限为 **`64 KiB`**（`MaxAPIKeysFileBytes = 65536`）。虽然文件内仅保存 SHA-256 摘要（严禁写入明文 `"token"` 字段，解码器开启 `DisallowUnknownFields` 会直接拒绝未知字段与尾随内容），仍建议将宿主机上的配置文件权限设置为 **`0600`**（仅 `dokitool` 服务运行账户可读），将原始明文令牌仅交由使用方自行保管。
- **离线计算 `token_sha256`**：原始 Bearer 令牌须为 `32..512` 字节可打印非空白 ASCII 字符串（字节值 `33..126`）。使用内置子命令通过**标准输入**计算 64 位小写十六进制 SHA-256 摘要（传入任何命令行位置参数均会被拒绝报错，防止令牌泄露至进程参数表）：
  ```sh
  printf '%s' "$TOKEN" | ./dokitool hash-token
  ```
- **摘要唯一性与独立凭据强校验**：拒绝全零摘要与空字符串 SHA-256 摘要；所有密钥（含 `enabled: false` 的停用条目以及非空 `DOKITOOL_OWNER_TOKEN` 生成的隐式 `"owner"` 密钥）的 `token_sha256` 必须互不相同，且不得与非空的 `SNAP_INGRESS_KEY`、`DOKITOOL_SHANGHAI_TOKEN`、`DOKITOOL_SHANGHAI_PULL_TOKEN` 的 SHA-256 摘要相同。运行时请求鉴权会对全部已配置密钥摘要执行无提前退出的常量时间扫描（`subtle.ConstantTimeCompare`）。

### 2. JSON Schema 与 `DOKITOOL_OWNER_TOKEN` 并存规则

```json
{
  "keys": [
    {
      "id": "agent-bot",
      "role": "agent",
      "enabled": true,
      "token_sha256": "1111111111111111111111111111111111111111111111111111111111111111",
      "concurrency": 4,
      "slow_concurrency": 1,
      "rps": 5.0,
      "burst": 16,
      "queue_size": 128,
      "queue_wait": "45s"
    },
    {
      "id": "friend-demo",
      "role": "friend",
      "enabled": true,
      "token_sha256": "2222222222222222222222222222222222222222222222222222222222222222",
      "concurrency": 2,
      "slow_concurrency": 1,
      "rps": 1.0,
      "burst": 6,
      "queue_size": 16,
      "queue_wait": "15s",
      "platforms": ["douyin", "bilibili", "xiaohongshu"]
    }
  ]
}
```

- **并存与总容量上限（`MaxAPIKeys = 64`）**：
  - 当 `DOKITOOL_OWNER_TOKEN` 非空时，自动创建隐式密钥 `id: "owner"`（`role: "owner"`、`enabled: true`，并发与队列参数继承 `DOKITOOL_OWNER_CONCURRENCY` / `DOKITOOL_OWNER_QUEUE_SIZE` / `DOKITOOL_OWNER_QUEUE_WAIT`，`slow_concurrency: 0`、`rps: 0`、`burst: 0`）。
  - `DOKITOOL_OWNER_TOKEN` 与 `DOKITOOL_API_KEYS_FILE` 可同时启用；隐式 `"owner"` 密钥与文件内密钥总数上限为 **`MaxAPIKeys = 64`**（同时启用时文件内不得再重复定义 `id: "owner"`）。
- **核心字段语义**：
  - `id`（必填）：匹配正则 `^[a-z0-9][a-z0-9_-]{0,31}$`，注册表内唯一；该标识会出现在 `/api/stats` 的 `data.api_keys[*].id` 中（绝不暴露令牌或摘要）。
  - `role`（必填）：闭合枚举 `"owner"` | `"agent"` | `"friend"`：
    - `"owner"`：允许访问只读运行统计 `GET /api/stats` 以及允许范围内的全部解析、目录与助手接口；
    - `"agent"` / `"friend"`：允许访问允许平台范围内的 `/api/parse`、`/api/resolve`、`/api/platforms` 及 YouTube 助手接口；访问 `GET /api/stats` 会被直接拒绝并返回 HTTP `403`（`code: "FORBIDDEN"`，`retryable: false`，计入该密钥自身的 `unauthorized` 计数，不扣减匿名单 IP 桶）。
    - 微博自 `v4.6.0` 起对所有匿名与鉴权角色统一输出原始 CDN 直链（`browser_fetch: "blocked"`）并接入进程内解析缓存，不再签发服务端中转票据。
  - `enabled`（可选布尔值，省略时默认 `true`）：设为 `false` 时立即停用该密钥的鉴权能力（携带已停用密钥的请求按无效凭据返回 HTTP `401` 并扣减匿名单 IP 突发桶），但该密钥条目仍以 `enabled: false` 展示在 `/api/stats` 的 `data.api_keys` 中。
  - `slow_concurrency`（可选整数）：慢解析子并发上限（覆盖依赖外部提取器的海外慢解析平台、第二级通用具名提取器兜底以及未命中缓存的 YouTube 助手接口），必须满足 `0 <= slow_concurrency <= concurrency`（`0` 表示不单独设子上限，共享 `concurrency`）。队列唤醒采用非队头阻塞（non-HOL-blocking）机制：当慢解析子并发满载而总并发仍有空余时，排在后面的国内纯 Go 快解析请求可直接越过等待中的慢解析请求立即获槽执行。
  - `platforms`（可选字符串数组）：按密钥限制允许访问的平台白名单。省略或空数组表示允许全部已启用平台（含已开启的第二级通用具名提取器兜底）；非空时每个元素须属于 18 个内置平台 ID（`douyin`、`bilibili`、`weibo`、`toutiao`、`kuaishou`、`pipixia`、`pipigx`、`zuiyou`、`xiaohongshu`、`pinterest`、`tiktok`、`jimeng`、`doubao`、`x`、`youtube`、`instagram`、`facebook`、`tumblr`）或内部通用兜底作用域标识 `"ytdlp_generic"`，禁止重复或未知平台名。未包含 `"ytdlp_generic"` 的非空白名单密钥会拒绝第二级通用兜底请求；请求未授权平台或作用域时（无论缓存命中与否）一律返回 HTTP `403`（`code: "FORBIDDEN"`，`retryable: false`）。`"ytdlp_generic"` 仅用于内部路由与鉴权范围，绝不会出现在 `/api/platforms` 或响应的 `data.platform` 中。

### 3. 角色默认值与参数合法范围

省略可选配额字段时，按 `role` 自动套用以下默认值与边界校验：

| 角色（`role`） | `concurrency`（默认 / 范围） | `slow_concurrency`（默认 / 范围） | `rps`（默认 / 范围） | `burst`（默认 / 范围） | `queue_size`（默认 / 范围） | `queue_wait`（默认 / 范围） |
| --- | --- | --- | --- | --- | --- | --- |
| `owner` | `DOKITOOL_OWNER_CONCURRENCY`（`8`） / `1..32` | `0`（不单限） / `0..24`（且 `<= concurrency`） | `0`（不限速） / `0` 或 `>0..1000` | `0` / `rps==0` 时须为 `0`，`rps>0` 时 `1..1000` | `DOKITOOL_OWNER_QUEUE_SIZE`（`256`） / `0..4096` | `DOKITOOL_OWNER_QUEUE_WAIT`（`60s`） / `0s..120s` |
| `agent` | `4` / `1..32` | `1` / `0..24`（且 `<= concurrency`） | `5.0` / `>0..1000` | `16` / `1..1000` | `128` / `0..4096` | `45s` / `0s..120s` |
| `friend` | `2` / `1..16` | `1` / `0..16`（且 `<= concurrency`） | `1.0` / `>0..100` | `6` / `1..200` | `16` / `0..512` | `15s` / `0s..60s` |

- **鉴权后零槽位快读速率桶**：对于命中进程内新鲜缓存的 `GET /api/parse` 与 `GET /api/resolve` 请求、`GET /api/platforms` 请求以及命中缓存的 `GET /api/youtube/context` 请求，通过鉴权与平台校验后直接返回响应，**占用 `0` 个密钥并发槽位**；当密钥配置了 `rps > 0` 时，此类请求使用独立的快读令牌桶（速率 `max(rps * 4, 20.0)`、突发容量 `max(burst * 4, 64)`；`rps == 0` 时不限速）。

### 4. `SIGHUP` 原子热重载

- 运行中的 `dokitool serve` 进程注册了 `SIGHUP` 信号处理器：执行 `kill -HUP <MainPID>`（或在 systemd 服务配置中加入 `ExecReload=/bin/kill -HUP $MAINPID` 后执行 `systemctl reload dokitool-go`），即可在不中断在途请求的前提下重新读取并校验 `DOKITOOL_OWNER_TOKEN` 与 `DOKITOOL_API_KEYS_FILE`。
- **无损切换与失败回退保护**：
  - 校验通过时，通过原子指针（`atomic.Pointer`）即时切换活动密钥注册表，并为所有新旧配置中 `id` 相同的密钥平滑继承累计观测计数器（`requests_total`、`ok`、`errors`、`cache_hits`、`rate_limited`、`unauthorized`、`waited`、`granted`、`timeout`、`full`、`canceled`、`wait_ms_total`、`wait_ms_max`）；
  - 若热重载遇到文件不可读、JSON 语法或未知字段错误、摘要冲突或配额越界，服务端仅输出不含任何明文凭据或摘要的脱敏告警日志，并**保持原有活动密钥注册表继续生效**。

---

## 六、统一运行时热配置（`DOKITOOL_RUNTIME_CONFIG_FILE`）与 `SIGHUP` 原地调参

源码定义：`backend/internal/api/runtime_config.go`、`backend/internal/api/circuit_breaker.go`、`backend/internal/api/admission.go`、`backend/internal/api/cache.go`  
脱敏配置模板：[ops/examples/runtime.example.json](../ops/examples/runtime.example.json)

### 1. 文件约束与配置优先级

- **体积与解析约束**：须为常规文件且大小不超过 **`64 KiB`**（`MaxRuntimeConfigFileBytes = 65536`）；使用 `json.Decoder` 开启 `DisallowUnknownFields()` 严格拒绝未知字段、显式 `null` 与尾随内容；`schema_version` 固定为 `"1.0"`。
- **配置优先级**：未设置 `DOKITOOL_RUNTIME_CONFIG_FILE` 时，100% 保持既有环境变量（`DOKITOOL_YTDLP_CONCURRENCY`、`DOKITOOL_PARSE_SLOW_*` 等）与默认值不变；设置后在启动阶段加载并覆盖对应动态池、快池舱壁、熔断与缓存策略，并在每次收到 **`SIGHUP`** 时与 `DOKITOOL_API_KEYS_FILE` 同步重新读取校验。
- **失败保持原态（Fail-Safe Retention）**：若 `SIGHUP` 重载时新文件不存在、语法错误、含未知字段或数值越界，服务端仅输出脱敏告警日志，**完整保留当前内存中的活动策略**，不中断在途请求。
- **原地平滑更新（租约零丢失）**：所有动态准入池（`YouTubeSlow`、`SocialSlow`、`GenericSlow`、`YouTubeEJS`、`FastParse` 单平台舱壁）均在原 `*pool` 实例锁内原地更新配额上限——调大并发上限时立即唤醒队列中符合条件的 FIFO 等待者，调小时自然排空既有在途租约而不中断请求。

### 2. 标准 Schema 与硬边界约束

| 配置路径 | 默认值 | 合法范围 | 说明 |
| --- | --- | --- | --- |
| `schema_version` | `"1.0"` | 固定 `"1.0"` | 配置契约版本号 |
| `ytdlp.youtube_slots` | `4` | `1..16` | YouTube 服务端慢解析舱并发上限（与 `social_slots`、`generic_slots` 三者之和 `<= 32`） |
| `ytdlp.social_slots` | `4` | `1..16` | 社交慢解析舱（X / IG / FB / Tumblr）并发上限 |
| `ytdlp.generic_slots` | `2` | `1..12` | 第二级通用具名提取器慢解析舱并发上限 |
| `ytdlp.*_queue_size` | `32` / `32` / `16` / `64` | `0..1024` | 各慢舱与 `youtube_ejs` 的 FIFO 等待队列上限 |
| `ytdlp.*_queue_wait` | `20s` / `20s` / `15s` / `10s` | `0s..30s` | 各慢舱与 `youtube_ejs` 的最大排队等待时长 |
| `ytdlp.youtube_ejs_concurrency` | `4` | `1..16` | YouTube 助手接口（未命中 `/api/youtube/context` 与 `POST /api/youtube/finalize`）独立池并发上限（与内层 EJS 沙箱并发槽同步热更新） |
| `fast_pool.per_platform_max_concurrency` | `24` | `2..256` | 快解析池与 `/api/resolve` 联合共享的单个核心平台最大并发槽位（超限时仅限流该平台返回 `429`，保护其余快平台） |
| `circuit_breaker.enabled` | `true` | `true` / `false` | 是否启用自动平台级熔断（仅统计 `UPSTREAM_TIMEOUT` / `UPSTREAM_UNAVAILABLE` / `UPSTREAM_INVALID_RESPONSE` / `INTERNAL_ERROR`，绝不误判用户输入错误或内容状态） |
| `circuit_breaker.consecutive_failures` | `5` | `1..100` | 触发熔断打开的连续真实上游失败阈值 |
| `circuit_breaker.window_size` | `10` | `1..200` | 滑动窗口最小样本数与容量 |
| `circuit_breaker.failure_rate_threshold` | `0.6` | `(0.0, 1.0]` | 滑动窗口失败率熔断阈值 |
| `circuit_breaker.open_duration` | `"30s"` | `5s..600s` | 熔断打开后进入 `half_open` 探活前的冷却时长 |
| `circuit_breaker.half_open_max_probes` | `2` | `1..16` | `half_open` 状态下允许并发放行的探活请求上限 |
| `circuit_breaker.disabled_platforms` | `[]` | 18 核心平台 ID 或 `"ytdlp_generic"` | 手动强制紧急下线列表（自动去重；即使 `enabled: false` 也生效；热重载时立即清理该平台存量缓存，并在查缓存前直接拦截返回 `503` 快速失败，绝不返回 `fresh` 或 `stale` 缓存） |
| `cache.youtube_parse_ttl` | `"120s"` | `0s..600s` | YouTube 服务端 `/api/parse` 缓存上限（受 `earliest_expires_at - 60s` 收缩；`"0s"` 可一键停用 YouTube 服务端缓存） |
| `cache.stale_if_error_ttl` | `"600s"` | `0s..3600s` | `stale-if-error` 过期兜底窗口（铁律：含 `expires_at` 的响应硬顶绝不超过 `earliest_expires_at - 15s`；`"0s"` 关闭） |
| `cache.upstream_blocked_neg_ttl` | `"5s"` | `0s..60s` | `UPSTREAM_BLOCKED` 短负缓存时长（`"0s"` 关闭；负缓存绝不作为过期兜底返回） |
