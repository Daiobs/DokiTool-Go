# DokiTool Chrome MV3 侧边栏原生扩展（`v0.1.19` · `sidePanel` + `offscreen`）

DokiTool 提供面向桌面 Chrome 的原生 Manifest V3 侧边栏扩展（当前版本 **`v0.1.19`**，固定扩展 ID `ihamkldlkdibleacagiejklpfofapkpo`），基于 **`sidePanel` 交互面板 + `background` Service Worker 调度 + `offscreen` 后台下载与无损合流引擎** 三层架构构建。关闭侧边栏不会中断正在进行的大文件下载、多图子目录落盘、YouTube 4K60 无损合流、B 站/Instagram DASH 无损合流、Pinterest/X 白名单自适应 HLS 无损封装，或 TikTok 协同解析与 TikTok / 微博防盗链零中转直下。

> **运行态同步、流韧性、Web 桥接与安全加固**：Web 主站与扩展侧边栏统一以 `cache: "no-store"` 请求运行态 `/helper/extension-version.json`（附带 ZIP `sha256` 元数据，边缘网关配合 `Cache-Control: no-store` 与条件头剥离避免固定 `mtime` 引发 `304` 缓存碰撞），长驻未刷新页面打开弹窗或切回前台时实时同步最新版本号；扩展下载器内置全通道 403/410 过期链接有界 `1×` 自动刷新（覆盖 `direct_file`、`hls`〔保留 `hlsOptions`〕、`segments`、`batch_zip`、`dash_mux`、`youtube_mux` 与保守原生 `chrome.downloads`）、单步无进展停滞超时（默认 `45s` 自动续传/切线并释放槽位）、HLS 重定向最终清单基准解析、分片 $O(1)$ 内存流式 OPFS 写入与截断回滚，以及终态 `finally` 确定性 `RELEASE_BLOB` 回收；外部网页桥接采用显式类型化的 `WEB_EXT_*` 契约与握手 `capabilities` 驱动（绝不向网页暴露内部 `OffscreenDownloadSpec`），拒绝非白名单 `sender.url`；自定义本机回环后端采用宿主级可选回环授权 + 应用层单端口精确源站隔离并在切换源站时自动回收旧源站权限；被动落盘执行严格安全后缀白名单，字幕下载在重定向后强制重验白名单域名，且 `task.error` 自动剥离 URL/凭据片段。历史油猴（Tampermonkey / `GM_xmlhttpRequest`）运行时兼容壳已彻底退役，扩展模块内部实现严格无环分层（`targetContext.ts` + `sidePanelHost.ts`）。

---

## 核心特性

1. **后台保活落盘、全通道 403/410 自动刷新、诚实 ETA、批量重试与脱敏历史记录持久化（关掉侧边栏不断流，SW 休眠重启不丢记录）**
   - 媒体拉流、多线路顺序回退（多直连镜像自动将 `Chunk 0` 探测窗收窄至 `1 MiB` 加速越过慢速节点）、HLS / 自适应 HLS 无损封装、字节分片拼接、ZIP 打包与 Mediabunny 音视频无损合流均在独立的 `offscreen` 文档中写入浏览器私有文件系统（OPFS），完成后交由 `chrome.downloads` 落盘，并在收到终态事件（`complete` / `interrupted`）后权威回收 `Blob URL` 与 OPFS 临时文件。
   - **全通道 403/410 过期自动刷新**：当上游 CDN 直链过期返回 `403`/`410`（或保守原生下载遇到 `SERVER_FORBIDDEN`）时，后台通过统一 `tryAutoRefreshExpiredTask` 执行有界 `1×` 自动重解析刷新（覆盖 `direct_file`、`hls`〔保留 `hlsOptions`〕、`segments`、`batch_zip`〔严格身份与 500 MiB 上限核验〕、`dash_mux`、`youtube_mux` 与保守原生下载；YouTube/TikTok 刷新走零 Cookie 客户端助手），避免死循环并在持久失败时保留手动「刷新链接并重试」入口。
   - **下载任务条减磨与诚实进度反馈**：活动任务条明确展示进度百分比（自动去重，不与文案内置百分比重复）、纯数学 2.5s 滑窗 + EWMA 平滑速率（仅在传输层显式切线/续传时重锚，消除并发收尾虚假尖峰）以及**诚实剩余时间（ETA）**（仅在网络 `downloading` 阶段、总大小精确已知〔`totalIsExact !== false`〕、跨过冷启动预热阈值且速率稳定有效时显示，估算总大小、未知总大小或本地 `muxing`/`saving` 阶段不编造 ETA）；当存在 `>= 2` 个可重试失败任务时，底栏自动提供一键 **「重试失败 (N)」** 快捷入口（复用既有过期链接自动刷新逻辑）并在 360px 窄侧边栏自动收紧右侧按钮避免换行挤压。
   - **Guardrail G6 脱敏任务历史持久化（`dokitool_ext_task_history_v1`）**：在 `chrome.storage.local` 持久化最近 50 条任务元数据（标题、平台、文件名、终态、大小、`chromeDownloadId` 及规范化来源页 `sourcePageUrl` / `itemId` / `variantId`），**严格排除任何带签名 CDN URL、合流 Spec、敏感查询参数、Cookie 与 Bearer Token**。Service Worker 休眠重启后自动恢复历史列表并标注 **「历史」** 徽章：休眠前未完成任务统一收敛为失败态（`后台休眠中断，点击重试将重新解析`），点击 **「重试」** 会按来源页重新解析最新直链，已完成历史记录继续支持一键 **「打开文件夹」** 与 **「清空已完成」**。
