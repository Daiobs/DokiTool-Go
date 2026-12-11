# API 合同：统一媒体 v1

公开解析使用同一套 `items → variants → delivery` 合同。正式结构见 [JSON Schema](schema/unified-v1/unified-v1.schema.json)，选择规则、单位、示例及验证方法见 [schema README](schema/unified-v1/README.md)。本合同取代旧的 `url/images/video_backup/videos/live_photo` 公共返回格式；前端不再双读旧字段，也不按平台猜测字段含义。

## 固定入口

所有统一媒体 v1 JSON 接口均要求查询参数 **`schema_version=1.0`（必填）**。缺少、重复或版本不匹配时，服务端直接返回 HTTP `409`（`code: "SCHEMA_VERSION_MISMATCH"`，提示刷新页面），不会回退旧格式。所有响应头均携带 `X-Request-Id`（若请求携带合法 `[A-Za-z0-9._-]{1,64}` 则透传，否则自动生成；仅作请求链路追踪，不写入缓存）。

| 方法与路径 | 参数与用途 |
| --- | --- |
| `GET /healthz` / `HEAD /healthz` | 轻量存活探针（支持直连本机 `http://127.0.0.1:9080/healthz` 进行 systemd/本机探活，无需 `X-DokiTool-Edge-Key` 或鉴权；经 Caddy 对外暴露时在 `ops/examples/snap.caddy` 通过精确路径 `handle /healthz` 转发并遵循前置 `snap-access.caddy` 访问策略、不透传边缘密钥、拒绝 `/healthz/*` 子路径），返回 HTTP `200` `{"status":"ok"}`（其他方法返回 `405 METHOD_NOT_ALLOWED`）。 |
| `GET /api/parse` | `schema_version=1.0`（必填）；`url` 为分享 URL 或包含 URL 的分享文本（必填）；可选 `platform` 为目录中的平台 ID（`all` 或省略时按两级路由自动识别：优先命中核心平台目录；当服务端开启 `DOKITOOL_YTDLP_GENERIC_ENABLED` 时，未命中核心目录的合法公网链接会路由至第二级通用具名提取器兜底）；可选 `debug=1` 返回规范化全量版本。 |
| `GET /api/resolve` | `schema_version=1.0`（必填）；使用后端给出的 `resolve_url`，携带原分享 `url`、`platform` 与不透明的 `item_id`（必填，长度 `<= 256`）解析指定分集；同样支持 `debug=1`。非 `bilibili` 平台优先复用新鲜 `/api/parse` 缓存并与 `/api/parse` 共享匿名配额。 |
| `GET /api/platforms` | `schema_version=1.0`（必填）；返回当前已启用平台的公开目录。 |
| `GET /api/stats` | 可选 `schema_version=1.0`；仅限 `owner` 角色 Bearer 凭据访问（`DOKITOOL_OWNER_TOKEN` 或 `DOKITOOL_API_KEYS_FILE` 中的 `role: "owner"` 密钥），返回进程内请求、缓存、准入池（`admission.{fast,slow,generic_slow,owner}`）、`ytdlp` 与 `ytdlp_generic` 并发槽位、各 API 密钥池（`data.api_keys`）、冷/全量延迟直方图（`parse_latency_cold_ms` / `parse_latency_ms`）、只读脱敏运行开关（`data.runtime`）以及按 `Asia/Shanghai`（UTC+8）统计的近 30 天日桶（`data.daily`）与近 24 小时时桶（`data.hourly`）快照；缺失或无效凭据返回 HTTP `401 UNAUTHORIZED`（`WWW-Authenticate: Bearer realm="dokitool"`），`agent` / `friend` 角色密钥访问返回 HTTP `403 FORBIDDEN`（`retryable: false`）。 |
| `GET /api/monitor/patrol` | 可选 `schema_version=1.0`；仅限 `owner` 角色 Bearer 凭据访问，只读返回由独立宿主机定时巡检进程（`scripts/prod-smoke/patrol.py`）写入的脱敏平台巡检快照（未配置快照路径时返回 `enabled: false`）；`agent` / `friend` 角色密钥访问返回 HTTP `403 FORBIDDEN`。 |
| `POST /api/feedback` | `schema_version=1.0`（必填）；接收同源 `multipart/form-data`（总请求体 `<= 6 MiB`，由独立 Caddy `@feedback_submit` 与独立防刷准入池承接，不放宽原有解析接口 `512 KiB` 限制、不放宽全局 `15s ReadTimeout`、不占用主解析池；通过独立防刷池后享有独立的 `30s` 请求体上传读取窗口，上传超时返回 HTTP `408` `UPSTREAM_TIMEOUT`）；字段含必填 `description`（`5..2000` 字符）、可选 `contact`（`<= 160` 字符）、可选 `screenshot`（JPG/PNG/WebP 且 `<= 5 MiB`，服务端校验真实魔数与分辨率防炸弹并剥离 EXIF/XMP/ICC 后原子写入 `DOKITOOL_FEEDBACK_DIR` 受控目录，不暴露为公开静态资源，30 天到期自动清理）；成功返回 HTTP `201`。 |
| `GET /api/monitor/feedback` | 可选 `schema_version=1.0` 与 `limit`（`1..200`，默认 `50`）；仅限 `owner` 角色 Bearer 凭据只读查阅 30 天内未过期的用户反馈清单与存储容量占用（绝不暴露本地文件路径、用户 IP 或 Cookie）；未配置 `DOKITOOL_FEEDBACK_DIR` 时返回 `200 OK` + `enabled: false`；`agent` / `friend` 角色密钥访问返回 HTTP `403 FORBIDDEN`。 |
| `GET /api/monitor/feedback/screenshot` | 可选 `schema_version=1.0`，必填 `id`（严格匹配 `^fb_[0-9]{14}_[a-f0-9]{12}$`）；仅限 `owner` 角色 Bearer 凭据只读读取已脱敏截图二进制（响应强制携带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox` 与 `Cache-Control: private, no-store`）；不存在或超过 30 天自动清理后返回 `404 NOT_FOUND`。 |
| `GET /api/youtube/context` | `schema_version=1.0`（必填）；在启用 `DOKITOOL_YOUTUBE_HELPER` 时返回当前缓存的 YouTube `player_id`、`signature_timestamp` 与固定客户端参数，供官方 Chrome MV3 扩展与携带有效 Bearer Token 的 `tools/dokitool-agent`（CLI / MCP）在客户端出口请求播放清单。未启用时返回 `404 NOT_FOUND`。 |
| `POST /api/youtube/finalize` | `schema_version=1.0`（必填），可选 `debug=1`；要求 `Content-Type: application/json`（拒绝 `Sec-Fetch-Site: cross-site`），接收官方 Chrome MV3 扩展或 Bearer 鉴权 `tools/dokitool-agent` 提交的流清单载荷（`<= 512 KiB`），在无权限 Deno `ejs` 沙箱内完成签名解算并返回标准统一媒体 v1 结果。未启用时返回 `404 NOT_FOUND`。 |
| `POST /api/tiktok/finalize` | `schema_version=1.0`（必填），可选 `debug=1`；要求 `Content-Type: application/json`（拒绝 `Sec-Fetch-Site: cross-site`），接收官方 Chrome MV3 扩展（`v0.1.0+` `tiktok_parse`）或 Bearer 鉴权 `tools/dokitool-agent` 提交的已展开 `source_url`、`webapp.video-detail` 水合数据与客户端解析出的 `resolved_tiers`（`<= 512 KiB`），在服务端以**纯 CPU、零出站网络请求**完成严格白名单校验与标准统一媒体 v1 格式化（不写入共享解析缓存）。 |

> **OpenAPI 契约覆盖范围**：[docs/openapi.json](openapi.json) 面向通用客户端、授权运维与个人 Agent，覆盖统一媒体 v1 公开接口、站内问题反馈接口与 Owner 只读监控接口（`/api/platforms`、`/api/parse`、`/api/resolve`、`/api/feedback`、`/api/stats`、`/api/monitor/patrol`、`/api/monitor/feedback`、`/api/monitor/feedback/screenshot`）；同源客户端协同端点（`/api/youtube/context`、`POST /api/youtube/finalize`、`POST /api/tiktok/finalize`，供官方 Chrome MV3 扩展与 Bearer 鉴权 `tools/dokitool-agent` 使用）属于配套协作接口，不在通用 OpenAPI 客户端生成契约内暴露，其协议规范见本文档并由 `scripts/check-openapi.py` 的 Caddy 路由对账门禁持续校验。全站所有平台均坚持零服务端媒体流中转。

```sh
curl --get 'https://snap.example.com/api/parse' \
  --data-urlencode 'schema_version=1.0' \
  --data-urlencode 'url=https://www.douyin.com/video/EXAMPLE'
