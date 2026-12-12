# 生产发布、静态缓存与本地验证

本文档说明当前线上 Go + 静态前端站点的生产发布标准流程、生产配置继承规范、Caddy 静态与流式转发要求，以及本地验证方法。所有启动参数与环境变量定义见 [CONFIGURATION.md](CONFIGURATION.md)，PHP 时期与早期迁移部署归档见 [HISTORY.md](HISTORY.md)（完整旧迁移手册封存于永久标签 `archive/php-oracle-final`）。

> **公开仓库安全声明**：本文档及 `ops/examples/` 仅描述通用架构与流程规范，不包含任何服务器地址、主机名、远程连接细节、入站限制规则或生产密钥。仓库代码合入 `main` 不会自动触发线上变更，也不会在每次合入时自动签发 GitHub Release。

---

## 一、生产发布标准流程（OpenSSH Ed25519 / SLSA v1 签名正式发行 + 清单驱动）

线上严禁任何自动跟随 `main` 分支的轮询或 Webhook，也严禁在正在对外提供服务的目录上原地编译覆盖。正式代码仓不再使用公开 GitHub Issue 充当生产部署单或张贴主机运行时回执；所有生产环境变更一律遵循以下受控闭环：

**PR 合入 `main`（CI 全绿） → 显式签发经签名 Release → 自动化变更面判定 → 宿主机只读预检 → 产物验签与不可变落盘 → 保留既有启动参数与 drop-in 优先级原子切换 → 冒烟与阶段二复测 → 私有运维台账归档**。

### 1. 显式签发不可变 GitHub Release（唯一可信构建源）

1. 日常开发通过 `Feature Branch -> PR -> main` 仅运行 CI（`.github/workflows/ci.yml`），**不再自动产出中间 `build-*` Pre-release**。
2. 当需要对外发版或推送生产候选时，维护者在 `refs/heads/main` 显式触发 `.github/workflows/release-build.yml`：
   - **正式版（`Latest` Release）**：`gh workflow run release-build.yml --ref main -f release_tag=vX.Y.Z`（例如 `v0.1.0`；工作流强校验 `X.Y.Z` 与全仓 SSOT 产品版本完全一致，且目标 Tag/Release 尚不存在）。
   - **按需候选版（Pre-release）**：`gh workflow run release-build.yml --ref main -f release_tag=vX.Y.Z-rc.1`（或 `build-<7hex>`，可选 `-f sha=<40hex>`）。
3. 工作流严格限定在 `Daiobs/DokiTool-Go` 的 `refs/heads/main` 上运行，以 `CGO_ENABLED=0` + `backend/go.mod` 锁定 Go 工具链与确定性前端打包构建 5 项不可变产物（`dokitool`、`shanghai-resolver`、`frontend-dist.tar.gz`、`dokitool-chrome-extension.zip`、`release-manifest.json`），并原生兼容**公开仓库过渡期**与 **GitHub Free 私有仓库** 两种验签闭环：
   - **OpenSSH Ed25519 Manifest-First 离线签名（私有仓必选，公开仓过渡期可并存）**：将专属无口令 Ed25519 私钥存入 GitHub Actions Secret `DOKITOOL_RELEASE_SIGNING_KEY`，并将对应公钥（绑定 `namespaces="dokitool-release"`）提交至 [`ops/release/allowed_signers`](../ops/release/allowed_signers)。工作流使用 `ssh-keygen -Y sign -n dokitool-release` 对 `release-manifest.json` 生成 `release-manifest.json.sig`，并立即调用 [`scripts/verify-release-signature.py`](../scripts/verify-release-signature.py) 完成离线签名 + 全部 4 项产物 SHA-256 / 字节数自检闭环后才发布 Release（仓库私有或设置 `vars.DOKITOOL_REQUIRE_OPENSSH_SIGNING=true` 时缺任一配置即 fail-closed 中止）。
   - **SLSA v1 Build Provenance（公开仓阶段自动生成，私有仓自动跳过）**：当 `github.event.repository.private != true` 且未设置 `vars.DOKITOOL_SKIP_SLSA_ATTESTATION=true` 时，自动通过 `actions/attest-build-provenance` 为 5 项产物生成 SLSA v1 证明；仓库转为 GitHub Free Private 后自动跳过该步骤（避免 Enterprise-only API 报错），并以 OpenSSH Ed25519 + Manifest SHA-256 闭环承接。工作流硬拦截“既无 OpenSSH 签名又无 SLSA 证明”的任何未验签发布。

### 2. 跨端唯一事实源与自动化变更面判定

跨端部署（阶段一宿主机部署与阶段二 Mac 无头浏览器复测）统一以 **经加密验签的 `release-manifest.json`**（OpenSSH Ed25519 离线验签和/或 SLSA v1）为唯一事实源，彻底淘汰从自然语言 Markdown 表格人工搬运或正则解析哈希的做法：

1. 拉取并验签 `release-manifest.json` 及目标产物：
   - **OpenSSH Ed25519 离线验签（推荐 / 私有仓标准）**：
     ```bash
     python3 -B scripts/verify-release-signature.py \
       --mode openssh \
       --manifest <WORK_DIR>/release-manifest.json \
       --sig <WORK_DIR>/release-manifest.json.sig \
       --allowed-signers ops/release/allowed_signers \
       --artifacts-dir <WORK_DIR> \
       --require-artifacts dokitool,shanghai-resolver,frontend-dist.tar.gz,dokitool-chrome-extension.zip
     ```
   - **公开仓 SLSA v1 / 双轨过渡验签**：`--mode slsa` 或 `--mode both`（对应 `gh attestation verify` + OpenSSH Ed25519）；在宿主机部署脚本 `ops/release/deploy.sh` 中，默认 `VERIFY_MODE=auto` 在 `/etc/dokitool/allowed_signers` 录入有效 `ssh-ed25519` 公钥后即**强制锁定 OpenSSH 验签（绝不因 `.sig` 缺失而静默降级至 SLSA）**，支持 `--verify-mode=openssh|both|slsa` 显式指定；私有仓下载凭据仅通过操作端环境变量 `GH_TOKEN` 或离线目录 `DOKITOOL_LOCAL_ARTIFACT_DIR` 传入，**严禁将任何 Token 写入 `/etc/dokitool/release.conf`**。