2. **内置免油猴 YouTube 4K60 自适应两阶段 OPFS 合流、白名单自适应 HLS 无损 MP4 封装、TikTok 零 Cookie 协同解析与纯客户端 VTT/SRT/双语字幕下载**
   - **YouTube（自适应混合无损合流架构）**：配合仅作用于扩展自身请求（`initiatorDomains: [chrome.runtime.id]`）的动态 `declarativeNetRequest` 规则（Rule `1001/1002`）完成 `TVHTML5` 零 Cookie 取址，并接入与 B 站共享的 `dashMuxEngine`（支持 `MP4`〔AV1/H.264 + AAC，AV1 产出封口自动补齐 `moov/av1C` `configOBUs` 以兼容 macOS QuickTime / 访达 / iOS〕与 `WebM`〔VP9/AV1 + Opus〕无损封装）：
     - **两阶段 OPFS 主路径（可用 OPFS 空间 `>= 2.2×`）**：保留 `?range=&rn=`、`4.5s` `met` 就绪门控、`adoptFinalUrl` 302 跟随、`206`/`Content-Range` 与非 HTML 错误页响应校验以及严格 `https://*.googlevideo.com/videoplayback` 域名白名单，阶段 1（`downloading`）以单任务视频轨 `8 MiB × 4` + 音频轨 `4 MiB × 2`（单任务并发预算 `<= 6`，匹配 Chrome 同域 6 连接上限）流式直写 OPFS 临时文件（零重复下载、实时上报速率与诚实 ETA），阶段 2（`muxing`）由 `Mediabunny` 从本地 OPFS `BlobSource` 无损合流后立即删除两轨临时文件，阶段 3（`saving`）交接 `chrome.downloads` 并在 `RELEASE_BLOB` 后清理成品文件；
     - **低磁盘配额自动降级（`< 2.2×` 或不支持 OPFS）**：自动无缝回落至 `youtubeHelperCore.js` 原生 MV3 Offscreen 运行时的 `1×` 临时空间拉取模式（同步补齐 AV1 MP4 `av1C` `configOBUs`，内存缓存提升至 `64 MiB` 并加固 `moof` 前瞻探针保护避免 4K60 分片 fMP4 缓存击穿与重复请求，且下载阶段统一上报 `downloading` 提供诚实 ETA），不直接因配额报错失败。
   - **自适应 HLS 无损 MP4 封装与 Web 桥接委托**：在 `offscreen` 沙箱中通过 `hlsMuxDownload.ts` + `Mediabunny 1.65.2`（强制无重编码 `copy: { mode: "forced", shiftTolerance: 0 }` 与 `utilizedTracks`/`discardedTracks` 零静默丢轨核验）解锁白名单自适应 HLS VOD（含 Pinterest `v1.pinimg.com` MPEG-TS / `.cmfv` `EXT-X-BYTERANGE` 与 X `video.twimg.com` 分离音视频 fMP4 `.m4s`）：
     - 全链路 `guardedFetch` 覆盖主/子播放列表、初始化段、媒体分片、重定向落点与 RFC 8216 `AES-128` 密钥：请求前执行白名单校验并强制 `credentials: "omit"` / `referrerPolicy: "no-referrer"`，跟随合法 CDN `302` 后对最终 `response.url` 二次校验白名单并阻断 HTTPS 密钥向 HTTP 降级跳转（与既有 Fetch 链路一致，在无 `<all_urls>` 最小权限下保证零凭据拒收未授权重定向响应与密钥降级，不声称阻止浏览器跟随白名单节点返回的 `302` 首跳无凭据 GET）；同时拦截 `SAMPLE-AES*` / 非 `identity` DRM（含 `EXT-X-SESSION-KEY`）、剥离 `.m3u8` 开放式 `Range: bytes=0-`、校验 `206 Content-Range` 对齐与自然 EOF 完整性、强制流式分片停滞超时与跨路由/重试的任务级硬预算（2,500 请求 / 8 GiB / 4h），零权限扩张；`delivery.selection` 中的 `video_representation_id` / `audio_representation_id` 作为最佳努力选轨偏好提示（未命中解复用器轨道 ID 时确定性回退 `preferredHeight`/`preferredBitrate` 与音轨 disposition/bitrate，确保 X 等平台正常封装）；
     - 面向 Web 页面的 `WEB_EXT_ENQUEUE_MEDIA` 桥接支持按扩展握手 `capabilities` 中的 `hls_download` 显式委托 `hls_download`（连接未声明 `hls_download` 的旧版 `v0.1.5` 扩展时，Web 端自动诚实降级并引导升级扩展或前往侧边栏下载）。
   - **TikTok 零 Cookie 协同解析（`tiktok_parse`）**：支持公开视频、Photo Mode 图文与 `vm`/`vt.tiktok.com`、`tiktok.com/t/` 短链。扩展在 `offscreen` 内以 `credentials: "omit"` 配合严格隔离的 `xmlhttprequest` DNR 规则（Rule `1010` 仅限 `/aweme/v1/play/` 注入 `Referer: https://www.tiktok.com/` 并剥离 `Origin`/`Cookie`，Rule `1011` 对 `www/vm/vt/m.tiktok.com` 剥离 `Origin`/`Cookie`）读取有界水合页（`<= 4 MiB`）并在响应头到达时立即中止体流解析最多 4 档 CDN 直链（Photo Mode 零 302），随后提交给后端 `POST /api/tiktok/finalize` 进行纯 CPU 零出站校验与 `unified-v1` 格式化，媒体落盘继续复用 Rule `1009` 零 Cookie 直下。依赖用户本机可访问 TikTok 的网络出口，不借用用户登录态。
   - **纯客户端字幕下载与双语合并导出**：侧边栏直接列出媒体返回的全部 `attachments[role="subtitle"]` 字幕轨，清晰标注语言与 **「人工」 / 「自动」**（`track_kind`）标签，支持单轨 `.vtt` / `.srt` 转换以及双语主副字幕时间轴合并导出（纯本地 Blob 落盘，不持久化签名链接）。白名单字幕（含 `www.youtube.com/api/timedtext`，由 DNR Rule `1002` 剥离 Cookie/Origin）强制 `credentials: "omit"`、`referrerPolicy: "no-referrer"` 与流式 `<= 5 MiB` 安全上限；非白名单长尾字幕域名绝不绕过白名单，诚实标注 **「非白名单」** 并提供 **「复制直链」** 与 **「打开」** 移交浏览器处理。