```

上面是格式示例，不是有效平台样本。分享 token、签名参数必须保持完整；不要把实际 token 或返回的签名 URL 写进公开日志、Issue 和夹具。

**Bearer 多密钥角色隔离与鉴权后零槽位缓存快路径**：`/api/parse`、`/api/resolve`、`/api/platforms` 及 YouTube / TikTok 扩展协作接口可选携带 `Authorization: Bearer <token>`（支持 `DOKITOOL_OWNER_TOKEN` 隐式 `owner` 密钥及 `DOKITOOL_API_KEYS_FILE` 中的 `owner` / `agent` / `friend` 角色密钥，每把密钥拥有独立的并发池、慢解析子并发上限 `slow_concurrency`、速率桶与 FIFO 队列；配置与 `SIGHUP` 热重载见 [CONFIGURATION.md](CONFIGURATION.md)）：
- **角色与平台白名单边界**：`/api/stats` 与 `/api/monitor/patrol` 严格仅允许 `owner` 角色访问（`agent` / `friend` 密钥访问返回 HTTP `403 FORBIDDEN`）；若密钥配置了非空 `platforms` 平台白名单，请求白名单外的平台（以及未在白名单中显式声明 `"ytdlp_generic"` 时触发的第二级通用具名提取器兜底，无论缓存命中与否）同样返回 HTTP `403`（`code: "FORBIDDEN"`，`retryable: false`）。
- **两级解析路由与独立长尾隔离池（`DOKITOOL_YTDLP_GENERIC_ENABLED`）**：
  - **第一级（核心目录优先）**：命中 `/api/platforms` 已注册核心平台的链接始终走各自专用解析器与快/慢池，行为与配额完全不变；
  - **第二级（通用具名提取器兜底）**：仅在 `DOKITOOL_YTDLP_GENERIC_ENABLED=true`、路由为 `GET /api/parse` 且 `platform` 省略或为 `all` 时启用（`/api/resolve` 与显式指定 `platform=<id>` 绝不触发）。未命中核心目录的输入须通过严格公网分享链接校验（拒绝 `#fragment`、IP 字面量、`localhost` / `*.local` / `*.internal` / `*.invalid` / `*.lan` / `*.corp` / `*.intranet` / `*.private`、本站域名、非 80/443 端口、空路径与空查询参数及超过 `2048` 字节的链接；不合法时直接返回 `400 INVALID_INPUT`）。合法链接路由至独立隔离的 `PARSE_GENERIC` 准入池（在 `/api/stats` 中由 `admission.generic_slow` 暴露）与受限子进程并发槽位（在 `/api/stats` 中由 `ytdlp_generic` 暴露，与核心快/慢池完全隔离），严格禁用 `generic` 盲抓提取器及全部 18 个核心平台提取器家族；解析成功后 `data.platform` 返回规范化动态平台标识（如 `vimeo`、`reddit`、`soundcloud`、`twitch` 等，绝不暴露内部路由标识 `"ytdlp_generic"`），成功结果进入进程内短时缓存（TTL 上限 `60s`），无法识别的站点返回 `400 UNSUPPORTED_PLATFORM`（不污染动态统计桶）。
