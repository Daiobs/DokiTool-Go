# 统一媒体 v1 合同

本目录是 DokiTool 前后端共同使用的公开合同，采用 JSON Schema Draft 2020-12。`unified-v1.schema.json` 定义结构；Go 后端运行时校验（`backend/internal/unified`）与独立 Python 验证器（`scripts/validate-unified-schema.py`）另检查引用、默认选择、过期时间和交付语义。仅结构合法不能证明默认正确、上游可用或浏览器完成保存。

设计审计基线为 `9e69b7674d491d3b3a8b71614358b0d29d765496`（早期 PHP 时期建立的 29 份合成夹具继续保留为 Go 时代与前端跨语言离线回归基线，详见 `fixtures-manifest.json`，所有示例均非真实平台验收）。

## 结构

```text
response (schema_version, code)
  data (platform, optional title/author/cover/statistics/groups/attachments)
    items[] (id, type, default, optional state)
      variants[] (id, optional metadata/provenance/label)
        delivery
          file/hls/dash → sources[]
          segments     → optional init + ordered pieces[].sources[]
          mux/pair     → resources[] (role, leaf delivery)
```

单文件不使用 `resources`。image、video、audio、live_photo 是 item 的媒体类型；multipart/collection/album 是分组用途，不是媒体类型。多 item 明确 `default_item_id`，每个 item 独立决定 default，背景音乐/字幕独立放 `attachments`。

未知元数据省略，不以零、空串或上传原片规格代替实际文件规格。ID 一律字符串；大小以字节，时长以毫秒，码率以 bit/s。source 的签名查询字节不重新编码；`direct` 为完整 HTTP(S) URL，`relay` 为 `/api/` 相对地址且不能包含凭据、遍历路径和任意请求头。

已观察到的统计值 0 必须保留；作者简介位于 `author.description`，不借用作品 `description`。多媒体作品保持上游明确的内容顺序，视频字典的插入次序不代表作品顺序。

最右视频 item 使用抽取时保留的上游视频映射键生成身份；展示位置变化或前项缺失不能改变存活条目的 ID。resolve 必须返回原条目，目标消失时不可借用相邻条目。抖音同一视频 URL 可以有不同的明确音轨配对，URL 本身不是完整表示的去重键；各配对均保留为独立 mux。

variant/source ID 标识媒体版本和来源线路，URL、签名与到期时间属于可更新的交付信息。只有已确认的上游媒体身份、已知入口及凭据字段可以用于续签匹配；未知平台或未知参数不盲目剥除，资源选择参数与重复参数语义必须保留。无法确认身份的变化明确提示重新选择，不猜测匹配或借用新默认。

## 服务端选择与客户端职责

1. 服务端先规范化全量版本和各自来源，在公开来源处理后应用下述产品视图规则；诊断视图保留全量。依据当前时间排除失效/不可用来源；只有完整 `file` 才能成为默认。
2. 画面比例可比较时以实际空间尺寸判断高低，归一横竖方向；不跨编码按码率宣称更清晰。平局依次采用已知尺寸、原始入口身份、稳定 variant ID，来源保留后端声明的次序。原始入口不能压过更高尺寸，未知规格也不超越已知高规格；多来源 default 指定 source ID。
3. `default` 的 variant ID、source ID、URL、访问方式和已知过期时间全部来自同一选中 source。没有完整文件时为 null，原因必须与剩余能力/过期状态相符。
4. 已知更高尺寸、可用但需要处理的 variant 通过 `higher_quality_variants` 引用，能力由 delivery 递归推导，不能遗漏音频等依赖。mux 的尺寸可以来自其视频 resource，不要求在 variant 上重复声明。没有可靠可比较规格时不虚称更高画质；这些候选仍保留在 variants 中。
5. 前端只读取、校验引用与当前时效，不重新排序挑默认。显式选择的 identity 独立保留，默认变化不得覆盖；无效引用明确报错。交付任务保存自己的不可变计划，后续解析不修改旧任务。

`browser_fetch:"blocked"` 不代表不存在完整文件，也不自动取消其默认资格；实际交付能力另检查。没有音轨的作品可以是完整 file，但未取得音频的 DASH 裸视频轨不能因此冒充完整作品。纯 Web 端对 DASH / `mux` / 自适应 HLS 保留结构识别与事前诚实引导，实际本地无损合流与自适应 HLS 无损封装由 Chrome MV3 官方扩展（`offscreen` OPFS + `Mediabunny`）执行。

## 普通产品视图与诊断视图

