# 公网 npm 仅正式版；alpha/rc 仅本地源并复用发布前沿 build

状态：已接受（2026-12-18，GitLab #232 实现并合入）。**部分替代 [ADR 0025](0025-develop-alpha-tags-and-global-build.md) 的公网 alpha/rc 发布、交错与通道规则**（公网 stable 的全局单调 build 分配保留）；补充 [ADR 0024](0024-npm-registry-is-the-only-auto-update-source.md)（宿主 npm 唯一来源不变）、[ADR 0030](0030-release-meta-single-remote-authority.md)（release-meta 单远端权威不变）与 [ADR 0046](0046-solo-release-and-recovery.md)（公网仅 stable 与历史预发布恢复矩阵；正常 stable 一次确认、异常另授权保持不变）。本地/预发布同版本内容更新见 [ADR 0048](0048-local-prerelease-same-version-content-update.md)。

## 背景

2026-12-16 维护者决定（本机 `AGENT-RULES.md` 当时已记录，仓库文件尚未同步）：

1. **公网 npm 只发布正式版（stable）**；alpha、rc 不再发布到公网 npmjs，也不推会触发公网发布的预发布 tag。既有公网 alpha/rc 版本、tag、dist-tag 保留且不可删改。
2. **alpha/rc 仅本地源自测**：发布到经核准、长期运行的持久本机 Verdaccio；本地分支不推不合入、不打/不推 git tag、不触发 CI、不写 `release-meta`，只移动本地对应预发布通道（`alpha`/`rc`）与 `app`。
3. **本地源发版不占用全局发布 build 号**：不调用 `tools/next-build.mjs`、不写 `release-meta`；App 构建号复用当前公网发布前沿 build（例：2026-12-16 前沿 84，`3.4.3-alpha.N` 用 `3.4.3+84`）；下一次公网 stable 仍从下一全局号（85）分配。
4. 已发布历史版本/tag 不可变；真实宿主部署/重启与手机安装另需授权。

仓库原有 CI 与手册仍按旧 ADR 0025/设计稿支持 alpha→develop、rc→release 的公网 tag 发布，旧文档多处指引 alpha/rc 公网发布、CI 发布 alpha 或 `next-build` 给本地包分配 build。本 ADR 记录决定，并把公网边界落到受信 CI、本地源流程落到发布手册（GitLab #232）。

## 决策

### 1. 公网只接受正式版

- 公网 npm 发布入口（`.github/workflows/publish-npm.yml`，文件名沿用 Trusted Publisher 绑定）只允许**正式版插件 tag `vX.Y.Z`**。`on.push.tags: v*` 保持宽触发以免过滤造成静默跳过，但 publish job 在 checkout、构建、读取/写 `release-meta`、下载产物与任何 `npm publish` **之前**执行稳定版完整正则校验；alpha/rc/其它预发布 tag 一律 fail-closed（`public-stable-only`），畸形/非 tag 拒绝（`tag-version-invalid`），且不写入后续步骤可用的 `GITHUB_ENV`、不回显不可信输入。已发布双包的历史预发布 tag 重跑同样早拒。
- 正式版解析后仍须 kind 为 stable、`PLUGIN_TAG=latest`、tag 与 `package.json`/`pubspec`/精确 carrier 配对一致；ancestry 只校验 tag 提交可达于 `origin/release/v<core>` 且该分支 package core 匹配。删除 alpha→develop、rc→release 路径。
- `release-gate prepare` 会重写 `GITHUB_ENV` 的 tag/版本/通道坐标，因此在 prepare 后、构建与任何写动作前，独立步骤用**原始 push tag/ref** 复核稳定坐标（`TAG/TAG_KIND=stable/PLUGIN_TAG=latest/PLUGIN_VERSION/APP_VERSION/CARRIER_VERSION/固定 staging/BUILD`），不符以 `public-release-coordinate-mismatch` 拒绝。
- 公网 dist-tag 只允许 stable 按既有决策移动 `latest`（仅 move 前进，keep 不回退）与 `app`（仅 move 前进）；删除 workflow 内 alpha/rc 动态通道 move/staging/rm 分支，只清理固定 `app-staging`/`release-staging`；保留 staging 发布、防回退、verify-tags、arm/CAS、SRI、只读 fully-published 重跑与单人发布/恢复语义（ADR 0046）。人工兜底公网发布同样仅 stable。

### 2. alpha/rc 仅本地源发版

- 单独授权后，从干净 `develop`（或本次验证基线）建立本地 `local/...` 分支/工作树；版本/CHANGELOG 仅本地提交，**不推双远端、不合入 develop、不建/推 tag、不触发 CI、不写 `release-meta`**，不改公网通道。
- 只发布到经核准、长期运行的**持久本地 Verdaccio**（`docs/10-release.md` §12.2 以 `$LOCAL_REGISTRY` 占位，不写死私网地址/个人路径/密钥；不等于一次性临时演练 registry）；直连、作用域路由与 `publishConfig` 显式固定到本地源。
- 版本 `V` 仅 `X.Y.Z-alpha.N`/`X.Y.Z-rc.N`，载体 `V-app`；显式复用**当前公网发布前沿 build F**：`prepare-release --version V --build F --registry "$LOCAL_REGISTRY"`，**不调用 `next-build`、不分配/不占全局 build 号、不写 `release-meta`**；F 必须大于当前分支 pubspec 的 build；同一本地分支已 bump 到 F 后，下一次本地源发版须从干净基线新建本地分支。下一次公网 stable 仍按既有规则用 `next-build` 重新分配（`max(水位, 历史 tag build, 公网发布前沿)+1`）。
- 发布顺序先载体（`--tag app`）后插件（`--tag alpha|rc`），仅移动本地对应预发布通道与本地 `app`，不移动本地 `latest` 或其它通道；同版本不可覆盖/复用，部分失败停查不重发。仍须六门、正式签名构建、package-release 完整预检、实读 APK 身份/签名、下载核 SRI/字节/清单与隔离安装；证据与真机部署另授权。同 versionCode 覆盖与同版本内容更新边界见 ADR 0048。
- 具体步骤、停止条件与记录见 `docs/10-release.md` §12.2；`docs/06-install-run.md` §8.5 只给入口摘要。