3. **内置 B 站 1080P（免登录）DASH 无损合流（AVC/HEVC/AV1 + 30280 AAC + 独立 M4A）**
   - **DNR Rule `1003` / `1004` / `1006–1009` 防盗链来源头注入**：通过仅限定 `initiatorDomains: [chrome.runtime.id]` 的动态 `declarativeNetRequest` 规则，对扩展自身发往微博（Rule `1003`）、B 站（Rule `1004` 及海外 Akamai UPOS 窄匹配 Rule `1006–1008`）以及 TikTok 全部 4 个顶级 CDN 域（Rule `1009`：`tiktokcdn.com`、`tiktokcdn-us.com`、`tiktokcdn-eu.com`、`tiktokv.com`，注入 `Referer: https://www.tiktok.com/`）的媒体请求精准注入对应 `Referer` 并剥离 `Origin` 与 `Cookie` 请求头；其余非 B 站 `*.akamaized.net` 流量（如 Vimeo、Facebook、Tumblr）落入 Rule `1005` 仅剥离 `Origin` 与 `Cookie`（零跨平台 Referer 污染），且绝不干扰浏览器正常标签页访问。
   - **Offscreen OPFS + `Mediabunny` 无损封装**：在独立 `offscreen` 文档中通过白名单 `fetch` 并发将视频 `.m4s`（支持 **1080P H.264 (AVC) / HEVC / AV1** 等全部可用清晰度）与 **30280 AAC** 音频 `.m4s` 流式写入浏览器私有文件系统（OPFS），随后由 `Mediabunny` 直接执行无重编码流拷贝合流输出完整 `.mp4`；合流结束、取消或终态落盘后确定性清理全部 OPFS 临时文件，无内存爆仓风险。
   - **独立 M4A、画质记忆与多 P 无缝衔接**：侧边栏顶部 `<video>` 预览继续使用 `durl` 渐进式 MP4 秒开播放；画质列表完整呈现各档位分辨率、编解码（同分辨率默认优先 `H.264` 兼顾全平台硬解与剪辑软件兼容，同时保留 `HEVC` / `AV1` 自由切换）与估算体积；选择「仅音频」时直接下载 `30280` 独立 `.m4a`；支持 B 站多 P 勾选批量合流与右键「极速下载」。
   - **零 Cookie、零服务端媒体中转**：服务端仅并行解析返回官方优先 CDN 地址（自动过滤未知第三方 PCDN，优先国内加速节点），全部 `.m4s` 媒体流量由用户本机扩展直连拉取；严格遵守零 Cookie 原则，免登录支持 **1080P（免登录，AVC/HEVC/AV1）+ 30280 AAC**，绝不读取或采集浏览器已登录的 B 站 Cookie。