2. 使用纯标准库工具 [`scripts/release-change-surface.py`](../scripts/release-change-surface.py) 比较现网运行 `running_sha` 与目标 `manifest.source_sha`（可选附加 `--prev-manifest` 做前端与扩展 ZIP 字节级 0-diff 对账），确定性生成变更面 JSON：
   ```bash
   python3 -B scripts/release-change-surface.py \
     --from-sha <running_sha> \
     --manifest <WORK_DIR>/release-manifest.json \
     --prev-manifest <WORK_DIR>/prev-release-manifest.json
   ```
   - `tokyo_backend`：是否更新东京主站 `dokitool` 二进制；
   - `shanghai_node_upgrade`：`required`（触及 `backend/cmd/shanghai-resolver/` 或上海 worker/server 协议文件） / `advisory`（仅触及共享 Go 包，**默认维持上海节点 `SKIP`**，除非明确授权升级） / `skip`；
   - `frontend_static` / `extension_zip` / `caddy_config` / `patrol_scripts` / `patrol_systemd_units` / `runtime_pins`；
   - `stage2_browser_profile`：`skip` / `lite` / `full`（与 [RELEASE-RECEIPT.md](RELEASE-RECEIPT.md) §3.3 严格对齐）。

### 2.5 OpenSSH Ed25519 发布签名密钥生命周期 SOP（生成、备份、轮换与应急吊销）

本节规范 [`ops/release/allowed_signers`](../ops/release/allowed_signers) 与 GitHub Actions Secret `DOKITOOL_RELEASE_SIGNING_KEY` 对应的发布签名密钥全生命周期操作。**红线：严禁复用个人日常 SSH 登录密钥，严禁将私钥提交至 Git 仓库、贴入工单/日志或长期留存明文副本于本机工作区。**

1. **离线生成与最小权限入库**：
   - 在隔离或离线维护终端的临时目录中生成专用无口令 Ed25519 密钥对（GitHub Actions 非交互签名需要无口令私钥）：
     ```bash
     umask 077
     TMP_KEY_DIR="$(mktemp -d)"
     ssh-keygen -t ed25519 -N "" -C "release@dokitool.com" -f "${TMP_KEY_DIR}/dokitool_release_ed25519"
     ```
   - 构造绑定固定命名空间的公开公钥行，仅将该公钥行提交至 [`ops/release/allowed_signers`](../ops/release/allowed_signers)：
     ```text
     release@dokitool.com namespaces="dokitool-release" ssh-ed25519 <PUBKEY_BASE64>
     ```
   - 将私钥全文写入仓库 Secret `DOKITOOL_RELEASE_SIGNING_KEY`（仓库为私有仓或设置 `vars.DOKITOOL_REQUIRE_OPENSSH_SIGNING=true` 时，缺任一配置即 fail-closed 阻断发布）。
2. **加密离线备份与本地明文销毁**：
   - 仅将私钥存入受强口令保护的密码管理器或加密离线介质（例如独立对称加密归档），严禁以明文形式存放在云盘、即时通讯工具或仓库同级目录；
   - 确认 Secret 写入成功且离线加密备份可解密复核后，立即彻底删除本机临时目录（`rm -rf "${TMP_KEY_DIR}"`）并清理剪贴板，确保本地磁盘零明文私钥残留。
3. **零停机双钥平滑轮换窗口（建议每 12 个月或维护交接时执行）**：
   - 必须严格按 **「先增新公钥 → 同步宿主机 → 再切签名私钥 → 待旧版滚出保留窗口后再删旧公钥」** 顺序执行：
     1. 按第 1–2 步离线生成新密钥对（Key B）并完成加密备份；
     2. 通过经审查的 PR 将 **Key B 公钥行追加**至 `ops/release/allowed_signers`（**保持 Key A 公钥行并存**），合入 `main`；
     3. 将更新后的 `allowed_signers` 同步至目标宿主机 `/etc/dokitool/allowed_signers`（保持普通文件 `0644 root:root`、非符号链接）；
     4. 将 GitHub Secret `DOKITOOL_RELEASE_SIGNING_KEY` 切换为 Key B 私钥，立即销毁本地明文；
     5. 显式触发 `release-build.yml` 签发新一版 Release，并以 `scripts/verify-release-signature.py --mode openssh`（公开仓过渡期可用 `--mode both`）验证 Key B 签发与验签闭环；
     6. **旧公钥退场与 `valid-before` 离线回滚说明**：在 Key A 签发的历史版本仍位于宿主机不可变保留窗口（默认 `KEEP_RELEASES=5`）期间，保留 Key A 公钥可保证 `ops/release/rollback.sh` 离线复验历史 `.sig` 不中断。常规轮换过渡期**不建议**为 Key A 过早写入短窗口 `valid-before` 截断时间戳——`ssh-keygen -Y verify` 默认按当前系统时钟校验 `valid-before`，过期时间戳会导致紧急离线回滚合法旧版时被拦截。待 Key A 签发的全部旧版本自然滚出保留窗口后，再通过 PR 移除 Key A 公钥行并同步宿主机 `/etc/dokitool/allowed_signers`。