- **鉴权后零槽位缓存快路径（Post-Auth Zero-Slot Cache Fast-Path）**：通过鉴权与平台白名单校验后，命中进程内新鲜缓存的 `GET /api/parse` 与 `GET /api/resolve` 请求，以及 `GET /api/platforms` 与命中缓存的 `GET /api/youtube/context` 请求，仅校验该密钥的快读速率桶即直接返回响应，**占用 `0` 个密钥并发槽位**，不会因该密钥并发池被慢请求占满而排队阻塞。
- **`GET /api/stats` 监控扩展字段（`admission.generic_slow` / `ytdlp_generic` / `runtime` / `daily` / `hourly`）**：除累计请求、缓存、准入池（`admission.{fast,slow,generic_slow,owner}`）、`ytdlp`、`ytdlp_generic`、`shanghai`、`parse_latency_ms` 与 `api_keys` 外，`data` 同步返回三组只读脱敏字段（完整 Schema 见 [docs/openapi.json](openapi.json)）：
  - `data.runtime`：当前进程 12 项只读运行开关（`version`、`shanghai_mode`、`shanghai_bilibili`、`bilibili_dash`、`youtube_helper`、`ejs_mode`、`xhs_transport`、`ytdlp_enabled`、`ytdlp_generic_enabled`、`tbvideo_pipigx`、`tbvideo_zuiyou`、`stats_persistence_enabled`），绝不暴露任何 URL、IP、路径或凭据；
  - `data.daily`：按 `Asia/Shanghai`（UTC+8）自然日升序排列的滚动日桶数组（最多 30 天），每项含 `date`（`YYYY-MM-DD`）、`total`、`ok`、`failed`、`cache_hits`、`shanghai_hits`、`latency_ms`（`p50_ms` / `p95_ms` / `max_ms`）及 `by_platform`（按平台汇总总量、成功/失败数、`by_code` 错误分布与 `p95_ms`；平台键覆盖 18 个核心平台、`unknown`、受控上限 64 个规范化长尾提取器标识及溢出桶 `ytdlp_other`）；
  - `data.hourly`：按 `Asia/Shanghai`（`+08:00`）整点升序排列的滚动时桶数组（最多 24 小时），每项含 `hour_start`（RFC 3339）、`total`、`ok`、`failed`、`cache_hits`。配置 `DOKITOOL_STATS_SNAPSHOT_PATH` 后，日桶与时桶会按原子写盘跨重启保留（见 [CONFIGURATION.md](CONFIGURATION.md)）。