4. **五种高频素材收集入口**
   - **点击工具栏扩展图标**：一键展开侧边栏。
   - **全局快捷键 `Alt+Shift+D`**：全屏看视频或刷信息流时直接呼出侧边栏并同步当前页（可在 `chrome://extensions/shortcuts` 自定义改键）。
   - **网页右键三菜单（零 Content Script 注入、零新增权限，随浏览器/扩展语言自动中英切换）**：
     - 「用 DokiTool 解析此链接」/ `Parse link with DokiTool`：展开侧边栏预览、选画质或勾选图集条目（支持 18 个核心平台及后端启用 `DOKITOOL_YTDLP_GENERIC_ENABLED` 时的长尾公网媒体链接）；
     - 「用 DokiTool 极速下载（最高画质 / 全部图集）」/ `Quick download with DokiTool (Best quality / All media)`：无需打开侧边栏，后台直接按画质偏好静默落盘，工具栏角标实时显示进度与完成状态；
     - 「用 DokiTool 解析选中链接」/ `Parse selected link with DokiTool`（`contexts: ["selection"]`）：在网页选中包含分享口令或纯文本链接的文字后右键一键提取首个合法公网链接并在首行同步打开侧边栏解析，无需额外权限或页面脚本注入。
   - **跟随标签页自动同步（顶栏独立开关 · 严格核心 18 平台隐私防火墙）**：入口位于侧边栏顶部导航栏 **「跟随标签页」** 胶囊（默认关闭，已移除设置抽屉中的重复开关）；开启后仅在本地命中 18 个核心受支持平台作品链接（含即梦 / Dreamina 与豆包公开分享页）时自动解析（支持防抖、同作品去重与手动结果防覆盖提示条），浏览任何长尾或外部网站时绝不自动外发后端请求。
   - **无标题作品正文命名回退**：遇到无正式标题的帖子（如小红书纯正文视频/图集）时，结果卡片标题自动展示正文首行文案，落盘文件名与批量子目录名智能提取正文摘要（在 `#` 前已有 `>= 4` 个有效字符时剥离尾随 `#话题标签`，纯噪点则回退作者名）。
   - **主动输入与批量链接队列模式（支持长尾平台与三档安全交付）**：用户主动在侧边栏输入框或批量队列粘贴分享文本时，自动提取并去重核心 18 平台及合法公网长尾分享链接（与 Web 共享零宽字符清理、硬折行愈合、无协议短链识别与均衡括号清洗，拒绝 `chrome://`、`file://`、IP、内网主机名、本站域名及裸根域名），按序解析并落盘。下载执行按目标媒体域名自动分级：
     - **白名单 CDN（OPFS / 无损合流）**：继续走 `offscreen` OPFS 拉流、多线路回退与 `Mediabunny` 无损封装；
     - **非白名单单文件直链（移交浏览器原生下载器）**：无需申请 `<all_urls>` 扩展通配权限，直接移交 Chrome 原生 `chrome.downloads.download` 下载器保存并追踪进度与打开文件夹——在此模式下扩展**不代理请求、不读取响应体、不附加 Cookie**，等价于浏览器原生点击下载；
     - **非白名单 HLS / 分离流（需外链）**：清晰标注 **「需外链 · 非白名单流」**，自动优先选中可直下的渐进式单文件版本，同时提供 **「复制直链」** 与 **「打开原帖」** 操作。