4. **私钥遗失但确认未泄露（如加密备份损坏或维护设备遗失且确认无外泄风险）应急处置**：
   - **关键红线：严禁误按第 5 项「私钥泄露」流程立即删除旧公钥 Key A**——在未泄露场景下提前移除 Key A，会立即破坏宿主机上仍在 `KEEP_RELEASES`（默认 `5`）不可变保留窗口内的历史版本 `ops/release/rollback.sh` 离线验签能力；
   - **标准恢复顺序**：
     1. 复核运维审计轨迹与备份边界，确认私钥确实仅不可恢复而无泄露风险（若无法排除泄露，必须立即转入第 5 项泄露吊销流程）；
     2. **保持 `ops/release/allowed_signers` 与全部生产宿主机 `/etc/dokitool/allowed_signers` 中的旧公钥 Key A 原样留存**，确保回滚窗口内已有历史版本可继续完成离线签名复验；
     3. 按第 1–2 步离线生成新密钥对（Key B）并完成加密离线备份，通过经审查的 PR 将 **Key B 公钥行追加**至 `ops/release/allowed_signers` 并同步至全部目标宿主机（保持 `0644 root:root` 普通文件）；
     4. 将 GitHub Secret `DOKITOOL_RELEASE_SIGNING_KEY` 替换为 Key B 私钥并立即销毁本地明文，触发 `release-build.yml` 签发新一版基线 Release，确认 Key B 验签通过并完成生产切换；
     5. 待由已遗失 Key A 签发的旧版本全部自然滚出 `KEEP_RELEASES` 保留窗口（或确认不再需要回滚至旧版）后，再通过独立 PR 移除 Key A 公钥行并同步宿主机 `/etc/dokitool/allowed_signers`。
5. **私钥疑似或确认泄露应急吊销（立即失效，不等保留窗口）**：
   - **立即切断签发与验签信任**：第一时间删除或轮换 GitHub Secret `DOKITOOL_RELEASE_SIGNING_KEY` 为新生成的 Key B 私钥；**立即**从仓库 `ops/release/allowed_signers` 及全部生产宿主机 `/etc/dokitool/allowed_signers` 中删除泄露的 Key A 公钥行（`deploy.sh` 与 `rollback.sh` 将立刻拒绝由 Key A 签发的任何 `.sig`）；
   - **审计签发轨迹与现网一致性**：核对 `.github/workflows/release-build.yml` 运行历史、GitHub Releases 资产清单与线上运行 `running_sha`，排查是否存在未授权签发或异常产物；
   - **以新密钥重签基线并清理旧目录**：合入仅保留 Key B 的 `allowed_signers` PR，立即通过 `workflow_dispatch` 签发经 Key B 签名的新正式版完成生产切换，随后清理宿主机上由已吊销 Key A 签发的历史不可变释放目录。

### 3. 生产配置继承与 systemd Drop-in 优先级守卫（防静默覆盖与丢参）

生产主机运行期参数（例如 `-xhs-page-transport chrome131`、已验证保留的 Ghost `-shared-browser-profile chrome131`、`-client-identity caddy`、`-x-tombstone-fallback=fxtwitter` 与 `ExecReload=/bin/kill -HUP $MAINPID`）和环境隔离片段（如 `a21-ytdlp-binary.conf`、`a32-patrol-snapshot.conf`、密钥引用 drop-in）必须在发版升级时**零丢失继承**：

1. **职责分离**：环境变量、沙箱与巡检快照路径放在独立静态 drop-in，**切勿与二进制 `ExecStart` 混写**。
2. **实验 drop-in 收口与优先级守卫**：systemd 按 ASCII 字节字典序加载 `dokitool-go.service.d/*.conf`，排在最后的 `ExecStart=` 胜出（`'9' < 'a' < 'z'`）。若线上存在实验期高序号 `ExecStart` drop-in（例如历史 `a33-transport-exp.conf`），在下次正式切换时必须将其已转正的参数完整并入主二进制 drop-in，并原子移除旧实验 drop-in 或使用更高字典序的规范文件名（如 `zz-release-exec.conf`）。
3. **Fail-Closed 校验**：`ops/release/deploy.sh` 与 `ops/release/rollback.sh` 已内置两项强制护栏：
   - **覆盖优先级守卫**：扫描 `dokitool-go.service.d/*.conf`，若存在任何字典序排在目标 `DROPIN_FILENAME` 之后且包含非空 `ExecStart=` 的文件，立即拒绝切换并点名冲突文件；
   - **启动参数继承**：`/etc/dokitool/release.conf`（脱敏示例见 `ops/examples/release.conf.example`）支持显式锁定 `EXEC_ARGS=serve ...`（与实时 `systemctl show -p ExecStart` 不一致即中止）或显式声明 `EXEC_ARGS=inherit`（自动校验并原样继承实时活跃参数），同时在活跃服务启用 `SIGHUP` 重载时自动保留 `ExecReload=/bin/kill -HUP $MAINPID`。

### 4. 不可变目录落盘、追加静态资源与原子切换

推荐使用 [`ops/release/deploy.sh`](../ops/release/deploy.sh)（支持 `--release <tag>` 如 `ops/release/deploy.sh --release v0.1.0`，兼容 40 位 SHA）或遵循等价受控步骤（无宿主机 `gh` 时可由部署编排端验签后安全传输至目标主机再校验 SHA-256 落盘）：