`/api/parse` 与 `/api/resolve` 的 `debug=1` 返回全量规范化库存；省略或其他值返回普通产品视图。两者都先校验完整合同、完成公开来源资格/签名处理，再生成视图并重选 default、null reason 与 higher refs。内部传输始终保留全量，避免内部未签名的文件提前掩盖 mux。诊断视图不返回平台原始 JSON、Cookie 或请求头；其生成的 refresh/resolve 链接继续携带 `debug=1`。

普通视图仅对同一 ready video item 的 ready `mux` 应用共用筛选。必须由**同一个**当前可用、空间尺寸不低且画面比例可比较的完整音画 `file` 覆盖下表所有已触发能力；不能组合不同文件的优势。完整文件明确 `has_audio:false` 不可覆盖 mux；未知音频字段沿用既有完整文件资格，不新增线上探测门槛。失效/不可用文件、未知尺寸、不可比画幅不构成覆盖。

| 保护能力 | 触发条件 | 替代完整文件必须满足 |
| --- | --- | --- |
| 高帧率 | 有证据的 fps 高于 30，且超出 1% 容差 | 已知同档或更高 fps；`abs(a-b)/max(a,b) <= 0.01` 视为同档，59.94 与 60 同档，30.2 不触发高帧保护。 |
| HDR | 已确认非 SDR 的 HDR 类型 | 相同已知类型；`hdr_unknown` 不能证明类型相同，保留 mux。 |
| 备选语言 | 已明确标记 alternate，或语言与已知完整文件/主音轨不同 | 同一明确语言；仅有 mux 语言、完整文件和主音轨语言均未知时，不自动判成备选语言。 |
| 多声道 | 已知 `audio_channels > 2` | 已知声道数至少相同；普通双声道不新增保护。 |

未知字段不触发保护，触发后未知不能证明覆盖。codec、码率、文件大小、采样率、CDN、原始入口标签都不额外保护。variant 与关联 resource 的尺寸、fps、HDR、语言/角色、声道证据冲突时保留 mux；冲突尺寸也不参与默认/更高空间画质比较。每层字段仍单独校验角色与证据。多个实际音轨资源保留各自能力，不把替代编码误当同时必须合成的音轨。

可承担下载替代的文件与可信语言事实分别收集。完整文件的来源过期或不可用后不再参与覆盖，但已确认的语言事实仍然有效；未知语言文件不能因此覆盖已受保护的其他语言版本。

主语言证据与覆盖判断共用关联音轨读取规则：只有一条 audio resource 时，兼容 variant 摘要与 resource 字段，并保留两层及 `field_conflicts` 中的可信可能值；同一事实放在哪一层不应改变结果。多音轨父级摘要无法可靠归属时，不向每个音轨复制它；该 mux 保守保留，各 resource 自己明确的主语言证据仍可使用。

音频 item、live-photo pair、deferred、分 P 条目、adaptive HLS/DASH 均不在该过滤范围。原有完整文件和显式选择身份不被重排或重建；删除目标不能借新默认替代。保留的不同 FPS/HDR/语言版本并不自动进入 `higher_quality_variants`，后者只表达已知更高空间尺寸。前端按当前交付能力折叠暂不支持版本，不再次筛选或选择默认。

### 技术字段与生产适配

`hdr_type` 为 `sdr/hdr10/hdr10_plus/hlg/dolby_vision/hdr_unknown`，未知省略；`audio_language_role` 为 `main/alternate`，必须伴随非空 `audio_language`。这些字段与 fps/声道一起要求 upstream/probe 证据；mixed 必须逐技术字段提供证据，不能声称 unknown 又携带已确认能力。

同一媒体身份聚合时，后续可信字段可补齐先前缺失值。明确矛盾使用可选的 `metadata.field_conflicts` 保存：字段名对应至少两个不同值的 `{ value, evidence }` 数组，顺序稳定；该字段不再同时声明单值。每个值须符合原字段类型并带 `upstream/probe` 证据，资源角色约束仍适用。语言角色也可伴随语言冲突集合，表示语言事实已知但不一致。两层身份合并共用同一规则，普通视图与 debug 都保留依据；涉及空间尺寸或四项保护能力的冲突不能证明覆盖，冲突尺寸不参与确定的默认/更高画质比较。这不是新增能力白名单或前端排序规则。

`mixed` 的 `field_evidence` 除必须覆盖全部技术字段外，也可记录实际存在的 `container/extension/mime_type` 来源，以便后续再次聚合时保留其证据。空白语言无效；30 与 30.0 是同一个数值观测，不能伪造为冲突。