5. **Pixiv 式勾选、多 P 后台流式队列与子文件夹无上限保存**
   - 图集、实况照片（支持「视频 + 封面 / 仅视频 / 仅封面」三档过滤）与哔哩哔哩多 P 支持全选、反选与单项勾选。
   - **多 P 后台流式队列（`ENQUEUE_MULTIPART_ITEMS`）**：勾选包含多 P 或按需延迟解析分集（`deferred`）点击保存子文件夹时，立即返回排队任务至底部任务抽屉并交由后台 Service Worker 以受控并发（解析并发 `<= 2`、下载并发受限于队列上限）边解析边下载，绝不阻塞侧边栏交互，支持单任务即时取消与 Tier-2 `refresh_url` 回退。
   - 默认按 `<可选前缀>/<安全标题>/001.jpg` 逐个流式落盘（无内存体积上限），同时保留 `500 MiB` 以内的一键 ZIP 打包按钮；下载完成后可一键「打开文件夹」在系统文件管理器中定位文件。
6. **中英文双语界面、浅色 / 深色 / 跟随系统主题切换与动态工具栏状态**
   - 侧边栏与扩展外壳均支持 **跟随浏览器（Auto）/ 中文（`zh-CN`）/ English（`en`）** 双语即时切换：静态扩展元数据内置 MV3 `_locales/{en,zh_CN,zh_TW}/messages.json`（`default_locale: "en"`），自动适配 Chrome 扩展名称、简介、默认工具栏提示与快捷键描述；侧边栏顶栏提供一键 `中 / EN` 切换按钮，设置抽屉提供三态语言选项并持久化至 `chrome.storage.local`，切换后立即同步刷新网页右键三菜单与工具栏动态悬停提示，同时全量覆盖页头、解析态、结果卡片、字幕面板、批量队列、下载抽屉状态/错误/诚实 ETA 与设置抽屉，未知上游诊断原文保真透传，零新增扩展权限。
   - 侧边栏支持 **浅色（Light）/ 深色（Dark）/ 跟随系统（System）** 三态主题切换（内置 `<meta name="color-scheme" content="light dark">` 防深色冷启白闪），即时持久化保存且与系统深浅色联动。
   - 后台下载或极速下载进行时，扩展工具栏图标实时更新 **百分比进度角标（Badge）** 与 **动态悬停提示（Tooltip）**，无需展开侧边栏即可一眼掌握当前任务进度与完成状态。