1. **只读预检**：记录当前 `MainPID`、`/proc/$PID/exe` SHA-256、`systemctl show -p ExecStart,ExecReload,DropInPaths`、环境变量键名清单（严禁输出值）、`snap.caddy` 摘要与前端软链目标。
   - **当 `release-change-surface.py` 报告 `runtime_pins=true`（`yt-dlp` / `Deno` / `yt-dlp/ejs` 锁定升级）时的原子升级与离线回滚硬前置**：
     - **严禁原地覆盖当前活跃版本使用的 `yt-dlp` / `Deno` / `yt-dlp/ejs` 文件**（原地覆写会破坏向旧版 `dokitool` 二进制的离线原子回滚，导致回滚后 `yt-dlp` / `YouTube Helper` 静默退化）；
     - 将新版运行时资产预先准备到独立版本目录（例如 `<runtime_root>/yt-dlp/<version>/`、`<runtime_root>/ejs/<version>/`），保留上一版本目录不动，通过原子软链指向当前激活版本，并先在停服前以新版二进制执行离线预检（零外网请求）：
       ```bash
       DOKITOOL_YTDLP_BINARY=<staged_ytdlp> \
       DOKITOOL_DENO_BINARY=<staged_deno> \
       DOKITOOL_EJS_DIR=<staged_ejs_dir> \
       DOKITOOL_YOUTUBE_HELPER=true \
       <new_release_dir>/bin/dokitool runtime-pins --verify-env
       ```
     - 确认返回 `verify_env.ok=true` 且 `verify_env.status="verified"`（可通过追加 `--require-any` 防止全空环境变量静默跳过校验）后再随切换窗口原子更新运行时软链并重启服务；`deploy.sh` 与 `rollback.sh` 切服前亦会按非敏感白名单（扫描主 unit 文件及 systemd drop-in 中的 9 个 `DOKITOOL_YTDLP_*` / `DOKITOOL_YOUTUBE_HELPER` / `DOKITOOL_DENO_BINARY` / `DOKITOOL_EJS_DIR` 键，绝不 `source` 或读取令牌/代理凭据）离线预检目标二进制的 `runtime-pins --verify-env`；
     - `EXPECT_YOUTUBE_HELPER` 默认为 `auto`（优先以主 unit 文件及非敏感 drop-in 静态配置为第一信号、切前 `/api/youtube/finalize` 活体探测为第二信号；`/etc/dokitool/release.conf` 中显式配置的 `EXPECT_YOUTUBE_HELPER=1/0/auto` 均受支持且显式 `1/0` 保持最高优先级）；生产主节点仍建议显式配置 `EXPECTED_PLATFORMS=18` 与 `EXPECT_YOUTUBE_HELPER=1`，确保任意平台数跌落（如 `18 -> 13`）或 `/api/youtube/finalize` 静默失活都能在切换后立即 fail-closed 并自动回滚；
     - 回滚涉及 `runtime_pins=true` 的跨版本切换时，**必须先将运行时软链原子切回上一版保留目录**（可用旧版 `<prev_binary> runtime-pins --verify-env` 离线复验匹配），再执行 `ops/release/rollback.sh`。
2. **产物校验与不可变目录落盘**：
   - 验证 `release-manifest.json` 及全部待部署产物通过 OpenSSH Ed25519 离线验签和/或 SLSA v1 验签与 SHA-256/体积核对；
   - 对 `frontend-dist.tar.gz` 解包前审查全部归档成员（拒绝绝对路径、`..`、符号链接/硬链接/设备文件），解包后逐文件校验 `frontend_dist_files` 100% 匹配；
   - 执行 `<binary> version`（等于 `manifest.source_sha`）与 `<binary> catalog` 离线自检；
   - 落盘至独立不可变目录 `<releases_root>/<target_sha>/`，规范化目录（`0755`）、静态文件（`0644`）与可执行文件（`0755`）权限，绝不覆写活跃目录。
3. **为已打开的页面保留静态资源**。两个脚本递归补齐 `assets/` 中缺少的普通文件，不覆盖现有文件，不跟随符号链接。切换后若需自动恢复，会先反向补齐原版本缺少的资源，供已打开新版入口的页面继续懒加载。入口 HTML、Service Worker 和扩展不参与合并。部署先在版本根目录的临时子目录组装，完整后才迁移至目标 SHA。
4. **排空切换与软链原子替换**：
   - 写入目标 `ExecStart` drop-in（保留完整继承参数与 `ExecReload`），`systemctl daemon-reload` 后先用 `systemctl show -p ExecStart,DropInPaths` 确认最终生效二进制路径与参数无误；
   - 排空停机并确认本地监听端口完全释放后再启动新服务；
   - 如 `caddy_config=true`，备份并更新 `/etc/caddy/snap.caddy` 的 `@api` 白名单，经 `caddy validate` 校验后 `systemctl reload caddy`；
   - 如 `patrol_scripts=true`，同步只读 `/opt/dokitool/prod-smoke/{patrol.py,smoke.py,samples.json}`（`0644 root:root`）；
   - 通过临时软链 `ln -sfn <new_dist> <frontend_symlink>.tmp && mv -T <frontend_symlink>.tmp <frontend_symlink>` 原子切换静态根目录（不清空站点存储、不注销下载 Service Worker）。
   - **多密钥鉴权与运行时热配置 `SIGHUP` 热重载（可选）**：若启用 `DOKITOOL_API_KEYS_FILE`（`ops/examples/api-keys.example.json`，宿主机 `0600`，通过 `printf '%s' "$TOKEN" | ./dokitool hash-token` 离线生成摘要）或 `DOKITOOL_RUNTIME_CONFIG_FILE`（`ops/examples/runtime.example.json`，完整规范见 [CONFIGURATION.md](CONFIGURATION.md)），执行 `systemctl reload dokitool-go` 即可原地无损热重载；校验失败的配置文件自动保留原内存策略。
