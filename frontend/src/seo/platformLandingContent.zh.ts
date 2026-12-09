import type {
  CorePlatformId,
  PlatformLandingEntry,
} from "./platformLandingTypes";

export const PLATFORM_LANDING_ZH: Readonly<
  Record<CorePlatformId, PlatformLandingEntry>
> = {
  douyin: {
    id: "douyin",
    locale: "zh-CN",
    displayName: "抖音",
    title: "抖音 4K 无水印原画解析下载（纯网页免安装）| DokiTool",
    metaDescription:
      "DokiTool 抖音 4K 无水印原画解析工具，纯网页开箱即用、无需登录与安装扩展。支持抖音 4K 高清视频、无水印高清图集、实况照片（Live Photo）与原声配乐提取，粘贴分享口令或短链即可浏览器直连高速下载。",
    metaKeywords:
      "抖音无水印下载,抖音4K原画解析,抖音去水印,抖音图集下载,抖音实况照片,v.douyin.com,DokiTool",
    ogDescription:
      "抖音 4K 无水印原画纯网页开箱即用：支持 4K 视频、图集、实况照片与原声提取，零 Cookie 浏览器直连下载。",
    heroBadge: "抖音 · 4K 无水印原画 · 纯网页开箱即用",
    heroH1: "抖音 4K 无水印原画解析下载",
    heroDesc:
      "纯网页零门槛开箱即用，无需登录账号或安装任何插件。直接粘贴抖音分享口令或短链，自动探测 4K 无水印原画、高清图集、实况照片（Live Photo）与背景原声，浏览器直连高速保存。",
    inputPlaceholder: "粘贴抖音分享口令或 v.douyin.com / douyin.com 链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页开箱即用 · 无需安装扩展",
    maxQualityBadge: "最高 4K 无水印原画",
    mediaTypesLabel: "4K 视频 / 无水印图集 / 实况照片 / 原声",
    supportedDomainsNote:
      "支持 douyin.com、iesdouyin.com、v.douyin.com 短链及 App 复制的整段中文分享口令。",
    highlights: [
      {
        title: "4K 无水印原画并行探测",
        detail:
          "针对公开抖音视频自动并行探测无水印 4K 原画候选流，优先展示真实高分辨率高码率原片，无损直出不经二次压制。",
      },
      {
        title: "纯网页零门槛，直接粘贴整段口令",
        detail:
          "无需登录、不读取 Cookie、无需安装插件，手机或桌面浏览器粘贴抖音 App 复制的整段分享文案即可自动提取短链并直连 CDN 下载。",
      },
      {
        title: "图文笔记、实况照片与原声全覆盖",
        detail:
          "除单条视频外，完整支持抖音多图图集一键打包 ZIP、实况照片（静态封面 + 动态视频成对提取）以及作品背景原声单独保存。",
      },
    ],
    honestLimits:
      "仅支持公开可访问的抖音作品，不解析私密账号或仅好友可见内容；所有音视频均由你的浏览器直连上游 CDN 下载，服务端零媒体中转。",
    steps: [
      "在抖音 App 或网页版点击作品「分享」→「复制链接」，保留整段口令文字也可以。",
      "将分享口令或链接粘贴到上方输入框，点击「开始解析」即可在数秒内返回无水印 4K 与其他可选画质。",
      "按需选择 4K 无水印原画、单个原图、实况视频或「打包下载」，由浏览器直接保存到本地。",
    ],
    faqs: [
      {
        q: "抖音 4K 无水印原画下载需要安装浏览器扩展吗？",
        a: "不需要。抖音视频、4K 原画、无水印图集、实况照片与原声在纯网页端即可直接预览和高速下载；如果习惯在浏览器侧边栏批量管理队列或断点续传，也可以按需选装 Chrome MV3 官方扩展。",
      },
      {
        q: "为什么有的抖音视频没有出现 4K 选项？",
        a: "DokiTool 只展示平台真实下发的原始码流，绝不伪造或插值放大画质。只有创作者上传并经抖音转码保留 4K 档位的公开作品才会出现 4K 选项，其余作品会展示对应的最高无水印原画（如 1080p）。",
      },
      {
        q: "复制的抖音分享文案里带有很多中文和话题，需要手动删掉吗？",
        a: "不需要。直接粘贴抖音 App 复制的整段分享文本即可，DokiTool 会自动提取其中的有效 v.douyin.com 或 douyin.com 链接并剔除多余文案。",
      },
      {
        q: "开启代理工具时抖音下载速度变慢怎么解决？",
        a: "若代理处于全局模式，抖音国内 CDN 流量会被绕行至海外节点导致速度骤降。建议切换为「规则分流（国内直连 / 海外走代理）」，即可恢复全速直连下载。",
      },
    ],
    relatedPlatformIds: ["kuaishou", "xiaohongshu", "bilibili", "tiktok", "youtube"],
  },

  youtube: {
    id: "youtube",
    locale: "zh-CN",
    displayName: "YouTube",
    title: "YouTube 4K60 无损合流与双语字幕下载（Chrome MV3 扩展）| DokiTool",
    metaDescription:
      "DokiTool 官方 Chrome MV3 扩展支持免油猴解析 YouTube HD / 4K60 / 8K 视频与纯客户端 VTT/SRT 双语字幕导出。采用两阶段 OPFS + Mediabunny 本地无损合流，零 Cookie、零服务端媒体中转。",
    metaKeywords:
      "YouTube 4K60 下载,YouTube 无损合流,YouTube 双语字幕,YouTube MV3 扩展,youtu.be,DokiTool",
    ogDescription:
      "免油猴 Chrome MV3 官方扩展：YouTube 4K60 / 8K 本地 OPFS + Mediabunny 无损合流，内置纯客户端 VTT/SRT 单语及双语字幕导出。",
    heroBadge: "YouTube · 4K60 无损合流 · 官方 MV3 扩展",
    heroH1: "YouTube 4K60 无损合流与双语字幕下载",
    heroDesc:
      "通过免费、零 Cookie 的 DokiTool 官方 Chrome MV3 侧边栏扩展（免油猴脚本），在本地浏览器完成 YouTube 1080P / 4K60 / 8K 音视频无损封装（MP4 / WebM）与 VTT / SRT 单语及双语字幕导出。",
    inputPlaceholder: "粘贴 youtube.com/watch、Shorts 或 youtu.be 链接…",
    deliveryMode: "extension-required",
    deliveryBadge: "需安装桌面 Chrome MV3 官方扩展（免油猴）",
    maxQualityBadge: "最高 4K60 / 8K 无损合流 + 双语字幕",
    mediaTypesLabel: "4K60/8K 视频（MP4/WebM）/ 独立音频 / VTT·SRT 双语字幕",
    supportedDomainsNote:
      "支持 www.youtube.com、m.youtube.com、music.youtube.com（/watch、/shorts/、/embed/）与 youtu.be 短链。",
    highlights: [
      {
        title: "免油猴两阶段 OPFS 无损合流",
        detail:
          "官方 MV3 扩展在独立 Offscreen OPFS 沙箱中分块并发拉取分离视频轨与音频轨，经 Mediabunny 零重编码封装输出 MP4/WebM；AV1 MP4 自动补齐 av1C 以兼容 macOS/iOS 播放。",
      },
      {
        title: "纯客户端 VTT / SRT 单语与双语字幕导出",
        detail:
          "完整列出作品附带的人工字幕与自动字幕轨道，支持单轨转为 .vtt / .srt 或按时间轴合并导出双语对照字幕，全程浏览器本地生成且单轨限流保护。",
      },
      {
        title: "零 Cookie 零中转，低磁盘配额自动降级",
        detail:
          "扩展使用独立零 Cookie 规则直接拉流，不读取你的 Google 登录态；当浏览器可用 OPFS 配额不足 2.2× 时自动无缝切换 1× 空间拉取模式，不中途报错。",
      },
    ],
    honestLimits:
      "因 YouTube 高画质流地址绑定请求出口 IP，线上标准配置需使用桌面 Chrome/Edge + 官方 MV3 扩展协同完成（纯网页无扩展时不提供服务端中转）。不支持移动端、年龄限制、频道会员专属或私密视频。",
    steps: [
      "在桌面 Chrome 或 Edge 浏览器下载并加载 DokiTool 官方 Chrome MV3 扩展（压缩包内含图文安装说明，免油猴）。",
      "在 YouTube 播放页复制链接粘贴到本页或扩展侧边栏，也可直接按快捷键 Alt+Shift+D 呼出侧边栏解析当前标签页。",
      "选择所需画质（4K60 / 1080P / 仅音频）开始后台无损合流，或在字幕面板一键导出单语/双语 .srt / .vtt 字幕。",
    ],
    faqs: [
      {
        q: "为什么 YouTube 必须安装 Chrome MV3 官方扩展才能下载？",
        a: "YouTube 的高画质音视频流为分离流且通常绑定出口 IP，DokiTool 坚持零服务端媒体中转与零 Cookie 原则。通过官方 MV3 扩展在用户本机直接拉流并本地无损合流，既能稳定获取 4K60/8K 画质，也避免了第三方油猴脚本的权限隐患。",
      },
      {
        q: "本地合流会重新压缩画质吗？苹果电脑 QuickTime 能正常播放吗？",
        a: "不会重编码。扩展内置 Mediabunny 以强制流拷贝模式（零重编码）无损封装 MP4 或 WebM；针对 AV1 MP4 还会自动补齐 av1C configOBUs，确保 macOS QuickTime、访达与 iOS 原生正常播放。",
      },
      {
        q: "支持下载 YouTube 双语字幕吗？",
        a: "支持。只要视频本身带有多语种字幕（人工或自动字幕），扩展侧边栏即可单轨导出 .vtt / .srt，或任选主副两种语言按时间轴合并导出双语字幕文件。",
      },
      {
        q: "能否下载需要登录的会员视频或私密视频？",
        a: "不能。DokiTool 严格遵守零 Cookie 原则，从不读取你的 Google / YouTube 账号登录状态，仅支持公开可访问的视频与 Shorts。",
      },
    ],
    relatedPlatformIds: ["bilibili", "tiktok", "x", "instagram", "douyin"],
  },

  bilibili: {
    id: "bilibili",
    locale: "zh-CN",
    displayName: "B站",
    title: "B站（哔哩哔哩）免登录 1080P DASH 与多 P 批量解析下载 | DokiTool",
    metaDescription:
      "DokiTool B站（哔哩哔哩）解析工具：支持 BV/av 链接与 b23.tv 短链，免登录零 Cookie 提取渐进式视频与 1080P DASH 无损合流（AVC/HEVC/AV1 + 30280 AAC），支持多 P 分集按需解析与合集/播单选集批量下载。",
    metaKeywords:
      "B站视频下载,哔哩哔哩解析,B站1080P无损合流,B站多P批量下载,b23.tv,DokiTool",
    ogDescription:
      "B站免登录零 Cookie 解析：纯网页直下渐进式 MP4，配合官方 Chrome 扩展解锁 1080P DASH 无损合流、独立 M4A 音频与多 P 后台队列。",
    heroBadge: "B站 · 免登录 1080P DASH · 多 P 合集",
    heroH1: "B站免登录 1080P DASH 与多 P 解析下载",
    heroDesc:
      "无需登录 B 站账号或提供 Cookie，支持 BV/av 号、b23.tv 短链、多 P 分集（?p=）与合集/播单选集解析。纯网页可直下渐进式 MP4，安装 Chrome MV3 官方扩展可解锁免登 1080P DASH 无损合流与后台多 P 流式队列。",
    inputPlaceholder: "粘贴 bilibili.com/video/BV… 或 b23.tv 短链…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "纯网页支持基础 MP4 · 扩展解锁 1080P DASH 与多 P 队列",
    maxQualityBadge: "免登录 1080P DASH（AVC/HEVC/AV1）",
    mediaTypesLabel: "1080P DASH 视频 / 独立 M4A 音频 / 多 P 分集 / 合集播单",
    supportedDomainsNote:
      "支持 bilibili.com（含 /video/BV…、多 P ?p=、合集/播单列表）与 b23.tv 移动端短链。",
    highlights: [
      {
        title: "免登录 1080P DASH 本地无损合流",
        detail:
          "配合 Chrome MV3 官方扩展，通过隔离零 Cookie DNR 规则直接并发拉取 1080P 视频流（AVC/HEVC/AV1）与 30280 AAC 音频流，在 OPFS 中零重编码封装为完整 MP4，也可单独保存 .m4a 音频。",
      },
      {
        title: "多 P 分集按需解析与合集选集",
        detail:
          "遇到几十上百集的教程或播单时自动按需懒解析每一集直链，勾选目标分集即可在扩展后台按受控并发边解析边流式落盘到子文件夹，关闭侧边栏不断流。",
      },
      {
        title: "国内直连官方优先 CDN 节点",
        detail:
          "解析端自动过滤低速第三方 PCDN 节点并优先返回官方加速线路，配合扩展 4 路分片拉流显著改善 B 站单连接限速问题。",
      },
    ],
    honestLimits:
      "严格坚持零 Cookie 匿名原则，不读取已登录 B 站账号态，因此不承诺获取需大会员或登录校验的 4K/杜比/HDR 画质；番剧版权受限内容不可解析。",
    steps: [
      "复制 B 站视频页 BV 链接、多 P 分集链接或手机端 b23.tv 分享短链。",
      "粘贴至上方输入框并点击「开始解析」，即可预览分集列表与可用清晰度/编码（H.264 / HEVC / AV1）。",
      "纯网页可直接保存渐进式 MP4；点击扩展一键委托或打开侧边栏即可完成 1080P DASH 无损合流或多 P 批量保存。",
    ],
    faqs: [
      {
        q: "免登录模式下 B 站最高可以下载什么清晰度？",
        a: "在开启 DASH 能力并配合 Chrome 官方扩展时，免登录零 Cookie 最高可获取 1080P（AVC/HEVC/AV1）视频轨与 30280 AAC 音频轨无损合流；需要大会员或账号登录的 4K/杜比画质不在零 Cookie 支持范围内。",
      },
      {
        q: "为什么在纯网页端下载 B 站渐进式视频比用扩展慢？",
        a: "B 站 CDN 会对单连接渐进式流限速且 DASH 分离流受 Referer 保护。Chrome 扩展采用仅限扩展自身发起的零 Cookie Referer 规则与多线程分片拉流，既能合流 1080P DASH，速度也更稳定。",
      },
      {
        q: "多 P 视频或合集支持一次性挑选其中几集下载吗？",
        a: "支持。解析多 P 或合集后可全选、反选或单选需要的分集；在扩展侧边栏使用「存子文件夹」模式会在后台按序解析并逐集无损落盘，不受浏览器内存打包上限限制。",
      },
      {
        q: "可以只提取 B 站视频的背景音频吗？",
        a: "可以。选择「仅音频」或音频附件轨即可直接下载独立的 30280 AAC（.m4a）音轨文件，无需先下完整视频再转换。",
      },
    ],
    relatedPlatformIds: ["douyin", "youtube", "xiaohongshu", "kuaishou", "weibo"],
  },

  xiaohongshu: {
    id: "xiaohongshu",
    locale: "zh-CN",
    displayName: "小红书",
    title: "小红书无水印视频、高清多图与实况照片（Live Photo）解析 | DokiTool",
    metaDescription:
      "DokiTool 小红书（RedNote）无水印解析工具，纯网页免费使用。支持小红书无水印视频、高清原图多图笔记与实况照片（Live Photo 静图+动态视频）成对提取与批量打包，优先国内直连 CDN 镜像。",
    metaKeywords:
      "小红书去水印,小红书实况图下载,小红书无水印图集,xhslink.com,RedNote,DokiTool",
    ogDescription:
      "小红书纯网页无水印解析：高清多图笔记一键打包、实况照片（Live Photo）静图+动态视频成对提取，国内镜像高速直下。",
    heroBadge: "小红书 · 实况图 Live Photo · 纯网页直下",
    heroH1: "小红书无水印视频、图集与实况照片解析",
    heroDesc:
      "纯网页免登录开箱即用，支持小红书视频笔记、多图原图笔记以及实况照片（Live Photo）的静态封面与动态视频成对提取，优先调度国内直连镜像并支持一键 ZIP 打包下载。",
    inputPlaceholder: "粘贴 xhslink.com 短链或带 xsec_token 的小红书笔记链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页开箱即用 · 无需安装扩展",
    maxQualityBadge: "无水印原图 / 高清视频 / 实况照片",
    mediaTypesLabel: "无水印视频 / 高清图集 / 实况照片（Live Photo）",
    supportedDomainsNote:
      "支持 xiaohongshu.com、xhslink.com App 分享短链与 rednote.com 笔记链接。",
    highlights: [
      {
        title: "实况照片（Live Photo）成对无损提取",
        detail:
          "自动识别笔记中的每一张实况照片，清晰分离静态高清图与对应动态视频轨，可按「视频 + 封面 / 仅视频 / 仅封面」三档自由下载或整组打包。",
      },
      {
        title: "优先国内直连无签名 CDN 镜像",
        detail:
          "确定性优先前置国内高速 xhscdn.com 线路，避免误落海外慢速镜像，纯网页即可流畅预览和批量保存多图笔记。",
      },
      {
        title: "无标题笔记正文智能命名",
        detail:
          "针对大量没有正式标题的小红书纯正文笔记，自动提取正文首行摘要作为保存文件名与打包目录名，自动剥离杂乱话题标签。",
      },
    ],
    honestLimits:
      "小红书桌面网页版直链通常必须携带有效 xsec_token 参数才能公开访问；推荐直接从小红书 App 点击分享复制 xhslink.com 短链（天然包含完整令牌）。仅支持公开笔记。",
    steps: [
      "在小红书 App 打开笔记点击右上角「分享」→「复制链接」（获取 xhslink.com 分享文本）。",
      "粘贴到上方输入框点击「开始解析」，即可查看全部原图、视频或实况照片条目。",
      "逐张预览保存或一键流式打包为 ZIP；若图集数量庞大也可配合 Chrome 扩展按子文件夹批量落盘。",
    ],
    faqs: [
      {
        q: "为什么从电脑浏览器地址栏复制的小红书链接有时会解析失败？",
        a: "小红书已对网页端公开详情接口强制校验 xsec_token。直接从小红书 App 复制的 xhslink.com 分享短链天然自带完整有效令牌，成功率最高；桌面浏览器链接请确保保留完整查询参数。",
      },
      {
        q: "小红书实况照片（Live Photo）下载下来是什么格式？",
        a: "每组实况照片会分别提供高清静态图片与对应的无水印动态 MP4 视频，你可以只下载动态视频、只下载静图，或一次性打包成对保存。",
      },
      {
        q: "下载小红书多图笔记需要安装浏览器扩展吗？",
        a: "不需要。纯网页端内置零内存溢出的流式 ZIP 打包，可直接一键保存整篇多图笔记；若需保存到本地子文件夹或批量队列，可选装 Chrome 官方扩展。",
      },
      {
        q: "海外用户使用 RedNote 链接也能解析吗？",
        a: "可以。DokiTool 同时支持 rednote.com、xiaohongshu.com 与 xhslink.com 分享链接，且全程无需登录账号或 Cookie。",
      },
    ],
    relatedPlatformIds: ["douyin", "kuaishou", "pinterest", "instagram", "bilibili"],
  },

  kuaishou: {
    id: "kuaishou",
    locale: "zh-CN",
    displayName: "快手",
    title: "快手无水印高清视频与图集解析下载（纯网页免费）| DokiTool",
    metaDescription:
      "DokiTool 快手无水印解析工具，纯网页免费免登录。自动处理 v.kuaishou.com 短链与移动端分享文案，支持公开快手高清视频与多图图集浏览器直连保存，零 Cookie、零服务端中转。",
    metaKeywords:
      "快手去水印,快手无水印视频下载,快手图集解析,v.kuaishou.com,DokiTool",
    ogDescription:
      "快手公开视频与多图图集纯网页无水印解析，自动展开 v.kuaishou.com 短链，零 Cookie 浏览器直连高速保存。",
    heroBadge: "快手 · 无水印高清视频与图集 · 纯网页直下",
    heroH1: "快手无水印高清视频与图集解析",
    heroDesc:
      "纯网页免安装使用，支持直接粘贴快手 App 分享口令、v.kuaishou.com 短链与网页版链接，自动展开跳转并提取无水印高清视频或完整图集。",
    inputPlaceholder: "粘贴快手分享口令或 v.kuaishou.com / kuaishou.com 链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页开箱即用 · 无需安装扩展",
    maxQualityBadge: "无水印高清原画 / 多图图集",
    mediaTypesLabel: "无水印视频 / 多图图集",
    supportedDomainsNote:
      "支持 kuaishou.com、v.kuaishou.com 短链与常见移动端分享链接自动重写解析。",
    highlights: [
      {
        title: "移动端短链与分享口令自动识别",
        detail:
          "直接粘贴快手 App 复制的完整分享文案即可自动抽取有效链接，自动兼容短链跳转与移动端分享页规范化。",
      },
      {
        title: "视频与多图图集纯网页直连落盘",
        detail:
          "公开视频支持浏览器直接预览和单键下载，多图作品支持单张原图另存或纯前端流式 ZIP 一键打包。",
      },
      {
        title: "零登录零 Cookie 隐私隔离",
        detail:
          "不收集账号信息、不转发 Cookie，媒体流全部由用户浏览器直接对接上游 CDN 拉取。",
      },
    ],
    honestLimits:
      "仅支持公开可访问的快手作品，不支持私密作品、直播回放或需登录验证的受限内容。",
    steps: [
      "在快手 App 或网页端打开作品，点击分享按钮复制链接或完整分享口令。",
      "粘贴到上方输入框，点击「开始解析」自动展开短链并获取无水印媒体直链。",
      "直接预览并点击下载无水印视频，或在多图模式下点击一键打包保存。",
    ],
    faqs: [
      {
        q: "快手解析支持纯网页直接下载吗？",
        a: "支持。快手无水印视频与高清多图图集在纯网页端即可直接下载，无需安装任何插件或登录账号。",
      },
      {
        q: "为什么粘贴快手极速版或移动端链接后跳转地址变了？",
        a: "快手 App 分享的短链（v.kuaishou.com 等）会经过平台重定向指向规范化作品页，DokiTool 会自动安全跟随公开跳转并识别目标作品。",
      },
      {
        q: "快手多图作品可以一次性全部下载吗？",
        a: "可以。图集作品会展示全部无水印原图，点击「打包下载全部图片」即可在浏览器本地流式生成 ZIP 保存。",
      },
      {
        q: "提示作品受限或无法解析时怎么办？",
        a: "请先确认该作品为公开可见且未删除；若使用全局代理访问国内站点，建议切换规则分流以减少平台风控拦截与下载降速。",
      },
    ],
    relatedPlatformIds: ["douyin", "xiaohongshu", "bilibili", "toutiao", "pipixia"],
  },

  toutiao: {
    id: "toutiao",
    locale: "zh-CN",
    displayName: "今日头条",
    title: "今日头条视频解析与无水印 MP4 下载 | DokiTool",
    metaDescription:
      "DokiTool 今日头条视频解析工具，零用户 Cookie 匿名解析公开头条视频多清晰度直链。自动识别无后缀流地址并规范为 .mp4 文件名，纯网页支持另存，Chrome 扩展支持一键直下命名。",
    metaKeywords:
      "今日头条视频下载,头条视频解析,toutiao.com,DokiTool",
    ogDescription:
      "零用户 Cookie 解析今日头条公开视频，自动规范 .mp4 后缀，纯网页可另存，配合 Chrome 扩展一键自动命名直下。",
    heroBadge: "今日头条 · 公开视频解析 · 零 Cookie",
    heroH1: "今日头条公开视频解析下载",
    heroDesc:
      "采用单次即弃匿名会话零 Cookie 解析今日头条公开视频，自动补齐无后缀 CDN 直链的 .mp4 扩展名；网页端可直接打开保存，配合 Chrome MV3 官方扩展支持一键自动命名直下。",
    inputPlaceholder: "粘贴 toutiao.com/video/… 或今日头条视频分享链接…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "网页支持直开保存 · 扩展一键自动命名直下",
    maxQualityBadge: "多清晰度原始 MP4 直链",
    mediaTypesLabel: "公开视频（MP4）",
    supportedDomainsNote:
      "支持 toutiao.com、m.toutiao.com 视频页与 toutiaoimg.com 关联公开分享链接。",
    highlights: [
      {
        title: "零用户 Cookie 单次匿名解析",
        detail:
          "无需登录头条账号或上传 Cookie，服务端通过单次即弃匿名会话提取公开视频清晰度列表与原始播放地址。",
      },
      {
        title: "无路径后缀 CDN 自动推断 .mp4",
        detail:
          "针对头条媒体域名常缺失文件后缀的问题，自动规范输出 .mp4 文件名，避免保存成无法直接播放的无后缀文件。",
      },
      {
        title: "配合扩展突破无 CORS 限制一键落盘",
        detail:
          "因头条视频 CDN 默认不下发跨站 CORS 头，纯网页端可直接打开另存；安装 Chrome MV3 官方扩展后可直接在页面一键后台直下并按作品标题命名。",
      },
    ],
    honestLimits:
      "仅支持今日头条公开视频内容，不支持纯图文新闻文章或需登录权限的付费专栏。",
    steps: [
      "在今日头条 App 或网页端打开视频页，复制分享链接。",
      "粘贴到上方输入框点击「开始解析」，查看返回的可用清晰度档位。",
      "网页端点击直链另存，或安装 Chrome MV3 扩展一键自动命名保存为 .mp4 文件。",
    ],
    faqs: [
      {
        q: "为什么在纯网页端点击下载今日头条视频时会新标签打开而不是直接弹出下载？",
        a: "今日头条视频 CDN（toutiaovod.com）默认未开放跨站 CORS 响应头，纯网页端受浏览器同源安全策略限制只能移交浏览器另存。安装官方 Chrome MV3 扩展后即可一键后台直下并自动命名为 .mp4。",
      },
      {
        q: "支持解析今日头条的图文资讯文章吗？",
        a: "不支持。本工具仅面向今日头条公开视频作品，不支持纯图文新闻正文抓取。",
      },
      {
        q: "需要登录今日头条账号才能解析吗？",
        a: "不需要。全程采用零用户 Cookie 的匿名方式解析公开视频，不接触用户账号状态。",
      },
      {
        q: "下载的文件没有 .mp4 后缀怎么办？",
        a: "使用 Chrome MV3 官方扩展下载会自动补齐安全规范的 .mp4 文件名；若纯网页新标签手动另存，保存时加上 .mp4 后缀即可正常播放。",
      },
    ],
    relatedPlatformIds: ["douyin", "kuaishou", "bilibili", "weibo", "pipixia"],
  },

  weibo: {
    id: "weibo",
    locale: "zh-CN",
    displayName: "微博",
    title: "微博视频防盗链零 Cookie 解析与扩展直连下载 | DokiTool",
    metaDescription:
      "DokiTool 微博视频解析工具，免登录零用户 Cookie 解析 weibo.com / weibo.cn / tv/show 公开视频多清晰度直链。配合 Chrome MV3 官方扩展零 Cookie DNR 规则直接下载防盗链视频，零服务端中转。",
    metaKeywords:
      "微博视频下载,微博视频解析,weibo.com,tv/show,防盗链下载,DokiTool",
    ogDescription:
      "免登录解析微博公开视频多清晰度直链，通过 Chrome MV3 官方扩展零 Cookie 防盗链规则直连高速下载，零服务端媒体中转。",
    heroBadge: "微博 · 零 Cookie 扩展防盗链直连",
    heroH1: "微博视频零 Cookie 解析与扩展直下",
    heroDesc:
      "无需登录微博账号，支持 weibo.com、weibo.cn 与 /tv/show 公开视频多清晰度解析。因微博 CDN 强制校验 Referer 防盗链，安装 Chrome MV3 官方扩展即可零 Cookie 直连上游高速保存，全程零服务端中转。",
    inputPlaceholder: "粘贴 weibo.com、weibo.cn 或 /tv/show/… 视频链接…",
    deliveryMode: "extension-required",
    deliveryBadge: "需安装 Chrome MV3 官方扩展突破防盗链直下",
    maxQualityBadge: "多清晰度公开原始 MP4",
    mediaTypesLabel: "公开视频（多清晰度 MP4）",
    supportedDomainsNote:
      "支持 weibo.com、m.weibo.cn、weibo.cn（含 /tv/show 视频专页）公开视频分享链接。",
    highlights: [
      {
        title: "免登录匿名访客解析多清晰度",
        detail:
          "服务端使用内存态短时匿名访客会话解析公开微博视频结构与全部清晰度选项，完全不需要用户登录或提交微博 Cookie。",
      },
      {
        title: "隔离 DNR Rule 1003 零 Cookie 直连防盗链 CDN",
        detail:
          "微博视频域名（weibocdn.com）强制验证 Referer 防盗链导致纯网页直下返回 403。官方 MV3 扩展仅对自身发起的下载请求精准注入标准 Referer 并剥离 Cookie/Origin，实现高速零中转落盘。",
      },
      {
        title: "纯网页诚实防坏图引导",
        detail:
          "未安装扩展访问时，页面不会向播放器喂入必然 403 的防盗链链接，而是清晰呈现已解析的画质清单并提供一键安装官方扩展入口。",
      },
    ],
    honestLimits:
      "仅支持公开微博视频，不支持纯图文/九宫格相册或仅好友/粉丝可见的私密微博；因坚持零服务端媒体中转，视频文件下载需配合桌面 Chrome MV3 官方扩展完成。",
    steps: [
      "在微博 App 或网页版复制公开视频帖子链接（支持 /tv/show 与移动端 weibo.cn 链接）。",
      "粘贴到上方输入框点击「开始解析」，查看作品提供的各清晰度档位与体积信息。",
      "连接 Chrome MV3 官方扩展后直接点击下载按钮，扩展将以零 Cookie 方式直连微博 CDN 高速落盘。",
    ],
    faqs: [
      {
        q: "为什么微博视频在纯网页端无法直接下载，必须配合 Chrome 扩展？",
        a: "微博媒体服务器（weibocdn.com）严格校验请求 Referer 且拒绝匿名跨站拉取，普通网页直接请求会触发 403。DokiTool 坚持零服务端代理中转，因此通过官方 MV3 扩展在用户浏览器本地用零 Cookie DNR 规则直接下载。",
      },
      {
        q: "扩展下载微博视频会读取我浏览器里已登录的微博账号吗？",
        a: "绝不会。扩展的 DNR Rule 1003 在发送下载请求时会显式剥离 Cookie 与 Origin 请求头，仅作用于扩展自身发起的请求，不读取也不干扰你正常浏览微博标签页。",
      },
      {
        q: "支持微博 /tv/show 长视频专页和手机端 m.weibo.cn 链接吗？",
        a: "均支持。无论是网页版 weibo.com 详情页、/tv/show 视频页还是移动端 weibo.cn 分享链接都可以直接粘贴解析。",
      },
      {
        q: "微博九宫格图片能用这个页面解析吗？",
        a: "目前微博模块专注于公开视频解析，暂不支持纯图片帖解析。",
      },
    ],
    relatedPlatformIds: ["douyin", "bilibili", "xiaohongshu", "kuaishou", "x"],
  },

  pipixia: {
    id: "pipixia",
    locale: "zh-CN",
    displayName: "皮皮虾",
    title: "皮皮虾无水印视频与高清图片解析下载（纯网页免费）| DokiTool",
    metaDescription:
      "DokiTool 皮皮虾无水印解析工具，纯网页免费免登录。支持 h5.pipix.com 公开分享帖无水印视频与高清原图预览、直连下载及多图打包，零 Cookie 零中转。",
    metaKeywords: "皮皮虾去水印,皮皮虾视频下载,pipix.com,DokiTool",
    ogDescription:
      "皮皮虾公开帖子无水印视频与高清图片纯网页直下，支持多图 ZIP 打包，零 Cookie 免费使用。",
    heroBadge: "皮皮虾 · 无水印视频与图片 · 纯网页直下",
    heroH1: "皮皮虾无水印视频与高清图片解析",
    heroDesc:
      "粘贴皮皮虾公开分享链接（h5.pipix.com / pipix.com），纯网页直接解析提取无水印原画视频与高清图片，零登录、零 Cookie 浏览器直连保存。",
    inputPlaceholder: "粘贴 h5.pipix.com 或 pipix.com 公开分享链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页开箱即用 · 无需安装扩展",
    maxQualityBadge: "无水印原画视频 / 高清图片",
    mediaTypesLabel: "无水印视频 / 高清图片",
    supportedDomainsNote: "支持 pipix.com 与 h5.pipix.com 公开分享帖子链接。",
    highlights: [
      {
        title: "纯网页直出无水印视频",
        detail:
          "自动剥离皮皮虾水印版本并提取原始高清视频直链，桌面与手机浏览器均可直接预览和保存。",
      },
      {
        title: "图帖多图流式 ZIP 打包",
        detail:
          "针对皮皮虾多图神评与图文帖，支持单张原图下载或纯前端流式 ZIP 一键整组保存。",
      },
      {
        title: "免登录零中转隐私安全",
        detail:
          "无需登录账号，不经过任何第三方媒体代理，浏览器直连上游节点高速下载。",
      },
    ],
    honestLimits: "仅支持公开分享的皮皮虾帖子，已删除或受限内容无法解析。",
    steps: [
      "在皮皮虾 App 点击帖子分享按钮复制链接。",
      "将链接粘贴至上方输入框，点击「开始解析」。",
      "选择无水印视频或图片条目直接保存到本地。",
    ],
    faqs: [
      {
        q: "皮皮虾下载的视频带有平台水印吗？",
        a: "DokiTool 会优先提取无水印原始视频直链；如个别老旧帖子源站本身压制了硬水印，则按源站原始文件返回。",
      },
      {
        q: "支持皮皮虾的多图帖子吗？",
        a: "支持。多图帖子会完整列出每张原图，既可单张下载也可一键流式打包为 ZIP。",
      },
      {
        q: "需要安装扩展才能下载皮皮虾内容吗？",
        a: "不需要，皮皮虾的视频和图片均支持纯网页直接下载。",
      },
      {
        q: "解析时粘贴带文案的分享内容可以吗？",
        a: "可以，输入框会自动从分享文本中提取合法的 pipix.com 公开链接。",
      },
    ],
    relatedPlatformIds: ["pipigx", "zuiyou", "douyin", "kuaishou", "xiaohongshu"],
  },

  pipigx: {
    id: "pipigx",
    locale: "zh-CN",
    displayName: "皮皮搞笑",
    title: "皮皮搞笑公开短视频解析与高清下载 | DokiTool",
    metaDescription:
      "DokiTool 皮皮搞笑视频解析工具，支持 pipigx.com 与 ippzone.com 公开分享视频解析。内置多线路候选改写，纯网页可另存，配合 Chrome 扩展支持一键自动命名直下。",
    metaKeywords: "皮皮搞笑视频下载,皮皮搞笑解析,pipigx.com,ippzone.com,DokiTool",
    ogDescription:
      "支持 pipigx.com / ippzone.com 公开搞笑短视频解析，纯网页支持直下另存，Chrome 扩展一键多线路落盘。",
    heroBadge: "皮皮搞笑 · 短视频解析 · 多线路",
    heroH1: "皮皮搞笑公开短视频解析下载",
    heroDesc:
      "支持 pipigx.com 与 ippzone.com 公开短视频链接解析，自动附带多线路候选地址；纯网页支持直接保存，配合 Chrome MV3 官方扩展可一键后台多线路直下。",
    inputPlaceholder: "粘贴 pipigx.com 或 ippzone.com 视频分享链接…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "纯网页支持直下/另存 · 扩展一键多线路直下",
    maxQualityBadge: "原始公开 MP4 视频",
    mediaTypesLabel: "公开短视频（MP4）",
    supportedDomainsNote:
      "支持 pipigx.com 与 ippzone.com 公开视频分享链接（含移动端短链）。",
    highlights: [
      {
        title: "兼容 pipigx.com 与 ippzone.com 双域名",
        detail:
          "无缝识别皮皮搞笑主域与移动端分享域 ippzone.com，直接粘贴分享文本即可解析视频信息与播放地址。",
      },
      {
        title: "多候选线路自动切换回退",
        detail:
          "针对部分节点偶发波动自动生成稳定候选线路（含 tbvideo 线路改写），确保下载成功率。",
      },
      {
        title: "零 Cookie 浏览器直连落盘",
        detail:
          "无需登录账号，不经服务端中转媒体字节，纯网页与 Chrome 扩展均可安全直连下载。",
      },
    ],
    honestLimits:
      "仅支持公开短视频帖子，不支持纯图文帖；该平台视频暂不提供内存 ZIP 打包，建议单文件直下或使用扩展子文件夹保存。",
    steps: [
      "在皮皮搞笑 App 中点击视频分享按钮复制链接。",
      "粘贴至上方输入框并点击「开始解析」。",
      "点击下载按钮直接保存视频，若遇到跨站另存限制可配合 Chrome 扩展一键落盘。",
    ],
    faqs: [
      {
        q: "皮皮搞笑链接域名是 ippzone.com 也能解析吗？",
        a: "可以。ippzone.com 是皮皮搞笑官方分享域之一，DokiTool 原生将其纳入核心支持范围。",
      },
      {
        q: "为什么皮皮搞笑视频不支持批量打包 ZIP？",
        a: "该平台视频节点对浏览器端跨站拉流限制较多，为避免打包中断，页面统一引导采用单文件直下或由 Chrome 扩展直落本地文件夹。",
      },
      {
        q: "支持皮皮搞笑的纯图片帖子吗？",
        a: "目前仅支持公开视频帖，不含纯图文帖解析。",
      },
      {
        q: "解析失败提示非公开内容怎么办？",
        a: "请确认原帖在浏览器无痕模式下可正常打开，已删除或下架的帖子无法提取媒体地址。",
      },
    ],
    relatedPlatformIds: ["pipixia", "zuiyou", "douyin", "kuaishou", "toutiao"],
  },

  zuiyou: {
    id: "zuiyou",
    locale: "zh-CN",
    displayName: "最右",
    title: "最右公开视频与高清图片解析下载 | DokiTool",
    metaDescription:
      "DokiTool 最右解析工具，支持 izuiyou.com 与 share.xiaochuankeji.cn 公开帖子视频与高清图片提取，自动升级安全 HTTPS 链接，纯网页图片直下、视频支持另存或扩展一键落盘。",
    metaKeywords: "最右视频下载,最右去水印,izuiyou.com,share.xiaochuankeji.cn,DokiTool",
    ogDescription:
      "支持 izuiyou.com 与 share.xiaochuankeji.cn 公开帖子视频和高清图片提取，自动 HTTPS 升级，零 Cookie 免费使用。",
    heroBadge: "最右 · 视频与高清图片 · 自动 HTTPS",
    heroH1: "最右公开视频与高清图片解析",
    heroDesc:
      "支持 izuiyou.com 与官方分享域 share.xiaochuankeji.cn 的公开帖子解析，自动将媒体地址升级为安全 HTTPS；图片纯网页即可直下与打包，视频支持网页另存或 Chrome 扩展一键直下。",
    inputPlaceholder: "粘贴 izuiyou.com 或 share.xiaochuankeji.cn 分享链接…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "图片纯网页直下 · 视频支持另存或扩展一键保存",
    maxQualityBadge: "高清原图 / 原始公开视频",
    mediaTypesLabel: "公开视频 / 高清图片",
    supportedDomainsNote:
      "支持 izuiyou.com 与精确匹配的官方分享主机 share.xiaochuankeji.cn。",
    highlights: [
      {
        title: "自动升级安全 HTTPS 媒体流",
        detail:
          "针对最右接口返回的明文 HTTP 媒体地址自动安全升级为 HTTPS，杜绝现代浏览器混合内容拦截，直接预览不报警告。",
      },
      {
        title: "精确域名白名单安全隔离",
        detail:
          "仅精确放行 izuiyou.com 与 share.xiaochuankeji.cn 分享域，兼顾 App 分享链路兼容与严格反 SSRF 边界。",
      },
      {
        title: "图文与视频分流最优落盘",
        detail:
          "高清图片在纯网页端即可一键预览与 ZIP 打包；视频支持网页端直接保存，配合 Chrome 官方扩展更可一键命名直下。",
      },
    ],
    honestLimits:
      "仅支持最右公开分享帖子，不放宽其他非官方 xiaochuankeji.cn 子域，不解析私密或已删除内容。",
    steps: [
      "在最右 App 点击帖子分享并复制链接（支持 izuiyou.com 或 share.xiaochuankeji.cn）。",
      "粘贴到上方输入框点击「开始解析」，等待返回视频或高清图集列表。",
      "直接下载图片/打包 ZIP，或点击视频下载按钮（推荐配合 Chrome 扩展一键保存）。",
    ],
    faqs: [
      {
        q: "最右 App 复制出来的 share.xiaochuankeji.cn 链接支持吗？",
        a: "完全支持。DokiTool 已将精确主机 share.xiaochuankeji.cn 纳入核心支持域名，直接粘贴即可解析。",
      },
      {
        q: "最右视频和图片在下载方式上有什么区别？",
        a: "最右的高清图片支持纯网页直接预览、单张下载和 ZIP 打包；视频受部分线路跨站头限制，网页端支持打开另存，安装 Chrome MV3 扩展后可一键自动命名直下。",
      },
      {
        q: "需要登录最右账号吗？",
        a: "不需要，全程零 Cookie 匿名解析公开帖子。",
      },
      {
        q: "为什么有时候解析出来的图片会显示多张？",
        a: "当最右原帖本身包含多张配图时，DokiTool 会按顺序完整列出每张原图供你单选或整组打包。",
      },
    ],
    relatedPlatformIds: ["pipixia", "pipigx", "douyin", "kuaishou", "xiaohongshu"],
  },

  pinterest: {
    id: "pinterest",
    locale: "zh-CN",
    displayName: "Pinterest",
    title: "Pinterest 原图、Story Pin 与自适应 HLS 视频无损下载 | DokiTool",
    metaDescription:
      "DokiTool Pinterest 解析工具：支持 pinterest.com、pin.it 短链及 9 大区域站，提取 originals 无损原图、多页 Story/Idea Pin 图集与 v1.pinimg.com 自适应 HLS 视频（通过 Chrome MV3 扩展无损封装 MP4）。",
    metaKeywords:
      "Pinterest 原图下载,Pinterest 视频下载,Pinterest HLS 转 MP4,pin.it,DokiTool",
    ogDescription:
      "提取 Pinterest originals 最高清原图、Story/Idea Pin 多页图集与自适应 HLS 视频无损 MP4 封装，支持 pin.it 与 9 大区域域名。",
    heroBadge: "Pinterest · 原图 / Story Pin / HLS 无损 MP4",
    heroH1: "Pinterest 原图、图集与视频解析下载",
    heroDesc:
      "支持 pinterest.com、pin.it 短链以及英/加/日/德/法/西/意/澳/墨 9 个区域站点的公开 Pin：提取最高清 originals 原图、多页 Story/Idea Pin 与 MP4 视频，配合 Chrome MV3 官方扩展解锁自适应 HLS 无损封装 MP4。",
    inputPlaceholder: "粘贴 pinterest.com/pin/… 或 pin.it 短链…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "网页支持静图/MP4 保存 · 扩展解锁 HLS 无损 MP4 与批量原图",
    maxQualityBadge: "originals 原始分辨率 / HLS 无损 MP4",
    mediaTypesLabel: "原始高清图 / 渐进 MP4 / 自适应 HLS 视频 / Story Pin",
    supportedDomainsNote:
      "支持 pinterest.com、pin.it 短链及 .co.uk/.ca/.jp/.de/.fr/.es/.it/.com.au/.com.mx 9 个区域域名。",
    highlights: [
      {
        title: "锁定 originals 原始大图，拒绝缩略图",
        detail:
          "精准定位 Pinterest 最高分辨率 originals 原图地址，同时支持多页 Story / Idea Pin 一次性展开全部页面素材。",
      },
      {
        title: "自适应 HLS（MPEG-TS / .cmfv）无损封装 MP4",
        detail:
          "部分 Pinterest 视频仅下发 v1.pinimg.com 自适应 HLS 分片流。安装 Chrome MV3 官方扩展后，内置 Mediabunny 引擎可零重编码直接封装为本地完整 .mp4 文件。",
      },
      {
        title: "全球 9 大区域站与 pin.it 短链无缝兼容",
        detail:
          "无论分享链接来自日本站 pinterest.jp、英国站 pinterest.co.uk 还是移动端 pin.it 短链，均自动识别并零 Cookie 解析。",
      },
    ],
    honestLimits:
      "仅支持公开 Pin，不支持私密画板；由于 pinimg.com 默认无跨站 CORS 头，批量下载原图及纯 HLS 视频无损封装需配合桌面 Chrome MV3 官方扩展完成。",
    steps: [
      "打开任意公开 Pinterest 作品页或使用 App 复制 pin.it 分享短链。",
      "粘贴至上方输入框并点击「开始解析」，等待识别原图、多页图集或视频流。",
      "静图与渐进 MP4 可在网页端直接打开保存；遇到 HLS 视频或需批量保存原图时，点击扩展委托即可无损落盘。",
    ],
    faqs: [
      {
        q: "为什么有的 Pinterest 视频提示需要安装 Chrome 扩展才能封装下载？",
        a: "Pinterest 的部分视频与 Idea Pin 仅提供自适应 HLS（.m3u8 + MPEG-TS / .cmfv 分片）而非单个 MP4 文件。官方 Chrome MV3 扩展可在本地浏览器拉取分片并通过 Mediabunny 无损封装为可直接播放的 .mp4。",
      },
      {
        q: "下载的 Pinterest 图片是原图还是压缩过的缩略图？",
        a: "DokiTool 优先提取平台原始 originals 路径的高清原图，而非信息流里的低分辨率缩略图。",
      },
      {
        q: "支持 pinterest.jp、pinterest.de 或 pin.it 短链吗？",
        a: "全部支持。除主域 pinterest.com 与 pin.it 外，已完整覆盖英、加、日、德、法、西、意、澳、墨 9 个常见区域域名。",
      },
      {
        q: "私密画板（Secret Board）里的图片可以解析吗？",
        a: "不可以。DokiTool 严格保持零 Cookie 与免登录模式，仅解析公开可访问的 Pin。",
      },
    ],
    relatedPlatformIds: ["instagram", "xiaohongshu", "x", "tumblr", "tiktok"],
  },

  tiktok: {
    id: "tiktok",
    locale: "zh-CN",
    displayName: "TikTok",
    title: "TikTok 无水印视频与图文轮播解析下载（零 Cookie 协同）| DokiTool",
    metaDescription:
      "DokiTool TikTok 无水印解析工具，支持 tiktok.com 及 vm/vt.tiktok.com 短链。支持多档无水印视频（H.264/HEVC）、Photo Mode 图文轮播与背景配乐；配合 Chrome MV3 官方扩展解锁零 Cookie 协同解析与 DNR 规则高速直下。",
    metaKeywords:
      "TikTok 去水印,TikTok 无水印下载,TikTok 图文下载,vm.tiktok.com,DokiTool",
    ogDescription:
      "支持 TikTok 无水印视频、Photo Mode 图文与配乐提取；服务端原生解析 + Chrome MV3 扩展零 Cookie 协同解析双路径直下。",
    heroBadge: "TikTok · 无水印视频 & 图文 · 零 Cookie 扩展直连",
    heroH1: "TikTok 无水印视频与图文轮播解析",
    heroDesc:
      "支持 tiktok.com、m.tiktok.com 及 vm/vt.tiktok.com 短链的公开视频（H.264/HEVC）、Photo Mode 多图轮播与背景配乐提取。图文纯网页即可直下，安装 Chrome MV3 官方扩展解锁防盗链视频高速直下与零 Cookie 协同解析。",
    inputPlaceholder: "粘贴 tiktok.com/@…/video/… 或 vm/vt.tiktok.com 短链…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "图文纯网页直下 · 强烈推荐 Chrome 扩展直下视频与协同解析",
    maxQualityBadge: "无水印多档视频（H.264/HEVC）& Photo Mode",
    mediaTypesLabel: "无水印视频 / Photo Mode 图文 / 背景配乐",
    supportedDomainsNote:
      "支持 tiktok.com（含 /video/、/photo/、/t/ 短链）、m.tiktok.com、vm.tiktok.com 与 vt.tiktok.com。",
    highlights: [
      {
        title: "服务端 + 扩展零 Cookie 双路径协同解析",
        detail:
          "优先由后端原生解析公开链接；当海外上游遇临时风控时，已连接的 Chrome MV3 官方扩展可自动接管零 Cookie 协同解析（tiktok_parse），显著提高解析稳定性。",
      },
      {
        title: "DNR Rule 1009 防盗链零中转高速落盘",
        detail:
          "TikTok 媒体 CDN（tiktokcdn/tiktokv）存在严格来源校验，官方扩展仅对自身下载请求注入安全 Referer 并剥离 Cookie/Origin，全程零服务端媒体代理。",
      },
      {
        title: "Photo Mode 多图轮播与背景音乐完整提取",
        detail:
          "除无水印多码率视频外，完整解析 TikTok Photo Mode 高清图集与配乐音轨，纯网页端即可直接预览并打包下载全部图片。",
      },
    ],
    honestLimits:
      "仅支持公开作品，不绕过私密账号或登录墙；扩展协同解析与视频直下需要用户本机网络可正常访问 TikTok，且不借用任何个人账号 Cookie。",
    steps: [
      "在 TikTok App 或网页端复制作品分享链接（支持完整链接及 vm/vt 短链）。",
      "粘贴到上方输入框点击「开始解析」，获取无水印视频画质列表或 Photo Mode 图集。",
      "图文笔记可在纯网页一键保存或打包 ZIP；视频下载请连接免费 Chrome MV3 官方扩展一键直连保存。",
    ],
    faqs: [
      {
        q: "为什么 TikTok 视频下载推荐使用 Chrome 官方扩展？",
        a: "TikTok 视频 CDN 对浏览器直接跨站请求实施 Referer 保护且部分出口会触发 WAF。DokiTool 不在服务端中转视频流量，通过官方 MV3 扩展的零 Cookie DNR 规则（Rule 1009/1010/1011）即可在本地稳定解析并满速直下。",
      },
      {
        q: "支持 TikTok 的 Photo Mode（图文滑动帖子）吗？",
        a: "支持。Photo Mode 帖子会提取出全部高清无水印图片以及配套背景音乐，纯网页端即可直接预览保存或打包为 ZIP。",
      },
      {
        q: "扩展协同解析会使用我浏览器里登录的 TikTok 账号吗？",
        a: "绝不会。扩展的协同解析与媒体下载规则均强制 credentials: omit 并剥离 Cookie 与 Origin 头，完全零 Cookie 运行。",
      },
      {
        q: "支持 vm.tiktok.com 和 vt.tiktok.com 移动端短链吗？",
        a: "均支持，直接粘贴手机 App 复制的短链或完整分享文本即可自动识别。",
      },
    ],
    relatedPlatformIds: ["douyin", "youtube", "instagram", "x", "pinterest"],
  },

  jimeng: {
    id: "jimeng",
    locale: "zh-CN",
    displayName: "即梦",
    title: "即梦（Jimeng / Dreamina）原画视频与无损 PNG 原图解析下载 | DokiTool",
    metaDescription:
      "DokiTool 即梦公开作品解析工具，支持 jimeng.jianying.com /s/ 短链、作品详情页及海外 Dreamina 分享页。纯网页零 Cookie 免扩展直下公开原画视频与无损 PNG 单图/多图合集，完整保留原始字节与画质。",
    metaKeywords:
      "即梦视频下载,即梦无水印原图,Dreamina下载,jimeng.jianying.com,dreamina.capcut.com,DokiTool",
    ogDescription:
      "零 Cookie 纯网页直下即梦（Jimeng / Dreamina）公开原画视频与无损 PNG 原图合集，支持 /s/ 短链自动展开，无需安装扩展。",
    heroBadge: "即梦（Jimeng / Dreamina）· 原画视频 & 无损 PNG · 纯网页直下",
    heroH1: "即梦公开原画视频与无损原图解析下载",
    heroDesc:
      "支持即梦（jimeng.jianying.com）公开模板视频、AI 展示视频、短视频、单图与多图合集，以及海外版 Dreamina（dreamina.capcut.com）公开分享页。优先锁定源站最高画质原画视频与无损 PNG 原图，纯网页开箱直连保存。",
    inputPlaceholder: "粘贴 jimeng.jianying.com/s/… 或 dreamina.capcut.com 公开分享链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页免扩展直下 · 无需登录",
    maxQualityBadge: "原画视频 & 无损 PNG 原图",
    mediaTypesLabel: "原画 MP4 视频 / 无损 PNG 单图 / 多图合集",
    supportedDomainsNote:
      "精确支持 jimeng.jianying.com（/s/ 短链、/ai-tool/work-detail/、/activities/ 分享页）与海外 dreamina.capcut.com 公开分享页。",
    highlights: [
      {
        title: "覆盖 5 类公开作品形态与 /s/ 短链自动展开",
        detail:
          "支持模板视频、展示视频、AI 短视频、无损单图及多图合集，粘贴即梦 App 或网页分享的 /s/ 短链即可自动展开并识别全部公开媒体。",
      },
      {
        title: "原画优先，原字节保留原始画质与元数据",
        detail:
          "图片优先提取最高分辨率无损 PNG 原图，视频优先提取源站原画流并提供双线备份；全程零重编码、原字节交付并保留平台原生元数据。",
      },
      {
        title: "兼容海外 Dreamina 分享页，纯网页免扩展保存",
        detail:
          "同源支持 dreamina.capcut.com 公开模板分享页，且全链路支持浏览器 no-referrer + CORS 直连下载与多图 ZIP 打包，无需安装扩展或登录账号。",
      },
    ],
    honestLimits:
      "仅支持公开可访问的即梦与 Dreamina 分享作品，不支持私密草稿或已下架链接；原字节保留平台自带的原生内容标识与元数据，不提供水印或 AI 标识擦除功能。",
    steps: [
      "在即梦网页端、App 或 Dreamina 复制公开作品详情链接或 /s/ 分享短链。",
      "粘贴至上方输入框并点击「开始解析」，自动获取原画视频或无损 PNG 图集。",
      "在浏览器中直接预览并点击下载单个文件或一键打包下载全部原图。",
    ],
    faqs: [
      {
        q: "下载即梦视频和图片需要安装 Chrome 扩展或登录即梦账号吗？",
        a: "不需要。即梦与 Dreamina 公开媒体 CDN 原生支持浏览器 no-referrer 直连与跨域读取，在网页端免登录、免扩展即可直接预览和保存原文件。",
      },
      {
        q: "即梦多图作品下载下来是压缩后的缩略图还是原图？",
        a: "DokiTool 优先提取接口返回的原始无损 PNG 大图而非缩略图，并支持一键流式打包为 ZIP 保留全部原图字节。",
      },
      {
        q: "支持海外版 Dreamina（dreamina.capcut.com）的分享链接吗？",
        a: "支持。直接粘贴 dreamina.capcut.com 的公开分享页链接即可同源解析高清视频流与封面，纯网页直接下载。",
      },
      {
        q: "为什么部分已删除或私密草稿链接会提示无法访问？",
        a: "DokiTool 坚持零登录、仅解析公开内容原则。对不存在、已下架或设为私密的作品会直接给出明确提示，不绕过任何访问权限。",
      },
    ],
    relatedPlatformIds: ["doubao", "douyin", "xiaohongshu", "pinterest", "tiktok"],
  },

  doubao: {
    id: "doubao",
    locale: "zh-CN",
    displayName: "豆包",
    title: "豆包（Doubao）分享原图与 AI 视频解析下载 | DokiTool",
    metaDescription:
      "DokiTool 豆包公开分享解析工具，支持 www.doubao.com/thread/ 公开链接的多图、单图（含竖版海报）、Seedance 视频与图文混排。免登录零 Cookie 纯网页直下无可见水印 PNG 原图与高清视频，严格隔离用户参考图并支持过期签名自动刷新。",
    metaKeywords:
      "豆包图片下载,豆包无水印原图,豆包视频下载,doubao.com/thread,DokiTool",
    ogDescription:
      "免登录解析豆包公开 /thread/ 分享页的无可见水印 PNG 原图、Seedance 视频与图文混排，纯网页直连下载无需扩展。",
    heroBadge: "豆包（Doubao）· 无水印原图 & AI 视频 · 纯网页直下",
    heroH1: "豆包公开分享原图与视频解析下载",
    heroDesc:
      "支持豆包公开 /thread/ 分享链接（单图、多图、竖版海报、Seedance 视频及图文混排）。自动提取无可见水印的原生 PNG 原图，并隔离用户上传参考图；针对历史分享签名过期或冷节点自动刷新可播地址，纯网页直接保存。",
    inputPlaceholder: "粘贴 https://www.doubao.com/thread/… 豆包公开分享链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页免扩展直下 · 终端免登录",
    maxQualityBadge: "原生无可见水印 PNG 原图 / 720p–1080p MP4",
    mediaTypesLabel: "无可见水印 PNG 原图 / Seedance 视频 / 图文混排",
    supportedDomainsNote:
      "精确支持 doubao.com 与 www.doubao.com 的公开 /thread/ 对话分享链接（不含文档、云盘或播客分享路径）。",
    highlights: [
      {
        title: "优先无可见水印 PNG 原图，严格隔离用户参考图",
        detail:
          "针对 AI 生图作品优先锁定源站原生无可见水印的 PNG 原图（image_ori_raw），并通过消息角色结构严格排除用户上传的参考附件，只交付 AI 生成成品。",
      },
      {
        title: "历史分享签名过期与冷节点自动刷新恢复",
        detail:
          "当旧分享链接中的视频播放地址或封面签名已过期，或命中冷节点时，后端自动通过独立匿名访客会话刷新有效直链并输出多线路备选，无需用户登录豆包账号。",
      },
      {
        title: "图文混排与多图网格一键打包直下",
        detail:
          "完整提取多轮对话中的图文混排与全部生成图（上限 30 项），支持视频优先预览、多图流式 ZIP 打包，纯网页端无需扩展即可完成保存。",
      },
    ],
    honestLimits:
      "仅支持公开有效的 /thread/ 对话分享链接，不支持已失效/撤回分享、企业内部分享、纯文字对话以及文档/云盘/播客分享；若源站视频仅提供平台原版带标识流，则按原始视频直接交付，不额外去除或篡改平台标识。",
    steps: [
      "在豆包网页端或 App 中打开公开分享页面，复制 https://www.doubao.com/thread/... 链接。",
      "粘贴到上方输入框点击「开始解析」，自动识别全部 AI 生成原图与视频。",
      "点击直接保存单张无可见水印 PNG 原图、视频文件，或一键打包全部媒体为 ZIP。",
    ],
    faqs: [
      {
        q: "使用 DokiTool 下载豆包分享的图片和视频需要登录豆包账号吗？",
        a: "不需要。终端用户全程免登录，DokiTool 不读取也不会收集你的浏览器 Cookie；仅在刷新过期视频地址或冷节点图片时按需使用隔离的匿名访客会话。",
      },
      {
        q: "豆包图生图分享里我自己上传的参考图会被一起抓取吗？",
        a: "不会。解析器按豆包数据结构严格限定仅提取 AI 生成成品块，自动跳过人类消息中的上传附件（attachment_block）与本地参考项。",
      },
      {
        q: "下载的豆包图片和视频带有水印吗？",
        a: "图片优先提取源站原生提供的无可见水印 PNG 原图；视频遵循「有原生无标识优先、仅有平台原版流则原样交付」原则，保留完整画质且不做二次转码或擦除处理。",
      },
      {
        q: "为什么粘贴的链接提示「该豆包分享已失效」或无法解析？",
        a: "若原作者取消了分享、链接已过期，或属于企业内部分享及非 /thread/ 路由（如文档、云盘、播客），解析器会按 Fail-Closed 原则直接提示不可用。",
      },
    ],
    relatedPlatformIds: ["jimeng", "douyin", "xiaohongshu", "kuaishou", "pinterest"],
  },

  x: {
    id: "x",
    locale: "zh-CN",
    displayName: "X (Twitter)",
    title: "X (Twitter) 高清视频、多图原图与 HLS 无损 MP4 解析 | DokiTool",
    metaDescription:
      "DokiTool X (Twitter) 媒体解析工具，支持 x.com、twitter.com 与 t.co 公开推文。纯网页免费直下多清晰度 MP4 视频与高清原图，配合 Chrome MV3 扩展支持 video.twimg.com 自适应 HLS 无损封装 MP4。",
    metaKeywords:
      "X 视频下载,Twitter 视频下载,推特去水印,x.com,twitter.com,DokiTool",
    ogDescription:
      "零 Cookie 解析 X (Twitter) 推文多清晰度视频、多图原图与自适应 HLS 无损 MP4，支持 x.com / twitter.com / t.co。",
    heroBadge: "X (Twitter) · 视频 / 多图 / HLS 无损 MP4",
    heroH1: "X (Twitter) 推文视频与原图解析下载",
    heroDesc:
      "免登录解析 x.com、twitter.com 与 t.co 公开推文中的多清晰度 MP4 视频、多图原图及自适应 HLS 流；渐进式 MP4 与原图纯网页即可直接保存，Chrome MV3 官方扩展更支持 fMP4 HLS 无损封装。",
    inputPlaceholder: "粘贴 x.com/…/status/…、twitter.com 或 t.co 链接…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "纯网页直下 MP4 与原图 · 扩展解锁 HLS 无损封装",
    maxQualityBadge: "最高码率 MP4 / 原始图片 / HLS 无损封装",
    mediaTypesLabel: "多清晰度视频 / 多图原图 / 自适应 HLS",
    supportedDomainsNote:
      "支持 x.com、twitter.com 公开推文链接及受控单跳 t.co 短链。",
    highlights: [
      {
        title: "双引擎零 Cookie 快速解析",
        detail:
          "优先通过轻量免登录 Syndication 通道毫秒级提取视频与原图，遇长视频或复杂推文自动回退精准解析引擎，兼顾速度与覆盖率。",
      },
      {
        title: "支持多图原图打包与全档位 MP4 对比",
        detail:
          "多图推文完整返回原始分辨率图片并支持流式 ZIP 打包；视频清晰列出不同分辨率与码率档位供自由选择。",
      },
      {
        title: "扩展解锁自适应 HLS（fMP4）无损封装",
        detail:
          "针对部分音视频分离的 video.twimg.com 自适应 HLS 推文流，官方 Chrome MV3 扩展可在本地无损合流输出完整 MP4，同时显式拦截 DRM 保护流绝不越界。",
      },
    ],
    honestLimits:
      "仅支持公开推文，不含锁推（Protected）、纯文字无媒体推文或需年龄/登录校验内容；如遇 DRM 保护流将明确提示并阻断，不提供任何 DRM 绕过。",
    steps: [
      "在 X (Twitter) 网页或 App 中复制公开推文链接（x.com 或 twitter.com 均可）。",
      "粘贴到上方输入框并点击「开始解析」，浏览返回的各清晰度视频或原图列表。",
      "纯网页端直接下载渐进式 MP4 或打包原图；如遇分离音视频 HLS 流，点击扩展一键无损封装为 MP4。",
    ],
    faqs: [
      {
        q: "X (Twitter) 推文里的视频和图片在纯网页端可以直接下载吗？",
        a: "大多数推文的渐进式 MP4 视频与高清多图均支持纯网页直接预览、下载和 ZIP 打包；仅有少数采用分离音视频自适应 HLS（fMP4）的推文需要 Chrome MV3 官方扩展进行本地无损封装。",
      },
      {
        q: "twitter.com 旧域名和 t.co 短链也能解析吗？",
        a: "可以。x.com、twitter.com 与指向公开推文的 t.co 短链均原生支持。",
      },
      {
        q: "为什么有些推文解析后提示无媒体内容？",
        a: "若推文仅为纯文字、投票或外链卡片（未附带原生视频/图片），接口会如实返回无媒体状态；另外受作者隐私保护的锁推也不在免登录解析范围内。",
      },
      {
        q: "支持下载带 DRM 加密保护的直播或受限流吗？",
        a: "不支持。DokiTool 扩展内置严格 DRM 识别与阻断机制，绝不绕过版权加密保护。",
      },
    ],
    relatedPlatformIds: ["youtube", "instagram", "tiktok", "pinterest", "facebook"],
  },

  instagram: {
    id: "instagram",
    locale: "zh-CN",
    displayName: "Instagram",
    title: "Instagram Reels、多图轮播与 DASH 无损合流解析下载 | DokiTool",
    metaDescription:
      "DokiTool Instagram 解析工具，采用三级零 Cookie 引擎解析公开 Posts 与 Reels。纯网页支持原图、多图轮播（Carousel）与渐进式 MP4 直下，Chrome MV3 扩展解锁 DASH 音视频分离高画质无损合流。",
    metaKeywords:
      "Instagram 视频下载,Instagram Reels 下载,IG 多图下载,instagram.com,DokiTool",
    ogDescription:
      "零 Cookie 三级引擎解析公开 Instagram Posts、Reels 与多图轮播，纯网页直下原图/MP4，Chrome 扩展支持 DASH 高画质无损合流。",
    heroBadge: "Instagram · Reels / 轮播 / DASH 无损合流",
    heroH1: "Instagram Reels 与多图轮播解析下载",
    heroDesc:
      "无需登录 Instagram 账号，通过三级零 Cookie 引擎提取公开帖子（Posts）、Reels 短视频与多图轮播（Carousel）；渐进式视频与原图纯网页即可直接保存，Chrome MV3 扩展更支持 DASH 分离流无损合流。",
    inputPlaceholder: "粘贴 instagram.com/p/…、/reel/… 或 instagr.am 链接…",
    deliveryMode: "web-and-extension",
    deliveryBadge: "纯网页直下原图/MP4 · 扩展解锁 DASH 分离流无损合流",
    maxQualityBadge: "高清原图 / Reels MP4 / DASH 无损合流",
    mediaTypesLabel: "Reels 视频 / 单图与多图轮播（Carousel）/ DASH 合流",
    supportedDomainsNote:
      "支持 instagram.com（/p/、/reel/、/reels/、/tv/）与 instagr.am 公开分享链接。",
    highlights: [
      {
        title: "三级零 Cookie 解析引擎提升公开帖成功率",
        detail:
          "结合标准化提取、公开嵌入页与结构化接口三级零 Cookie 回退，最大程度兼容公开 Posts 与 Reels，绝不索取个人账号登录态。",
      },
      {
        title: "多图轮播（Carousel）完整展开与流式打包",
        detail:
          "多图或图文混排的 Carousel 帖子可逐项查看每一页原图与视频，纯网页即可直接预览并一键流式打包为 ZIP。",
      },
      {
        title: "扩展解锁 DASH 分离音视频无损合流",
        detail:
          "当高画质 Reels 以音视频分离 DASH 形式提供时，官方 Chrome MV3 扩展自动配对独立音频轨并在本地 OPFS 无损合流输出完整 MP4。",
      },
    ],
    honestLimits:
      "仅支持公开账号的帖子（Posts）与 Reels；私密账号内容与限时动态（Stories）均要求账号登录鉴权，DokiTool 坚持零 Cookie 原则，明确不支持私密帖与 Stories。",
    steps: [
      "打开公开 Instagram 帖子或 Reels，点击分享复制链接。",
      "粘贴到上方输入框点击「开始解析」，等待列出全部视频与轮播图片。",
      "纯网页直接下载图片、打包 ZIP 或保存渐进 MP4；遇到高画质 DASH 分离流时可一键交由 Chrome 扩展无损合流。",
    ],
    faqs: [
      {
        q: "为什么 Instagram Stories（限时动态）和私密账号帖子无法解析？",
        a: "Instagram 对 Stories 与私密账号强制校验登录 Cookie。DokiTool 严格遵守零 Cookie 匿名边界，不采集用户账号态，因此仅支持公开 Posts 与 Reels。",
      },
      {
        q: "多图轮播（Carousel）里同时有照片和视频，都能下载吗？",
        a: "都可以。所有轮播条目都会按原顺序完整展示，支持单条下载或直接打包保存。",
      },
      {
        q: "什么时候需要用到 Chrome MV3 扩展来下载 Instagram 视频？",
        a: "普通公开图片与自带音频的渐进式 MP4 在纯网页即可直接下载；部分高分辨率 Reels 属于音视频分离的 DASH 流，安装免费 Chrome 官方扩展即可在本地自动配对音频无损合流。",
      },
      {
        q: "使用 DokiTool 下载 Instagram 会导致我的 IG 账号被封吗？",
        a: "不会。整个解析与下载过程完全不登录、不读取你的 Instagram Cookie，与你的个人账号完全隔离。",
      },
    ],
    relatedPlatformIds: ["tiktok", "x", "pinterest", "youtube", "facebook"],
  },

  facebook: {
    id: "facebook",
    locale: "zh-CN",
    displayName: "Facebook",
    title: "Facebook 公开视频与 Reels 解析下载（纯网页免费）| DokiTool",
    metaDescription:
      "DokiTool Facebook 视频解析工具，免登录零 Cookie 解析公开 Facebook 视频与 Reels（支持 facebook.com、m.facebook.com、web.facebook.com 与 fb.watch），浏览器直连 fbcdn.net 下载 MP4。",
    metaKeywords: "Facebook 视频下载,FB Reels 下载,fb.watch,facebook.com,DokiTool",
    ogDescription:
      "零 Cookie 解析公开 Facebook 视频与 Reels，浏览器直连下载高清 MP4，支持标准链接与 fb.watch。",
    heroBadge: "Facebook · 公开视频 & Reels · 纯网页直下",
    heroH1: "Facebook 公开视频与 Reels 解析下载",
    heroDesc:
      "无需登录 Facebook 账号，支持 www.facebook.com、m.facebook.com、web.facebook.com 与 fb.watch 公开视频及 Reels 解析，浏览器直连高速保存 MP4。",
    inputPlaceholder: "粘贴 facebook.com/watch、/reel/… 或 fb.watch 链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页开箱即用 · 扩展支持后台队列",
    maxQualityBadge: "公开高清 MP4（SD / HD）",
    mediaTypesLabel: "公开视频 / Reels（MP4）",
    supportedDomainsNote:
      "精确支持 www.facebook.com、facebook.com、m.facebook.com、web.facebook.com 与 fb.watch。",
    highlights: [
      {
        title: "支持公开 Watch 视频与 Reels 清晰度选择",
        detail:
          "提取公开 Facebook 视频与 Reels 的可用 MP4 清晰度档位，支持预览与浏览器直连下载，零服务端媒体中转。",
      },
      {
        title: "严格精确主机白名单防 SSRF 越界",
        detail:
          "仅允许精确的官方入口主机（www/m/web/apex facebook.com 与 fb.watch），兼顾常见分享形态与安全边界。",
      },
      {
        title: "无扩展纯网页可用，配扩展队列更省心",
        detail:
          "fbcdn.net 渐进式 MP4 可在纯网页端直接保存；批量或后台队列场景可按需搭配 Chrome MV3 官方扩展。",
      },
    ],
    honestLimits:
      "仅支持设为「公开」的视频与 Reels，不支持私密群组、仅好友可见或需登录验证的视频；当个别 fb.watch 短链触发上游风控跳转受限时，请先在浏览器打开展开为 facebook.com 完整地址后再粘贴。",
    steps: [
      "在 Facebook 打开公开视频或 Reels，复制浏览器地址栏链接或分享链接。",
      "若粘贴 fb.watch 短链遇到地区风控提示，可先在浏览器访问一次复制展开后的 facebook.com 完整链接。",
      "点击「开始解析」后选择清晰度档位，由浏览器直接下载 MP4 文件。",
    ],
    faqs: [
      {
        q: "为什么某些 fb.watch 短链建议先在浏览器展开后再粘贴？",
        a: "部分 fb.watch 短链在跨区域无 Cookie 跳转时会被 Facebook 上游拦截至登录页。先在浏览器打开获取展开后的 facebook.com 规范视频地址再粘贴，往往可顺利解析。",
      },
      {
        q: "支持下载 Facebook 私密群组或好友限定视频吗？",
        a: "不支持。DokiTool 严格保持零 Cookie 匿名解析，仅支持公开可见的视频与 Reels。",
      },
      {
        q: "纯网页可以直接下载 Facebook 视频吗？",
        a: "可以。Facebook 公开渐进式 MP4 支持纯网页直接预览和下载，无需强制安装扩展。",
      },
      {
        q: "下载的视频包含声音吗？",
        a: "DokiTool 默认优先选中包含完整音轨的渐进式 MP4 版本，避免误下无声视频轨。",
      },
    ],
    relatedPlatformIds: ["instagram", "x", "youtube", "tiktok", "tumblr"],
  },

  tumblr: {
    id: "tumblr",
    locale: "zh-CN",
    displayName: "Tumblr",
    title: "Tumblr 公开视频帖解析下载（支持自定义博客子域）| DokiTool",
    metaDescription:
      "DokiTool Tumblr 视频解析工具，支持 tumblr.com 及各类自定义 *.tumblr.com 公开博客视频帖（单帖最多 4 段视频提取），纯网页与 Chrome 扩展均支持免登录零 Cookie 直连下载 MP4。",
    metaKeywords: "Tumblr 视频下载,汤不热视频解析,tumblr.com,DokiTool",
    ogDescription:
      "零 Cookie 解析 Tumblr 公开视频帖（含自定义博客子域与单帖多段视频），纯网页浏览器直连保存 MP4。",
    heroBadge: "Tumblr · 公开视频帖 · 纯网页直下",
    heroH1: "Tumblr 公开视频帖解析下载",
    heroDesc:
      "免登录解析 tumblr.com 主站及自定义博客子域（*.tumblr.com）中的公开视频帖，支持提取单帖内多段视频（最多 4 个），纯网页与 Chrome 扩展均可直接下载 MP4。",
    inputPlaceholder: "粘贴 tumblr.com 或 <blog>.tumblr.com 公开视频帖链接…",
    deliveryMode: "pure-web",
    deliveryBadge: "纯网页开箱即用 · 扩展支持后台队列",
    maxQualityBadge: "原始公开 MP4（单帖多视频支持）",
    mediaTypesLabel: "公开视频（MP4）",
    supportedDomainsNote:
      "支持 tumblr.com 与公开自定义博客子域 *.tumblr.com 的视频帖子链接。",
    highlights: [
      {
        title: "原生兼容主站与自定义博客子域",
        detail:
          "无论链接为新版 tumblr.com/<blog>/<id> 还是经典 <blog>.tumblr.com/post/<id> 格式，均自动识别解析。",
      },
      {
        title: "支持单帖多段视频完整列出",
        detail:
          "当同一篇 Tumblr 帖子内嵌多段视频（最多 4 段）时，DokiTool 会按序全部提取供逐个预览和下载。",
      },
      {
        title: "零 Cookie 浏览器直连高速落盘",
        detail:
          "直接输出上游 media.tumblr.com 原始 MP4 链接，纯网页与 Chrome 扩展均无需服务端中转。",
      },
    ],
    honestLimits:
      "仅支持公开可访问的 Tumblr 视频帖，不支持仅登录后可见的受限博客或非视频纯图文帖。",
    steps: [
      "复制公开 Tumblr 视频帖的网页链接（主站链接或博客子域链接均可）。",
      "粘贴到上方输入框并点击「开始解析」，等待提取帖内全部视频条目。",
      "点击下载按钮直接通过浏览器保存 MP4 文件。",
    ],
    faqs: [
      {
        q: "支持 <用户名>.tumblr.com 这种博客子域链接吗？",
        a: "支持。DokiTool 同时兼容 tumblr.com 主站路径与 *.tumblr.com 自定义博客子域链接。",
      },
      {
        q: "一篇 Tumblr 帖子包含多段视频时都能解析出来吗？",
        a: "可以，单帖最多支持提取 4 段公开视频并逐一展示供预览与下载。",
      },
      {
        q: "需要安装扩展才能下载 Tumblr 视频吗？",
        a: "不需要，纯网页端即可直接下载 media.tumblr.com 提供的公开 MP4 视频。",
      },
      {
        q: "需要登录 Tumblr 账号的敏感或隐藏博客能解析吗？",
        a: "不能。DokiTool 严格零 Cookie 匿名访问，仅解析公开可访问的视频帖。",
      },
    ],
    relatedPlatformIds: ["x", "pinterest", "instagram", "facebook", "youtube"],
  },
};