7. **管理员只读状态胶囊与 Web 端宽屏解析监控大盘入口（`/monitor`）**
   - **侧边栏只读状态胶囊（严格 `owner` 权限隔离）**：仅当用户在设置中配置了 `owner` 角色 Bearer Token 且后台 `GET /api/stats?schema_version=1.0` 返回 `200 OK` 时，侧边栏才会展示紧凑的管理员状态胶囊，一眼呈现今日解析次数、今日成功率、上海节点在线状态灯以及 **「解析监控大盘 ↗」** 入口按钮；匿名访客（未配置 Token，不向 `/api/stats` 发起请求）或普通 `friend` / `agent` 角色密钥（服务端返回 `401`）下该状态胶囊静默隐藏，绝不弹出任何报错提示。
   - **一键跳转 Web 原生宽屏解析监控大盘（`${apiOrigin}/monitor`）**：扩展不再冗余打包重复的 `monitor.html` 页面；点击状态胶囊中的 **「解析监控大盘 ↗」** 按钮后，扩展会以纯净的 `${apiOrigin}/monitor` 地址（**严格零查询参数、零 `#hash`、零令牌透传**）在新标签页打开（或复用已打开的）站点 Web 原生监控大盘。用户在该页面独立输入 Owner Token（仅存内存或单标签页 `sessionStorage`，不写入持久存储），即可查看纯原生 SVG + CSS 渲染（零第三方图表库、严格零内联 CSP）的 **10 大只读观测区块**（顶部健康诊断横幅 + 以下观测模块）：
     - **核心指标卡**：今日解析总量与成功率（含较昨日变化）、缓存命中率与内存占用、上海节点在线 Worker 数与命中率、后端版本与在线时长；
     - **运行时开关矩阵与并发池水位**：只读展示后端 `runtime` 全部 11 项脱敏开关，以及 `fast` / `slow` / `generic_slow` / `owner` 准入池与 `ytdlp` / `ytdlp_generic` 槽位实时活跃与排队水位条；
     - **专项观测与保护策略卡片**：覆盖 YouTube 助手（`YouTubeHelperCard`）、TikTok 风控（`TikTokRiskCard`）、上海节点遥测（`ShanghaiTelemetryCard`）及 18 平台熔断器与热配置保护策略（`ProtectionPolicySection`）；
     - **原生 SVG 趋势图**：支持「近 7 天 / 近 30 天」切换的日度成功/失败堆叠柱状图 + 成功率折线图，以及「近 24 小时」请求波动堆叠柱状图（按 `Asia/Shanghai` UTC+8 统计，支持悬停明细）；
     - **平台每日解析健康度总览表 & 低频 Patrol 巡检快照（`GET /api/monitor/patrol`）**：支持「今日 / 昨日 / 近 7 天 / 近 30 天 / 启动以来」五档窗口切换与排序，展示各平台解析量、成功率进度条、错误码标签与 P95 延迟，并联动展示宿主机定时 Patrol 巡检最新快照与连续失败计数；
     - **多 Key 调用统计表**：脱敏展示各已配置 API Key 的 `id`、角色、启用状态、请求/成功/错误/缓存命中/限流/越权次数与当前并发占用（绝不显示令牌或摘要）。

---

## 安装与在 Chrome 中加载

环境要求：桌面版 **Google Chrome `116+`** 或 **Microsoft Edge `116+`**（支持 MV3 `sidePanel`、`offscreen` 与 `runtime.getContexts`）。

### 方式一：直接下载预构建压缩包（推荐普通用户）

匿名开箱即用，无需登录或配置 Token（如需接入专属配额，可在安装后通过扩展设置页按需绑定 Bearer Key）：