5. **自动恢复与离线回滚**。两个脚本在切换开始至冒烟通过期间持锁处理失败以及 `HUP`、`INT`、`TERM`。本次操作仍返回非零，先核实恢复结果，避免重复切换。断电、`SIGKILL` 等无法执行退出处理的情况需要人工核对。
   - 恢复命令的输出会在状态核对后集中写出。日志管道断开时，恢复仍会执行并保留原失败状态码。若两路输出都已丢失，请在本次运行使用的临时目录中检查留存的 `dokitool-deploy-stage.*` 或 `dokitool-rollback-stage.*`，结合进程和静态入口确认结果。
   - 核对恢复后的 drop-in、systemd 已加载的 `ExecStart` 与原始静态软链。原来没有软链时应保持缺失。原来停服时不主动启动，原来运行时还须核对 `MainPID` 对应的 `/proc/<pid>/exe` 与本地 API。宿主机需允许脚本读取该进程路径。
   - 遇到 `manual inspection required`，不要把服务存活当作已恢复。按日志定位保留的私有暂存目录，核对 `previous-state`、原先存在时的 `prev-dropin.conf`、目标版本目录、进程和静态入口。暂存目录可能被系统清理，请及时在受控位置保全材料，不要公开原始配置。核实并修复后再按 [RELEASE-RECEIPT.md](RELEASE-RECEIPT.md) 第 1.5 节归档。
   - 如需另行手动回滚，使用 [`ops/release/rollback.sh`](../ops/release/rollback.sh) 的 `--release <prev_tag>` 或 `<prev_sha>`，可选 `--require-signature`。
   - 回滚全程保持 **100% 离线可用**（不依赖 GitHub API），默认以宿主机 root 不可变目录内的 `release-manifest.json`、二进制 `version`/SHA-256 与 `frontend_dist_files` 逐文件哈希作为核心校验；
   - 若目标已安装目录存在 `release-manifest.json.sig` 且 `/etc/dokitool/allowed_signers` 已录入有效公钥，`rollback.sh` 会自动执行离线 `ssh-keygen -Y verify` 复验（阻断被篡改的 `.sig` 或已被吊销/移除的泄露密钥所签版本）；
   - 对于迁移前的历史未签名/SLSA 旧版（如 `v0.1.9`，磁盘上无 `.sig`），默认允许紧急回滚并打印显式提示（仅在显式传入 `--require-signature` 时拒绝）；常规密钥轮换期间请在 `allowed_signers` 中同时保留旧公钥直至旧版本随 `KEEP_RELEASES=5` 滚动淘汰，仅在密钥泄露吊销时立即删除旧公钥。

### 5. 冒烟门禁、Monitor 巡检闭环与私有运维回执归档

1. **切换后即时冒烟（阶段一）**：
   - 校验 `/proc/$PID/exe` SHA-256、`systemctl show -p ExecStart` 继承参数、journal 零 `preflight failed / fatal / panic / error`；
   - 运行 `scripts/check-download-headers.py`（18 项静态与安全头契约，含 `/` 与 `/helper/extension-version.json` 唯一 `Cache-Control: no-store`、条件请求返回 `200` 零 `304`、精确 `/downloads/bridge.html` 唯一 `X-Frame-Options: SAMEORIGIN`）；
   - 运行 `scripts/prod-smoke/smoke.py --base-url https://snap.dokitool.com --manifest <release-manifest.json>`，校验 `frontend_dist_files`、18 核心平台目录、缓存、X 快路径、抖音国内源、直连标记与接口边界。
2. **阶段二无头静默浏览器复测**：按 `scripts/release-change-surface.py` 与 [RELEASE-RECEIPT.md](RELEASE-RECEIPT.md) §3 风险分档（`skip` / `lite` / `full`）在隔离无头 Chrome 上使用零修改官方扩展执行 `scripts/prod-smoke/stage2_browser.mjs`。
3. **私有运维台账归档（零公开仓污染）**：阶段一与阶段二脱敏回执（仍强制执行 `redaction_scan` 零敏感项门禁）统一归档至**私有运维台账 / 本地持久化运维目录**，不再在公开代码仓开启部署 Issue 或张贴主机运行状态。
4. **Monitor 持续低频平台巡检闭环（推荐东京主站启用）**：
   - **独立巡检身份与防自环/SSRF 隔离**：主服务 `dokitool-go.service` 的出站防自环/SSRF 规则（如宿主机 `nftables` 拦截本机回连 `fib daddr type local reject`）**严禁因巡检而放宽**。在部署只读脚本包 `/opt/dokitool/prod-smoke/{patrol.py,smoke.py,samples.json}`（`0644 root:root`）后，参照 `ops/examples/dokitool-patrol.service.example` 与 `ops/examples/dokitool-patrol.timer.example` 以**独立非特权账号 `User=dokitool-patrol` / `Group=dokitool-patrol`**、`UMask=0027` 与专用状态目录 `/var/lib/dokitool-patrol`（`StateDirectory=dokitool-patrol`、`StateDirectoryMode=0750`）启用每日离峰单次巡检（`03:45 UTC` + `15m` 随机抖动 + `Persistent=true`）。单元通过 `InaccessiblePaths` 隐藏主服务配置与 `/var/lib/dokitool`，不加载 `owner.env` 或任何密钥，仅向 `https://snap.dokitool.com` 发送匿名无 Cookie 1-shot `GET`；宿主机侧应为 `dokitool-patrol` UID 配置最小专用出站规则（仅放行本地 DNS 存根与本机公网入口 `:443`，拒绝其余全部公网、私网/元数据与非 443 回环端口）。
   - **受控原子写权限与主服务只读消费**：`patrol.py` 将写入锁 `.patrol-snapshot.json.lock` 保持为严格 `0600`，先以 `0600` 写入临时文件，再通过 `--out-mode 0640`（`fchmod` 无 TOCTOU 竞争）原子替换 `/var/lib/dokitool-patrol/patrol-snapshot.json`（`--snapshot == --out`），自动继承各平台 `last_ok_at`、`consecutive_failures` 与轮转 Tier-B 历史记录。确保 `/etc/caddy/snap.caddy` 的 `@api` 白名单包含 `/api/monitor/patrol`，并在 `dokitool-go.service` 独立 drop-in（如 `a32-patrol-snapshot.conf`）中配置 `SupplementaryGroups=dokitool-patrol` 与 `Environment=DOKITOOL_PATROL_SNAPSHOT_PATH=/var/lib/dokitool-patrol/patrol-snapshot.json`（在 `ProtectSystem=strict` 与 `0750`/`0640` 双重约束下，主服务仅具备快照只读权限，无法写入巡检目录）。发版冒烟后可通过 `sudo -u dokitool-patrol /usr/bin/python3 -B /opt/dokitool/prod-smoke/patrol.py --import-smoke <smoke.json> --source smoke --out-mode 0640 --snapshot /var/lib/dokitool-patrol/patrol-snapshot.json --out /var/lib/dokitool-patrol/patrol-snapshot.json --format none` 零额外请求即时回填首份快照。
   - **部署后零解析流量实证预检（禁止以 `--import-smoke` 替代真实巡检闭环验收）**：`--import-smoke` 仅验证离线回填与 Schema 兼容，无法暴露宿主机身份/防火墙/目录权限错配。启用或变更巡检单元后，必须以真实 `dokitool-patrol` 身份执行零 `/api/parse` 上游请求的在线预检，并核验 `dokitool-go.service` 身份只读可读与一次真实 `dokitool-patrol.service` 触发成功：
     ```bash
     sudo -u dokitool-patrol /usr/bin/python3 -B /opt/dokitool/prod-smoke/patrol.py \
       --preflight --base-url https://snap.dokitool.com --out-mode 0640 \
       --expect-group dokitool-patrol \
       --snapshot /var/lib/dokitool-patrol/patrol-snapshot.json \
       --out /var/lib/dokitool-patrol/patrol-snapshot.json
     ```
   - **避免重复放大海外出口限流**：仓库内 `.github/workflows/platform-patrol.yml` 仅保留手动 `workflow_dispatch` 诊断用途，不配置 `schedule` 定时触发，避免与东京宿主机 `dokitool-patrol.timer` 双重请求叠加触发 Instagram/TikTok 429 冷却。