### 3. 历史公网预发布只读、恢复矩阵与冻结

- 既有公网 alpha/rc 版本、tag、dist-tag 与 `release-meta` 的 legacyTags/legacyCarriers/intents **保持只读、不可变**：不删除、不降级/回退、不移动通道，无 unpublish 例外；历史 legacy 记录继续参与公网发布前沿计算。
- `release-policy`/`release-gate`/`release-recovery-evidence` 保留对 alpha/rc 版本/tag/意图的解析、只读 `verify-readonly` 诊断与离线演练（`--plugin-tag alpha` 仅模拟预发布标签语义）；这些能力**不是公网发布授权**，不强制全局禁用预发布解析。
- workflow_dispatch 恢复入口：stable 保持既有三动作与证据/授权门槛；历史公网预发布仅精确 `vX.Y.Z-(alpha|rc).N` 且**只允许 `terminate`** 进入既有证据门槛（仅台账 `record-intent --abandon` 结案，不经 publish、下载补发、arm、verify-tags 或通道/staging 写）；`resume-plugin`/`converge` 以 `public-prerelease-recovery-disabled` 拒绝；beta/preview 等其它预发布与畸形输入拒绝。plan 后独立步骤复核计划与原始输入矩阵，resume/repair prepare 后再次复核稳定坐标。
- 上线前须只读核对 GitHub 权威 `release-meta` 当前状态、在途运行与公网 dist-tags；若存在历史预发布 open/unknown 意图或冻结状态，不得用普通 dispatch 冒充修复或伪造 published/failed：先冻结并报告，已收敛只差关账等情形另获明确授权后按仅台账核验人工核销（保留身份、通道、证据与 CAS 审计），其余另案处理，不删意图/不降水位/不动冻结通道、不重跑旧入口。
- 旧 workflow 历史 SHA 的 rerun/旧 ref dispatch 不会自动获得新 YAML 早门；平台强化另属 #227，本决定不宣称撤销历史权限，禁止重跑旧发布入口。

### 4. 公开全局 build 与本地复用 build 的区别

- “发布 build 号”（全局单调 `+N`）仅用于公网 **stable**，由 `next-build` 从 `release-meta` 水位、历史 tag build 与公网发布前沿重新分配，不能手工猜号或预占。
- “复用 build”（本地源 alpha/rc）取当前公网发布前沿 F，不改水位/不推进前沿、不占后续全局号；本地源版本与失败不影响公网发布前沿。ADR 0048 的同版本内容更新只适用于预发布/本地配对（stable 仍须版本/build 前进）。

## 后果与边界

- 旧 `docs/design/alpha-release-global-build.md` 与 ADR 0025 中公网 alpha/rc 发布/交错/RC 不冻结规则不再作为操作口径；公网 stable 的全局单调 build 与 release-meta 权威继续有效；公网不再产生新的预发布版本，历史公网预发布只读保留。
- 仓库 CI 与文档已表达政策，但 `AGENT-RULES.md` 仍是本机不进库的规则文件；未来若改预发布/本地源，需同步本 ADR、发布手册与 workflow 测试。真实 GitHub Actions/OIDC/environment/runner、权威 release-meta 当前状态、真实持久 Verdaccio 与真机升级不在本地验证范围，须在受权上线/演练时核验（第一次 stable 发布前按 §3 核对历史意图）。
- 本地源文档未内置真实私网地址/凭据；操作者须按受控白名单配置 `$LOCAL_REGISTRY`。本地源同版本内容更新依赖 ADR 0048，且 Android 同 versionCode 覆盖是否允许由系统安装器决定。

## 考虑过的方案

- **继续允许 alpha/rc 公网 tag 发布**：拒绝；与 2026-12-16 维护者决定冲突，且需要持续维护公网预发布通道、交错 build 与恢复规则。
- **只在规则/手册中约定，不改 CI**：拒绝；误推预发布 tag 或历史 tag rerun 仍可能触发公网发布/移动通道，规则无法 fail-closed。
- **让 release-policy/CLI 全局拒绝预发布**：拒绝；历史台账、legacy、只读诊断与离线演练仍需解析 alpha/rc；公网授权边界放在受信 workflow，保留通用工具的历史只读兼容。
- **删除历史公网预发布 tag/版本/通道，或重置 release-meta**：拒绝；已发布版本不可变，删除/回退会破坏审计与已安装设备；只保留只读与冻结/另授权结案路径。
- **本地源也调用 next-build 占用全局号**：拒绝；本地自测会消耗/扰乱公网 build 前沿，违背“不占全局 build”的决定，且无法支持同版本内容更新测试（ADR 0048）。