目录响应为 `{"schema_version":"1.0","code":"OK","data":{"platforms":[...]}}`。每个平台包含 `id/name/site_url/capabilities`，可选 `icon`；不会返回内部文件路径。唯一注册源是 `backend/config/platforms.json`，同时供后端路由、CLI 导出和前端构建快照使用。运行中的页面也会获取目录，失败时保留构建快照。没有专用展示图标的新平台使用通用图标，不影响解析。

旧 `/api/short_videos`、`/api/douyin`、`/api/ksjx`、`/api/bilibili`、`/api/xhsjx`、`/api/toutiao` 路径已退役并统一返回 `410` JSON 错误，不再返回旧合同。

## 最小成功响应

```json
{
  "schema_version": "1.0",
  "code": "OK",
  "data": {
    "platform": "douyin",
    "items": [{
      "id": "video-1",
      "type": "video",
      "variants": [{
        "id": "file-1",
        "delivery": {
          "kind": "file",
          "sources": [{"url": "https://media.example.test/video.mp4"}]
        }
      }],
      "default": {
        "variant_id": "file-1",
        "url": "https://media.example.test/video.mp4"
      }
    }]
  }
}
```

作品标题、作者、封面、发布时间、标签、统计、分组和附件均为可选，未知值不凭空补齐。多个 item 必须有 `default_item_id`；它选择初始展示条目，不替代每个 item 的默认文件。背景音乐和字幕属于 `attachments`，不能混成视频画质。图像和实况可同时存在，不能互相覆盖。

## 默认选择与完整媒体