5. **站内问题反馈受控落盘与 Caddy 联动（可选启用）**：
   - 在 `dokitool-go.service` 环境中设置 `DOKITOOL_FEEDBACK_DIR=/var/lib/dokitool/feedback`（该路径直接位于 `ops/examples/dokitool-sandbox.conf.example` 已放行的 `ReadWritePaths=/var/lib/dokitool` 内，无需扩大宿主机写权限，也绝不挂载到 `frontend/dist/` 静态目录）。
   - 同步更新 Caddy 站点配置：在 `@api`（保持 `512KiB` 上限不变）加入 `/api/monitor/feedback` 与 `/api/monitor/feedback/screenshot`，并添加独立的 `handle @feedback_submit`（`path /api/feedback`、`max_size 6MiB`）及对应 `@feedback_too_large` 413 兜底块（详见 `ops/examples/snap.caddy`）；主站与 `/monitor` 严格 CSP 均无需放宽。

---

## 静态资源缓存与首次加载

Caddy 站点配置（通用示例见 `ops/examples/snap.caddy`）需满足以下静态资源与下载 Worker 边界：

- **带哈希静态资源缓存与固定 `mtime` 防 `304` 碰撞**：现存的 `/assets/*` 带 8 位内容哈希文件设置一年 `immutable` 缓存；其余所有未带哈希静态入口（`/`、`/index.html`、`/helper/*`、`/downloads/*`、`/monitor` 及 SEO 文件）在反向代理层统一剥离 `If-None-Match` 与 `If-Modified-Since` 条件请求头，并对 HTML 入口与 `/helper/extension-version.json` 施加 `Cache-Control: no-store` 及移除 `ETag`/`Last-Modified`，防止确定性构建固定 `mtime` 在跨版本字节数不变时触发 Caddy `304 Not Modified` 旧页缓存碰撞。缺失的 `/assets/*`、`/downloads/*`、`robots.txt`、`sitemap.xml` 与 `social/dokitool-share-v1.png` 必须返回精确 `404`，严禁回退并返回 SPA 首页 HTML。
- **下载 Worker 与同源 Bridge 头策略**：
  - `/downloads/worker.js` 及其同目录模块仅注册 `/downloads/` 作用域，返回有效 JavaScript MIME 与 `Cache-Control: no-cache`；
  - 仅精确路径 `/downloads/bridge.html` 允许同源 iframe 嵌入（返回唯一 `X-Frame-Options: SAMEORIGIN` 与 `Cache-Control: no-store`，并在反向代理层剥离条件请求头 `If-None-Match` / `If-Modified-Since` 以避免 Chromium `304` 合并旧 `DENY` 头）；首页、Worker 与其他路径保持 `X-Frame-Options: DENY`。可用 `python3 scripts/check-download-headers.py --base-url https://snap.example.com --output /tmp/headers.json` 检查公开响应头契约。
