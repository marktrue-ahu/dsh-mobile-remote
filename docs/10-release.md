# 10 发布操作手册 — 从构建到正式发布

> 版本：v1.0 · 适用仓库：`dsh-mobile-remote`（插件 + Flutter Android App）
> 状态：本文件是**发布操作的唯一权威**。自 issue #232 起：**公网 npm 仅发布 stable 正式版**（`vX.Y.Z`；alpha/rc/其它预发布不发公网，仅本地源自测，见 §12.2）；历史公网预发布版本/tag/dist-tag 保留只读且不可变。预检与演练由 `dsh-mobile-app/tools/`/`tools/release/` 实现；公网正式发布由受信 workflow 执行（人工兜底仅 stable），本地源发版是本机单独授权的另一条本地流程，须按仓库授权流程执行。
> 本文件编号 10；Android 构建与排障全文并入[附录 A](#附录-aandroid-apk-构建与排障)，不再单独成篇。

## 目录

1. [适用范围与前置](#1-适用范围与前置)
2. [发布前检查](#2-发布前检查)
3. [版本 bump](#3-版本-bump)
4. [构建](#4-构建)
5. [预检](#5-预检)
6. [演练](#6-演练)
7. [试发布](#7-试发布)
8. [正式发布](#8-正式发布)
9. [发布后验证](#9-发布后验证)
10. [失败处理与回滚](#10-失败处理与回滚)
11. [记录与清理](#11-记录与清理)
12. [release-meta 初始化、迁移与全局 build](#12-release-meta-初始化迁移与全局-build)
- [附录 A：Android APK 构建与排障](#附录-aandroid-apk-构建与排障)

---

## 1. 适用范围与前置

### 1.1 三个术语（不得混用）

| 术语 | 英文 | 做什么 | 是否接触公共 npm | 何时跑 |
|---|---|---|---|---|
| **预检** | preflight | 离线校验本地产物与元数据（清单/APK/载体 tarball/构建记录/发布字段/离线 `npm pack --dry-run`） | 否 | 构建后、发布前 |
| **演练** | drill | 用**临时本地 registry** 真实跑一遍「发布 → 全新安装 → 载体发现 → 版本更新 → 失败路径」 | 否（只连 `127.0.0.1`） | 预检通过后、正式发布前。CI 链路在 tag 触发后由 workflow 执行；人工兜底链路须在本机发布前跑通 |
| **试发布** | canary publish | 向**真实 npm** 发**一次性包名**探针，验证真实 registry 的接收/体积/标签链路（与正式发布线无关，不能分发预发布/替代门禁，见 §7.1） | **是（需授权）** | 首次发版/大版本/链路变更时 |
| **本地源发版** | local release | 把 **alpha/rc** 插件与精确配对载体发布到**本机持久 Verdaccio**，供本地手机/宿主自测；**不是演练**（不销毁现场、不写 release-meta、不占全局 build、不推远端/不打 tag/无 CI），也不是公网发布 | 否（仅 `$LOCAL_REGISTRY`） | 本地 alpha/rc 自测，见 §12.2 |
| **复用 build** | shared frontier build | 本地源发版显式复用**公网发布前沿 build F**（`prepare-release --build F`），不调用 `next-build`/不占全局 build/不写 release-meta；仅 alpha/rc 本地版本可用 | — | §12.2 |

相关既有词汇：**发布清单**（`manifest.json`，配对权威）、**内容标识**（`plugin.contentSha256`）、**App 载体版本**（`X.Y.Z-app`，与插件精确配对的同包名载体版本）。演练另有两个演练子域词汇：**演练 registry**（临时本地 Verdaccio 实例）、**演练版本**（`9.9.<随机补丁号>`，载体对应 `9.9.<补丁号>-app`；纯 X.Y.Z，不占正式版本线）。本地源发版使用的**持久本地源**（长期运行的本机 Verdaccio）与**本地源发版**不是演练。术语详细定义见 develop 的 `CONTEXT.md`（决策记录只落 develop，不在本分支重复）。

> **通道分层（#232 / ADR 0024 / ADR 0048）**：公网 npm 只发布 stable 正式版（`vX.Y.Z` → 插件 `latest` + 载体 `app`）；alpha/rc 等预发布**仅本地源**（§12.2，本地 alpha/rc 与 app 通道）；历史公网预发布 tag/版本/dist-tag 保留**只读、不可变**，不能删除、降级或移动，也没有 unpublish 例外。

### 1.2 发布产物

一次正式发布形成以下产物（同一次发布、同一 HEAD）：

| 产物 | 位置 | 说明 |
|---|---|---|
| App APK | `<dist>/DSH-Remote-v<X.Y.Z>.apk` | 正式签名；清单 `app` 段描述它 |
| 主插件 tarball | `<dist>/dsh-mobile-remote-v<X.Y.Z>.tgz` | 由仓库根 `npm pack`；清单 `plugin` 段描述它 |
| 发布清单 | `<dist>/manifest.json` | schema 1；`app` + `plugin` 两段 + 顶层兼容镜像 |
| 载体 tarball | `<dist>/marktrue-dsh-mobile-remote-<X.Y.Z>-app.tgz` | 同包名 `X.Y.Z-app`；内含 APK + 清单 + 说明/许可；发布到 npm 的 `app` tag |
| 构建记录 | `<dist>/app-carrier.json` | 载体 tarball 的体积/哈希与两段身份；本地证据，不上传 |
| 发布交付（公网 stable） | npm registry（`latest` 与 `app` 通道） | 主插件 tarball 与载体 tarball（`<X.Y.Z>-app`，内含 APK + 清单）分别发布到 npm；**本链路不创建 GitHub Release**，APK 通过 npm 载体分发（逐字节一致以 `dist.integrity` 校验）；历史公网 `alpha`/`rc` 通道只读保留 |
| 本地源产物（alpha/rc，§12.2） | 本机持久 Verdaccio（`$LOCAL_REGISTRY`） | 主插件 `<V>.tgz` 发布到本地对应 `alpha` 或 `rc` 通道，载体 `<V>-app` 发布到本地 `app`；仅本地自测，不写公网/不写 release-meta，不占全局 build |

### 1.3 环境前置

| 依赖 | 要求 | 检查命令 |
|---|---|---|
| Node.js | ≥ 22.15（仓库开发基线 v24） | `node --version` |
| npm | 11.x | `npm --version` |
| pnpm | 11.x（演练安装用） | `pnpm --version` |
| Verdaccio | **6.10.6**，全局安装（演练用一次性；本地源发版用长期运行的本机持久实例，地址以 `$LOCAL_REGISTRY` 提供） | `verdaccio --version` / 本机 registry 可达 |
| Flutter/Android SDK | 构建 App 时（见附录 A） | `flutter doctor -v` |
| Git 工作区 | 发布 HEAD 干净；分支/版本经授权 | `git status --short` |

安装演练依赖（只装一次，脚本不会自动安装；**仅在本机跑演练时需要**，CI 默认链路由 workflow 安装）：

```bash
npm i -g verdaccio@6.10.6
verdaccio --version   # 应输出 6.x
```

npm 全局前缀需可写（本机为 `~/.local`，已验证可用）；若 `EACCES`，先修 `npm config get prefix` 的权限，不要用 `sudo` 混装用户级工具。

### 1.4 六条硬规则

1. **公共版本号不可回收**：同一包名同一版本一旦发布，内容不可变、不可覆盖；发布失败/内容有误只能申请**新版本**重来。
2. **先载体、后插件**：载体 `X.Y.Z-app` 必须先发布成功并可解析，再发布主插件 `X.Y.Z`（发布窗口内主插件 404 属预期 fail-closed）。
3. **正式发布前必须演练通过**：`npm-drill` 演练失败一律阻断正式发布（本地工作流规则同步此门禁）。执行主体按发布方式：CI 默认链路在 CI 内执行（见 §2「演练门禁」/§8），人工兜底链路在本机执行。
4. **公网仅正式版、预发布仅本地源**：公网 npm 只接受 stable 正式版 tag `vX.Y.Z`（只允许落在对应 core 的 `release/vX.Y.Z` 可达提交，CI 只校验**可达性**，不声称“tag 来自哪条分支”）；alpha/rc/其它预发布不发公网、不移动公网通道（历史公网预发布 tag/版本/dist-tag 保留只读、不可变）。alpha/rc 自测走本地源（§12.2：本地 `local/...` 分支、不推双远端、不打 tag、无 CI、不写 release-meta）。
5. **发布 build 号全局单调（仅公网正式版）**：公网 stable 的 `+N` 由全局分配规则决定（`github/release-meta` 水位 + 历史 tag + 发布前沿 +1），不是某条分支的本地计数器；发布前必须用 `tools/release/next-build.mjs --remotes github` 分配、`tools/release/prepare-release.mjs` 原子 bump。本地源 alpha/rc 复用当前公网发布前沿 build F，不调用 `next-build`、不占/不推进全局 build。
6. **发布政策记录唯一权威**：迁移水位、legacy tag 白名单、legacy carrier 核验映射与发布意图都在受保护分支 `release-meta` 的 `build-policy.json`；**唯一权威在 GitHub（`github/release-meta`），不要求 GitLab `origin` 存在镜像**，缺失/非法 fail-closed，分支内副本不作为依据。

### 1.5 发布政策记录（`release-meta`）与全局 build 分配（issue #43）

自 issue #43 合入起，发布政策从「各分支本地递增 build + tag 只打 release」切换为：

- **公网仅 stable、tag 只在 release 线**：公网发布 tag `vX.Y.Z` 只允许落在 `release/vX.Y.Z` 可达提交上（CI 用 `git merge-base --is-ancestor` 校验，不声称 Git 不存在的“来源分支”语义）；alpha/rc 等预发布不发公网，只能本地源发版（§12.2）。历史公网预发布 tag/版本/通道保留只读，不删除/不改写。
- **发布 build 号全局单调**：`next = max(release-meta.watermark, 历史 tag build, 发布前沿) + 1`；发布前沿 = npm 上已发布 carrier 的 `appVersion` build 与 `legacyCarriers.appBuild` 的最大值。工作区 pubspec、未发布 tag、设备安装记录都不构成发布前沿。
- **全局权威是受保护分支 `release-meta` 的 `build-policy.json`**（`schema`、`watermark`、`legacyTags`、`legacyCarriers`、发布意图），**唯一权威在 GitHub（`github/release-meta`）**：本机分配端用 `node tools/release/next-build.mjs --remotes github` 只校验该远端；CI（`origin`=GitHub）读取自己的 `origin/release-meta`。**分支内同名文件只是提案镜像，不是分配或校验依据**；缺失、非法一律 fail-closed。GitLab 上可能残留历史 `release-meta`（停在某个旧提交），它是**历史快照、不是权威**，不要用同步它来“修复”发布状态。
- **发布意图（仅公网 stable）**：每次公网发布在提交 npm publish 之前，把 tag / 插件与 carrier 版本 / build / 期望 integrity / 状态 `submitted` 写入 release-meta；确认可见后标记 `published`。提交后无法确认可见性（E409/staged、轮询超时、响应丢失）时标记 `unknown`，阻断后续发布与通道移动，必须人工查询 registry 后恢复；**不得把超时当作“确定未发布”，不得删除 tag 重新分配**。本地源 alpha/rc 发版不写 release-meta、不产生发布意图；历史公网预发布意图保持只读/冻结（§10.3）。
- **迁移水位**：迁移时 `watermark = 32`（develop 当前 build），历史 8 个 tag 进入 `legacyTags`，8 个已发布 carrier 逐一登记 `legacyCarriers`（3 个缺顶层 `appVersion` 的旧 carrier 必须下载 tarball、按 `dist.integrity` 校验后读内嵌清单/APK build）。初始化/校验命令见 §12。
- **app / latest 指针只前进**：`app` 按 carrier 的**配对插件版本**（剥离 `-app`）比较，只有候选更新才移动；`latest` 只有 stable 可前进（决策 move 才移动，keep 不回退）。历史公网 `alpha`/`rc` 等预发布通道保留只读，workflow 不移动/不清理；本地源通道与公网无关（§12.2）。
- **历史公网预发布不可变**：既有 `vX.Y.Z-(alpha|rc).N` 公网版本/tag/dist-tag 保留只读；公网 publish 对任何预发布 tag（含已发布重跑）在 checkout 前早门拒绝。历史异常只允许证据化 `terminate`（仅台账）并冻结，不删 tag、不降水位、不移动冻结通道（§10.3）。公网 stable 发布不再与 alpha/rc 交错；本地源 alpha/rc 自测复用 build 前沿、不占全局 build（§12.2），同版本内容更新边界见 ADR 0048/§12.4。

工具：`node tools/release/next-build.mjs --remotes github`（公网 stable 只读分配；必须带 `--remotes github`，否则脚本按默认 `origin + github` 双远端校验并以 `release-meta-diverged` fail-closed）、`node tools/release/prepare-release.mjs`（原子 bump；本地源 alpha/rc 显式 `--version V --build F --registry "$LOCAL_REGISTRY"`）、`node tools/release/release-gate.mjs`（CI 判定/发布意图/指针校验/BUILD 与 manifest 断言）、`node tools/release/release-meta-bootstrap.mjs`（迁移种子与校验）。所有 git/npm 外部命令都有界超时（挂起会以稳定 reason fail-closed，如 `npm-metadata-unavailable` / `git-metadata-unavailable`）。

---

## 2. 发布前检查

按顺序执行；任一项不满足即停止，不放行发布。

> **CI 默认链路的时间顺序**：本表大部分项在推 tag **之前**完成。其中「演练门禁」一项的 CI 分支由 workflow 在 tag 触发后执行、失败在实际 `npm publish` 之前阻断——它**不阻塞**授权与推 tag，属未来时点的门禁而非前置条件。人工兜底链路则必须在本机预跑演练后才能发布。

- [ ] **先读发布政策记录（公网 stable 流程）**：`git fetch --multiple --tags origin github` 后运行 `node tools/release/next-build.mjs --remotes github`，必须 `RESULT: PASS`；输出 next build 与 release-meta 的 watermark/发布前沿一致。权威记录只在 `github/release-meta`：一是**必须带 `--remotes github`**（不带时脚本默认要求 `origin + github` 一致，会以 `release-meta-diverged` fail-closed）；二是 **GitLab 上可能残留历史 `release-meta`，是旧快照不是权威，不要求两端一致**。缺失/存在未关闭发布意图 → 停止。
- [ ] 公网发布规划中的插件版本 `<X.Y.Z>`（stable）与载体版本 `<X.Y.Z>-app` 都未在 npm 上占用；`node tools/release/prepare-release.mjs` 会用只读 `npm view` 预检。stable tag 必须落在对应 `release/vX.Y.Z` 可达提交上；alpha/rc 等预发布不得走公网 tag/CI（本地源自测见 §12.2，使用 `$LOCAL_REGISTRY` 独立核对占用）。
- [ ] `latest` 语义：公网只有 stable 可移动 `latest`（决策 move 才前进、keep 不回退）；历史公网 `alpha`/`rc` 等预发布通道保持原值只读，不删除/改名/回退；不为满足规则自动发布 stable。`3.2.3-rc.1` 等仅为历史迁移示例，不是当前状态。
- [ ] 若本次是**本地源 alpha/rc 自测**而非公网发布：不要走本节的公网 tag/release-meta/next-build 流程；按 §12.2 单独授权、从干净 develop 建本地 `local/...` 分支/工作树、复用公网发布前沿 build F、不推/不打 tag/无 CI/不写 release-meta。
- [ ] 当前分支与 HEAD 符合发布授权；`git status --short` 干净（或仅有不影响产物的明确变更）。
- [ ] 版本配对一致（见 §3 校验命令）：根 `package.json` 的插件完整版本、App `pubspec.yaml` 的 `X.Y.Z+N`（core 必须匹配插件）、根 `package.json` 精确载体别名（`<插件完整版本>-app`）。
- [ ] `CHANGELOG.md` 已写本次发布条目（清单 `notes` 取最新 `##` 条目全文，缺条目构建会失败）。
- [ ] 门禁测试通过（**局部子 shell + 统一隔离变量；禁止在运行中 profile 的 HOME 下跑**）：
      ```bash
      # fail-fast：Node 非零即整体失败（不会再跑 Flutter）；flutter analyze 非零不会跑 flutter test。
      # 失败时保留 GATE_HOME 作为证据（不自动删除；确认无用后再手动清理）。
      (
        set -euo pipefail
        GATE_HOME="$(mktemp -d)"
        printf 'GATE_HOME=%s\n' "$GATE_HOME"
        export HOME="$GATE_HOME" DSH_HOME="$GATE_HOME/.dsh"
        export XDG_CONFIG_HOME="$GATE_HOME/.config" XDG_CACHE_HOME="$GATE_HOME/.cache"
        export XDG_DATA_HOME="$GATE_HOME/.local/share" npm_config_cache="$GATE_HOME/.npm-cache"
        export PUB_CACHE="$GATE_HOME/.pub-cache"
        # 覆盖 test/*.mjs 与 test/*.js（package.json 没有 npm test 脚本；根目录只有
        # release:carrier:check；node --test 直接跑全部顶层 .test.mjs/.js）
        node --test test/*.mjs test/*.js
        ( cd dsh-mobile-app && flutter analyze && flutter test )
      )
      ```
      > 为什么：部分 HTTP 夹具会真实调用插件 `apply()`，插件启动逻辑按 `homedir()` 读取并收敛
      > 更新事务；只隔离工作区或只设 `DSH_HOME` 不足以隔离这一读写链，Flutter 还会读取
      > `XDG_CONFIG_HOME`/`PUB_CACHE`。统一 `export` 让 Node 与 Flutter 子进程共用同一临时根；
      > `set -euo pipefail` 保证前一步失败不会继续执行后续门禁。
- [ ] 构建机环境就绪（附录 A）；签名 keystore 已备份、未丢失。
- [ ] 演练门禁（按发布方式执行）：
  - 走 **CI 默认链路**：演练由 workflow 在 tag 触发后于 CI 内执行（workflow 安装 Verdaccio 后运行 `package-release.sh --drill`，失败即阻断，无 continue-on-error）。**本检查项不在推 tag 前阻塞**：它是由 workflow 在未来执行的发布前门禁，失败会在实际 `npm publish` 之前阻断。因此本机推 tag 前无需预跑演练、无需本机 Verdaccio。
  - 走 **人工兜底链路**：本机需就绪 `verdaccio --version`，并先在拟发布的本地 `<dist>` 上跑通 §6 演练（`RESULT: PASS`），再执行 `npm publish`。
- [ ] 已取得本次**发布授权**（试发布与正式发布均需授权；本手册不代授权）。
- [ ] 发布窗口内不再 rebase/改版本/重打产物；发布记录人、时间、版本已登记。

---

## 3. 版本 bump

公网正式发布的插件版本必须为 stable `X.Y.Z`；App 版本为 `X.Y.Z+N`，其 core 必须与插件 core `X.Y.Z` 相同，`+N` 只增不减以防 Android 降级。载体版本始终是**插件完整版本追加 `-app`**（公网 stable 即 `X.Y.Z-app`）。**alpha/rc 等预发布仅本地源发版**（§12.2），其版本格式为 `X.Y.Z-alpha.N`/`X.Y.Z-rc.N`、载体 `<插件完整版本>-app`，并使用显式 build F 复用公网前沿（不调用 `next-build`）。**不要手工逐处改版本号**（容易漏掉精确 carrier alias，导致发布预检失败）。公网流程统一用工具：

```bash
# 1) 只读分配全局下一个 build（读 github/release-meta + 历史 tag + npm 已发布 carrier）
#    必须带 --remotes github：release-meta 只在 GitHub 保留；不带该参数时脚本默认要求
#    origin + github 双远端一致，会以 release-meta-diverged fail-closed。
node tools/release/next-build.mjs --remotes github   # 期望 RESULT: PASS，并记录 next build

# 2) 原子 bump：package.json version + 精确 carrier alias + pubspec + CHANGELOG 骨架
node tools/release/prepare-release.mjs --version X.Y.Z --build <next>
git diff --check

# 本地源 alpha/rc 自测（非公网）：显式复用公网前沿 build F、显式本地 registry；
# 不调用 next-build、不写 release-meta，详见 §12.2：
# node tools/release/prepare-release.mjs --version "V" --build "F" --registry "$LOCAL_REGISTRY"

# 3) 填写 CHANGELOG 的「变更」正文（清单 notes 取最新 ## 条目全文），然后跑门禁
```

`prepare-release.mjs` 一次写入并校验：根 `package.json` 的 `version` 与 `optionalDependencies["@marktrue/dsh-mobile-remote-app"] = "npm:@marktrue/dsh-mobile-remote@<插件完整版本>-app"`、`dsh-mobile-app/pubspec.yaml` 的 `version: X.Y.Z+N`（core 与插件一致、build 必须大于当前值）、`CHANGELOG.md` 骨架；并跑 `exactCarrierAliasChecks` 与只读 npm 占用检查。任一步失败不会留下半更新。

校核（任一项不通过不得继续）：

```bash
node -e '
const p=require("./package.json");
const alias=p.optionalDependencies?.["@marktrue/dsh-mobile-remote-app"];
const want=`npm:${p.name}@${p.version}-app`;
if(alias!==want) throw new Error(`载体别名不精确: ${alias} != ${want}`);
console.log("version:",p.version,"alias:",alias);
'
grep -nE '^version:' dsh-mobile-app/pubspec.yaml
head -20 CHANGELOG.md
```

禁止：改已发布版本的任何字节；用 `latest`/范围写载体别名；只为让演练通过而改版本号；公网 stable 绕过 `next-build` 自行猜一个 build（本地源 alpha/rc 必须按 §12.2 显式复用公网前沿 F，不能自行猜号）。

---

## 4. 构建

构建/签名/代理/Gradle/缓存/排障的完整细节在[附录 A](#附录-aandroid-apk-构建与排障)。本章只给发布流程需要的最短路径。

### 4.1 一条命令产出全部发布产物

```bash
# 清场：确保 dist 内没有别的版本残留（只删本地产物目录，不影响仓库源码）
rm -rf dsh-mobile-app/dist

# 构建 APK（若已有正式签名 APK 可跳过，见附录 A.3）
cd dsh-mobile-app
flutter pub get && flutter analyze && flutter test
flutter build apk --release
cd ..

# 打包：APK + 主插件 tgz + 完整配对清单 + App 载体 + 发布预检（fail-closed，含本地严格校验）
bash dsh-mobile-app/tools/package-release.sh
```

产物在 `dsh-mobile-app/dist/`（见 §1.2）。脚本行为：先 `npm pack` 主插件，再由 tgz + APK 生成清单，最后打载体并跑**离线预检**；任何一步失败即非零退出，不产出可发布产物。

> 本脚本**不写**主机更新目录（人工区）：`UPDATE_DIR` 已于 issue #113 退役，传入即在写任何产物前 fail-closed 退出 1；自动更新的候选与包只来自 npm（ADR 0024）。人工区只在应急手工兜底时由人工放置完整清单（见 §10.3 末尾），正式发布前确认目标目录，不要在宿主运行中重启验证时误清。

### 4.2 测试 manifest（已于 issue #113 退役）

`MANIFEST_VERSION` / `ALLOW_TEST_MANIFEST_VERSION` 假版本清单路径已退役：这类清单会写出与 APK 实际身份不符的版本，`package-release.sh` 现在对这两个变量 **fail-closed 退出 1**（不写任何产物）。重复验证自动更新：公网正式版走 `next-build` 分配更高 build → `prepare-release` 原子 bump → 经受权推 stable tag 由 CI 发布；本地 alpha/rc 自测按 §12.2 复用公网前沿 build 并发布到本地源（不调用 `next-build`、不占全局 build）；不联网复现「安装 → 更新」链路用 §6 演练（`tools/release/npm-drill.mjs`；其 `--plugin-tag alpha` 仅模拟预发布标签语义，不代表公网允许预发布）。

> 分支侧文档只保留构建最短路径与排障附录；App 架构、安装、重建等日常说明仍看 `docs/06-install-run.md`。

---

## 5. 预检

预检 = **离线**校验，不联网、不发布、不写盘（`npm pack --dry-run`）。两层：

### 5.1 发布前预检（载体 npm 发布字段 + 产物一致性）

```bash
node dsh-mobile-app/tools/publish-carrier-check.mjs dsh-mobile-app/dist
# 或：npm run release:carrier:check -- dsh-mobile-app/dist
# 或：bash dsh-mobile-app/tools/package-release.sh --check-only dsh-mobile-app/dist
```

校验内容：载体发布元数据（`private=false`、`publishConfig.access=public`、`publishConfig.tag=app-staging` 且非 latest——**裸 `npm publish` 只落 staging，不移动消费者 `app` 通道**，app 只能由发布方案里显式的 `--tag app` 移动、`files` 含 APK 与 `manifest.json`、version=`X.Y.Z-app` 且与主包版本配对、license/description/repository 齐备）；主包精确别名；清单 ↔ APK ↔ 构建记录 ↔ 载体 tarball 的 size/sha256；`npm pack --dry-run` 打包内容恰为 APK + 清单 + README + LICENSE + package.json。

输出逐条 `PASS/FAIL`；失败行带稳定 reason（如 `carrier-publish-tag-not-staging`），结尾 `RESULT: FAIL` 且退出码非 0。

### 5.2 清单严格校验（发布目录内部一致性）

```bash
node dsh-mobile-app/tools/verify-update-manifest.mjs dsh-mobile-app/dist \
  --require-carrier --package-json package.json
```

含发布顺序前置、APK 内部版本实读（环境有 `aapt`/`aapt2` 时）、载体字段红线、tgz 运行时闭包等。

预检不通过 = 停止；修产物或版本后从头构建，**不要手工改 dist 内任何文件**。

---

## 6. 演练

> 工具位置约定：**发布插件的工具在仓库根 `tools/release/`**（演练 `tools/release/npm-drill.mjs`，发布库在 `tools/release/lib/`）；
> **发布 App 的工具在 `dsh-mobile-app/tools/`**（APK 构建、载体打包、发布预检、
> `package-release.sh`）。演练属于插件发布，因此位于根 `tools/release/`。


演练用临时本地 registry 完整预演发布与安装链路，**不接触公共 npm、不消耗任何公共版本号**。演练通过是正式发布的前置门禁；CI 默认链路由 workflow 在 CI 内执行该演练，人工兜底链路需在本机对拟发布产物先跑通。

### 6.1 前置

- 全局安装 Verdaccio（§1.3）；脚本只检查并提示，不自动安装。
- 已构建好的发布目录（§4）；或加 `--build` 让演练先跑一次发布构建。
- 演练本身不需要手机、不需要桌面版 GUI；预算 < 10 分钟。

### 6.2 命令

```bash
# 完整演练（默认 --phases all；自动起临时本地 registry，退出销毁现场）
# 稳定版默认插件 tag=latest；--plugin-tag alpha 仅用于模拟预发布打包/标签语义（与公网发布无关：
# 公网不发 alpha/rc；本地源发版见 §12.2）。载体包内默认 tag=app-staging，演练用显式 --tag app
# 移动临时 registry 的 app 通道（绝不 latest），latest 不因此移动。
node tools/release/npm-drill.mjs --dist dsh-mobile-app/dist --plugin-tag alpha

# 只做离线预检阶段（不联网、不需要 Verdaccio）
node tools/release/npm-drill.mjs --dist dsh-mobile-app/dist --phases preflight

# 只跑某几段调试（更早的阶段作为静默前置自动执行；更晚的未选中阶段不执行）
node tools/release/npm-drill.mjs --dist dsh-mobile-app/dist --phases publish,install --plugin-tag alpha

# 复用已有 registry（CI/调试；默认只允许本机/私网地址，远端需 `DRILL_ALLOW_REMOTE_REGISTRY=1` 显式放行；低上限实例仍由脚本本机启动）
# R1 续：只迁移**受检 registry 路径**需要的凭据（同 host 其他路径不迁移）；每次 npm publish
#        的 argv 同时固定 --registry 与单参数 --@<scope>:registry=<受检URL>，并在投影时受控
#        改写包内 publishConfig 的 registry 路由；发布前用专用配置自检实际生效路由。
node tools/release/npm-drill.mjs --dist dsh-mobile-app/dist --registry http://127.0.0.1:4873 --plugin-tag alpha

# 保留现场（工作目录、registry 存储、全部日志）
node tools/release/npm-drill.mjs --dist dsh-mobile-app/dist --keep

# 演练前先构建（等价先跑 package-release.sh）
node tools/release/npm-drill.mjs --dist dsh-mobile-app/dist --build

# 与发布脚本集成（两步都要显式请求；默认构建流程不会自动跑演练）
bash dsh-mobile-app/tools/package-release.sh --drill           # 正常构建后追加演练，失败即阻断
bash dsh-mobile-app/tools/package-release.sh --drill-only      # 只演练已有 dist（不构建、不发布）
```

> 维护者/CI：默认测试套件用 `--phases preflight` 覆盖离线 CLI 契约（不联网、不需要 Verdaccio）；
> 完整五阶段演练用 opt-in 开关：`NPM_DRILL=1 node --test test/npm-drill-e2e.test.mjs`。

CLI 契约：

| 参数 | 含义 |
|---|---|
| `--dist <dir>` | 发布产物目录（默认 `dsh-mobile-app/dist`） |
| `--phases <list>` | `preflight,publish,install,discover,update,failure` 或 `all`；默认 `all` |
| `--plugin-tag <tag>` | 主插件演练 dist-tag；默认 `latest`，prerelease 用 `alpha` 等专用 tag；载体包内默认 `app-staging`，演练发布用显式 `--tag app` 移动消费者通道 |
| `--registry <url>` | 复用已有 registry（跳过启动正常实例） |
| `--keep` | 保留演练现场（默认成功后销毁临时现场） |
| `--build` | 演练前先执行发布构建 |
| `-h/--help` | 帮助 |

### 6.3 五阶段与 20 条断言

| 阶段 | 断言 | 验收内容 |
|---|---|---|
| **发布**（publish） | A1–A4 | A1 registry 存活；A2 插件发布成功且可查询；A3 载体发布成功，`app`→载体，主插件由 `--plugin-tag` 指定的 tag→插件；预发布时 `latest` 不得被移动；A4 重复发布同版本被拒 |
| **全新安装**（install） | A5–A10 | A5 全新隔离 HOME + 新 profile 安装主插件成功；A6 载体别名目录存在；A7 别名目录 `package.json` 的真实 name/version 正确且带 `dsh.appCarrier` 标记；A8 载体内 APK size+sha256 与清单一致；A9 只在顶层 `snapshots:` 段内、快照直接层级读取 `optionalDependencies` 的**精确映射**（离开该段即停止；拒绝越界层级/嵌套/重复键/仅注释命中）；A10 `.modules.yaml` 的 `hoistedLocations[载体]` 必须是 `string[]`，落点规范化后**严格等于** `node_modules/<别名>`（拒绝任意前缀/后缀与 `..` 越界；绝对路径按已知 profile 根解析） |
| **真实布局发现**（discover） | A11–A13 | A11 实际安装布局下载体发现返回 found 且来源为插件自身作用域；A12 载体清单 App 版本的**构建号**与发布目录清单一致、APK 身份（file/size/sha256）一致（语义版本被投影为演练版本）；A13 以**实际安装目录中的载体清单**为 expected，要求安装后插件内容标识等于该清单 `plugin.contentSha256`，且载体发现返回 `pluginContent.matches === true`、随包清单身份与本次投影一致 |
| **版本更新**（update） | A14–A16 | A14 用指定主插件 tag 发布第二对新版本，载体 tag 仍为 `app`，预发布时 `latest` 不得被移动；A15 原安装更新成功，别名目录版本变为新载体版本；A16 旧载体被替换，再次发现得到新版本 |
| **失败路径**（failure） | A17–A20 | A17 只发插件不发载体：先核验实际安装的插件版本=pluginOnly 且 `optionalDependencies` 精确指向**未发布**的载体版本；再要求 registry 返回**结构有效**的 packument（同名、`versions` 为非数组对象、能看到刚发布的 pluginOnly）且其中不含该载体版本（坏形状一律 `drill-carrier-absence-check-failed`）；最后断言安装不报错但别名目录缺失、发现结果为「载体未安装」；A18 载体发布元数据不合规（坏夹具把 `publishConfig.tag` 改成 `latest`）时预检以 staging 契约的两个稳定 reason（`carrier-publish-tag-not-staging` + `carrier-publish-tag-latest`）失败；A19 版本配对错误时预检以稳定 reason 失败；A20 低上限（10mb）registry 发布大体量载体失败——只认 npm **结构化错误码** `npm error code E413`，不扫描任意文本里的裸数字 |

离线阶段 `preflight`（`--phases preflight`）另有辅助断言：P1 在**投影之前**校验源产物不变量（解包真实插件 tgz → name/version 与源清单一致、`optionalDependencies` 含精确别名、用真实包内容实算内容标识并与清单比对、再对**源 dist** 跑发布预检；失败 reason 为 `drill-source-*`，不得进入投影）；P2 演练版本命名合法。默认测试套件只跑该离线阶段，不联网。setup 阶段另有 S2：scope 从**已校验的源包名**推导；用与发布相同的 npm 配置执行 `npm config get registry` / `npm config get @<scope>:registry`，两者都必须等于受检地址；同时记录投影包内 `publishConfig` 路由改写数与同 host 其他路径凭据未迁移数（发布 argv 另以单参数 `--@<scope>:registry` 固定作用域路由）。

### 6.4 演练版本与隔离

- 演练版本：`9.9.<随机补丁号>`，载体对应 `9.9.<补丁号>-app`；第二对版本用**不同补丁号**；跨次运行互不冲突，也不会被误认为正式版本。
  > 演练把**分发身份**投影到独立的稳定版 `9.9.x`，保留源 APK 字节与 build 号；源 prerelease 本身仍须先通过预检。完整演练覆盖安装/载体发现/更新与失败路径；用 `--plugin-tag alpha` 时还会验证临时 registry 中 `alpha`→主插件、`app`→载体，且 `latest` 不变——这只是**离线/临时演练语义**，公网发布仅 stable、不发 alpha/rc；本地源发版（§12.2）才使用持久本地 `alpha`/`rc` 与 `app` 通道。
- 演练 registry：临时 Verdaccio，`127.0.0.1:<随机空闲端口>`，数据目录在仓库外；正常实例 `max_body_size: 200mb`；失败路径另起 10mb 上限实例复现 E413；无 uplink，不代理公共源。
- 演练 HOME/安装目录：独立临时目录，不影响本机 `~/.dsh`、运行中 profile 与 pnpm store。
- 演练退出：默认销毁临时 registry 与安装现场；失败时保留证据目录（便于贴 issue）。`--keep` 保留全部现场。

### 6.5 输出、记录与 reason

- 逐条 `PASS/FAIL`（失败行带 `[reason:drill-*]`）+ 阶段摘要 + `RESULT: PASS|FAIL` + `REASONS:` + `EVIDENCE:`（证据目录）+ 退出码非 0 即失败。
- 运行记录：`<状态目录>/drill/<UTC时间>-<演练版本>/run.json`（阶段/断言/结果/reason/耗时、`pluginTag`）+ registry 与包管理器日志。状态目录默认 `~/.dsh/mobile-remote/drill`（可用 `DSH_DRILL_STATE_DIR` 覆盖）。
- **reason 契约同源**：drill 断言的预检 reason（如 A18 的 `carrier-publish-tag-not-staging` / `carrier-publish-tag-latest`）必须与 `dsh-mobile-app/tools/publish-carrier-check.mjs` 的输出词表一致。改预检 reason 时**必须同步更新 drill 期望**（`tools/release/lib/npm-drill/phases.mjs` 引用 `projection.mjs` 导出的共享常量）；本地 `node --test test/npm-drill-preflight-reason.test.mjs` 会在不依赖 Verdaccio 的情况下钉住该契约（issue #223）。
- 常见 reason：`drill-registry-not-installed`（未装 Verdaccio）、`drill-registry-start-failed`、`drill-registry-not-allowed`、`drill-registry-scope-mismatch`（实际生效的 registry/scope 路由不等于受检地址）、`drill-source-plugin-metadata-mismatch` / `drill-source-optional-alias-missing` / `drill-source-content-digest-mismatch` / `drill-source-artifact-mismatch`（源产物不变量）、`drill-publish-failed`、`drill-dist-tag-mismatch`、`drill-install-failed`、`drill-carrier-alias-missing`、`drill-lockfile-alias-missing` / `drill-hoisted-mapping-missing`（布局结构）、`drill-plugin-digest-mismatch` / `drill-installed-carrier-manifest-mismatch`（安装后清单/摘要）、`drill-plugin-only-metadata-mismatch` / `drill-missing-carrier-unexpectedly-present` / `drill-carrier-absence-check-failed`（缺载体降级前置与缺失证明）、`drill-e413-not-reproduced` 等；完整词表见脚本头部注释。

### 6.6 失败时

1. 看证据目录下日志：`verdaccio-*.log`、`npm-publish-*.log`、`pnpm-*.log`。
2. 修代码/产物/环境后**重新构建**再跑；不要手工改 registry 数据或安装目录绕过断言。
3. 演练失败不得进入正式发布；若失败原因属于工具缺陷，先在分支修复并补测试。

---

## 7. 试发布

> **需授权**：试发布会向真实 npm 发布内容。未经明确授权不得执行。本手册不实现自动化。

目的：验证公共 npm 的**真实接收能力**（体积/请求体上限、认证、dist-tag 机制、镜像可取性）——这些是本地演练覆盖不到的。试发布是**真源补充**，不能替代 §5 预检与 §6 演练。

> **与演练门禁及发布线的关系（#232）**：
> 1. **公网发布线仅 stable 正式版**：经受权推送 `vX.Y.Z`（对应 `release/vX.Y.Z` 可达）触发 [`publish-npm.yml`](../.github/workflows/publish-npm.yml)；CI 在 checkout 前早门只接受 stable tag（alpha/rc/beta/畸形/非 tag 直接 `public-stable-only`/`tag-version-invalid` 拒绝，零写入），prepare 后另有写前坐标复核（`public-release-coordinate-mismatch`）；`alpha`/`rc` 等预发布**不再有公网发布线**，历史公网预发布 tag/版本/通道只读保留。
> 2. **本地源 alpha/rc 自测**：见 §12.2；只发本机 `$LOCAL_REGISTRY`（`alpha` 或 `rc` + `app`），不经过公网 workflow、不写 release-meta、不占全局 build。它**不是**本节的试发布。
> 3. **一次性包名探针**（§7.1，可选）：人工执行 `npm publish` 到真实 npm，与正式发布线/本地源发版均无关，**不经过 CI 演练**，不能替代 §6 演练门禁，也不能用来分发预发布或绕过 stable-only 政策；执行前按 §7.1 取独立授权，并先满足本机演练要求（如走人工兜底链路）。
>
> 公网 workflow 对 stable 的检查：`vX.Y.Z` 身份/精确 carrier alias/pubspec 配对、stable 可达性（`release/v<core>` 且分支 core 匹配）、release-meta 权威记录、已发布状态判定与 build 前沿、写前坐标复核、发布意图/unknown、app 与 latest 先比较后移动（latest 仅 move 时前进）、固定 staging 清理。**历史 `alpha`/`rc` 通道不由 workflow 移动/清理**。所有真实公网发布会话必须由本手册的授权流程触发，不能绕过 workflow 的 fail-closed 校验。

### 7.1 一次性包名探针（可选的公共源接收验证）

```bash
# 需授权后人工执行。准备阶段任何失败都必须中止（publish 调用次数为 0）。
(
  set -euo pipefail
  # APK 路径：显式参数优先；否则按当前版本推导（也可显式传：bash ./probe.sh <apk>）
  APK="${1:-dsh-mobile-app/dist/DSH-Remote-vX.Y.Z.apk}"
  test -s "$APK" || { echo "APK 缺失或为空：$APK" >&2; exit 1; }
  PROBE_NAME="@marktrue/dsh-mobile-remote-probe-$(date -u +%Y%m%d%H%M%S)"
  PROBE_DIR="$(mktemp -d)"
  cp "$APK" "$PROBE_DIR/" || { echo "复制 APK 失败" >&2; exit 1; }
  cat > "$PROBE_DIR/package.json" <<EOF
{ "name": "$PROBE_NAME", "version": "0.0.1", "description": "one-off npm reception probe", "license": "MIT", "files": ["$(basename "$APK")"] }
EOF
  # 用 npm pack 的 JSON 输出定位**唯一** tarball（不用通配符；pack 失败即退出）。
  PACK_JSON="$( cd "$PROBE_DIR" && npm pack --json --pack-destination "$PROBE_DIR" )"
  TGZ_NAME="$( printf '%s' "$PACK_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s);if(!Array.isArray(a)||a.length!==1)process.exit(2);process.stdout.write(a[0].filename);});' )"
  test -n "$TGZ_NAME" && test -s "$PROBE_DIR/$TGZ_NAME" || { echo "npm pack 未产出唯一 tarball" >&2; exit 1; }
  TGZ="$PROBE_DIR/$TGZ_NAME"
  # 发布前核验：包名确为本次一次性 probe；tarball 内含 APK 且字节数/sha256 与源 APK 一致。
  node - "$TGZ" "$PROBE_NAME" "$APK" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const [tgz, probeName, apk] = process.argv.slice(2);
const list = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
const pkg = JSON.parse(execFileSync("tar", ["-xzOf", tgz, "package/package.json"], { encoding: "utf8" }));
if (pkg.name !== probeName) { console.error(`包名不是本次一次性 probe：${pkg.name}`); process.exit(1); }
if (pkg.name === "@marktrue/dsh-mobile-remote") { console.error("拒绝用正式包名做探针"); process.exit(1); }
const apkName = path.basename(apk);
const entry = list.find((name) => name === `package/${apkName}`);
if (!entry) { console.error(`tarball 内缺少 APK：${apkName}`); process.exit(1); }
// 75MB 级 APK 远超 execFileSync 默认 1MB maxBuffer：必须显式放大，否则 ENOBUFS（准备失败即停）。
const packed = execFileSync("tar", ["-xzOf", tgz, entry], { maxBuffer: 512 * 1024 * 1024 });
const source = fs.readFileSync(apk);
const sha = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
if (packed.length !== source.length || sha(packed) !== sha(source)) {
  console.error(`tarball 内 APK 与源 APK 不一致（${packed.length}/${source.length} 字节）`);
  process.exit(1);
}
console.log(`ok: ${probeName} 内含与源一致的 ${packed.length} 字节 APK`);
NODE
  echo "准备完成：$TGZ"
  # 只有以上全部通过且已获授权，才执行显式 canary 发布并核对：
  # npm publish "$TGZ" --tag canary --access public
  # npm view "$PROBE_NAME" dist-tags versions --json
)
```

失败即停：APK 缺失/空、`cp` 失败、`npm pack` 非零或产出不是唯一 tarball、包名不是本次一次性 probe、tarball 内缺 APK 或字节/哈希与源不一致——任一发生都不会执行 publish。
核对项：发布请求体/体积被公共源接收；`canary` tag 正确、`latest` 未被探针占用；镜像站可取得该 tarball；认证与 npm 客户端配置指向预期源（`npm config get registry`）。
达到验证目的后按 7.2 的边界处理回收（能 unpublish 就及时操作；不能则记录并遗忘该一次性名）。

### 7.2 边界与风险

- **版本不可回收**：任何试发布（含探针）发布的版本都不可覆盖；探针版本号也占该一次性名的不可变版本（用一个版本即可，勿反复发同版本）。
- **72 小时 unpublish 边界**：公共 npm 对 `unpublish` 有严格限制（超过 72 小时的版本一般不可删；受政策/依赖/下载量约束），即使删成功也可能已被镜像缓存。
- **包名长期可见**：一次性包名可能被镜像站长期保留；命名必须可识别为试验包（`-probe-<时间>`）并记录用途/回收说明。
- **验证边界**：探针**不能**验证载体别名解析、载体发现、安装布局与版本更新——这些只由 §6 演练（使用真实配对产物）覆盖；也不得用探针结果绕开预检/演练门禁（演练执行主体见 §2「演练门禁」）。
- **授权**：任何真实 npm 写入（探针或正式发布）都要事先取得发布授权并记录包名/版本/时间。探针不得用于同包名预发布；历史公网预发布版本/通道无 unpublish 例外，不可删改。

> 试发布只补公共接收/镜像这一环；**正式发布仍必须**满足 §5 预检与 §6 演练门禁——CI 默认链路的演练由 workflow 在 tag 触发后执行并在失败时阻断，人工兜底链路须在本机先跑通。

---

## 8. 正式发布

前提：§7 试发布（如需要）通过、已取得发布授权，且预检与演练门禁按发布方式满足：

| 门禁 | CI 默认链路 | 人工兜底链路 |
|---|---|---|
| §5 预检 | tag 触发后由 workflow 构建产物并预检，本机无需先行打包 | 本机须对拟发布 `<dist>` 跑通 §5 预检 |
| §6 演练 | tag 触发后由 workflow 运行 `package-release.sh --drill`，失败即阻断发布 | 本机须先跑通 `RESULT: PASS`，再 `npm publish` |

### 8.1 发布方式：CI workflow（默认）与人工兜底

**默认路径（issue #43 起；#232 起公网仅 stable）**：stable 版本 tag `vX.Y.Z` 推送触发 `.github/workflows/publish-npm.yml`，由 workflow 按发布政策自动完成：

0. **checkout 前早门**：要求 `GITHUB_REF_TYPE=tag` 且 tag 为 `^vX.Y.Z$`（stable，无前导零）；alpha/rc/beta/其它预发布、畸形 tag、非 tag 一律 fail-closed（`public-stable-only`/`tag-version-invalid`），零 checkout/build/prepare/台账/发布；
1. stable tag 身份、精确 carrier alias、pubspec `+N`、package.json version 与 tag 配对校验；
2. 可达性：stable → `origin/release/v<core>` 且分支 core 匹配（CI 只校验可达性，不声称 tag 来源分支）；其它 kind 拒绝；
3. 读取受保护 `release-meta` 的 `build-policy.json`（缺失/非法 → fail-closed；仅在显式配置 `vars.RELEASE_META_SECONDARY_REMOTE_URL` 时才额外校验两远端一致）；
4. 已发布状态判定 → build 前沿校验 → app/latest 决策（`tools/release/release-gate.mjs`；仅 stable：latest 决策 move/keep，app 只前进）；
5. **写前第二道门（#232）**：在 prepare 之后、任何发布意图/下载/构建/写台账/发布前，独立步骤对照原始 push ref/tag 再次严格验证 `TAG`/`TAG_KIND=stable`/`PLUGIN_TAG=latest`/`PLUGIN_VERSION`/`APP_VERSION`/`BUILD`/`CARRIER_VERSION` 与固定 staging 名；不一致以 `public-release-coordinate-mismatch` fail-closed；
6. 现场构建签名 APK、校验证书、跑完整发版演练，并断言 BUILD = `manifest.app.version` = carrier 记录/内嵌清单（`verify-package`）；
7. 在 release-meta 记录发布意图（`submitted`）；
8. 先载体后插件发布（均只写固定 staging）；**每制品从请求时刻独立只读等待 60 分钟**（总预算含构建，轮询不重发），E409/staged/结果未知同样进入只读等待，超时 → 意图保留 `unknown` 并阻断（见 §10.3.2）；
9. 仅按决策移动 `latest` 与 `app`（latest 仅 move 时前进、keep 不回退；app 只前进）；只清理固定 `app-staging`/`release-staging`；**绝不移动或清理历史 `alpha`/`rc` 等预发布通道**；发布后校验指针不回退；
10. 关闭发布意图（`published`），校验 tarball integrity 与 carrier 身份元数据。

> 旧 **stable** tag 重跑（插件与 carrier 均已发布）是**只读幂等成功**：不要求当前 latest 仍指向旧版本，也不会把 app/latest 指回旧版。旧**预发布** tag（含已发布重跑）不再允许公网 publish：早门直接拒绝（`public-stable-only`），历史公网预发布只读保留。

**人工兜底（仅 stable 正式版；workflow 不可用且已获授权时）**必须遵守同一政策；**不得人工向公网发布 alpha/rc 或其它预发布**（预发布只能本地源 §12.2）：

1. **先发载体**（仅 stable `X.Y.Z-app`；包内默认 `app-staging`；只有决策允许前进时才由显式 `--tag app` 移动；若候选配对插件版本不大于当前 `app`，用临时 tag 发布并保持 `app` 原值）：

   ```bash
   PLUGIN_VERSION=X.Y.Z
   CARRIER_VERSION="${PLUGIN_VERSION}-app"
   npm publish "dsh-mobile-app/dist/marktrue-dsh-mobile-remote-${CARRIER_VERSION}.tgz" \
     --tag app --registry=https://registry.npmjs.org \
     --@marktrue:registry=https://registry.npmjs.org
   ```

2. **核验 registry 中的载体**（不能只看退出码）：

   ```bash
   npm view "@marktrue/dsh-mobile-remote@${CARRIER_VERSION}" version dist.integrity --json \
     --registry=https://registry.npmjs.org --@marktrue:registry=https://registry.npmjs.org
   npm view @marktrue/dsh-mobile-remote dist-tags --json \
     --registry=https://registry.npmjs.org --@marktrue:registry=https://registry.npmjs.org
   # 期望：app = 本次 carrier（或保持更高的原值）；latest 不得被 carrier 发布改变
   ```

3. **发布同一份主插件 tgz**（禁止重打；仅 stable）：先比较当前 `latest`——只有候选更高/可前进时才 `--tag latest`；若候选不大于已发布的 `latest`（keep），改用 `--tag release-staging` 发布并**保持 `latest` 原值**（不得回退）；**不得移动/清理历史 `alpha`/`rc` 等通道**：

   ```bash
   npm publish dsh-mobile-app/dist/dsh-mobile-remote-v${PLUGIN_VERSION}.tgz \
     --tag latest --registry=https://registry.npmjs.org \
     --@marktrue:registry=https://registry.npmjs.org
   npm view @marktrue/dsh-mobile-remote dist-tags --json \
     --registry=https://registry.npmjs.org --@marktrue:registry=https://registry.npmjs.org
   # 必须看到 latest = 本次版本（或保持原更高值）、app = 本次 carrier（或保持更高原值）；
   # 历史 alpha/rc 等通道值不变
   ```

4. **分发与归档（无 GitHub Release）**：本链路不创建 GitHub Release —— 载体 tarball 已随第 1 步发布到 npm `app` tag、主插件 tarball 随第 3 步发布到 `latest`；人工兜底只需保证两次 `npm publish` 的产物与本地 `<dist>` 逐字节一致（sha256 / `dist.integrity`），并在发布记录中登记 registry URL。
5. **记录结果**：两次发布各自的耗时/结果/公开 URL；失败与部分成功按 §10 处理；预发布请求（alpha/rc 等）不得进入此路径。

> 人工发布会话同样必须先把发布意图写入 release-meta（`node tools/release/release-gate.mjs record-intent ... --carrier-file <carrier.tgz>`；期望 integrity 由产物字节实算，不接受手填），发布后按 §10.3 用 registry 实测 integrity 标记 published（`mark-intent --status failed` 不再接受手写证据，只能在 arm 结算后由账本+registry 推导；见 §10.3.3）；无法确认可见性时标记 unknown 并停止。本地源 alpha/rc 不写 release-meta/不产生意图，见 §12.2。

### 8.2 发布窗口注意事项

- 载体已发、主插件未发期间，`pnpm add @marktrue/dsh-mobile-remote` 会 404——这是**预期 fail-closed**（防止装到没有配对载体的插件），不是故障；尽快完成主插件发布。
- 跨 npm/Release 无原子事务：任何一步成功都算部分完成；重试只能复用**已成功的同一内容**，已发布版本禁止覆盖。
- **公网只 stable**：正式版从对应 `release/vX.Y.Z` 分支发布（分支先行；先推提交、再推 stable tag，双远端）；tag 必须可达于 release 分支且分支 package core 匹配。alpha/rc 等预发布**不推公网 tag**，本地自测走 §12.2（不推双远端、不打 tag、无 CI）。
- 公网发布不再有 alpha/rc 交错或「RC 期间冻结 develop tag」流程；历史公网预发布保持只读且不可变。
- 发布期间不要改分支、不要重跑构建；如需重来必须申请新版本。已发布的 tag 不得删除/移动；未发布 tag 只有在确认**从未提交 publish 请求**（无 intent/unknown）且获授权时才可删除重打。历史公网预发布 tag/通道不得删除/降级/移动。
- 发布 token 需能写入受保护分支 `release-meta`；未配置时 workflow 在发布前 fail-closed。
- CI 以 `origin`（GitHub）为权威；仅当显式配置 `vars.RELEASE_META_SECONDARY_REMOTE_URL`（第二 release-meta 远端）时，workflow 才 `git remote add` 并校验两端 SHA/内容一致——本仓库当前**不配置**该变量（`release-meta` 单远端策略：只在 GitHub 保留）。本机分配端同样只校验 GitHub：`node tools/release/next-build.mjs --remotes github`。

---

## 9. 发布后验证

依次核验（只读）：

1. **registry 元数据**：
   - **公网（仅 stable）**：`npm view @marktrue/dsh-mobile-remote dist-tags versions --json` → `latest` 指向本次稳定版本（move）或保持更高既有 stable（keep）；`app` 指向本次 carrier（或保持更高原值）。历史公网 `alpha`/`rc` 等预发布通道必须**保持发布前原值只读**，不由本次发布移动/清理/降级。
   - **本地源（alpha/rc，§12.2）**：`npm view @marktrue/dsh-mobile-remote dist-tags --json --registry="$LOCAL_REGISTRY"` → 仅本次对应预发布通道（`alpha` 或 `rc`）与 `app` 按本地流程变化；`latest` 与其它通道保持原值。此验证与公网元数据/发布意图无关。
2. **字节一致（按发布方式区分）**：
   - **CI 默认链路**：CI 现场 `flutter build apk --release` 重新构建（workflow `Build, verify, and publish` 步骤），产物字节与本地构建**允许不同**。核对方式：**实际下载** registry 上的 carrier 与插件 tarball，分别计算其 SHA-512 SRI，与各自 `npm view <pkg>@<ver> dist.integrity` 对比；再解包 carrier，核对内部 APK 的 size/sha256 与 carrier 内 `manifest.json` 吻合。**不得**只把 `dist.integrity` 与 `npm view` 返回的同一字段自比（那是同一份元数据，无法证明实际下载的字节正确），也**不得**要求 registry 上的 tgz 与本地 tgz 的 `dist.integrity` 相等。
   - **人工兜底链路**：`npm publish` 的是本地 `<dist>` 产物，此时才要求 registry 上的 tgz 与本地 tgz `sha512`（`dist.integrity`）逐字节一致，下载后 sha256 同样一致。
3. **发布意图状态（仅公网 stable）**：`git show github/release-meta:build-policy.json`（注意本机 `origin` 是 GitLab，其 `release-meta` 只是历史快照）中本次 stable tag 的意图应为 `published`，且没有为其它 tag 的未关闭 `submitted`/`unknown` 意图；未知状态按 §10.3 人工恢复。本地源 alpha/rc 发版**不写** release-meta、不产生发布意图；历史公网预发布意图保持原状态/冻结，不因新政策删除或改写。
4. **镜像可取性**：在有代表性的镜像/网络环境重试上述查询与下载（记录耗时）。
5. **全新安装冒烟**：在隔离 HOME/新目录安装本次插件（公网：`pnpm add @marktrue/dsh-mobile-remote@<本次插件版本>`；本地源：`npm install @marktrue/dsh-mobile-remote@<本次插件版本> --registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY"`，建议 `--ignore-scripts`），确认精确别名目录存在且版本为 `<本次插件版本>-app`、APK 哈希与清单一致。
6. **载体产物一致性（npm 分发，无 GitHub Release）**：按发布方式区分——
   - **CI 默认链路**：CI 现场重建 APK 与载体，**不要求**与本地 `<dist>` 产物字节一致。核对点时：**实际下载** carrier tarball 与插件 tgz，分别计算 SHA-512 SRI 并与各自 `npm view <pkg>@<ver> dist.integrity` 对比；解包 carrier，核对内部 APK 的 sha256/大小与 carrier 内 `manifest.json` 吻合。不要把 `dist.integrity` 与 `npm view` 的同一字段自比——那不能证明下载到的字节正确。
   - **人工兜底链路**：发布的是本地 `<dist>` 产物，此时才要求下载解包后的 APK 与清单和本地 `<dist>` 的 sha256/大小逐字节一致、主插件 tarball 的 `dist.integrity` 与本地 tgz `sha512` 对照一致。

   **当前发布链不创建 GitHub Release。**
7. **宿主更新目录（仅应急手工兜底）**：发布脚本不再写更新目录（`UPDATE_DIR` 已退役）；如确需人工区兜底，由人工放入**同一次发布**的完整清单与 APK，确认 `manifest.json` 可解析、清单内 size/sha256 与实际 APK 一致，宿主重启后更新入口可用。自动更新候选只来自 npm（ADR 0024）。
8. **真机**：按 `docs/06-install-run.md` 手工验证 App 更新/首装（本手册不自动化真机），记录机型、网络与结果。
9. **回滚预案**：确认上一版本插件 tgz/载体/APK 仍可取得（本地 dist 与 Release 记录），并知道回滚操作（§10）。

---

## 10. 失败处理与回滚

### 10.1 发布失败分类

| 现象 | 判断 | 处理 |
|---|---|---|
| 公网 trigger 为预发布（alpha/rc/beta 等）或畸形/非 tag | `public-stable-only` / `tag-version-invalid`（checkout 前早门） | 不发布、零 checkout/build/prepare/台账/发布；alpha/rc 自测改走本地源 §12.2；历史公网预发布保持只读 |
| prepare 后写前坐标复核失败 | `public-release-coordinate-mismatch`（prepare 输出与原始 tag/配对/staging 不符） | fail-closed，不进入构建/意图/发布；核对原始 tag 与 release-gate 版本，不绕过复核 |
| 公网恢复 dispatch 请求历史预发布 resume/converge | `public-prerelease-recovery-disabled` | 拒绝且不写 env；历史预发布冻结只读；仅证据合格的 terminate 可只写台账结案（§10.3） |
| 公网恢复 dispatch 计划偏离/伪造 | `recovery-plan-mismatch` / `invalid-tag` | 拒绝；不改台账/不动通道；重新走正确输入与受信工具 |
| 本地源发版部分失败（载体已发、插件失败等） | 本地 registry 状态部分完成 | **停下核对，不覆盖/不重发同版本、不动其它通道**；按 §12.2 检查后决定新版本或人工处理；不写公网/不占 build |
| 预检失败（`RESULT: FAIL` + reason） | 本地产物/元数据问题 | 修产物后重新构建；禁止手改 dist |
| 演练失败 | 安装/别名/dist-tag/更新链路问题 | 按 reason + 证据日志修复；重跑演练 |
| `E403`/`EPUBLISHCONFLICT`（版本已存在） | 同版本已发布（不可覆盖） | 申请**新版本**；如属误发立即评估 unpublish 政策，不静默覆盖 |
| `E413`（请求体过大） | registry 体积上限 | 换用支持大包的 registry 配置/方案；记录证据，回到方案选择 |
| 载体已发、主插件失败（仅公网 stable） | 部分成功（预期 fail-closed 窗口） | **普通 tag 重跑不得续发**；只有受权 `resume-plugin`（证据齐备）才用**同一封存 tgz** 补一次；不得重打（§10.3.3）；历史预发布冻结（仅 terminate 台账结案） |
| 宿主拉不到/装不上 | 镜像滞后或版本选择问题 | 核验镜像可取性；给出诊断与手工兜底路径（见 §9） |
| build 不大于已发布前沿（过期发布） | 排队期间更高 build 已发布 | 不发布；确认从未提交 publish 请求且获授权后才可删 tag 重新分配；绝不覆盖已发布版本 |
| 部分发布（carrier 已发、插件未发；仅公网 stable） | 恢复会话 | 普通重跑阻断（`partial-release-needs-authorized-resume`）；走受权 `resume-plugin`（账本+完整 CI 历史+原件 90 天+本人确认），零载体重发；不打算复用该 tag 时用受权 `terminate`。历史公网预发布只允许 terminate/冻结，见 §10.3 |
| 提交后可见性未知（E409/staged/轮询超时/响应丢失） | 发布意图 `unknown` | 阻断后续发布；按 §10.3 人工查询 registry 后恢复；不得删除 tag 重新分配 |
| release-meta 缺失/schema 非法（或显式配置的第二远端不一致） | 政策记录不可用 | fail-closed：先按 §12 修复 release-meta，不得跳过或改用分支内副本 |
| 历史 legacy carrier 缺 `appVersion` 且未登记 | 无发布前沿证据 | 按 §12 下载核验并登记后才可参与前沿；不得静默跳过 |
| app 指针指向非 carrier / 异常历史 | 无法自动比较 | 不自动移动；记录稳定 reason，人工确认后再发布或修指针 |
| 跨 core 更新失败（先 core 后 build 的判定） | 本期明确不承诺 | 卸载重装/人工安装，不在应用内降级或回退通道 |

### 10.2 回滚

- **未发布前**：直接放弃本次产物，回到构建前状态；已 bump 的版本号若未发布可复用，但需重新走完整门禁。
- **已发布后**：公共版本不可撤销，所谓回滚是**运行时回退**；历史公网预发布 tag/版本/dist-tag 保留只读、不可删除/降级/移动（无 unpublish 例外）；本地源 alpha/rc 也是不可变版本，不自称公网回滚：
  1. 插件回滚：按既有自更新/监督器回滚机制恢复旧版本；恢复后按**已恢复实例的内容标识与健康结果**重新选择旧配对发布（不按版本号猜）。
  2. 载体/APK：旧载体仍可从 npm 下载（版本不可变）；本机 dist 与 Release 记录需保留至少一个发布周期。
  3. App：不自动降级已装 App；如需降级须人工卸载重装并重扫连接码。
  4. 记录：在发布记录中写明回滚时间、原因、恢复版本与验证结果。

### 10.3 单人维护的发布、异常与恢复（#221 单人流程）

> 本节取代旧版的「同 tag 重跑即恢复」口径。单人维护下，**正常发布一次授权**；中断后的
> 续发（resume-plugin）、修通道/补结案（converge）、安全终止（terminate）**分别另批**，
> 每次都是独立授权，不从前一次授权推导。
>
> **#232 适用范围**：本节异常恢复路径仅适用于**公网 stable** 发布（及稳定版历史意图）；
> **历史公网预发布 tag/版本/通道只读**——仅精确 `vX.Y.Z-(alpha|rc).N` 且 `terminate` 可过
> dispatch 输入早门（严格证据合格后**只写台账结案**，绝不 publish/下载补发/移动通道/清 staging）；
> `resume-plugin`/`converge` 以 `public-prerelease-recovery-disabled` 拒绝，beta 等其它预发布与
> 畸形 tag 拒绝。双包已见的历史预发布不能 terminate/converge（冻结），处理见 §10.3.3b。
> 本地源 alpha/rc 自测部分失败不进入本节/不写 release-meta，按 §12.2 停查不重发。

#### 10.3.1 正常路径（一次确认）

1. **Agent 准备（不对外写）**：Team Task ↔ GitLab issue 对账；确认分支/台账干净；
   `node tools/release/next-build.mjs --remotes github` 分配全局 build；`prepare-release --version X.Y.Z --build <next>`
   原子 bump（package.json + 精确 carrier alias + pubspec + CHANGELOG）；填 CHANGELOG；跑**六项门禁**
   （见下）；提交到本地。**公网仅 stable**；alpha/rc 自测是另一条本地源流程（§12.2，不写 release-meta/不占 build）。
2. **汇报**：版本（stable）、通道（latest/app）、提交 SHA、门禁结果与风险。
3. **维护者一次明确确认**后，Agent 才推送该提交与 annotated stable tag 到双远端（先 `release/vX.Y.Z` 分支、后 `vX.Y.Z` tag）。alpha/rc 等预发布不推公网 tag。
4. **CI 自动发布**（stable tag 触发 `publish-npm.yml`）：checkout 前 stable-only 早门 → 身份/可达性/release-meta/prepare → 写前坐标复核 → 意图 → arm carrier → 发布 carrier → 只读等待可见（R03）→ verified carrier → arm plugin → 发布 plugin → 只读等待可见 → verified plugin → 双身份核验 → 仅移动 latest/app → 固定 staging 清理 → published。
5. **Agent 监控并记录**：官方发布成功与镜像分发**分开记**（R07）；镜像失败只重试同步，不重发。
6. 后续修复分支推送/PR、平台权限、部署重启、清理**都不包含**在发布授权里；PR 合并由维护者手动执行。

**六项门禁**（Node 套件不可省略）：

| # | 门禁 | 命令 |
|---|---|---|
| 1 | Flutter 静态检查 | `cd dsh-mobile-app && flutter analyze --no-pub --no-fatal-infos` |
| 2 | Flutter 单测 | `cd dsh-mobile-app && flutter test --no-pub` |
| 3 | **Node 测试套件** | `node --test test/*.mjs test/*.js`（隔离 HOME/DSH_HOME/XDG；`worktree.sh verify` 的 `node-tests` 必需门禁覆盖同一集合） |
| 4 | 时间线契约 | `node tools/gates/timeline-contract-check.mjs` |
| 5 | 用量归一化 | `node tools/gates/account-usage-check.mjs` |
| 6 | Kotlin 用量面板 | `cd dsh-mobile-app/android && ./gradlew :app:testDebugUnitTest --tests "com.dsh.remote.UsagePanelModelTest" --offline` |

- `tools/worktree/worktree.sh verify` 的必需门禁自 #226 起**包含 `node-tests`**（共 6 项：
  flutter-analyze / flutter-test / timeline-contract / account-usage / kotlin-usage-panel /
  node-tests）；`verify` / `verify-baseline` / `integrate` 共用同一集合与证据报告格式，
  细节见 §10.4。
- 门禁红灯先做**非 root 干净隔离复验**（干净 clone + 临时 HOME）；复验仍红则是真失败，阻断发布。
- Agent 的只读排查与 registry 查询**不需要再次确认**；任何**写**（续发/修通道/结案/终止）都需要。

#### 10.3.2 R03：每制品从请求时刻独立 60 分钟只读等待

- 每次 `npm publish` 之前记录**请求时刻**；随后用 `release-gate wait-visible` **只读**轮询
  （只用 `npm view` 类查询，绝无 publish 路径、绝不重发）。
- 等待上限 = `min(请求时刻 + 60 分钟, 本次 run 总预算截止)`；总预算默认 190 分钟，**包含构建**
  与双端等待（job 上限 210 分钟；可用仓库变量 `RELEASE_ARTIFACT_WAIT_MINUTES` /
  `RELEASE_TOTAL_BUDGET_MINUTES` 调整，但「超时=unknown 阻断」语义不放宽）。
- publish 返回非 0 且分类为 `unknown`/`conflict` 时，请求**可能已被接受**，因此同样进入只读等待；
  只要在截止前可见就继续，超时才把意图保留为 `unknown` 并阻断（`release-visibility-unknown`）。
- 手工复现：
  ```bash
  node tools/release/release-gate.mjs wait-visible --version "$VERSION" \
    --requested-at "$REQUESTED_AT_UTC" --wait-minutes 60 \
    --budget-started-at "$BUDGET_STARTED_AT_UTC" --budget-minutes 190 \
    --root <tag-checkout> --registry https://registry.npmjs.org
  ```
  退出码 `0`=截止前可见；`1`=未知/阻断（保留 unknown，禁止重发/删 tag）。
- **unknown 标记失败**（token/checkout/`mark-intent`/push/CAS 或 recovery 发布步骤缺 token）时，workflow 显式输出
  `::error::release-unknown-mark-failed: stage=<token|checkout|mark-intent|push|unknown>`，随后仍以失败退出
  （`release-visibility-unknown`/原等待失败保留；#237）。此时意图可能停在 `submitted` 或未写回，按 §10.3
  只读核验 registry 与 release-meta 后人工恢复；不得把标记失败当作“未发布”，禁止重发/删 tag。

#### 10.3.3 R04～R06：异常入口（合并进 `publish-npm.yml` 的 dispatch，分别授权）

旧 `resume-release.yml` **已退役**：npm Trusted Publisher 按 repo + workflow 文件名 + environment
绑定，新增 workflow 很可能拿不到 npm 写身份。恢复入口因此合并进**同一个** `publish-npm.yml`：

- `push`（tag）只跑 `publish` job；`workflow_dispatch` 只跑 `recovery` job；两者**互斥**，并共用
  顶层 `concurrency: npm-publish`（正常与恢复、跨 tag 全部串行，`cancel-in-progress: false`）。
- **#232 公网恢复矩阵**（输入早门在写 env/checkout/证据/台账前）：
  - **stable `vX.Y.Z`**：三种 action 维持原有证据/授权/计划规则；
  - **历史公网预发布**：仅精确 `vX.Y.Z-(alpha|rc).N`（core 无前导零、`N` 无前导零）且**仅 `terminate`** 可过；`resume-plugin`/`converge` 以 `public-prerelease-recovery-disabled` 拒绝；`terminate` 按既有证据门槛执行且**只写台账结案**（不 publish、不下载补发、不移动任何通道/不清 staging）；
  - **beta/preview 等其它预发布、畸形 tag**：`invalid-tag` 拒绝；非白名单 action `invalid-action`；拒绝时不写 `GITHUB_ENV`；
  - `recovery-plan` 后新增**独立只读步骤**复核 `RECOVERY_PLAN == REQUESTED_ACTION` 且按原始 dispatch 输入/计划再验矩阵（`recovery-plan-mismatch` / `public-prerelease-recovery-disabled` / `invalid-tag`），位于任何写动作前；`prepare` 后另设 `public-release-coordinate-mismatch` 写前坐标复核（仅 stable 坐标可通过）。
- dispatch 输入：`action`（`resume-plugin` / `converge` / `terminate`）、`tag`、`run_id`、`reason`、
  `operator`、`tools_ref`、`confirmation`。输入先白名单校验并写入 `env`，`run:` 里不直接插值；
  `operator` 必须等于本次 dispatch 的 actor；`reason` 10–200 字符；`tools_ref` 必须是 40 位
  提交 SHA：配置 `vars.RELEASE_TRUSTED_TOOLS_REF` 时必须与之相等，未配置时必须**就是本次
  dispatch 所在提交**（workflow 与工具来自同一受信 ref，不接受任意 SHA）。首发 arm 记录的
  `toolsCommit` 与本次工具版本可能不同（恢复工具通常更新），只作为审计信息记录，不作放行条件。
- **`confirmation` 是必填的独立确认**（不是 workflow 常量，也不由 dispatch 动作代填），按 action
  精确取值，填错即 `invalid-confirmation` 拒绝：

  | action | confirmation | 含义 |
  |---|---|---|
  | `resume-plugin` | `no-extra-manual-publish` | 本人确认该 tag 没有额外人工 `npm publish`；恢复只补首次封存插件字节 |
  | `converge` | `converge-tag` | 本人确认只补落后指针/结案，不发布任何制品 |
  | `terminate` | `terminate-tag` | 本人确认终止该 tag、改用新版本、永不复用 |

  三种 action 的 `confirmation` 都是**必填 dispatch 输入 + 按 action 精确校验**；但只有
  `resume-plugin` / `terminate` 的文本会随 `record-intent` 写入账本审计
  （`recovery.history[].confirm`，后续可复核）。`converge` 没有 confirm flag：它的
  `confirmation=converge-tag` 只在 dispatch/workflow 层校验，**不进入**账本的 confirm 字段，
  converge 的账本记录只含 `operator` / `reason`。
- 恢复绝不执行 fresh 发布：`recovery-plan` 在「无意图 / legacy / 终态 / fresh / 其它 tag 未结 /
  在途 arm」时一律拒绝。每次动作都会往账本 `recovery.history` 追加一次性许可（重复 dispatch 报
  `recovery-already-consumed`）。

**R04 `resume-plugin`（仅公网 stable；carrier 已见、插件未发）**——证据齐备才允许（历史预发布在输入早门即以 `public-prerelease-recovery-disabled` 拒绝）：

1. `node tools/release/release-recovery-evidence.mjs collect`（只读）采集：首发 run 与全部 attempts 的终止状态、
   同 tag 全部 run（不得有 queued/in_progress）、首次封存 artifact 是否仍在 **90 天**保留期内、
   远端 tag 对象 OID。**不用 skipped 步骤推断「插件未派发」**；「未派发」只由 arm 账本证明。
2. `recovery-plan --action resume-plugin --evidence <bundle>` 复核：tag 数据 checkout 必须就是
   tag 指向的提交（干净、package.json/pubspec 与意图一致）；carrier arm 已核验（若原 run 在
   核销前被杀，先 `record-verified --kind carrier` 并**持久推送** release-meta）；插件 arm 不存在；
   插件在 registry 无任何正信号；`time` 可读；证据新鲜（≤24h）且 digest 自洽。
3. `record-intent --resume --evidence … --confirm-no-manual-publish "$CONFIRMATION" --reason "…" --tools-ref <SHA>`
   （`$CONFIRMATION` 就是 dispatch 的 `confirmation=no-extra-manual-publish`；下同）
   记录一次性许可；随后 `prepare --mode resume` → `gh run download` 取回首次封存原件 →
   `verify-artifact` 对照 sealed 期望（过期/缺失/哈希不符一律拒绝）→ `record-arm --kind plugin`
   （写不进就不发）→ **只发该原件一次** → 只读等待可见 → verified plugin → 前推消费者通道 → published。
4. 前提无法证实时（原件过期、证据不足、存在在途 run/arm）**只能冻结**——“时间到”不是解锁，
   `failed` 也不是默认出口。

**R05 `converge`（仅公网 stable；双包已见、指针落后/意图未结）**——零 publish（历史预发布冻结，不适用；见 §10.3.3b）：

1. `recovery-plan --action converge`：要求双包都在 registry 可见、无终态冲突。双端 arm 若已是
   `verified` 直接通过；若某端仍是 **`armed`**（publish 成功、但在 `record-verified` 前被杀），
   只有当该版本在 registry 可见且 `dist.integrity === arm.sri` 时才放行，并输出
   `RECOVERY_ARMED_KINDS`；不可见、`dist.integrity` 缺失或字节不符 → 仍然冻结
   （`arm-unsettled` / `artifact-identity-mismatch`）。
2. workflow 在收敛授权前先执行 `record-verified --kind <armed kind>`（只读 registry 实测 SRI）并
   **持久推送** release-meta（`verified-<kind>`）。这一步**零 publish、零标签写**；任何核销失败即退出。
3. `record-intent --converge --operator … --reason …` 记录一次性收敛授权（此时双端必须已 verified）。
4. `prepare --mode repair` 给出**只前推**的 app/channel/latest 决策（落后才 move；指针已不低于候选时 keep；
   channel 比候选新时保持不动，绝不回退），随后只执行 `npm dist-tag add`（**不 publish**）→
   `mark-intent --status published`（它自己复核双端身份 + 通道收敛）。
5. 双包已见时**不得**再发任何制品。注意：当前 CLI 在「双端 verified 且都可见」时仍会接受
   `mark-intent --status failed`（它只能关闭意图，不发布也不动标签），但这**不是** R05/R06 的
   受权出口——把可见发布退休应走受权 `terminate`/`converge`；把 failed 当捷径会绕开 dispatch
   授权与证据。该行为是 #220 遗留边界，代码收口另立（本手册不把它写成操作步骤）。
   收敛动作本身也要一次性：同一 tag 的收敛授权被消费后再次 dispatch 会被拒绝；新的异常需要新的授权。
   如果指针已经收敛、只差结案，converge 只做 `mark-intent --status published` 这一步，不做任何标签移动。

**R06 `terminate`（安全终止，有证才允许；公网 stable 与历史预发布均仅此路径可结案）**：

1. 仅用于「carrier 已核验、插件从未派发、且证据充分」的 tag 退休；双包已见只能由 stable 走 converge（历史预发布双包已见属冻结，见 §10.3.3b）。历史公网预发布 `terminate` 仅按既有证据门槛写台账结案，**绝不 publish/下载补发/移动或清理任何通道**。
   终止是不可逆的运维决定：它把该 tag 的意图永久关闭为 failed、保留全部坐标与审计字段，
   并明确要求改用新版本；此后任何补发、收敛或再次终止都会被 `release-intent-conflict` 拒绝。
2. `record-intent --abandon --evidence … --confirm-terminate "$CONFIRMATION" --reason "…" --tools-ref <SHA>`
   （`$CONFIRMATION` = dispatch 的 `confirmation=terminate-tag`）
   关闭为 `failed`（保留坐标与 `closedBy` 审计）；同 tag **永久不可复用**，此后用新版本重新分配。
3. 未知（unknown/在途）状态**不得**终止；只能只读复核或冻结。

#### 10.3.3b 受权恢复 run 中断与 rejected-after-arm 的人工路径

**受权恢复 run 在产生效果前被杀**（许可已消费、但插件未发/指针未动/意图未结）：

- 再次 dispatch 同一动作会被 `recovery-already-consumed` 拒绝（一次性许可按
  `tag + runId + tagOid` 确定性去重，重新采集证据不会刷新许可）。**不要**尝试用另一个 action
  绕过（resume 之后 plugin arm 仍 absent 时可用 converge？不能——converge 只用于双包已见）。
- 维护者可用**受信工具**手工补完剩余步骤，并在每一步后推送 release-meta（CAS 冲突即停，不强推）：
  - `resume` 中断：若插件 arm 仍 absent、registry 无插件正信号、`time` 可读，可继续
    `record-arm --kind plugin` → 只发**同一封存原件**（先 `verify-artifact`）→ 只读等待 →
    `record-verified --kind plugin` → 前推标签 → `mark-intent --status published`；
    若插件已有正信号但未核销，改走 converge（双包已见）。
  - `converge` 中断：重跑 `prepare --mode repair` 重新计算——已前移的指针会得到 `keep`，
    只需补剩下的 `npm dist-tag add` 与 `mark-intent --status published`；**不得回退**任何指针。
  - `terminate` 中断：若意图已是 `failed` 则无需续做；若仍是 open，按 R06 重新收集证据后
    用 `record-intent --abandon`（新证据 permit 相同仍会被拒 → 只能平台侧人工核销）。
- 所有这些人工步骤都要记录 operator、时间、命令与输出摘要，并同步到发布记录。

**历史公网预发布冻结与人工核销（#232）**：

- 历史公网预发布 tag/版本/dist-tag **只读、不可变**；`vX.Y.Z-(alpha|rc).N` 之外（beta 等）与畸形 tag 不是合法恢复输入。仅 `terminate` 可过输入早门，且必须满足 R06 证据门槛、仅写台账；`resume-plugin`/`converge` 一律拒绝。
- **双包已见的历史预发布不能 terminate**；普通 converge 即使预期 keep 也会执行 staging 清理，因此**整条 converge 冻结**。若意图仍 open 会阻断后续 stable：只读核对两端 SRI、arm、channel/时间与 CI，保持冻结；不得用普通 dispatch 冒充结案。已收敛但只差关账时，**另获维护者明确授权**走**仅台账**人工核销（受信工具逐端 `record-verified`，满足全部身份与通道条件后才 `mark-intent published`，保留操作人/时间/证据与 CAS 审计）；不可用普通 dispatch 代替此动作。
- 通道落后、未核验、未知在途或旧账无证时不得伪造 `published`/`failed`，维持冻结；另案授权平台核销或新增经审计的退休机制。**不得删 tag、降水位、移动冻结通道**解锁；也不得对历史预发布执行 unpublish/重发。局部证据/原件过期等按冻结处理，等待人工核验。
- 本地源 alpha/rc 的持久通道不是公网预发布通道；其部分失败按 §12.2 停查，不入本节台账冻结矩阵。

**rejected-after-arm**（publish 在 arm 之后被白名单错误码明确拒绝，如 E401/E403/E413）：

- 当前行为：`rejected` 直接失败退出，**不等待、不核销**，意图停在 `submitted`、该端 arm 停在
  `armed`；此时 fresh 状态无法用 resume/converge/terminate 自动恢复（三者都要求已可见或已核验），
  新的 tag 也会被 `requireNoOtherOpenIntents` 挡住。
- 这是 #220 遗留的已知边界（arm 是写前账，拒绝码无法区分「请求未发出」与「发出后被拒」的中间态）。
  **没有现成 CLI 能从这个状态出去**：`mark-intent --status failed` 会因为没有结算（arm 仍
  `armed`）而以 `arm-unsettled` 拒绝；`recovery-plan` 的三个 action 也都拒绝（fresh/未核验）。
  维护者只能：先用只读 `npm view` 确认该版本确实不存在且 `time` 无条目，然后**直接编辑受保护的
  `release-meta` 分支**（保留原有坐标与审计字段，另获维护者授权，并在发布记录里写明
  operator、UTC 时间、所用命令与只读证据），把该意图人工核销/清槽；或按平台流程处理。
  不得自动重发、不得放宽 fail-closed。后续如要给代码出口，必须先设计「rejected 结算证据」，
  不在本手册承诺。
- 若拒绝发生在 **arm 之前**（构建/预检/身份校验），意图未创建、无 armed 臂，修因后可用同一 tag 重跑。

#### 10.3.4 只读诊断与命令

```bash
# 只读诊断（零写入；不发布、不动 dist-tag、不写 release-meta）
node tools/release/release-gate.mjs verify-readonly --policy <release-meta-wt>/build-policy.json \
  --tag "$TAG" --plugin-version "$PLUGIN_VERSION" --carrier-version "$CARRIER_VERSION" \
  --registry=https://registry.npmjs.org --json
```
进程码 `0`=可证结论（`verdict=historical-readonly`，不等于「发布成功」）、`2`=manual/inconclusive、
`1`=调用/基础设施错误。报告 `diagnosis` 给出双端可见性、intent 状态、app 指针与通道收敛。
`verify-readonly` 对历史公网预发布仍可只读诊断，**不表示发布/恢复授权**；历史预发布恢复仍仅按上述矩阵（仅 terminate/冻结）处理；公网 stable 恢复语义不变。

**拒绝码（全部写次数为 0）**：`arm-unsettled`、`arm-already-open`、`arm-event-conflict`、
`arm-kind-closed`、`arm-missing`/`arm-sri-mismatch`、`carrier-not-verified`、`carrier-not-visible`、
`plugin-positive-signal`、`plugin-already-published`、`time-unavailable`、
`artifact-identity-missing|mismatch`、`carrier-app-version-mismatch`、`carrier-content-sha256-mismatch`、
`artifact-sri-mismatch|artifact-sha256-mismatch|artifact-size-mismatch`、`release-state-needs-recovery`、
`release-intent-tag-consumed`、`recovery-already-consumed`、`recovery-evidence-*`（missing/unreadable/
digest-mismatch/tag-mismatch/run-mismatch/stale）、`recovery-old-run-not-terminal`、
`recovery-attempt-in-flight`、`recovery-runs-for-tag-missing`、`recovery-in-flight`、
`recovery-artifact-missing|expired`、`recovery-tools-untrusted`、`recovery-confirmation-required`、
`recovery-reason-required`、`partial-release-needs-authorized-resume`、`recovery-intent-missing`、
`legacy-unproven`、`evidence-flag-not-accepted`。

#### 10.3.5 其它不变量

- **发布只走 staging（公网 stable）**：CI 的 `npm publish` 一律 `--tag app-staging`（载体）/`--tag release-staging`
  （插件），每次 publish 前 `assert-staging` 断言；之后只按决策移动 `latest`/`app`（app 只前进、latest 仅 stable move），
  并只清理固定 `app-staging`/`release-staging`。历史 `alpha`/`rc` 等预发布通道只读，任何 publish/恢复均不移动或清理它们。
- **期望值来源**：`record-intent` 必须同时给 `--carrier-file` 与 `--plugin-file`；期望 integrity 与
  sealed 双产物期望（sri/sha256/bytes）都由产物字节实算，手填 `--integrity` 只能在同时给
  `--carrier-file` 时作交叉核对；缺 `--plugin-file` → `sealed-plugin-missing`。
- **残留 submitted 意图**：双包已见但意图未结时，`prepare`（normal）报 `intent-open-needs-resume`，
  只读步骤以退出码 `2` 失败并打印本节指引；用 `converge` 关账，不要重新发布、不要删 tag。
- **tag 删除**：仅限「公网 stable 从未提交 publish 请求（无意图/unknown）、无在途、无冲突且单独获准」；
  已部分发布或状态未知时必须走恢复/终止流程；**历史公网预发布 tag 不得删除/移动**，已发布版本无 unpublish 例外。
- **日志**：CI 只输出白名单 npm 错误码与结构化字段；本机排查用
  `node tools/release/lib/release-log.mjs sanitize --log <file>`，不要把原文贴进 issue/PR。
- 迟到可见的版本不得覆盖已分配/已发布的更高 build；release-meta 的恢复记录保留。

> 应急手工兜底：从受信发布源/维护者取得**同一次发布**的 APK + 完整清单，放入人工区（宿主不自动改写人工区），由宿主**读取时校验**后服务——校验发生在 `/update/manifest` 的清单结构校验与 `/update/plugin` 的 sha256 比对，人工区没有导入动作；不要用其他版本的 APK 顶替。

### 10.4 工作树 verify 证据与 `node-tests` 必需门禁（#226）

`tools/worktree/worktree.sh verify` 是 `deliver` / `integrate` / `cleanup` 唯一认可的证据来源。自 #226
起，**必需门禁集合**为 6 项（`verify`、`verify-baseline`、`integrate` 的 develop 集成门禁共用）：

1. `flutter-analyze`
2. `flutter-test`
3. `timeline-contract`
4. `account-usage`
5. `kotlin-usage-panel`
6. **`node-tests`**（新增，不得省略 / 跳过 / 用旧版报告绕过）

#### 10.4.1 `node-tests` 门禁做什么

- 真实执行 `node --test test/*.mjs test/*.js`（Bash 展开顶层测试文件；Windows Git Bash 同样适用）。
  核对结论：根 `package.json` **没有 `test` 脚本**（`npm test` 不可用，只有 `release:carrier:check`）；
  仓库 `test/` 下除 128 个 `.mjs` 外还有 5 个真实 `.js` 测试文件，因此门禁同时覆盖两类扩展名，
  本机覆盖比 CI `publish-npm.yml` 的 `node --test test/*.mjs` 更全（CI 侧是否跟进另案，不在此改）。
- **非 root**：直接在工作树内执行，使用 `verify` 创建的隔离 `HOME`/`DSH_HOME`/`XDG_*`/npm cache。
- **root**：必须用 `setpriv` 降到 **UID/GID 1000** 执行，且在 `/tmp` 下的**独立干净 clone**
  中运行：`git clone --no-hardlinks` 固定当前 HEAD（天然排除 `dsh-mobile-app/dist` 等 ignored
  本地产物与真实 HOME），复制工作树的 `node_modules` 作为受控依赖，缺少的
  dependencies/devDependencies 在 clone 内以 `NODE_ENV=development` 补齐；只对 `/tmp` 临时
  目录 chown，**不递归 chmod/chown 原工作树**。这样避免 root 可写 `chmod 000` 目录造成的
  root-only 假红（`app-carrier-routes`、`host-canary-smoke` 的 UID 0 门禁）。
- **隔离**：两条路径都把 `HOME`/`DSH_HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`XDG_DATA_HOME`/
  `XDG_STATE_HOME`/`XDG_RUNTIME_DIR` 指向隔离临时目录（不继承调用方外部值）；root 的
  clean clone 路径把 `DSH_MOBILE_PLUGIN` 重指到该 clone 的 `lib/index.js`（非原工作树）。
  `TMPDIR` 显式固定为 `/tmp`（host-canary 的 `/tmp/canary-test-*` 白名单与 turn-tail 的
  「工作区外只给 basename」用例都把 `/tmp` 当约定，不能继承外部毒值也不能藏在隔离 HOME 下）。
  临时 clone 固定建在 `/tmp`（不跟随可能含单引号的 `TMPDIR`），清理用变量引用而非路径插值；
  依赖完整性核对失败不吞错，按环境不支持处理。
- **环境不支持**（没有 `setpriv`、无法切到 UID/GID 1000、clean clone/依赖核对或安装失败、找不到
  `node`/测试文件）→ 门禁记为 `status=fail, kind=skipped` 并在报告里写明 `NODE_TESTS_SKIPPED:
  <原因>`；**不能交付、也不能作为基线例外**（例外只接受 `kind=executed` 的失败）。
- `init` 与 `verify-baseline` 的 `npm install` 显式 `NODE_ENV=development`，保证 devDependencies
  （如测试需要的 `semver`）进入独立 `node_modules`。

#### 10.4.2 报告版本与任务绑定（v2）

新报告内嵌唯一权威结果行：

```html
<!--GATES {"version":2,"issue":"<issue>","commit":"<40hex>","mode":"required","results":{...}}-->
```

- `version=2` 报告的必需门禁集合必须**完整包含 `node-tests`**；剥掉 `node-tests` 即结构不合法。
- `issue` 必须等于任务登记的 issue；`commit` 必须等于报告正文 `- 提交：\`<sha>\`` 行，且
  `report_has_commit` 仍校验交付/验证 SHA 一致。
- 新脚本 `verify` 成功/失败都会在任务登记写 `last_report_version=2`；`deliver` / `integrate` /
  `authorize-exception` 要求报告版本与登记一致——把 v2 报告手动改回 v1（五门）格式会被
  「验证报告版本/任务绑定不匹配」拒绝，**禁止用旧版本报告绕过 `node-tests`**。
- **旧证据兼容**：历史任务（没有 `last_report_version` 记录）的 v1 五门报告仍可验证/交付/集成，
  不会被追溯判无效；这类任务重新跑新脚本 `verify` 后即转为 v2 契约。
- **基线例外**：当前失败报告与基线报告必须是同一契约版本（v1/v2 不混用）、失败门禁集合完全
  一致且每项 `kind=executed`；`skipped`/`missing`/`not-run`/`lock-timeout`/`source-changed`
  不能开例外（`node-tests` 因环境不支持记为 `skipped` 时同样不可开例外）。

#### 10.4.3 合并后旧主树脚本的 `integrate` 引导

本改动合并进 GitHub `develop` 后，**主目录本地 `develop` 在 `integrate` 完成前仍是旧脚本**；
旧脚本的 `report_gate_query` 不认识 v2 报告里的 `node-tests`（也不认 `issue`/`commit` 绑定），
用它执行 `integrate` 会以「缺少有效验证证据」拒绝（fail-closed，不会误放行）。正确做法：

```bash
# 在包含已验证/已交付任务树的那台机器上，用**任务工作树（已交付且通过门禁）里的脚本**执行集成：
cd <主目录>          # 主目录（仍在 develop；脚本从任务树读取）
DSH_WT_ROLE=integrator bash /path/to/issue-<N>-<slug>/tools/worktree/worktree.sh integrate <issue> <PR>
# 或者：从已交付 SHA 检出/归档一个临时副本，用其中的 tools/worktree/worktree.sh 执行同样的命令
```

- 该脚本会自行识别主目录（`git worktree list` 第一项），核验 PR 并快进本地 `develop`，随后用
  **新脚本**在快进后的 develop 上重新跑 6 项门禁（`integrate` 报告同样为 v2）。
- 本地 `develop` 快进后，主目录的 `tools/worktree/worktree.sh` 自动更新为新脚本，之后的 `cleanup` 等
  可直接从主目录执行。**不要**为绕过旧脚本的拒绝而手工编辑报告/删 `node-tests` 或提前 `git pull` 跳过 PR 核验。

---

## 11. 记录与清理

### 11.1 每次发布必须记录

- 版本号、App 构建号、发布 UTC 时间、操作者与授权依据。
- 发布 HEAD（`git rev-parse HEAD`）、分支、工作区是否干净。
- 产物身份：清单 `app.sha256`/`plugin.sha256`/`plugin.contentSha256`、载体 tarball sha256+size、插件 tgz sha256+size。
- 演练结果：`run.json` 路径、`RESULT`、耗时、失败 reason（如有）。
- 试发布（如有）：包名、版本、dist-tag、unpublish 窗口、镜像核验结果。
- **公网正式发布（stable）**：两次 `npm publish` 的结果与 registry 核验输出、部分成功状态。**当前发布链不创建 GitHub Release**；若本次为人工兜底发布，另记录所发布的 tarball 文件名与本地 `<dist>` 路径以便追溯。
- **本地源发版（alpha/rc，§12.2，非公网）**：单列记录本地源地址（`$LOCAL_REGISTRY` 的实际受控标识，不写凭据）、本地分支/commit、版本 V/复用 build F、两 tgz 与 APK 的 size/sha256/SRI/`dist.integrity`、本地发布前后 dist-tags、隔离安装/alias 验证结果；明确记录未推双远端/未合入/未打 tag/无 CI/未写 release-meta/未动公网；证据存 ignored `dist/tmp` 或仓库外。
- **历史公网预发布**：只读归档既有证据/冻结状态；无 unpublish 例外，不可删除/改写 tag、版本、通道；恢复矩阵与冻结/人工核销另按 §10.3。
- 发布政策（仅公网 stable）：release-meta 的 commit、全局 build 分配依据（watermark/历史 tag/发布前沿/next）、发布意图状态（submitted/published/unknown/failed）、发布前/后 latest/app 指针；历史预发布意图保持原状态。
- 发布状态：`fresh` / `partial-carrier` / `fully-published`（旧 **stable** tag 重跑为只读幂等；旧预发布 tag 不再允许公网重跑），以及 tag 可达性证据（stable→release/v<core>；历史记录保留 alpha→develop 仅作迁移史）。
- 回滚（如有）：原因、时间、恢复版本、验证结果（历史预发布无 unpublish 例外；本地源版本不可变，不触碰公网）。

建议把本次 `dist/` 的 `app-carrier.json`、`manifest.json`、`publish-carrier-check`/`npm-drill` 输出一并归档到发布记录目录（仓库外）。

### 11.2 清理

- **演练现场**：默认成功后自动销毁临时 registry 与安装目录（只保留 `run.json` 与日志）；`--keep` 保留现场，确认无用后手动删除状态目录下对应 `<UTC>-<演练版本>`。
- **本地产物**：`dsh-mobile-app/dist/` 为 gitignored 本地产物；发布完成后可保留最新一份用于回滚，其余旧版本按磁盘情况清理。
- **临时目录**：确认没有遗留 Verdaccio 进程（`ss -ltn | grep <端口>`）或工作目录；异常退出时按证据目录手工清理。
- **敏感物**：keystore（`android/app/release.jks`）、`android/key.properties`、npm token 绝不提交、不写入日志/清单/文档；发布记录里只记 token 来源，不记值。
- **不可清理**：已发布到 npm 的版本与 Release 资产不可删除（除按 npm 政策在 72h 内 unpublish 的特例，且需授权与记录）；**历史公网预发布版本/tag/dist-tag 无 unpublish 例外，不可删改**。本地源 alpha/rc 产物保留在本地持久 registry，按本地源策略另行归档/清理，不影响公网。

---

## 12. release-meta 初始化、迁移与全局 build

### 12.1 创建受保护 `release-meta` 分支（一次性迁移）

前置：本机已 fetch 双远端全部 tag（`git fetch --multiple --tags origin github`），npm 只读访问可用。

```bash
# 1) 生成迁移种子（不发布任何 npm 包；旧 carrier 会下载 tarball 核验 integrity）
#    --keep 保留下载/解包现场便于核对（默认删除临时目录）
node tools/release/release-meta-bootstrap.mjs --out /tmp/release-meta-build-policy.json --evidence /tmp/legacy-carrier-evidence.json [--keep]
#    检查 watermark=32、8 个 legacyTags、8 个 legacyCarriers（3 个缺 appVersion 的旧 carrier
#    必须带 integrity + 从内嵌 manifest/APK 读出的 appBuild）
# 2) 校验种子与观测数据一致（可对尚未推送的种子文件或 github/release-meta 运行）：
#    policy watermark 允许高于观测值（迁移时人工上调过），只有低于观测值才报 regressed；
#    --watermark N 可把“观测水位”抬高后再比较。
node tools/release/release-meta-bootstrap.mjs --check --policy /tmp/release-meta-build-policy.json [--watermark N]
# 3) 创建本地 release-meta 分支（git plumbing，不切换工作树、不自动推送；已存在时默认拒绝）
node tools/release/release-meta-bootstrap.mjs --write-ref
#    --force 覆盖已存在的本地/远端 release-meta 前会读取现有 build-policy.json，
#    强制 watermark 不得降低、已登记 legacyTags/legacyCarriers 不得被丢弃。
# 4) 经授权只推 GitHub；然后在 GitHub 设为受保护分支（release-meta 单远端策略：
#    GitLab 不维护镜像，其残留分支是历史快照，不作为权威）
git push github release-meta
# 5) 首次分配：期望 next build = 33（若 npm/设备存在更高 build 则更高）
node tools/release/next-build.mjs --remotes github
```

- `watermark = 32` 取自迁移时 develop 的 build；迁移前必须人工核对是否还有“已安装/未打 tag”的更高 build，如有则上调（工具支持 `--watermark N`）。
- 3 个旧格式 carrier（`3.2.1-alpha.1/2/3-app` 缺顶层 `appVersion`）：工具下载 tarball、按 `dist.integrity` 校验 sha512、解包读取内嵌 `manifest.json` 的 `app.version`（必要时 aapt 实读 APK versionCode），登记精确 `{version, integrity, appBuild}` 并保留 `--evidence` 证据。
- 其余 5 个 carrier 直接登记 `appVersion` build 与 integrity。**不修改任何已发布包**，不重写/移动/删除历史 tag。
- `release-meta` 保护规则：只允许发布执行者/发布 workflow token 写入；水位与白名单只能通过受保护提交抬高/追加，**水位只升不降**。分支内 `build-policy.json` 副本只是提案镜像，分配端与 CI 只读 release-meta。
- **历史公网预发布记录**（如迁移登记的 `3.2.1-alpha.1/2/3-app` 等）只读保留：不删除、不改写 tag/版本/channel、不降水位；#232 后公网只发 stable，这些历史条目仍按原规则参与前沿/迁移对照，不因新政策清理。

### 12.2 本地源发版（alpha/rc 自测）

> **定位与授权**：本地源发版是把 **alpha/rc** 插件与精确配对载体发布到**本机持久 Verdaccio**（下称本地源）供本机自测的独立流程，**不是公网发布、不是 §6 演练**；不写入公网 npm、不写 release-meta、不产生发布意图、不占全局 build、不推双远端、不合入 develop、不打 tag、无 CI。必须单独获得维护者授权与对账；不能替代公网 stable 流程、§5 预检或 §6 演练门禁。下文 `$LOCAL_REGISTRY` 是经核准的本地源 URL **占位**（不要把私网地址、个人路径、凭据或密钥写进文档/提交）；实际值由维护者提供并直连使用。历史公网预发布版本/tag/dist-tag 保持只读不可变，不在本流程改动。

#### 12.2.1 前置对账与环境

1. 与维护者确认本次是**本地 alpha/rc 自测**（目标版本 V、通道 `alpha` 或 `rc`、复用前沿 build F、本地源 `$LOCAL_REGISTRY`、是否涉及 #236 同版本内容更新验证），并单独取得授权。
2. 从干净 `develop`（或本次本地验证基线）建立本地 `local/...` 分支/工作树；**不要复用/推送已有发布分支，不创建 tag**。版本与 CHANGELOG 只做本地提交，保留工作树与分支以便复查；不推送、不合并、不创建 PR（除另有公网/合入授权）。
3. 本地源必须是**经核准、长期运行的持久 Verdaccio**（非一次性的演练实例）；直连访问（不要用通用 HTTP 代理改写请求），确认 `$LOCAL_REGISTRY` 属于维护者白名单；缺失、不可达、非白名单、代理/作用域路由不符时**立即停止，不要绕过**。
4. 所有 npm 读/写命令都同时固定 registry 与 scope 路由：`--registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY"`；先运行 `npm whoami --registry="$LOCAL_REGISTRY"` 确认权限（不打印/记录 token）。同时核对包内 `publishConfig.registry`/作用域路由与本地源一致（`npm config get registry`、`npm config get @marktrue:registry` 对本地源命令生效）；任何不符即停止。
5. 记录原本地 dist-tags（只读）：`npm view @marktrue/dsh-mobile-remote dist-tags --json --registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY"`；后续只允许移动本次对应的预发布通道（`alpha` 或 `rc`）与 `app`，`latest`、另一预发布通道、`rc` 等**一律保持原值**。

#### 12.2.2 版本、复用前沿 build 与本地提交

1. **版本**：`V` 只能是 `X.Y.Z-alpha.N` 或 `X.Y.Z-rc.N`（SemVer 预发布；局部自测用）；载体 `V-app`，App 为 `X.Y.Z+F`。不得把 stable 或其它预发布当作本地源版本；同一 `V` 或 `V-app` 一旦在本地源发布即不可覆盖/复用。
2. **核对未占用**：在本地源核 `V` 与 `V-app` 均 404（`npm view @marktrue/dsh-mobile-remote@V version --registry="$LOCAL_REGISTRY"` 等；不查/不写公网）；若已存在则更换新版本，不得覆盖或删除旧版本。
3. **只读确定公网发布前沿 F**：F 是**公网发布前沿**（公网已发布 carrier 的 `appVersion` build 与已核验 legacy 映射的最大值；例如 `node tools/release/next-build.mjs --remotes github` 只读输出中的 `frontier`，不得用本地最新/设备值/watermark/next−1 推算），且必须 **> 当前 `dsh-mobile-app/pubspec.yaml` 的 build**；不满足则停止并核对基线（工具会用当前 pubspec 与前沿对照）。本地源发版**不调用 `next-build`**、不分配新全局 build、不写 release-meta。
   > 同一本地分支一旦 prepare 到 `X.Y.Z+F`，不能再对同一 build F 重复执行 `prepare-release`（工具会报 build 未递增）；下一次本地源发版须从干净 develop（或本次验证基线）新建本地 `local/...` 分支后再执行。
4. **准备版本/CHANGELOG**：显式复用 F 并指向本地源：
   ```bash
   node tools/release/prepare-release.mjs --version "$V" --build "$F" --registry "$LOCAL_REGISTRY"
   git diff --check
   ```
   核对 `package.json` version/精确 carrier alias（`npm:@marktrue/dsh-mobile-remote@${V}-app`）、pubspec `X.Y.Z+F`、CHANGELOG 骨架；填 CHANGELOG 的真实摘要（相对上次本地 alpha/rc 的变更、本地源/复用 build F/#236 首次引导与自动更新边界/未验证项等，清单 notes 取该条目全文）。本地测试构建可包含仅本地分支的测试标记（不进入 develop/公网），但不得改变 UI/版本号/功能语义。
5. **本地提交**：把版本/CHANGELOG（及确需的仅本地测试构建标记）提交到本地 `local/...` 分支；`git status --short` 干净；提交信息注明本地源测试构建。**不推双远端、不建 tag、不触发 CI**；提交仅在本地分支，不合入 develop。

#### 12.2.3 门禁、构建与预检

1. 跑六项门禁（与 §10.3.1 相同：flutter analyze / flutter test / node-tests / timeline-contract / account-usage / kotlin-usage-panel；登记任务树可用 `tools/worktree/worktree.sh verify` 并保留报告，非登记本地树按同集合在隔离环境执行）；失败修复后重新验证，不跳过。
2. 用**正式 release key** 现场构建 APK（同一 keystore；不打印/提交 `key.properties` 或密钥）：
   ```bash
   cd dsh-mobile-app && flutter build apk --release && cd ..
   ```
   即使版本号/build 不变，只要 App 内容有变化（UI/逻辑/本地测试标记）就必须重新构建，不得复用旧 APK。
3. 完整打包预检（不传 `--drill`，不发布）：
   ```bash
   bash dsh-mobile-app/tools/package-release.sh
   ```
   产物在 `dsh-mobile-app/dist/`：`DSH-Remote-vX.Y.Z.apk`、`dsh-mobile-remote-v${V}.tgz`、`marktrue-dsh-mobile-remote-${V}-app.tgz`、`manifest.json`、`app-carrier.json`。实读 `aapt dump badging`（`versionName=X.Y.Z`、`versionCode=F`）与 `apksigner verify --print-certs`（证书与既有公网/本地发布一致；不一致停止），记录两 tgz 与 APK 的 bytes/sha256/SRI、`manifest.plugin.contentSha256`。
4. 记录构建/预检日志与 hash 到 ignored `dist/tmp/` 或仓库外证据目录（不触主目录 tracked）；任何预检/签名/清单/配对失败即停止，不发布。

#### 12.2.4 发布到本地源（仅本地；先载体后插件）

1. 发布前核对原 dist-tags（§12.2.1）与目标版本仍 404。可用 `--dry-run` 核对 npm 解析到的 registry 是 `$LOCAL_REGISTRY`（不带公网）。
2. **先载体**（显式 `--tag app`，只动本地 `app`，绝不 `latest`）：
   ```bash
   CARRIER_TGZ="dsh-mobile-app/dist/marktrue-dsh-mobile-remote-${V}-app.tgz"
   npm publish "$CARRIER_TGZ" --tag app \
     --registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY"
   npm view "@marktrue/dsh-mobile-remote@${V}-app" version dist.integrity --json \
     --registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY"
   # 期望：版本/身份存在，本地 dist-tags 的 app = ${V}-app；latest 与历史/其它通道未变
   ```
3. **后插件**（`CHANNEL` 为 `alpha` 或 `rc`，与 `V` 的预发布首段一致；只动该本地通道，不动 `latest`/其它通道）：
   ```bash
   PLUGIN_TGZ="dsh-mobile-app/dist/dsh-mobile-remote-v${V}.tgz"
   CHANNEL=alpha   # 或 rc；必须与 V 一致
   npm publish "$PLUGIN_TGZ" --tag "$CHANNEL" \
     --registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY"
   npm view @marktrue/dsh-mobile-remote dist-tags --json \
     --registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY"
   # 期望：对应 alpha 或 rc = ${V}，app = ${V}-app；latest/其它通道保持原值
   ```
4. **部分失败**（载体成功、插件失败等）：立即停下核对本地 registry 实际版本/integrity 与本地日志；不覆盖已发布版本、不重发同版本、不移动其它通道；修复后按新版本重走本流程（同版本不可复用）或由维护者明确处理。发布只针对 `$LOCAL_REGISTRY`；不得对公网 npm 执行任何 publish/tag 写操作。

#### 12.2.5 发布后核验、证据与真机边界

1. **实际下载两 tgz 核字节**：从本地源下载/`npm pack` 两件到证据目录，核对 size/sha256/SRI 与本地 `dist/` 及 `npm view ... dist.integrity` 逐字节一致；解包载体核对内嵌 `manifest.json`、APK 大小/sha256 与 dist 清单/APK 一致、载体 `app.version=X.Y.Z+F`、`app.sha256`、`plugin.contentSha256`；插件 `package.json` version=`V`、精确载体 alias、CHANGELOG 含本次条目。
2. **隔离安装冒烟**（独立 HOME/TMPDIR/npm cache；不启动宿主）：
   ```bash
   npm install "@marktrue/dsh-mobile-remote@${V}" \
     --registry="$LOCAL_REGISTRY" --@marktrue:registry="$LOCAL_REGISTRY" \
     --ignore-scripts --no-audit --no-fund
   ```
   核对插件版本、可选载体精确别名安装（`V-app`）、关键文件/文档、载体 APK/manifest/哈希与清单一致；`@alpha`/`@app`（或 `@rc`）在本地源解析到本次版本与载体；不触碰真实宿主/手机。
3. **证据留存**：本地源发版记录单独保存（ignored `dist/tmp/` 或仓库外），包含版本 V、复用 build F、基线/本地 commit、构建/预检日志、本地源地址标识（不含密钥）、两 tgz/APK 的 size/sha256/SRI、发布前后本地 dist-tags、下载/解包/隔离安装结果、未验证项；不使用公网 release-meta/意向台账作为本地源证据。
4. **部署与真机另授权**：更新宿主插件/重启宿主、手机安装/卸载/重装、真机自动更新验证均**另行授权**、由维护者执行；本流程不触碰宿主 profile、不重启宿主、不安装手机。
5. **#236 同版本内容自动更新边界**（ADR 0048 / `docs/03-api.md` §2.2）：仅在本地/预发布通道，当宿主固定发布的配对插件版本为预发布、App core+build 相同且 `release.app.sha256` 与**已安装 APK 的 SHA-256** 不同时，App 在启动且 bootstrap 成功或回前台且连接就绪时自动出「发现新版本 vX.Y.Z+F」横幅；确认→下载并校验 size/sha256/签名→系统安装器→安装后仍显示同一 `X.Y.Z+F` 并按已安装 APK 内容 hash + 插件健康确认收尾。**首次需手动安装含 #236 逻辑的构建**（历史本地 alpha 如 `3.4.3-alpha.4`/`3.4.3+84` 为示例）；之后新本地 alpha/rc 内容变化才能自动提示。自动检查仅有上述两个触发点（运行中宿主更新后需切后台再回前台或重启；10 秒内去重）；取消/失败/未完成提示可重试、不误判成功；**Android 是否允许同 versionCode 覆盖由系统安装器决定**，被拒只能手动卸载重装或另行递增版本，禁止伪造版本号绕过；没有 #236 逻辑的旧端/旧原生无法自动完成同版本更新。不把实现密码/密钥/私网地址写入发布文档。
6. **历史示例与下一正式版**：`3.4.3-alpha.1`、`3.4.3+84`、`3.4.3-alpha.1-app` 等仅为历史示例；本地源复用 build F 不占全局 build。下一次公网 stable 仍按 `next-build` 的 `max(水位, 历史 tag build, 公网发布前沿)+1` 重新分配（`85` 也只是当时示例），不因本地源发版而改变或跳过。

#### 12.2.6 禁止与停止条件

- 禁止：推双远端/建 PR/合入 develop、打 tag、触发 Actions/CI、写 release-meta、向公网 npm 发布/移动公网 dist-tag、改主目录 tracked/宿主 profile/重启宿主/安装手机/其它工作树/外部插件、覆盖/重复发布同一本地版本、删除或移动历史公网预发布版本/通道、把本地源发版当作公网正式发布或 §6 演练。不得调用 `next-build` 分配本地 build、不得写 release-meta、不得跳过 §5 预检/六门/签名校验。
- 停止条件：本地源未核准/不可达/路由或权限不符、版本已占用、F 非只读核验值或不大于当前 pubspec、六门/构建/预检/签名/清单/配对/下载/安装/哈希任一步失败、出现公网写入意图或通道意外变化——立即停止并报告证据，不绕过。

### 12.3 release 线与 cherry-pick

- `release/vX.Y.Z` 从 develop 的**已实机验证/已验证提交**切出，**不依赖公网 alpha/rc tag**（公网不再发布预发布），也不在公网 bump `X.Y.Z-rc.N` 或发布 rc；release 线保持 stable `X.Y.Z`，按 §3 用 `next-build` 分配全局 build、经受权 stable tag 由 CI 发布。
- 冻结新功能：release 只接受本版本修复、版本号与 CHANGELOG。
- develop 上的修复先修 develop，再 cherry-pick 到 release；release 上的修复再 cherry-pick 回 develop。**禁止 merge develop 到 release**。
- stable 发布后 develop 可进入下一 core；跨 core 的设备更新限制见 §12.4。本地源 alpha/rc 自测（§12.2）不产生/不依赖公网 tag，也不改变 release 线的 stable 版本语义。

### 12.4 同 core / 跨 core 限制

- 公网 stable 仍按 App 版本比较（先 core、再 build）判定更新，不因 #232 改变。
- **本地/预发布同版本内容更新（ADR 0048）**：仅当宿主固定发布的配对插件版本为预发布、本机与远端 App core+build 完全相等且显式带 build、`release.app.sha256` 合法且与**已安装 APK 的 SHA-256** 不同时，才产生同版本 `updateAvailable`；相同/读不到/非法/stable 一律不提示；`remoteOlder` 防降级优先。安装后须按已安装 APK 内容哈希确认（取消/失败保留可重试）；`android` 同 versionCode 覆盖是否允许由系统决定。该能力依赖已装端含 #236 逻辑，旧端仍需手动安装。详见 `docs/03-api.md` §2.2、ADR 0048 与本地源验证步骤 §12.2。
- **跨 core 不在本期承诺范围**：`3.2.5+40 -> 3.2.4+41` 会被判定 `remoteOlder`；反向可能安装降级失败。需要人工安装/卸载重装，或另立设计改造更新判定。
- 公网不再有 alpha/rc 交错发布保证（公网仅 stable，无预发布通道移动）；本地源 alpha/rc 自测复用公网前沿 build、不属于公网版本线，同一 core 内验证不改变版本比较语义；跨 core 本地测试仍受上述人工安装限制。

---

## 附录 A：Android APK 构建与排障

> 本附录由原「Android APK 构建与排障指南」全文并入发布手册（发布主流程见 §4）；内容未删减，标题层级与编号调整为 A.x 以适配附录。构建环境/代理/Gradle/签名等问题优先查本附录，再回 §4。

本文记录 `dsh-mobile-app` 的 Android Release APK 构建流程，以及首次构建、网络代理、Gradle、缓存和签名相关的常见问题。每个 shell 代码块均假定从仓库根目录独立执行，代码块内另有 `cd` 时除外。


### A.1 当前构建基线

| 组件 | 当前项目使用版本 |
|---|---|
| Flutter | 3.47.1 stable（项目要求 3.47+） |
| Dart | 3.13.1（`pubspec.yaml` 要求 `^3.13.0`） |
| JDK | 17 |
| Android Gradle Plugin | 9.1.0 |
| Gradle Wrapper | 9.3.1 |
| Kotlin | 2.4.0 |

以仓库中的 `pubspec.yaml`、`android/settings.gradle.kts` 和 Gradle Wrapper 配置为准。升级 Flutter、AGP、Gradle 或 Kotlin 时应一起验证，避免只升级其中一项。

### A.2 构建前检查

确认 Flutter、Java 和 Android SDK 可用：

```bash
flutter --version
java -version
flutter doctor -v
```

如果工具安装在自定义目录，可在当前终端临时设置：

```bash
export JAVA_HOME=/path/to/jdk17
export ANDROID_HOME=/path/to/android-sdk
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="/path/to/flutter/bin:$JAVA_HOME/bin:$PATH"
```

`dsh-mobile-app/android/local.properties` 至少应包含本机 SDK 路径，例如：

```properties
sdk.dir=/path/to/android-sdk
flutter.sdk=/path/to/flutter
```

`local.properties` 是本机文件，已被 Git 忽略，不应提交。

### A.3 标准 Release 构建

推荐通过 Flutter CLI 构建：

```bash
cd dsh-mobile-app
flutter pub get
flutter analyze
flutter test
flutter build apk --release
```

成功标志：命令退出码为 0，并出现 `Built ...app-release.apk`。标准产物位于：

```text
dsh-mobile-app/build/app/outputs/flutter-apk/app-release.apk
```

若只需直接调用 Android 构建链，也可使用：

```bash
cd dsh-mobile-app/android
./gradlew :app:assembleRelease --no-daemon --console=plain --max-workers=2
```

直接调用 Gradle 时，产物通常位于：

```text
dsh-mobile-app/build/app/outputs/apk/release/app-release.apk
```

直接 Gradle 构建适合排查具体 Android 任务；日常发布仍建议使用 Flutter CLI。

### A.3.1 测试构建：假版本清单（已于 issue #113 退役）

原「APK 内置版本不变、只把 manifest 写成 `+99`」的测试配方（`ALLOW_TEST_MANIFEST_VERSION` / `MANIFEST_VERSION` / `UPDATE_DIR`）已随 issue #113 退役：假清单与 APK 实际身份不符，`package-release.sh` 现在对这三个变量 **fail-closed 退出 1**（不写任何产物）。重复验证自动更新改走 npm 通道，见 §4.2 与 §6（`tools/release/npm-drill.mjs`）。

### A.4 首次构建需要出网（代理由 .env 驱动）

首次构建会从 Google Storage / pub 下载 Flutter Android 引擎与依赖，因此需要出网。**代理地址属于环境特定信息，不写在文档或脚本里**，改为项目根 `.env`（已被 `.gitignore` 忽略）中声明：

```sh
# 项目根 .env
DSH_PROXY_ENABLED=1
DSH_PROXY_HTTP=http://<proxy-host>:<port>
DSH_PROXY_SOCKS=socks5://<proxy-host>:<port>
```

`tools/worktree/worktree.sh init/verify` 会自动读取它并导出：

- `HTTP_PROXY` / `HTTPS_PROXY`（来自 `DSH_PROXY_HTTP`）
- `ALL_PROXY`，以及给 Gradle/JVM 用的 `-DsocksProxyHost/-DsocksProxyPort`（来自 `DSH_PROXY_SOCKS`；JVM **不认** `ALL_PROXY`）

未创建 `.env` 或 `DSH_PROXY_ENABLED` 不为 `1` 时**完全不设代理**——离线/直连环境保持默认即可。模板见仓库根的 `.env.example`。

#### A.4.1 手动构建（不经 worktree.sh）

如果直接调用 Flutter/Gradle 而非 `tools/worktree/worktree.sh`，需自己导出等价变量：

```bash
# HTTP 代理（Flutter/pub 走这个）
export HTTP_PROXY=http://<proxy-host>:<port>
export HTTPS_PROXY="$HTTP_PROXY"
export http_proxy="$HTTP_PROXY"
export https_proxy="$HTTPS_PROXY"
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"

# Gradle/JVM 不认 ALL_PROXY/HTTP_PROXY，必须显式给 socks 参数
export GRADLE_OPTS="-DsocksProxyHost=<proxy-host> -DsocksProxyPort=<port>"

cd dsh-mobile-app
flutter build apk --release
```

> 早期文档曾写死 `127.0.0.1:1080` 的 HTTP 代理；该地址随构建环境迁移已不存在，
> 填入实际代理地址即可，不要再照抄旧值。

#### A.4.2 验证出网

先确认代理能访问 Flutter Storage（把地址换成实际代理）：

```bash
curl -x http://<proxy-host>:<port> \
  -I --max-time 15 \
  https://storage.googleapis.com/download.flutter.io/
```

返回任意有效 HTTP 响应（如 `HTTP/2 200`）说明链路可用。若 Flutter 已下载过引擎、依赖命中本地缓存，则离线（`--offline`）也能完成构建，此时不设代理是正常的。

### A.5 干净重建

普通代码修改不需要每次清理。遇到缓存异常或需要确认可重复构建时执行：

```bash
cd dsh-mobile-app
flutter clean
flutter pub get
flutter analyze
flutter test
flutter build apk --release
```

也可以只清理 Android 产物：

```bash
cd dsh-mobile-app/android
./gradlew clean --no-daemon --console=plain
```

不要把删除整个 `~/.gradle/caches` 作为首选方案；这会使所有 Gradle 和 Flutter 引擎依赖重新下载。

### A.6 Release 签名

正式分发必须使用固定的 release keystore。若 `android/key.properties` 不存在，项目会回退到 Debug 证书，仅适合本机测试。

生成 keystore：

```bash
cd dsh-mobile-app
keytool -genkeypair -v \
  -keystore android/app/release.jks \
  -keyalg RSA \
  -keysize 2048 \
  -validity 10950 \
  -alias dsh
```

创建 `android/key.properties`：

```properties
storePassword=<密码>
keyPassword=<密码>
keyAlias=dsh
storeFile=app/release.jks
```

`release.jks` 与 `key.properties` 均已被 Git 忽略。不要提交，也必须安全备份；丢失或更换 keystore 后，已安装旧版本的用户无法直接覆盖升级。

检查 APK 签名：

```bash
APP_ROOT="$(git rev-parse --show-toplevel)/dsh-mobile-app"
APK="$APP_ROOT/build/app/outputs/flutter-apk/app-release.apk"
APKSIGNER="$(find "$ANDROID_HOME/build-tools" -type f -name apksigner -print | sort -V | tail -1)"
"$APKSIGNER" \
  verify --verbose --print-certs "$APK"
```

至少应看到 `Verifies`、签名方案结果和正确的证书摘要。`CN=Android Debug` 表示当前使用的是 Debug 回退签名，不应作为正式发布包。如果 `APKSIGNER` 为空，请先通过 Android SDK Manager 安装 Android SDK Build-Tools。

### A.7 产物校验

构建完成后建议记录文件大小、SHA-256 和签名信息：

```bash
APK="$(git rev-parse --show-toplevel)/dsh-mobile-app/build/app/outputs/flutter-apk/app-release.apk"
stat "$APK"
sha256sum "$APK"
file "$APK"
```

发布前还应确认：

- `pubspec.yaml` 中的 `version: X.Y.Z+BUILD` 正确；
- 使用预期的 release 证书，而不是 Debug 证书；
- SHA-256 与发布清单一致；
- 用相同签名覆盖安装旧版本成功；
- 自动更新的检查、下载、签名预检和安装流程已真机验证。

### A.8 常见问题与处理办法

#### A.8.1 构建长时间停在 `:app:mergeReleaseNativeLibs`

**现象**：普通日志只显示以下一行，数分钟没有新输出：

```text
> Task :app:mergeReleaseNativeLibs
```

**常见原因**：Gradle 正在后台下载 Flutter 的 ARMv7、ARM64 和 x86_64 引擎 JAR。普通日志不显示下载进度，看起来像死锁。本项目曾在这里等待，实际请求地址为 `storage.googleapis.com/download.flutter.io`。

**诊断**：

```bash
cd dsh-mobile-app/android
./gradlew :app:mergeReleaseNativeLibs \
  --no-daemon --console=plain --max-workers=2 --info
```

若 `--info` 输出出现 `Downloading https://storage.googleapis.com/...`，说明任务没有死锁，只是在下载。

**处理**：按附录 A.4同时配置环境变量和 JVM 代理参数，然后保持单个构建进程运行。首次下载可能需要 5～15 分钟；缓存完成后后续构建会明显加快。

#### A.8.2 `curl` 能走代理，但 Gradle 仍然很慢或超时

**原因**：代理环境变量只证明 `curl` 配置正确，Java/Gradle 可能未读取它们。

**处理**：除 `HTTP_PROXY` 和 `HTTPS_PROXY` 外，再设置 `GRADLE_OPTS`，或向 Gradle 传入以下参数：

```text
-Dhttp.proxyHost=127.0.0.1
-Dhttp.proxyPort=1080
-Dhttps.proxyHost=127.0.0.1
-Dhttps.proxyPort=1080
```

`proxyHost` 只写主机名或 IP，不要写 `http://`；协议只出现在 `HTTP_PROXY` 的 URL 中。

#### A.8.3 多个 Gradle 构建互相等待或提示锁被占用

**现象**：日志出现 cache lock、daemon busy，或多个构建都没有进度。

**处理**：不要同时运行多个 Flutter/Gradle 构建。先确认进程：

```bash
pgrep -af 'GradleDaemon|GradleWrapperMain|flutter'
```

停止当前项目的 Gradle daemon：

```bash
cd dsh-mobile-app/android
./gradlew --stop
```

确认旧构建已退出后，只启动一个新构建。不要盲目结束系统中属于其他项目的 Java 进程。

#### A.8.4 Kotlin 增量缓存损坏

**现象**：出现 `Could not close incremental caches`、缓存文件无法关闭或增量编译状态异常。

**处理**：项目已在 `android/gradle.properties` 设置 `kotlin.incremental=false`。若仍发生：

```bash
cd dsh-mobile-app
flutter clean
flutter pub get
flutter build apk --release
```

#### A.8.5 `flutter: command not found`、`java: not found` 或 JDK 版本错误

**处理**：把 Flutter 和 JDK 17 加入 `PATH`，并设置 `JAVA_HOME`。随后重新执行：

```bash
flutter --version
java -version
flutter doctor -v
```

当前 Android 构建链以 JDK 17 为基线，不要随意切换到过旧 JDK。

#### A.8.6 `SDK location not found` 或 `flutter.sdk not set`

**处理**：检查 `dsh-mobile-app/android/local.properties`，确认 `sdk.dir` 和 `flutter.sdk` 是本机存在的绝对路径。该文件不可直接复制其他机器的路径。

#### A.8.7 AGP 9 / Kotlin 弃用警告

**现象**：日志提示 `android.builtInKotlin=false`、`android.newDsl=false` 或 `org.jetbrains.kotlin.android` 将弃用。

**说明**：在当前 Flutter 3.47.1 模板和依赖组合中，这些是迁移警告，不是本次构建失败原因。只要最终出现 `BUILD SUCCESSFUL`，可以正常产出 APK。

**处理**：不要为了消除警告单独删除配置或升级单个插件。后续迁移 Built-in Kotlin 时，应一起验证 Flutter、AGP、Kotlin 和 `mobile_scanner` 等插件，并完成完整构建与真机回归。

#### A.8.8 插件 Manifest 或 Android API 弃用警告

依赖插件可能提示 Manifest 的 `package` 属性被忽略，应用 Kotlin 代码也可能提示旧 Android API 弃用。这些警告不会阻止当前构建，但升级依赖时应复查。判断构建是否成功应以退出码、`BUILD SUCCESSFUL` 和 APK 校验为准。

#### A.8.9 构建成功但手机提示签名不一致

**原因**：新 APK 与手机已安装版本使用了不同 keystore，常见于正式签名与 Debug 回退签名混用。

**处理**：

- 正式升级：使用与旧版本完全相同的 keystore、alias 和密码重新构建；
- 无法找回旧 keystore：只能卸载旧 App 后重新安装，并重新扫码配置；
- 构建后用 `apksigner verify --print-certs` 对比证书 SHA-256。

#### A.8.10 `apksigner` 提示 `java: not found`

`apksigner` 自身也需要 Java。临时补充 JDK 17 到 `PATH`：

```bash
export JAVA_HOME=/path/to/jdk17
export PATH="$JAVA_HOME/bin:$PATH"
apksigner verify --verbose --print-certs app-release.apk
```

#### A.8.11 磁盘或内存不足

Flutter、Gradle、Android SDK、NDK 和中间产物会占用数 GB 空间。检查：

```bash
df -h .
free -h
```

优先清理当前项目产物：

```bash
cd dsh-mobile-app
flutter clean
```

不要随意删除整个 Android SDK、Flutter SDK 或 Gradle 用户缓存。

### A.9 本次成功构建记录

> 以下为**历史记录**，如实保留当时的环境细节（含当时使用的代理地址 `127.0.0.1:1080`）。
> 该代理已随构建环境迁移不再存在，**不要照抄本节的代理值**；当前做法见 A.4。

2026-08-24 在 Linux 环境完成一次 Release 构建：

- 分支：`feature/app-auto-update`；
- 构建命令：直接执行 `:app:assembleRelease`；
- Google 下载通过 `http://127.0.0.1:1080/`；
- 首次构建耗时：11 分 33 秒；
- Gradle 结果：`BUILD SUCCESSFUL`，366 个任务中 310 个执行、56 个命中缓存；
- APK 大小：72,966,782 bytes；
- SHA-256：`f5d0966cf219792bc23e0e71607d3b2f55456401abf9e4ad48ab55a747f1fe48`；
- 因没有 `android/key.properties`，该次产物使用 Debug 回退证书，仅用于测试；
- `apksigner` 验证结果为 v2 签名通过、v1 未启用。

该哈希只对应这一次本地产物。代码、依赖、版本号或签名变化后，APK 大小与哈希都会改变。