默认选择由后端统一计算。`default` 只能指向当前 item 中最高合格的完整 `file` variant；多个来源时必须带 `source_id`。投影 URL、访问方式和已知过期时间必须与被引用的 source 一致。默认优先级、未知规格及同档处理详见 [服务端选择规则](schema/unified-v1/README.md#服务端选择与客户端职责)。

普通文件直接使用 `delivery.sources`，不套一层只有一个成员的 `resources`。只有音视频组合 `mux` 和实况 `pair` 使用 `resources`。无完整文件时 `default:null` 并说明 `processing_required`、`needs_refresh`、`needs_resolve` 或 `unavailable`；不能把视频裸轨当成完整视频。

后端先完整规范化所有版本及明确音轨配对，再生成普通产品视图：只过滤被同一条当前有效完整音画 `file` 在空间尺寸和已知受保护能力上覆盖的 `mux`。四项保护为高于 30 fps 的帧率、已确认 HDR 类型、已证明备选语言及多声道。未知值不新增保护；保护已经触发时，替代文件的未知值不能证明覆盖。具体 1% 帧率容差、缺失和冲突规则见 [产品视图规则](schema/unified-v1/README.md#普通产品视图与诊断视图)。

`debug=1` 保留完整规范化 `variants`，不是平台原始响应，也不跳过公开来源资格检查。两种视图的存活 item/variant/source ID 相同；debug 响应的 `refresh_url`、`resolve_url` 延续 `debug=1`。筛选后重新计算 default、不可用原因与更高画质引用。已知空间尺寸更高、可用但需要处理的版本由后端放入 `higher_quality_variants`；HDR、帧率、语言本身不冒充“空间分辨率更高”。当前支持范围：

| delivery | 行为说明 |
| --- | --- |
| `file` | 完整视频、音频或图片；读取服务端默认或用户显式选择，接入下载管理器（YouTube 分离轨道由 Chrome MV3 官方扩展并发拉取并使用 Mediabunny 无损合并）。 |
| `hls` | 保留显式清单及作用域：纯 Web 端仅支持单流 fMP4 拼接并对自适应/非白名单 HLS 事前诚实披露；Chrome MV3 扩展（`v0.1.5+`）在 `offscreen` 沙箱通过 `Mediabunny` 支持白名单自适应 HLS（如 Pinterest `v1.pinimg.com`、X `video.twimg.com`，含 AES-128 与 DRM 阻断）无损封装 MP4，且新版扩展支持 Web 桥接按握手能力委托；不作为完整 `file` 默认。 |
| `segments` | 只有具备布局验证证据的 `byte_concat` 才允许拼接；`remux` 明确暂不支持。 |
| `pair` | 静图与动态片段有明确角色，按实况操作处理。 |
| `dash`、`mux` | 服务端不执行音视频合流；纯 Web 端保留结构与能力识别，Chrome MV3 扩展（`v0.1.19`，运行态元数据位于 `/helper/extension-version.json`）在客户端 `offscreen` OPFS 中支持 YouTube、B 站免登录 1080P DASH 与 Instagram DASH 分离流的 `Mediabunny` 本地无损合流。 |

variant 的 `state:"deferred"` 是待解析能力预留，只有 ID、可选标签/来源说明和 `reason`，没有媒体地址、规格或交付结构；不能进入默认选择或更高画质可交付引用。它也不代表已经拿到 4K。当前预留没有隐含的抓取器或自动重试入口。

前端通用函数校验并读取后端选择，不按尺寸、码率或数组位置重新挑默认。用户显式选中的 variant/source 在条目更新后仍保留；引用失效则明确提示重新选择。新解析结果不能修改已经建立的下载任务快照。

## 规格、统计与来源

- 尺寸是所选文件/轨道的尺寸，时长为 `duration_ms`，码率为 `*_bps`，大小为 source 的 `size_bytes`。`metadata.evidence` 区分 `probe/upstream/mixed/unknown`；混合证据逐字段说明。上传原片尺寸不是当前直链尺寸。
- `hdr_type` 可选值为 `sdr/hdr10/hdr10_plus/hlg/dolby_vision/hdr_unknown`，缺失表示未知；`hdr_unknown` 只代表已确认 HDR、类型未确认。`audio_language_role` 可选 `main/alternate`，必须同时有已知 `audio_language`。这些字段也必须有技术证据；不从 HEVC、音频 ID 或非默认音轨推断 HDR/备选语言。冲突的 variant/resource 证据保留各层事实，不用冲突尺寸作默认或更高画质排序。
- `provenance:"original_endpoint"` 仅说明来源。它不能独自证明更高画质；未验证规格的原始入口不能覆盖已知高规格完整文件。UI 直接展示后端下发的 `variant.label`（如抖音验证通过的原画为 `原画`）与实际元数据，不自行将“原始入口”升级成“原画”。
- 多 CDN 来源属于同一个已确认的文件版本；编码、原始码率、尺寸或明确规格冲突时不能仅按相同分辨率合并。缺少可靠同档证据的候选单独保留。
- 统计项使用 `state:"known"` 与数值，或 `state:"unverified"`；真实零和无法确认的零不同。平台特有的原值解释由后端处理，前端只显示状态，不再特判抖音。
- `access` 省略表示 `direct`；`relay` 必须是 API-relative 地址，前端按配置的 API origin 展开。source 不能携带 Cookie、Authorization 或任意请求头。`browser_fetch` 描述可读取性，不等同于默认文件资格，也不是服务器中转指令。
- 已知有效期写 `expires_at`，同时响应提供 `generated_at`。过期来源不能作为默认；既有选择过期不能静默换成另一版本。

## YouTube 客户端协同接口（扩展 & Bearer Agent）

当服务端启用 `DOKITOOL_YOUTUBE_HELPER` 且 Deno 与 `yt-dlp-ejs` 脚本通过启动期 SHA-256 校验时，开放以下同源协作接口（服务端全程只访问 `https://www.youtube.com` 获取播放器脚本，绝不请求 `*.googlevideo.com`），供官方 Chrome MV3 扩展及携带有效 Bearer Token 的 `tools/dokitool-agent`（CLI / Stdio MCP）使用：

1. **`GET /api/youtube/context?schema_version=1.0`**
   - 匿名请求命中内存缓存时走 `CATALOG` 准入池，缓存未命中触发刷新时走 `PARSE_SLOW` 准入池；携带有效 Bearer 密钥时受密钥 `platforms` 白名单校验（未包含 `"youtube"` 返回 `403 FORBIDDEN`），命中新鲜缓存走零槽位快路径（播放器缓存默认有效期 6 小时，刷新失败时允许最多 1 小时陈旧回退）。
   - 成功返回 HTTP `200`：
     ```json
     {
       "schema_version": "1.0",
       "code": "OK",
       "data": {
         "player_id": "1a2b3c4d",
         "signature_timestamp": 20000,
         "client": { "name": "TVHTML5", "version": "5.20260707" },
         "expires_at": "2026-11-13T12:00:00Z",
         "supports_captions": true
       }
     }
     ```
2. **`POST /api/youtube/finalize?schema_version=1.0`**（可选 `&debug=1`）
   - **治理与准入边界**：要求 `Content-Type: application/json`（非 JSON 返回 `415 UNSUPPORTED_MEDIA_TYPE`）、拒绝 `Sec-Fetch-Site: cross-site`（返回 `403 FORBIDDEN`）、请求体硬上限 **`512 KiB`**（超限返回 `413 PAYLOAD_TOO_LARGE`）且有界预读超时 `5s`；预读阶段由独立 `finalizeBodyGate` 门控并严格位于并发槽位获取之前，防止慢速上传占用 `YOUTUBE_EJS` 池或 Bearer 密钥 `slow_concurrency` 槽位。匿名请求通过预读后进入独立 `YOUTUBE_EJS` 准入池；Bearer 请求在校验 `platforms` 白名单后进入该密钥独立并发池并计入单 Key 统计。
   - **运维防误告警边界**：`youtube_helper.finalize_errors` 与 `daily[].youtube_finalize_failed` 仅统计服务端 `>= 500` 异常（如 Deno 沙箱解算失败或超时），客户端提交畸形载荷导致的 `4xx`（`400 INVALID_INPUT`、`404 NO_MEDIA` 等）不污染服务端 SLA 失败指标。
   - 请求 JSON 字段：`video_id`（11 位视频 ID）、`player_id`（8 位十六进制播放器 ID）、可选元数据（`title`、`author`、`duration_seconds`、`thumbnail`）、客户端从 `www.youtube.com` 取回的 `formats` / `adaptiveFormats` 数组（合计条目上限 **`256`**），以及可选的 `captions`（含 `playerCaptionsTracklistRenderer.captionTracks`；服务端仅白名单校验 `https://www.youtube.com/api/timedtext` 元数据直链，绝不在服务端拉取字幕正文）。
   - 服务端在零权限 Deno 沙箱中批量解算 `s` / `n` 挑战参数，严格校验生成的直链必须为 `https://*.googlevideo.com/videoplayback`（无凭据、无自定义端口、无片段锚点），最终返回标准统一媒体 v1 响应。

## TikTok 客户端协同定型接口（扩展 & Bearer Agent）

当后端注册了 `tiktok` 平台适配器时，开放 **`POST /api/tiktok/finalize?schema_version=1.0`**（可选 `&debug=1`），供官方 Chrome MV3 扩展（`v0.1.0+` 声明 `tiktok_parse` 能力）与携带有效 Bearer Token 的 `tools/dokitool-agent`（CLI / Stdio MCP）执行 Route C+ 零 Cookie 客户端出口协同解析；现有服务端 `GET /api/parse` 原生 TikTok 解析通道及其可选配置完整保留。

- **治理与准入边界**：要求 `Content-Type: application/json`（`415`）、拒绝 `Sec-Fetch-Site: cross-site`（`403`），请求体通过独立 `finalizeBodyGate` 在进入并发池前完成 `<= 512 KiB` / `5s` 有界预读；匿名请求进入独立 `tiktokFinalize` 准入池，Bearer 请求校验 `platforms` 白名单后进入该密钥独立并发池并计入单 Key 统计。受运行时 `circuit_breaker.disabled_platforms: ["tiktok"]` 秒级停用统一管控；**全程零出站网络请求、零外部进程，不读写共享 `parseCache`**。`tiktok.finalize_failed` 与 `daily[].tiktok_finalize_failed` 仅统计服务端 `500`/`503`/`504` 异常，客户端提交非法载荷（`4xx`）或非零 `detail.StatusCode`（`502`）不会触发 `/monitor` 误报 `TIKTOK_RISK_DEGRADED`。
- **不可信输入强校验（Fail-Closed）**：
  - 请求体上限 **`512 KiB`**、读超时 `5s`、`DisallowUnknownFields` 且拒绝尾随 JSON；
  - `source_url` 必须为已展开的合法 TikTok 作品长链（拒绝短链、主页/用户页与非 TikTok 域），并与 `video_detail.itemInfo.itemStruct.id` 一致性交叉校验；
  - `resolved_tiers`（上限 `16` 项，禁止重复 `play_url`）每项均须满足 `play_url` 为 `https://www.tiktok.com/aweme/v1/play/...` 且严格属于当前作品的候选视频档位（Photo Mode 拒绝非空 `resolved_tiers`），`direct_url` 须通过 `AllowedMediaURL` 校验（仅限 4 个无 Cookie TikTok CDN 后缀，拒绝 `*-webapp-prime.tiktok.com`、`tk=tt_chain_token`、明文 HTTP、非 443 端口、凭据、片段与 IP 字面量）；
  - 输出与原生 Go `GET /api/parse` 完全一致的 `unified-v1` 契约（视频 `browser_fetch: "blocked"` 交由扩展 DNR `1009` 或 `tools/dokitool-agent` 附带 `Referer: https://www.tiktok.com/` 零 Cookie 直下；图文/封面/配乐 `browser_fetch: "allowed"`）。

## 错误码、限流退避与分 P 语义

条目状态分为可用（`ready`）、`deferred` 和 `unavailable`。分 P/合集顺序由 `groups[].item_ids` 表达；未解析条目带明确 `resolve_url`，失效条目保留身份与错误。切换、下载时解析对应条目，不能用 P1 直链填补失败的 P2。部分失败可以随其他成功项返回，整体无可用媒体则返回业务错误。

错误响应固定包含 `schema_version`、`code` 和 `error`（`error.code` 与顶层 `code` 一致，不含 `data`），客户端同时检查 HTTP 状态码与业务码：

| 业务错误码 | HTTP 状态码 | 触发场景与契约语义 |
| --- | --- | --- |
| `INVALID_INPUT` | `400` | 缺少或非法的 `url` / `item_id`；链接与显式指定的 `platform` 不匹配；开启第二级通用兜底时传入含 `#fragment`、内网/本机主机名、本站域名、空路径+空查询或超过 2048 字节的非公网分享链接；`/api/stats` 携带未知查询参数；以及特定短链或链接形态限制（如 X `t.co` 短链受控单跳展开后未指向有效 X / Twitter 推文页，Facebook `fb.watch` 短链需登录展开，抖音 `mix_id` 合集链接、小红书缺失 `xsec_token` 同属此类）。 |
| `UNAUTHORIZED` | `401` | 无效/已停用/畸形/超长 `Authorization` 头或 `/api/stats`、`/api/monitor/patrol` 缺失凭据（附带 `WWW-Authenticate: Bearer realm="dokitool"`，`retryable: false`，扣减匿名单 IP 突发配额）。 |
| `FORBIDDEN` | `403` | 合法 `agent` / `friend` 密钥调用仅限 `owner` 的接口、密钥请求超出其 `platforms` 平台白名单（含未授权 `"ytdlp_generic"` 的通用兜底），或 `POST /api/{youtube,tiktok}/finalize` 跨站请求触发防 CSRF 拦截（`retryable: false`）。 |
| `NOT_FOUND` / `METHOD_NOT_ALLOWED` / `SCHEMA_VERSION_MISMATCH` / `ENDPOINT_GONE` / `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | `404` / `405` / `409` / `410` / `413` / `415` | 未知路由或未启用助手端点（`404 NOT_FOUND`）、不支持的 HTTP 方法（`405 METHOD_NOT_ALLOWED`）、缺少或不匹配的 `schema_version`（`409 SCHEMA_VERSION_MISMATCH`）、已退役旧路径（`410 ENDPOINT_GONE`）、请求体超出 `512 KiB`（`413 PAYLOAD_TOO_LARGE`）、非 JSON `Content-Type`（`415 UNSUPPORTED_MEDIA_TYPE`）。 |
| `UNSUPPORTED_PLATFORM` | `400` | 输入包含合法的 `http(s)` 公开域名链接，但该域名不属于任何当前已启用的核心平台（未开启 `DOKITOOL_YTDLP_GENERIC_ENABLED` 时直接返回，或开启第二级通用兜底后没有任何具名提取器匹配该链接），或查询参数显式传入了未注册的 `platform` ID，或对非目录链接调用了 `/api/resolve`。 |
| `UPSTREAM_BLOCKED` | `403` | 上游平台拒绝匿名公开读取或要求登录验证：<br>• **X 受限推文（`TweetTombstone`）**：年龄限制、敏感内容或需登录查看的推文在默认配置（`-x-tombstone-fallback=off`）下返回 `403 UPSTREAM_BLOCKED`；若服务端显式启用 `-x-tombstone-fallback=fxtwitter`，则在遇到 `TweetTombstone` 时向 `api.fxtwitter.com` 查询公开元数据，仍被拒绝或不可读时保持失败关闭。<br>• **Facebook / Instagram 登录与权限限制**：Facebook 私密/年龄受限视频，以及 Instagram Stories（`/stories/`）、私密长短码链接与需登录查看的帖子均返回 `403 UPSTREAM_BLOCKED`。 |
| `NO_MEDIA` | `404` | 目标内容公开可访问，但作品本身不包含任何受支持的媒体资源：例如 **X 纯文本推文**（无视频也无图片）、仅含不受支持流格式的视频，或空图文帖。 |
| `CONTENT_UNAVAILABLE` | `404` | 目标作品不存在、已被作者或平台删除，或 `/api/resolve` 请求的 `item_id` 在作品中不存在或不可用。 |
| `RATE_LIMITED` | `429` | 触发单客户端或全局令牌桶/并发上限。响应同时携带 `Retry-After` HTTP 头以及 `error.retryable: true` 和正整数 `error.retry_after_seconds`。<br>**前端自动等待重试策略**：前端在请求收到 `429` 且 `0 < retry_after_seconds <= 15` 时，自动按秒倒计时等待并重试（单次操作最多重试 **2 次**；若 `retry_after_seconds > 15` 或重试耗尽仍受限，则立即向用户展示限流提示）。 |
| `UPSTREAM_TIMEOUT` / `UPSTREAM_UNAVAILABLE` / `UPSTREAM_INVALID_RESPONSE` | `504` / `502` | 上游抓取超时（`504`）、上游暂不可用或提取失败（`502`）、上游响应不符合预期结构（`502`）。 |
| `SERVICE_NOT_CONFIGURED` / `INTERNAL_ERROR` | `503` / `500` | 平台适配器或对应运行开关未配置完成（`503`），或内部响应编码异常（`500`）。 |

## 零服务端媒体中转与防盗链视频直连边界

自 `v4.6.0` 起，历史 `/api/media/weibo` 签名媒体中转路由已全面退役（请求返回 `404`），全站 18 个核心平台全部坚持**零服务端媒体中转**：
- 微博与 TikTok 等校验 `Referer` 防盗链的视频 CDN 源统一由公开层校验域名白名单并标注 `access: "direct"` 与 `browser_fetch: "blocked"`（微博接入进程内 `parseCache` 与 `singleflight`）；
- 桌面 Chrome MV3 官方扩展（`v0.1.19`）通过仅绑定扩展自身（`initiatorDomains: [chrome.runtime.id]`）的零 Cookie 动态 DNR 规则（微博 `RULE 1003`、TikTok 媒体下载 `RULE 1009` 及协同解析 `RULE 1010/1011`）在浏览器本地完成协同解析与满血直下；未安装扩展的纯 Web 页面展示封面蒙层与一键安装扩展引导，不再向 `<video>` 喂入必然 `403` 的防盗链链接。

紫色下载按钮按原生附件、同源 Service Worker 流式下载、Chrome MV3 扩展后台直下/无损合流、以及分片拼接/ZIP 打包处理媒体交付。选源、命名和任务快照在交付前固定；具体下载策略、多线路测速、打包上限与调试开关见 [下载说明](DOWNLOADS.md)。

`/api/v1/session`、`/api/v1/parse`、原始 PHP 路径、开放媒体代理、Cookie 主页和网易云服务不属于此公开合同。小红书 4K 的传输对照及历史研究见 [研究记录](research/xhs-4k-transport-comparison-2026-10-30.md)。