跨字段矛盾也必须处理：例如同身份的一次观察明确无音轨，另一次给出音轨声道。聚合不能输出合同禁止的 `has_audio:false + audio_channels`，也不能猜成有声。受影响的版本保留稳定 ID，使用既有 `deferred / CONFLICTING_MEDIA_FACTS` 明确标记；只隔离该文件或关联组合，不影响其他有效候选。它不参与 default 或覆盖 mux，普通与 debug 都保留明确原因。formatter 的去重只消除相同交付/配对下完全重复的观察，先缺后有或相互矛盾的事实仍须到达聚合，观察去重键不参与媒体身份生成。

抖音读取当前表示的明确 fps、HDR、video_extra/sub_info，音频字段只来自明确 audio_file_id 匹配的 audio_meta/sub_info；未知标识不猜含义。B 站读取所选 DASH video 的 frameRate（支持分数）、明确 HDR 字段或已定义的 HDR 125/Dolby Vision 126 质量 ID；语言与声道来自实际 audio 表示。语言只接受明确语言标签并规范大小写/下划线，不用音轨 ID、编码或非默认身份代替语言证据。两平台都先保留真实配对，再进入统一的 Go 产品视图策略管线（`backend/internal/unified`）。

## 两层 deferred

item 的 `state:"deferred"` 用于尚未解析的条目，例如分 P；它带 `resolve_url`，default 为 null，原因为 `needs_resolve`。

variant 的 `state:"deferred"` 用于已经知道有能力缺口、尚不能交付的版本。它只有 `id/state/reason` 与可选 `label/provenance`，不能携带 metadata、delivery、资源 URL 或虚构 4K 尺寸，也不能被 default/higher_quality_variants 引用。这是小红书原画能力的结构预留，不是在 PHP 未取得页面数据时为每条作品自动补出“已发现 4K”。没有 resolver 的占位不能触发隐含网络请求。

已有完整 file 与 deferred variant 可共存，默认保持完整 file。没有任何可用交付且存在待解析版本时 default 为 null、原因为 `needs_resolve`；可用处理版本存在则为 `processing_required`。未声明 state 的普通 variant 仍按 ready 读取。

## 实现与验证

平台目录唯一真值为 `backend/config/platforms.json`（当前注册 16 个核心平台，详见 [平台架构规范](../../PLATFORM-ARCHITECTURE.md)）。现役后端全部采用 Go 实现：`backend/internal/platform/*` 负责各平台解析与统一 item/delivery 映射，`backend/internal/unified` 负责结构校验、默认选择计算、能力保护与普通/诊断视图过滤，`backend/internal/api` 负责公开 HTTP 入口（`/api/platforms`、`/api/parse`、`/api/resolve`、`/api/stats`、`/api/monitor/patrol` 等）。早期 PHP 后端实现已于 Go 全量接管后退役，永久封存于标签 `archive/php-oracle-final`（见 [HISTORY.md](../../HISTORY.md)）。

前端使用 `frontend/src/utils/mediaContract.ts` 校验与读取合同，`useVideoParser.ts` 统一 parse/resolve，`useVideoSelection.ts` 保存显式选择，`core/executionPlanner.ts` 与 `useMediaDownload.ts` 结合扩展实时握手能力决定 Web 直下、SW 流式下载或扩展桥接无损合流/自适应 HLS 封装。

```sh
# 1. 准备本地 Schema 验证环境（一次性安装 jsonschema 至 .venv）
make setup-validation

# 2. 运行统一媒体 v1 Schema 与 29 份离线合成夹具强校验
.venv/bin/python scripts/test-unified-schema.py
.venv/bin/python scripts/check-openapi.py --require-jsonschema

# 3. 验证单份本地导出的统一媒体 v1 响应（勿将含真实 token/签名 URL 的文件纳入 Git）
.venv/bin/python scripts/validate-unified-schema.py .local/adapter-response.json

# 4. 运行全量 Go (-race) / 前端 / Python 回归与契约门禁
make test
make check
```

验收分四层记录：设计合成夹具（`docs/schema/unified-v1/examples/*.json`）、Go 适配器离线黄金夹具单测、L2 真实无头 Chrome 黄金任务（`make golden-tasks`）以及 L4 发布后生产冒烟与巡检（`scripts/prod-smoke/`）。前一层通过不能替代后一层。发布要求见 [切换部署说明](../../DEPLOYMENT.md#统一媒体-v1-切换)，历史 PHP 验收与小红书早期传输对照归档见 [统一媒体验收记录](../../UNIFIED-MEDIA-ACCEPTANCE.md) 与 [传输对照](../../research/xhs-4k-transport-comparison-2026-10-30.md)。