1. **下载并解压扩展包**：
   - 从线上站点直接下载：[`https://snap.dokitool.com/helper/dokitool-chrome-extension.zip`](https://snap.dokitool.com/helper/dokitool-chrome-extension.zip)（也可在 DokiTool 首页顶部导航或页脚点击 **「Chrome 扩展」** 弹窗一键下载，并可通过 `/helper/extension-version.json` 核对版本号与 SHA-256）；
   - 解压压缩包（macOS 双击 / Windows 右键「全部解压缩」）。压缩包根目录直接包含 `manifest.json`（无多余嵌套外层目录），解压得到的文件夹即可直接加载。
2. **打开扩展页并开启开发者模式**：
   - 在 Chrome 地址栏打开 `chrome://extensions/`；
   - 打开右上角的 **「开发者模式」（Developer mode）** 开关。
3. **直接拖入文件夹完成加载**：
   - 将第 1 步解压出的文件夹**直接拖进 `chrome://extensions/` 页面**（或点击左上角 **「加载已解压的扩展程序」（Load unpacked）** 选中该文件夹）；
   - 建议点击浏览器右上角拼图图标，将 **「DokiTool 素材下载助手」**（英文界面为 **DokiTool Media Downloader**）固定（Pin）到工具栏，随时一键呼出侧边栏。

> **后续更新**：下载新版 `dokitool-chrome-extension.zip` 解压覆盖原文件夹，然后在 `chrome://extensions/` 点击扩展卡片上的刷新按钮即可，已保存的偏好、主题与设置不会丢失。

### 方式二：开发者本地源码构建

环境要求额外需要 **Node.js `20+`**：

```bash
cd frontend
npm ci

# 1. 构建未打包的本地调试目录 -> frontend/dist-extension/
npm run build:extension

# 2. 构建确定性可分发压缩包 -> frontend/dist/helper/dokitool-chrome-extension.zip
npm run build:extension:zip
```

说明：
- `npm run build:extension` 输出独立未打包产物至 `frontend/dist-extension/`（该目录受 `.gitignore` 与 `scripts/check-public-files.py` 双重门禁保护，绝不纳入 Git 提交），并在构建后自动执行 MV3 权限最小化、禁通配符与零远程脚本静态门禁校验；
- `npm run build:extension:zip`（以及完整生产构建 `npm run build`）会使用零外部依赖的确定性 PKZIP 2.0 写入器（固定时间戳 `2026-01-01 00:00:00`、UTF-8 编码标志与 POSIX 词典序）生成根目录直出 `manifest.json` 的 `frontend/dist/helper/dokitool-chrome-extension.zip`，并执行全量字节级校验；
- 出于安全边界，`--dev-loopback` 测试构建模式严格拒绝配合 `--zip-out` 打包为可分发压缩包。
- 本地构建完成后，按上文步骤在 `chrome://extensions/` 加载 `frontend/dist-extension` 目录即可。

---

## 配置专属 Bearer Token 与下载偏好

点击侧边栏右上角的齿轮按钮打开 **设置抽屉**：

- **后端地址**：默认连接线上 `https://snap.dokitool.com`；仅接受 `https://` 公开域名或本机调试回环地址 `http://127.0.0.1:<port>` / `http://localhost:<port>`（填写本机回环地址点击保存或测试时，浏览器按对应回环宿主 `http://127.0.0.1/*` 或 `http://localhost/*` 申请宿主级 `optional_host_permissions` 授权，扩展在应用层严格执行当前单一精确端口源站隔离，且切换回线上或更换回环宿主时自动回收先前授予的回环权限）。
- **专属 Bearer Token**：
  - 由用户本人粘贴保存于扩展隔离的 `chrome.storage.local`（绝不写入网页存储或会话存储）；
  - 点击 **「测试连通性」** 会请求 `GET /api/platforms?schema_version=1.0`：凭据有效显示 `200 已就绪`；凭据错误或已停用明确返回 `401 认证凭据无效`；留空保存则进入匿名模式（完全省略 `Authorization` 请求头）；
  - 当保存的凭据属于 `owner` 角色时，侧边栏会自动解锁只读管理员状态胶囊及 Web 端宽屏 **解析监控大盘（`${apiOrigin}/monitor`）** 新标签页入口（扩展不再内置重复的 `monitor.html`，打开的 URL 严格不含查询参数、`#hash` 或令牌）；使用 `friend` / `agent` 角色凭据或匿名模式时，该入口静默隐藏且不影响常规解析与下载；
  - 若使用限定平台的受限密钥（如仅授权部分平台的 `friend` 密钥）解析未授权平台，侧边栏会原样展示服务端返回的 `当前凭据无权访问该平台`。
- **下载偏好**：可配置默认子目录前缀（如 `DokiTool`，内置跨平台非法字符、路径穿越 `..` 与 Windows 保留设备名清洗）、默认批量保存方式（子文件夹逐个保存 / 打包 ZIP）、默认画质偏好（最高画质 / 1080p 优先 / 仅音频）以及是否启用「每次保存询问位置（另存为）」（「跟随标签页」开关固定位于侧边栏顶部导航栏，随时一键启停）。

---

## 安全与隐私边界

- **零网页注入、零 `<all_urls>` 通配符与解析域/下载白名单物理隔离**：`manifest.json` 不声明任何 `content_scripts`，不包含 `cookies`、`scripting`、`debugger`、`webRequestBlocking` 或未受限的 `declarativeNetRequest` 权限；`host_permissions` 仅列出 `https://snap.dokitool.com/*`、18 个核心平台显式媒体 CDN 域名（其中即梦/Dreamina 仅最小增量加入纯 HTTPS `https://*.vlabvod.com/*` 与 `https://*.ibyteimg.com/*`，绝不将 `jimeng.jianying.com`、`dreamina.capcut.com`、`doubao.com`、`www.doubao.com` 页面主域或 `*.jianying.com`/`*.capcut.com` 放行进媒体下载白名单；豆包复用既有字节媒体域实现零新增权限）以及独立声明的客户端页面解析域（`CLIENT_PARSE_PAGE_HOST_PERMISSIONS`：合并 TikTok 的 `www/vm/vt/m.tiktok.com` 与 YouTube 的 `youtube.com`/`www.youtube.com`/`*.youtube.com`），且页面解析域与媒体下载白名单（`isWhitelistedMediaUrl` / `CDN_REQUEST_DOMAINS`）完全物理隔离，绝不放行 `www.tiktok.com` 或 `*-webapp-prime.tiktok.com` 进入媒体直下白名单。由于浏览器 Fetch API 在 `redirect: "manual"` 下隐藏跨源 `Location`（会破坏合法白名单 CDN 302），且 `declarativeNetRequestWithHostAccess` 遵循最小权限模型不拦截非 `host_permissions` 域名，短链、`/aweme/v1/play/` 与 HLS/直链拉流均使用 `redirect: "follow"` + `credentials: "omit"` + `referrerPolicy: "no-referrer"`，在落点后强制重验 `response.url` 域名白名单及密钥 HTTPS 约束（零凭据拒收未授权重定向响应，不宣称等价于服务端逐跳事前阻断）。
- **浏览隐私防火墙**：标签页自动同步（`autoFollowTab` / `onUpdated` / `onActivated`）严格限定在本地 18 个核心平台域名与路径语法匹配；浏览长尾站点、`chrome://`、`file://` 或内网页面时均静默忽略，**向后端发送 0 请求**。仅在用户主动手动输入、批量队列粘贴或点击右键菜单时才允许将合法公网长尾链接提交至 `GET /api/parse?platform=all`。
- **白名单全链路零 Cookie 直连、非白名单原生移交、零服务端媒体中转与监控页隔离**：扩展发往后端 API（含只读 `/api/stats` 监控查询）与 18 个核心平台白名单媒体 CDN（含 B 站 DASH `.m4s` 音视频流）的全部 `fetch` 请求均强制 `credentials: "omit"` 与 `referrerPolicy: "no-referrer"`，并由精确限定 `initiatorDomains: [chrome.runtime.id]` 的动态 DNR 规则（含微博 Rule `1003`、TikTok 媒体 CDN Rule `1009`、TikTok 解析 XHR Rule `1010/1011`、B 站国内 CDN Rule `1004` 与严格收窄至 B 站海外 Akamai UPOS 节点的 `priority: 3` 规则 `1006–1008`，同时保证非 B 站 `akamaized.net` 及即梦/Dreamina `vlabvod.com`/`ibyteimg.com` 落入 Rule `1005` 零 Referer 注入）剥离 `Cookie` 与扩展 `Origin` 头；对不在白名单内的 Tier-2 长尾渐进式单文件直链，扩展不申请 `<all_urls>` 权限，而是直接移交 Chrome 浏览器原生下载器（`chrome.downloads.download`），扩展本身不代理请求、不读取响应体（浏览器原生 HTTP(S) 下载遵循 Chrome 自身下载会话行为）；扩展不再打包重复的 `monitor.html`，侧边栏「解析监控大盘 ↗」仅以纯净 URL（`${apiOrigin}/monitor`，零查询串、零 `#hash`、零令牌透传）在新标签页打开 Web 原生监控大盘，`Mediabunny` 严格隔离于 `offscreen` 打包产物内而不进入 `background` 或 `sidepanel`；全部媒体数据与 `Mediabunny` 无损合流均在用户本机浏览器内完成，服务端不中转媒体流量，亦不读取浏览器已登录站点凭据或干扰正常网页浏览。