- **首屏双层体积预算、预渲染与真实性能基线**：生产前端构建会自动输出中文预渲染首页 HTML 与 SEO 资源；通过 `cd frontend && npm run build && npm run check:load-budget` 执行双层预算治理（Gzip 软告警 / 硬阻断：`initialJavaScriptBytes` `120,000 B` / `150,000 B`、`initialCssBytes` `16,000 B` / `20,000 B`、`initialHtmlBytes` `18,000 B` / `24,000 B`、`conservativeInitialBytes` `230,000 B` / `280,000 B` 及 `parsePhaseAsyncJsBytes` `160,000 B` 软观测），同步输出 Brotli（q11）实际线上传输体积，并保持结果区、ZIP 打包、`executionPlanner`、`ParticlesCanvas`、`monitor-*`、`youtubeHelperCore` 等按需模块的静态异步隔离红线。如需复验冷/热缓存 Web Vitals（FCP/LCP/Ready/TBT/CLS/Layout）与解析渲染交互延迟，可运行 `cd frontend && npm run bench:load-perf`。详细历史下载收尾背景见 [下载说明](DOWNLOADS.md#state-and-admission-consolidation-2026-10-30) 与 [统一验收收尾](UNIFIED-MEDIA-ACCEPTANCE.md#pr11-closeout)。

---

## 零服务端媒体中转与防盗链视频直连（微博 / TikTok）

全站 18 个核心平台统一坚持零服务端媒体中转（历史 `/api/media/weibo` 签名媒体中转路由与 `SNAP_MEDIA_SIGNING_KEY` 已彻底移除）：

1. 微博（`*.weibocdn.com`）与 TikTok（`*.tiktokcdn.com` / `*.tiktokcdn-us.com` / `*.tiktokcdn-eu.com` / `*.tiktokv.com`）视频均在公开边界完成官方 CDN 白名单校验后直接输出 `access: "direct"` + `browser_fetch: "blocked"`；
2. 桌面浏览器通过 Chrome MV3 官方扩展的隔离 DNR 规则（`RULE 1003` / `RULE 1009`，严格绑定 `initiatorDomains: [extensionId]` 且移除 `Cookie` 与 `Origin`）完成零中转直连下载；
3. 针对 TikTok 元数据水合页的规模化放量场景，主后端预留了单环境变量 `DOKITOOL_TIKTOK_PROXY_URL`（仅作用于 `tiktok-page` 与 `tiktok-shortlink`，永不承载 `tiktok-play-302` 或任何媒体流）及可选启动参数 `-tiktok-page-transport=standard|chrome131|chrome146|chrome150`（默认 `standard`）。

---

## 统一媒体 v1 切换

前后端统一围绕 `schema_version=1.0` 契约协同发布：

- 每次发布或回滚必须同时对齐同一源码提交的后端二进制（内嵌 `backend/config/platforms.json` 目录）与 `frontend/dist/`；公开路由固定为 `/api/platforms`、`/api/parse`、`/api/resolve`、`/api/stats`、`/api/monitor/patrol`（`/api/stats` 与 `/api/monitor/patrol` 严格仅限 `owner` 角色 Bearer 凭据访问；缺失或无效凭据返回 HTTP `401 UNAUTHORIZED`，`agent` / `friend` 角色凭据越权及密钥未授权平台请求均返回 HTTP `403 FORBIDDEN`，通过鉴权的新鲜缓存命中走零槽位缓存快路径，详见 [API.md](API.md) 与 [AGENT-API.md](AGENT-API.md)）、`/api/downloads/tbvideo-result` 及可选启用的 `/api/youtube/context`、`/api/youtube/finalize`、`/api/tiktok/finalize`；另有精确存活探针 `/healthz`（`GET`/`HEAD`）。
- **Caddy 路径白名单同步**：线上 Caddy 与仓库示例 `ops/examples/snap.caddy` 通过本地回环 `reverse_proxy`（附带 `X-DokiTool-Client-IP` 与 `X-DokiTool-Edge-Key` 边缘认证头；Caddy 直连访客时传 `{remote_host}`，若前置 CDN 或负载均衡器则须在全局 `servers` 块配置 `trusted_proxies` 并改传 `{client_ip}`，避免所有访客共享代理节点限流配额）向 `dokitool` 转发显式白名单路由（公开接口采用 `@api path ...` 逐条列举；轻量探针 `handle /healthz` 置于 `import /etc/caddy/snap-access.caddy` 之后且仅匹配精确路径 `/healthz`、不透传 `X-DokiTool-Edge-Key`，兼顾外网负载均衡探活与直连本机 `http://127.0.0.1:9080/healthz` 的 systemd 探活；上海拉取控制面 `@shanghai path /internal/shanghai/claim /internal/shanghai/result` 置于 `@source` 拦截 `/internal/*` 之前），未列入白名单的 `/api/*` 路径（包括已退役的 `/api/media/weibo`）会被 Caddy 直接返回 HTTP `404` JSON（`NOT_FOUND` / `接口不存在`）。**新增接口路径时必须同时修改 Caddy 的路径白名单**，经 `caddy validate` 校验通过后执行 `systemctl reload caddy`。
- 已退役的旧 `/api/short_videos`、`/api/douyin` 等兼容路径固定返回 JSON 版本提示错误（`410`），不得回退为 SPA HTML。接口契约与 Schema 校验规则详见 [API.md](API.md) 与 [schema/unified-v1/README.md](schema/unified-v1/README.md)。

---

## 多节点扩容、资源规格与海外监控 VPS 分流

针对从 `< 1 万次/日` 演进至 `10 万–100 万+ 次/日` 的容量爬坡，下表给出进程内缓存与拉取并发参数的**扩容配置参考模型**（注：`10 万次/日` 与 `100 万+ 次/日` 档位属于基于参数上限与硬件余量的**未来扩容模型**，并非单次压测承诺；真实放量时仍须结合业务峰值系数、实际缓存命中率、18 平台真实流量配比与上游出口安全预算逐阶段实测校准；严禁通过多节点 IP 轮换绕过平台限流或反机器人门控，始终坚持零服务端媒体中转与零 Cookie）：

| 规模档位（参考模型） | 东京主节点（6C13G 参考） | 大陆出站拉取节点（2C2G 参考） | 缓存与内存配置参考 |
| --- | --- | --- | --- |
| `< 1 万次/日`（现阶段） | 单节点，`DOKITOOL_SHANGHAI_PULL_MAX_WORKERS=16` | 1 台（如 `sh-1`，`-workers 4..6`） | 默认缓存（`4096` 条 / `64 MiB`，B 站 view `256` 条），`GOMEMLIMIT=8GiB`（东京）/ `1200MiB`（大陆） |
| `10 万次/日`（扩容模型） | 单节点，开启热配置 `runtime.json` 舱壁 | 2–3 台异地域（须显式配置唯一 `-node-id`，如 `sh-1` / `gz-1` / `bj-1`，每台 `-workers 6`），东京设 `DOKITOOL_SHANGHAI_PULL_MAX_WORKERS=32` | `DOKITOOL_PARSE_CACHE_MAX_ENTRIES=16384`、`DOKITOOL_PARSE_CACHE_MAX_BYTES=268435456`（256 MiB）、`DOKITOOL_BILIBILI_VIEW_CACHE_MAX_ENTRIES=1024` |
| `100 万+ 次/日`（扩容模型） | 2 台海外主节点（前置健康检查 + 一致性哈希 / 边缘路由） | 4–6 台大陆轻量节点（须显式配置唯一 `-node-id`），东京设 `DOKITOOL_SHANGHAI_PULL_MAX_WORKERS=48..64` | `DOKITOOL_PARSE_CACHE_MAX_ENTRIES=32768..65536`、`DOKITOOL_PARSE_CACHE_MAX_BYTES=536870912`（512 MiB）、`DOKITOOL_BILIBILI_VIEW_CACHE_MAX_ENTRIES=2048..4096` |

- **多大陆节点弹性、单节点容量隔离与旧节点兼容边界**：
  - `PullBroker` 按 `(node_id, task_type)` 维度维护有界节点历史表与被动连续失败冷却（连续 3 次节点侧超时、空/`null` 回执、非公网/SSRF IP 或畸形/非法候选回执触发 `5s -> 10s -> 20s -> 30s` 指数冷却，抖动隔离不串台；东京侧 DNS 超时/临时查询错误、v1 正常 `<=1080p` 无原画空候选及 B 站跨区画质档位不匹配均不误计为节点故障；若全部节点均在冷却则自动 fail-open 防死锁）。
  - 单节点公平配额 `MaxClaimsPerNode`（默认 `min(MaxCapacity, 16)`）在两个独立维度分别约束每个 `node_id`：单节点在途 `/claim` 长轮询并发 `<= MaxClaimsPerNode`，且单节点已认领未回执的在途 `pending` 租约数 `<= MaxClaimsPerNode`（直派与队列消费均强制校验，单节点即使持续不回传 `/result` 也无法占满全局 `pending` 槽位，同时完整保留 `waiting` / `pending` 独立容量契约与单节点 `8+8` 滚动重启余量）。
  - **旧版未配置 `-node-id` 兼容边界**：省略 `X-DokiTool-Shanghai-Node-ID` 的旧版 `shanghai-resolver` 统一归入 `"default"` 标识并共享同一单节点配额上限（默认 `16`，兼容单节点 `8+8` 滚动重启或 1 台旧节点 + 多台带 `-node-id` 新节点混跑）；部署 `>= 2` 台大陆节点或开启 `> 16` 全局槽位时，必须为每台节点配置唯一 `-node-id`（例如 `sh-1`、`gz-1`），避免多机共享 `"default"` 相互挤占配额与冷却状态。
  - `/internal/shanghai/claim` 随响应下发相对预算头 `X-DokiTool-Shanghai-Remaining-MS`，避免跨机房 NTP 时钟漂移误杀 3 秒 B 站租约；`shanghai-resolver` 启用 `WorkTimeout + 2s`（11 秒）有界停机排空（systemd 示例见 `ops/examples/shanghai-resolver.service.example` 与 `ops/examples/shanghai-resolver.env.example`）。
- **闲置海外 VPS 合规复用边界（Role A 监控分流）**：
  - 仓库私有化后，可将每日两次的 `upstream-canary`（Deno/EJS + 线上只读冒烟，模板见 `ops/examples/dokitool-upstream-monitor.{service,timer}.example`）与每日一次的 `upstream-watch`（模板见 `ops/examples/dokitool-upstream-watch.{service,timer}.example`）迁移至 1 台独立海外监控 VPS，通过 `--local-state` 本地原子防抖状态文件与 `--trusted-actor`（或 `DOKITOOL_UPSTREAM_TRUSTED_ACTOR`）接管告警闭环；确认 VPS 稳定运行后，在仓库设置变量 `DOKITOOL_DISABLE_ACTIONS_SCHEDULE=true` 即可一键关闭两个 GitHub Actions 工作流的定时 `schedule` 执行（仍保留 `workflow_dispatch` 手动排障），实现 GitHub Free 私有仓零定时分钟消耗，同时保留全链路 fail-closed 脱敏门禁。
  - 其余海外 VPS 可按需保留作独立 Staging/灾备热备或只读静态边缘，不用于轮换绕过上游风控。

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

- **早期公开部署 Issue 与服务器直编阶段（Issue #99 及之前）**：早期发布流程曾在公开仓库创建 `Release: deploy build-*` Issue 并记录主机回执；自 `v0.1.0` 发布治理起，公开 Issue 回归 Bug/Feature/上游监控本位，生产部署统一以经加密签名（OpenSSH Ed25519 与/或 SLSA v1）的 GitHub Release（`release-manifest.json`）为唯一事实源，运维回执归档至私有台账。
- **PHP-FPM 多池部署与本地 PHP Mock 验证**：Go 全量接管前的三池 PHP-FPM（公开解析池、内部叶子池、媒体池）配置说明及 `php -S` 本地网关验证记录已归档至 [HISTORY.md](HISTORY.md)。
