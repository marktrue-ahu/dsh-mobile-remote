# 09 兼容性说明（Compatibility）

> 版本：v3.1.5（当前仓库发布基线；用量与额度功能以当前插件/API 实现为准） · 面向：开源使用者 / 二次开发 / 多设备部署

> ⚠ **平台范围（issue #6）**：`/m/api/files*`（文件下载/上传）的 TOCTOU 防护基于 descriptor-relative 语义，**仅 Linux/macOS 可用**；**Windows 返回 `503 files-unavailable`**（安全 fail-closed，理由见 docs/04 §6）。其余功能（会话、消息、审批/问询、目录浏览、通知、推送、用量查询）不受平台限制。

本文回答两个问题：**App 在哪些手机上能跑**，以及**插件在什么样的 Harness 上能跑**。

---

## 1. 版本要求

| 组件 | 要求 |
|---|---|
| 桌面端 DSH（Harness） | 插件不按宿主版本号硬拦截；可用性取决于宿主提供的 Remote RPC、事件桥等接口。诊断提供 `services` / `checks`，**并自 v3.1.6 起提供宿主能力三态报告**（`checks.hostCapabilities` 的 `ok`/`drift`/`missing` 与 `checks.hostGeneration`）；仍**不返回宿主版本号**，因此不要把插件版本推断为宿主能力。见 §2.6；**`0.2.1` 起进程内网关调用强制显式 Peer，由 §2.7 适配（issue #34）** |
| dsh-mobile-remote 插件 | **v3.1.5**；`/m/api/diagnostics` 提供 `services` / `checks`，并提供 `/m/api/account-usage` |
| 手机 App（Android） | v3.1.5（与插件同版本便于配对；不同版本按 API 增量兼容）；Android 7.0+、64 位机型 |
| 字段级兼容（v3.1.0） | `reasoning`/`title` 为纯增量字段：新插件+旧 App 无影响（忽略新字段）；新 App+旧插件自动回退（不渲染折叠块 / 桌面宠物标题兜底短码）——任意组合均可使用 |
| 字段级兼容（v3.1.1） | `/m/api/directories` 根视图新增 `sep`（服务端路径分隔符）；新插件+旧 App 忽略该字段即可（旧 App 在 WSL 上仍按 `\` 拼接，由服务端`normalizeServerPath` 归一化兜底，浏览/建夹/建会话均可用）；新 App+旧插件缺少 `sep` 时按根视图推断分隔符——任意组合均可使用 |
| 字段级兼容（v3.1.3） | `/m/api/diagnostics` 增加审批策略与远程事件桥状态（`checks.approvalMode` / `checks.remoteEvents`）；旧版 App 忽略新增字段，不受影响 |
| 用量与额度（v3.1.5） | 新插件+新 App 通过 `/m/api/account-usage` 显示 DeepSeek/Codex/OpenCode Go；旧 App 忽略新端点。新 App+旧插件进入该入口会显示“电脑端插件版本过旧”，不影响其它功能；升级插件后无需重新配置凭据 |
| 桌面宠物面板用量与额度（沿用 ADR 0008） | 新 App+新插件：桌面宠物面板展开时按需展示三来源区块（金额行文字 + 配额行细条/颜色），整块可点进详情页。新 App+旧插件：区块整体降级为原有单行余额（点击仍=去充值），其余面板功能不受影响；旧 App 忽略新端点。无新增服务端契约 |
| 外观：皮肤与图标（v3.2.2 build 27） | **纯 App 侧，无服务端契约变化**。皮肤是 `ThemeExtension` 令牌，旧插件照常工作；默认皮肤令牌与旧版逐值一致。App 图标用 8 个 `activity-alias`，只在 Android 生效（其它平台隐藏入口） |
| 图标入口迁移（build 27） | 启动入口从 `com.dsh.remote.MainActivity` 改为 `com.dsh.remote.IconDefault`：**升级后桌面旧快捷方式可能失效一次**（组件名变化，桌面固定的是组件名），首次启动有一次性说明引导重拖。抽屉入口不受影响 |
| 桌面宠物前台联动（build 27） | `MainActivity.onStart/onStop` → 服务根视图 `GONE`：App 在前台时收起宠物与状态气泡/迷你面板；`设置 → 桌面宠物 → App 在前台时收起` 可关。旧系统不涉及（仅原生层行为） |
| 图标主题化与圆形图标 | **已知缺口**：`mipmap-anydpi-v26` 未提供 `<monochrome>` 层，Android 13 主题图标不生效；未声明 `android:roundIcon`，圆形图标机型退化为方形。计划在后续版本补齐，不影响功能 |
| Flutter 构建环境 | Flutter 3.35+（Dart SDK ^3.13） |
| **DSH 0.3.0 兼容（issue #222）** | 隔离宿主实测（`@deepseek-ai/dsh@0.3.0-rc.1`，独立 `HOME`/`DSH_HOME`、回环高位端口、插件候选 tarball）通过：`/m/api/bootstrap` 200 `ok:true`、`checks.hostCapabilities` 全 `ok`、`hostGeneration.modelsEndpoint=models/catalog`；RC1 `dsh-api-remotes` 端点表 170 条、**只有** `models/catalog`（旧名不存在，回退链按候选序命中新名）、`agent-loop` 设置命名空间仍在。RC1 把 `sessionProjections.registrations` 收成私有 `viewCells`，插件改为形状探测（§2.1），否则 `turnOutline`/`teamMode` 能力位会静默变 false。真机/浏览器 Peer、非空模型目录与合成审批未在隔离环境验证（无浏览器、无模型凭据）。 |
| **DSH 0.2.3-alpha.4 端点迁移（issue #211）** | 上游把 `session/modelCatalog` 改名为 `models/catalog`（`0.2.3-alpha.4` 起旧名被删）。插件按 **ADR 0017** 以「候选序列 + 探测回退」适配：`session/models` 依次尝试 `session/modelCatalog`（旧名优先）与 `models/catalog`，**只有** `gateway/invocation-unavailable` 才换下一个候选，进程内只缓存正解。已核对的三代宿主端点表：`0.2.2-rc.5`（158 条，旧名）、`0.2.3-alpha.3`（167 条，旧名）、`0.2.3-alpha.4`（168 条，新名），夹具 `test/fixtures/host-endpoints.json` + `test/host-compat-023-*` 在 `node --test` 里钉住「每代宿主每个候选序列至少有一个端点存在」。真实宿主端到端**未验证**（本机 Node `v24.19.0` 低于 alpha.3 起的 `^24.22.3 \|\| >=26.13.1`，宿主无法启动）。 |
| 插件更新（#272） | 本插件自更新已整体移除：插件本体在**电脑端 DSH「插件」页**更新（宿主 `pluginManager`）；手机端不提供当前连接插件升级路径。详见 §2.8 |

**DSH ≥0.2.3 路由准入（issue #216）**：DSH 自 `0.2.3` 起把 `webServer.register()` 的 `auth` 默认值改为 `required`：未声明 `auth` 的路由会在**宿主准入层**被拒绝，响应是纯文本 `401 unauthorized`（与插件自己返回的 JSON `auth-required` 可区分）。手机端没有、也不该有 DSH 浏览器登录 Cookie，所以本插件的两条 HTTP 路由——`/m/api`（`kind: "prefix"`）与 `/m/qr.png`（`kind: "exact"`）——都显式声明 `auth: "anonymous"`；漏掉 `/m/qr.png` 会让二维码渲染失败。匿名只移除 **DSH 层**的 Peer 凭据要求：插件自身的 host 白名单、`x-mobile-token` 常量时间比对、登录失败限流（10 次/60s）、跨站拦截与 fail-closed，以及 `/m/api/qr-config`、`/m/qr.png` 的 loopback + 代理头围栏全部不变（匿名 ≠ 不校验来源）。对旧宿主安全：`0.2.2-rc.5` 的 `register()` 只是 `Map.set`，会忽略未知的 `auth` 字段，无需版本分支。回归用例 `test/host-compat-023-route-auth.test.mjs` 用假 `webServer` 捕获 `register` 入参，钉住两条路由的 `auth`（移除字段或只漏 `qr.png` 都会失败）。真机验收必须从**非 loopback 地址**（LAN IP）请求 `/m/api/*`：`127.0.0.1` 走 DSH 的可信本机路径，会掩盖这一缺陷。

**声明式兼容范围（`peerDependencies`）**：`@deepseek-ai/dsh-{credentials,llm,sandbox-policy,scope}` 声明 `>=0.1.0-rc.6 <=0.4.0 || >=0.2.0-0 <0.2.0 || >=0.2.1-0 <0.2.1 || >=0.2.2-0 <0.2.2 || >=0.2.3-0 <0.2.3 || >=0.3.0-0 <0.3.0 || >=0.4.0-0 <0.4.0`。#260 在 #166、#222 的基础上接纳 `0.4.0` 稳定版及其预发布。裸上界也接纳 `0.3.1` 等 `0.3.x` 稳定版，但 npm 默认仍拒绝 `0.3.1` 预发布和 `0.4.1`、`0.5.0`（含预发布）。范围内的破坏性变更依靠 daily canary 和运行时能力探测发现。

**DSH 0.4.0 隔离验证（#260）**：`0.4.0-alpha.1` 与 `0.4.0-rc.1` 各有 175 个远端端点，均移除 `session/page`，后者将 `session/search` 换为 `session/searchStream`。独立 profile 使用占位模型配置验证了 bootstrap、创建与列出会话、模型目录、子代理列表、设置读取及合成审批（SSE 接收并拒绝）。未调用真实模型，未做手机端验收。两版宿主均声明 Node `^24.22.3 || >=26.13.1`。

> **Node 门槛**：DSH `0.2.3` 把 Node 要求提高到 `24.22.3`，而本插件**不声明 `engines`**（用户裁决）。因此版本过低时不会在 `npm install` 阶段被拦，而是在宿主启动时由 DSH 自己报错。

注意两条判定通道语义不同：宿主 `@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility()` 用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`（运行时放行预发布）；npm / pnpm 安装期的 peer 解析用默认语义，所以预发布宿主必须在范围里显式出现。上界**只用于声明可安装边界**，功能路径仍按能力探测（ADR 0017），不按版本号做功能门禁。

`services` 一节保留 `pluginManager` / `hmr` 两项，可直接看到宿主是否提供这两项能力。

**快速自检**：手机 App → 设置 → 环境诊断。`services` 一节列出每个内核服务是否存在；**v3.1.3+ 看 `checks.approvalMode`**（生效策略）与 **`checks.remoteEvents`**（`true` = `$events` 双端呈现通道就绪，`false` = both 降级 mobile 或配置即 mobile/desktop）；`notes` 说明当前审批策略实际语义与**任何非全绿的宿主能力**。

**v3.1.6+ 新增宿主能力自检**（ADR 0017；issue #30 起补原因码）：

- `checks.hostCapabilities`：逐项给出三态——`ok` / `drift` / `missing`。**`models.catalog`（issue #211）** 覆盖模型目录端点：`ok`=候选端点有一个成功应答；`missing`=候选全被判「端点不存在」（`gateway/invocation-unavailable`）；`drift`=其它网关错误（原因码 `models-arguments-invalid` / `models-result-invalid` / `models-rpc-unavailable`）。`drift` 是**能力语义漂移**（服务在、调用不报错，但成员形状不是插件认识的样子），这正是 0.2.0 四处变更与 0.2.1 peer 收紧的形态，旧的两分法看不见它们。**`gateway.eventsPeer`（issue #34）** 专门覆盖"网关入口都在、但进程内 Peer 来源缺失"这一种漂移，原因码为 `gateway-peer-source-missing`。
- `checks.hostCapabilityReasons`（issue #30 审查修复）：**只对 `drift` 项**给出 allow-list 原因码，避免"只报状态值查不出哪一步坏了"。`settings.read` 的取值：`settings-get-threw` / `settings-describe-threw` / `settings-describe-shape-invalid` / `settings-descriptor-without-value` / `settings-has-no-read-method`。该探针与真实读取**共享严格读取器**——对插件真正读取的命名空间逐个探测，"命名空间不存在"仍算 ok，读不到才报 `drift`。
- `checks.hostGeneration`：插件**实际走了哪条代际路径**（`jobsCaller` / `settingsRead` / `wireStreamArgs` / `eventsPeer` / `subagents`），排查"为什么同一功能在两台机器上表现不同"时先看这里。`subagents` 为对象：`catalog`（`descendants` / `children` / `none`）与 `interrupt`（`user` / `parent` / `none`），对应 issue #87 的 rc.1/rc.2 目录与中断代际。`eventsPeer` 取值：`createPeer`（0.2.1+）/ `operatorPeer`（0.2.0 网关兜底）/ `legacy`（旧代 3 参开流不需要 peer）/ `none`（必失败）/ `unknown`（网关服务缺失，无法判定）。 **`modelsEndpoint`（issue #211）**：实际生效的模型目录端点（`session/modelCatalog` / `models/catalog` / `untried`=本进程尚未调用 / `none`=候选全不可用），`modelsEndpointCandidates` 同时下发候选序列，便于人工核对插件到底在找哪些名字。

`services.apiProxy` / `checks.respondBridge` / `checks.frameBridge` **已随 v3.1.6 删除**：该服务自 `0.1.2-rc.1` 起就不存在，保留它们只会让人以为有一条可用的旧代降级通道。同样地，`/m/api/respond` 在待办不在本地清单时返回 `404 respond-not-pending`（此前返回 `503` 并归咎于"内核过旧"，属误导——真实原因通常是"另一端已先答"或"已超时"）。

---

## 2. 内核耦合点与降级行为

插件与 Harness 的耦合分三档：**硬依赖**（缺失 = 对应功能不可用）、**软依赖**（缺失 = 功能降级）、**可选**（缺失 = 自动禁用该功能）。插件对每个依赖都做了存在性探测，**任何一项缺失都不会让插件崩溃或影响其他功能**；能力缺失一律**明确报错**，不静默伪装成功（[ADR 0001 = Issue #9](https://github.com/marktrue-ahu/dsh-mobile-remote/issues/9)）。

### 2.1 服务（`ctx.get` / `ctx.inject`）

| 服务 | 用途 | 档位 | 缺失时行为 |
|---|---|---|---|
| `webServer` | 挂载 `/m/api`、`/m/events`、`/m/qr.png` 路由 | 硬依赖（插件存在的意义） | v2.4 起守卫：纯 headless 形态下插件静默无操作，不崩进程 |
| `sessions` | 会话列表/touch/创建/停止 | 硬依赖（内核核心） | 移动端会话功能不可用 |
| `agents` | 会话创建、状态 | 硬依赖（内核核心） | 同上 |
| `workspaceRegistry` | 工作区列表、会话归档（与 PC 端同一份状态） | 软依赖 | 归档/工作区筛选不可用；App 回退为 cwd 前缀分组（旧版兼容路径） |
| `sessionProjections` | `turnOutline` 投影单元注册探测（轮次导航，决定 `capabilities.turnOutline`）与 `agentTeam`（团队开关） | 软依赖 | 缺失或未注册 → 能力位 `supported: false`，App 退回「只用已加载轮次」；形状探测：0.2.x 公开 `registrations.has(key)`；0.3.0-rc.1 改私有 `viewCells`（条目 `{def,cells,refs}`，只认 `Number.isSafeInteger(refs) && refs > 0`，`{}`/NaN/字符串/布尔/0/负数一律不算），两者都缺/读取抛错才判 false（issue #222） |
| `messageFeedback` | 消息 👍/👎（与 PC 端同一份） | 软依赖 | 反馈菜单隐藏/报错 |
| `approval` | 权限策略读取（`setPolicy` 仅当存在时调用） | 可选 | 跳过策略写入 |
| `credentials` | DeepSeek 余额查询 | 可选 | 回退环境变量 `DEEPSEEK_API_KEY`；都没有则余额不可用 |
| `approval/request`·`user-questions/request` 瀑布 | Agent 作用域 Cordis 瀑布，插件 answerer 应答（当前代际的交互入口） | 软依赖 | 无瀑布宿主时问询/审批**无手机弹卡**（旧代 `apiProxy` 帧桥已于 v3.1.6 删除，不存在该降级出口；见 §2.6） |
| `typertGateway` — Remote 调用入口（`invokeRpc` / `stream`） | 模型目录、会话配置、发送、队列操作、归档、分支、目标等 RPC | 硬依赖 | 调用失败时对应 API 返回错误；**`0.2.1` 起必须显式传活 Peer（§2.7）**，否则恒返回 `gateway/internal: …reading 'signal'` |
| `typertGateway` — `$events` 远程事件桥（`openWireStream` / 结算 `dispatchRpc`） | 插件进程内 `$events` 客户端：与桌面 GUI 同收事件副本、先答生效 | 可选（v3.1.3） | 桥不可用时 `approvalMode: both` 按 `mobile` 语义降级；`checks.remoteEvents` 和运行日志可辅助诊断。**`0.2.1` 起开流与 `$events/result` 结算都必须带同一个活 Peer（§2.7）** |
| `sessionController`（`prompt`） | 冷会话恢复：不在 live agent 注册表里的持久会话发送 | 冷会话路径依赖 | 宿主若不支持该调用则发送失败；当前诊断不提供该能力的独立布尔字段 |
| `apiProxy`（旧代，0.1.1-rc.2 及更早） | 问询/审批帧桥 + 应答回写 | **弃用通道**（ADR 0001） | **两代宿主（0.1.5 / 0.2.0）内核树内均 0 命中**，插件侧的探测与帧桥代码**已于 v3.1.6 整块删除**（issue #19）：保留它的唯一效果是让读者以为存在一条可用的旧代降级通道 |

> ⚠ **approvalMode（v3.1.3，issue #9）语义**：`both`（默认）= 桌面 GUI 与手机同时弹卡、任一端先答即生效、另一端自动收卡；`mobile` = 手机在线独占应答（v3.1.2 行为），离线交桌面 GUI；`desktop` = 一律交桌面 GUI（手机不弹卡）。手机在场时待办按 `config.pendingTimeoutMs`（默认 1 小时）无应答 fail-close（`unavailable` / 问询跳过）。配置于 `cordis.patch.yml` → mobile-remote 行 `config.approvalMode`，重启生效。
>
> **离线不设超时（GitLab #202 方案 A）**：`$events` 不可用时的本地接管（fallback）与 `$events` 路径同语义——手机离线时**不 arm 任何超时**，提问不再 5 分钟后被取消、审批不再 5 分钟后自动 rejected；条目保留到内核结算 / 另一端先答 / Agent Context 释放 / 容量逐出（`PENDING_ENTRIES_MAX = 200`，成对清理条目与回放帧）。**容量逐出与插件卸载都按条目来源收尾**：本地接管条目以结算收尾——审批按超时语义 `rejected`、提问按 `UserQuestionError`（`ASK_CANCELLED`）拒绝，并广播 `*/resolved`，不能只删 Map 让 waterfall promise 永久悬挂；`$events` 条目的结算权在网关，只清 timer/回放帧并向手机广播 `resolved` 撤卡帧（`outcome: "cancelled"`），**绝不调用**网关桥接的 `settle/reject`（#202 评审 P1）。`config.offlineHoldMs` 仅保留「是否允许离线接管」（`> 0` 启用，`0` = 恢复 v3.2.0「离线一律交桌面 GUI」），其数值不再作为等待上限。bootstrap 与 SSE hello 的 `capabilities.hold` 声明 `offlineNoTimeout: true` 且 `offlineMs: 0`（0 = 无上限）；旧宿主无该位时 App 保持旧行为。在线路径不变：手机在场仍按 `pendingTimeoutMs`（默认 60 分钟）fail-close。

> ⚠ **手机离线时的待答条目没有时间上限（issue #177 方案 A）**：早期版本（v3.1.4 / issue #14）对离线条目设 70 分钟自动回收，到期**成对删除条目与回放帧**且不结算、不通知——用户实测「手机离开 2 小时后回来，提问卡不见了」。该行为比 DSH 本体激进得多：网关 `pendingRemoteEvents` **无 TTL**（只在结算/取消/Agent Context 释放时删），内核 `ask_user_question` 超时也只是「先返回 pending 结果给模型」，**提问本身仍然有效、可随时补答**。现改为**跟随本体语义**：离线条目与回放帧长期保留，直到被 `/respond` 结算、另一端先答（`$events` cancel 帧）、Agent Context 释放或插件卸载。内存由容量上限兜底（`pendingQuestions`/`pendingApprovals` 各 200 条，超限按插入序逐出最旧，且**条目与回放帧成对清理**，避免 issue #14 的「幽灵卡」）。在线 fail-close 行为不变。

### 2.2 事件与 RPC

| 内核接口 | 用途 | 风险与降级 |
|---|---|---|
| `ctx.on("session/event")` | 消息流/通知聚合/上下文窗口/队列即时同步/Conversation timeline | 事件形态随版本演进；未知类型进入通用事件卡，能力缺失时 App 回退摘要模式；解析异常被 try/catch 兜底 |
| `ctx.on("agent/inbox/spliced")`（经 `session/event` 送达） | 队列即时同步：内核任何生效的 inbox 变更都会 append 该会话事件，据此重推 `mobile/queue` 快照 | 事件名与载荷在当前代际与上一代一致；缺失时手机队列退回 REST 轮询兜底（不报错，仅不实时） |
| `sessionQuery.readEvent`（可选） | Tool activity 与未知 Visible event 的按需无损详情 | 不存在时回退快照；旧历史详情明确显示不可用，不猜测重建 |
| `sessionQuery.observeSession`（可选） | 投影感知的会话观察（轮次大纲，轮次导航） | 不存在时 `/m/api/turn-outline` 显式返回 `capability-missing`；不把「宿主不支持」误报成「该会话没有轮次」 |
| `ctx.on("agent/status")` | 状态点（绿/橙） | 同上 |
| `typertGateway`（`invokeRpc` / `stream` / `openWireStream` / `dispatchRpc`） | 全部内核 RPC 与 `$events` 双端审批通道 | **`0.2.1` 起必须显式传活 Peer（§2.7）**；漏传/传错返回 `gateway/internal: …reading 'signal'`，由错误映射转成业务错误码（不再静默） |
| `session/models` RPC（候选：`session/modelCatalog` → `models/catalog`） | 模型目录（App 模型选择器） | 0.2.3-alpha.4 删除了旧名，插件按候选序探测、只对 `gateway/invocation-unavailable` 回退，载荷恒为 `{}`（零参数端点，透传 `sessionId` 会 400 `gateway/arguments-invalid`）；两端点都不可用时 `/catalog` 仍 200 但下发增量字段 `modelsUnavailable{code,endpoint}`，诊断 `hostCapabilities["models.catalog"]` 报 `missing`、`hostGeneration.modelsEndpoint` 为 `none`，App 不再只显示「暂无模型」而无法归因 |
| `settings.update`（`agent-presets` / `permission` 命名空间） | 默认预设修改 | 与 PC 端同一写入通道；命名空间变更会导致设置失败（App 报错提示） |
| `session/prompt` | 发消息（`mode: queue \| steer`，`requestId` **必填**） | `requestId` 由插件无条件铸造；缺失会被网关以 `gateway/input-invalid` 拒绝投递 |
| `session/fork` / `session/cancel` | 消息分支 / 停止 | 内核接口变化 → 失败提示 |

> ⚠ **子代理通知判定需要 `session.header.origin`**：通知聚合对子代理会话（`origin === "subagent"`）抑制完成/失败通知（与内核自身通知一致）；fork 出的独立会话（无 origin）照常通知。
>
> ⚠ **两层请求幂等并存（v3.1.3）**：当前代际内核新增了按 `requestId` 的幂等短路（会扫整条持久会话日志找同 `rpcId` 的 `user/message`），与插件自建的发件回执层（`/m/api/send` + `/m/api/send-receipt`）**职责不同、两层都保留**：内核负责「同一请求不重复执行」，插件负责「传输层中断后回答是否已送达」（`Connection reset by peer` 后重试不重复即由此保证）。

> ⚠ **Issue #1 时间线能力协商（纯增量）：** `/bootstrap` 与 SSE `hello` 的 `capabilities.eventTimeline` 声明 `detail`、`unknownEvents`、`callCorrelation` 等能力。新版 App 只在 `capabilities.eventTimeline.detail` 且事件摘要带 `detail.available` 时请求 `/event-detail`；能力是端点级声明，单事件仍可能因旧日志/离线而不可用。旧插件没有声明时继续使用已有摘要/历史路径，并把详情显示为不可用，不按插件版本号猜测能力。
>
> ⚠ **当前界面降级与 dormant-session 依赖：** seeded session 若只能读取当前 surface，`/event-detail` 返回 `degraded: true` 与 `detailMode: "current-surface"`，新版 App 展示不完整提示；无法读取时使用稳定错误码和重试，不显示原始异常。休眠会话的完整读取依赖 issue #7 的独立修复，本分支不复制该实现。
>
> ⚠ **`/bootstrap` 的 `agents[*].sessionId`（纯增量）**：`agentId` 与 `sessionId` 不是同一标识（`session:` 前缀、子代理场景），新版 App 按 session 维护运行状态，需要 bootstrap 一并下发映射，否则冷启动/重连后要等 `agent/status` 变化帧才知道会话在跑（发送键会短暂显示为「发送」而非「停止」）。旧插件不发该字段时 App 回退按 `agentId == sessionId` 取值。`agents[*].title` 的兜底短码也改由 sessionId 派生（旧插件缺字段时不影响）。

### 2.3 高度自定义化的 Harness

- **自定义权限预设/模型/Agent 预设**：App 全部从内核动态读取（catalog、session-config），不内置白名单；未知预设名显示为「…」（后续版本可拉取预设清单美化）。
- **第三方插件动作**：`ctx.mobileActions.register(...)` 注册后自动出现在 App 动作区（v0.1 契约：仅 text 字段）。
- **自定义问答 provider / 自动审批策略**：若用户的 Harness 已经接管人类问询（如自动答题插件、审批策略改为自动放行），内核**不会产生** `question/requested` / `approval/requested` 帧——手机不弹窗是**正确行为**，不是 bug。
- **多 profile**：插件按 profile 安装（`<profile>/node_modules/dsh-mobile-remote`），每个 profile 独立配置口令/连接。
- **内核依赖与宿主 API 需匹配**：`package.json` 声明的 peer dependency 范围是包管理器约束，不等价于对 DSH 宿主版本的运行时兼容保证。profile 若装有与宿主不匹配的依赖副本，可能导致 RPC 失败；升级后按 [安装说明](06-install-run.md) 检查并重装依赖。

### 2.4 旧代际与弃用通道

插件当前没有宿主版本硬拦截，也没有统一的宿主能力清单；服务可用性由具体路由和交互流程决定。宿主 API 不匹配时，相关调用可能失败或按现有降级路径处理，不应假设所有缺失能力都会映射为专用 503 错误。旧代 `apiProxy` 兼容分支**已于 v3.1.6 删除**（该服务自 `0.1.2-rc.1` 起就不存在），当前只保留 `$events` 网关路径；`dispatchRpc` 等宿主接口属于集成边界，升级 DSH 后应运行对应契约测试并在目标宿主验证问询/审批结算。

### 2.5 验收范围（如实标注）

自动化验证由仓库中的 Node 契约测试、Flutter 测试和 Android 构建组成；更新安装器、宿主 RPC 与系统权限流程仍需在目标 DSH 宿主和 Android 设备上人工验收。未执行的设备/宿主组合应标记为未验证，不从其他环境的结果推定兼容。

---

### 2.6 两代宿主 API 适配（v3.1.6，issue #19 / #21）

宿主 `0.2.0` 有**四处**接口与 `0.1.x` 不同。四处**全部表现为静默失败**——服务在、调用不报错、行为却已变（"能力语义漂移"，见 `CONTEXT.md`）。插件按**结构特征**探测代际并各走一条路径，不查版本号（ADR 0017）：

| 差异 | `0.1.x` | `0.2.x` | 插件如何判别 | 传错的后果 |
|---|---|---|---|---|
| 任务查询/终止的 caller | **Agent 对象**（实现内部取其 `.id`） | **SessionId 字符串** | `jobs.events.subscribe` 是否存在（两处差异同版发生） | 列表恒返回空（像"确实没有任务"）；终止报"任务属于另一个会话" |
| 任务事件订阅 | `onJobsChanged` + `onJobDone` 两个回调 | 统一的 `events.subscribe(filter, listener)` | 同上 | 实时推送静默退化为轮询 |
| 设置读取 | `get(ns)` 返回配置节 | `describe()` 返回描述符数组（取 `value`） | `typeof settings.get === "function"` | 抛出的类型错误被 `try/catch` 吞掉，提供商配置页字段凭空消失 |
| 事件流打开的参数位次 | `(端点, 载荷, 取消信号)` | `(端点, 载荷, uplink, peer, 取消信号, 控制)`；**`0.2.1` 末尾又加 `uplinkWindow`（7 参）** | 形参个数（3 vs ≥5 判 control 位次） | 信号落进 `uplink`、真 signal 为 `undefined`，宿主在 `AbortSignal.any` 处抛错并被重试吞掉 → `approvalMode: both` 的双端呈现**永远不就绪**。peer 从 `0.2.1` 起必填，见 §2.7 |

**另有一类风险单独处理**：插件依赖的若干宿主成员是 **TS-private**（无契约保证）——权限预设的 `names`/`presets`/`apply`，以及工作区注册表的 `enqueueOperation`/`requireState`/`setState`（后者此前**完全无守卫**）。v3.1.6 起这些成员缺失时**显式报错**（503）或显式降级，不再让 `TypeError` 在深处被吞成"按了没反应"。**不迁移**到公开 API——那是行为改变，与本次兼容修复分开评估。

**subagents 三态的口径**：`subagents.catalog` / `subagents.interrupt` 分别探测"任一目录方法（rc.2 `listDescendants` 或 rc.1 `listChildren`）"与"任一中断方法（rc.2 `interruptByUser` 或 rc.1 `interruptByParent`）"是否存在。宿主**完全无 `subagents` 服务**时两项为 `missing`（服务不存在，预期降级，不是可修复的 drift）；服务在但两代成员都没有才报 `drift`；任一成员存在即 `ok`。金丝雀对 `missing`/`drift` 的判定与此一致，无需区分"完全没有服务"与"服务在但形状不对"的行为差异——两者都会被如实上报。

**`$events` 流断开改为退避重连**：原实现"就绪后一旦断开即永久放弃"，使 `approvalMode: both` 在首次断流后永久退化为手机独占，直到重启宿主——而桌面 GUI 每次开关浏览器都会断流。现语义：**就绪前**失败 = 事件源尚未注册（有界重试 ≈15s）；**就绪后**断开 = 瞬时断开（3s 起退避、上限 60s、无限重连，仅插件卸载才停止）。重新就绪后退避复位。

**`0.2.0` 另外两处破坏（issue #21，与上述四处同类，但位于 #19 未覆盖的位置）**：

| 差异 | `0.1.x` | `0.2.x` | 插件如何判别 | 传错的后果 |
|---|---|---|---|---|
| 子代理目录 | `subagents/list` Remote 端点 | **该端点已删除**（内核树内 0 命中；只剩 `subagents/prompt` 与 `subagents/interruptByParent` / rc.2 `interruptByUser`） | rc.1 用 `ctx.subagents.listChildren(parentSessionId)`；rc.2 改为 `ctx.subagents.listDescendants(parentSessionId, signal)`（递归全树，插件透出整棵树而不再按 `depth === 1` 收窄；旧代/降级标 `multiLevelUnavailable`；diagnostic 行按 `kind`/`reason` 映射）。两者都是持久目录（**不要求父会话有活跃 Agent**） | 报 `no active Remote method exports this endpoint`，「会话工具 → 子代理」整页打不开；rc.2 若继续调用 `listChildren` 会静默落到持久化/注册表兜底，丢失已释放子代理与 label/mode 元数据 |
| Codex 代理配置 | `settings.get(ns)` | **该方法已移除** | 跨代读取 `readSettingsSectionStrict` | **读不到配置被误判为"用户没开代理"** → 静默改走直连 `chatgpt.com` → 连接超时 → 手机看不到 Codex 余额（桌面网页端正常，因为它用自己的新 API 读同一份设置） |

**"读不到配置"与"未启用"必须分开**：`codexProxyUrl` 返回三态——用户没开代理（走直连是对的）／代理可用／**读不到宿主设置**（`unreadable`，显式失败）。把第三种当成第一种，是 Codex 余额静默消失里最隐蔽的一环。严格读取还会区分「命名空间确实不存在」与「`get()`/`describe()` 抛错、describe 形状漂移、描述符缺 `value`」——后者一律 `unreadable`。

**失败原因不外传**：`/m/api/account-usage` 的 `failures[].reason` 只给**稳定错误码 + 固定文案**（`timeout` / `dns` / `connection-refused` / `invalid-request` 等），**绝不回传异常原文**。凭据含内嵌 CR/LF 时，原生 fetch 的 Headers 校验会抛出带完整 Bearer 密钥的消息，而**路径脱敏不等于秘密脱敏**。

**子代理列表的完整性**：不能拿会话注册表当子代理目录——`sessions.list()` 只有 **live/驻留**会话，continuable 子代理结束并释放 handle 后会从中移除，而持久目录仍保留其身份。只用注册表会在父会话还活着时"成功却显示暂无子代理"。目录读不到时退回注册表并标注 `catalogDegraded`，**不让不完整列表冒充完整目录**。

**rc.2 的两处 subagents 契约漂移（issue #87）**：
- 中断：rc.1 `subagents/interruptByParent(childSessionId,parentSessionId,mode)` → rc.2 `subagents/interruptByUser(childSessionId)`（参数收窄，多传字段触发 `gateway/arguments-invalid`；返回 `accepted` receipt 表示已受理，不等于目标已静默）。插件按 `typeof interruptByUser === "function"` 选择端点与载荷，`hostCapabilities.subagents.interrupt` 报 `ok`/`drift`/`missing`。
- 目录：rc.1 `listChildren` → rc.2 `listDescendants`（递归全树、无 `createdAt`、未知 mode 用 `kind:"diagnostic"`+`reason` 表示）。插件优先 `listDescendants` 并透出整棵树；diagnostic 改用 `kind` 判定，reason 透传为 `status` 三枚举 `unsupported`/`corrupt`/`unavailable`；createdAt 回落 `session.header.createdAt`，缺失排末尾。`hostCapabilities.subagents.catalog` 与 `hostGeneration.subagents` 可归因实际走到的代际。

**验证范围（如实标注）**：只对 **`0.2.x` 做真实宿主端到端验证**（本机宿主即 0.2.x）。`0.1.x` 那条路径的真实宿主验不到，**靠两代假宿主夹具保护**（`test/host-compat-020.test.mjs`：按真实签名复刻两代差异，让两条分支都被实际执行到）。因此 0.1.x 一侧属于"夹具已验证、真实宿主未验证"。

---

### 2.7 `0.2.1`：进程内网关调用强制 Peer（issue #34）

宿主 `0.2.1-rc.2` 把 `0.2.0` 的"peer 可省"收紧为"**每个进程内网关调用都必须显式传一个活着的 Peer**"。与 §2.6 同类：**服务在、成员在、调用不报参数错，但宿主内部先解引用 `peer.signal`**——漏传只会得到 `gateway/internal: Cannot read properties of undefined (reading 'signal')`，或在插件的重试循环里被吞成"通道不可用"。插件按能力探测（不按版本号）选择 peer 来源：

| 差异 | `0.2.0` | `0.2.1-rc.2` | 插件如何判别 | 传错的后果 |
|---|---|---|---|---|
| 进程内 Peer 来源 | 网关自带 `operatorPeer()` 兜底（`connection.operator` 单例） | **兜底删除**；改由 `ctx.connection.createPeer({ principal, interactions })` 现造 | `typeof connection.createPeer === "function"` → `createPeer`；否则看 `gateway.operatorPeer` → `operatorPeer`；都没有 → `none` | unary RPC 恒返回 `gateway/internal`；`$events` 永不就绪、`approvalMode: both` 静默降级 mobile |
| 网关四入口的 peer 实参 | 可省 | `invokeRpc(e,p,s,**peer**)` / `stream({…,**peer**})` / `openWireStream(e,p,uplink,**peer**,s,…)` / `dispatchRpc(e,p,s,**peer**)` 均必填 | 同上一行（`hostPeerSource`） | 同上 |
| `$events/result` 结算身份 | peer 不参与 | `assertPeerLive` + `requireInteractions` + owner + **`client.peer !== peer` 拒绝** | 插件把**开流用的同一个 Peer 实例**用于结算 | 结算被 `gateway/interactions-forbidden` 拒绝，手机答了却"没生效" |

**插件做法（issue #34 实现）**：

- 插件级**单例** Peer：首次真正调用网关时惰性创建（`owner` + `interactions: "answer"`），跨 RPC 与 `$events` 开流共用；**开流与结算同一个实例**（宿主按 Peer 身份匹配），插件卸载时 `dispose()`。
- `connection` 服务可能晚于插件挂载（`0.2.1` 实测首次 `ctx.get("connection")` 为 `undefined`）——首次取不到就不缓存，交给既有 `$events` 有界重试/下次调用再建；缓存的 Peer 若 `signal` 已 abort（作用域销毁）则自动重建。
- `0.2.0`/`0.1.x` 不改变行为：没有 `createPeer` 时继续传 `undefined`，由网关兜底 / 旧代 3 参开流不需要 peer。
- 诊断显式化：`checks.hostCapabilities["gateway.eventsPeer"]`（`ok`/`drift`，按**真实创建结果**判定而非只看工厂存在）+ `checks.hostGeneration.eventsPeer`（`createPeer`/`operatorPeer`/`legacy`/`none`/`unknown`），`drift` 时附原因码 `gateway-peer-source-missing`；创建失败写一次性告警日志；`approvalMode: both` 的降级文案不再归咎"宿主版本过低"。

**验证范围（如实标注）**：`0.2.1-rc.2` 路径已在**隔离宿主**（`HOME`/`DSH_HOME` 独立、独立 profile、3099 端口）完成端到端验证：`hostCapabilities` 全绿（当前 10 项全部 `ok`，含 `gateway.eventsPeer: ok` 与 issue #87 的 `subagents.catalog` / `subagents.interrupt`）、`hostGeneration.eventsPeer: createPeer`、`hostGeneration.subagents: { catalog: "descendants", interrupt: "user" }`、`checks.remoteEvents: true`、`POST /m/api/defaults {"permissionPreset":"workspace-write"}` 返回 `200 {"ok":true}`。三代实参位次、peer 同源（含 `$events/result` 结算）、单例复用与释放、drift 上报由 `test/host-compat-021.test.mjs` 夹具钉住（变异验证：去掉结算 peer 或改为每次新建都会红）；`0.2.0`/`0.1.x` 回归由 `test/host-compat-020.test.mjs` 保护。**生产宿主部署与真机验收不在本分支自动化范围内**，需按发布流程人工执行。

---

### 2.8 插件更新统一走 DSH 本体（#272）；当前连接插件手机升级恢复（#279）

本插件不再提供自更新，**电脑端 DSH「插件」页**（`pluginManager`）仍是插件本体的更新入口；手机端保留 DSH 原生插件管理。自 #279 起，当前连接插件也支持在手机插件页检查/升级（限 `update:"registry"`、新宿主 + 新 App）：宿主清单对 current 恢复 `management.canUpdate:true`，`POST /plugin-inventory/update` 不再对 current 返回 409，升级与其它插件共用既有 profile mutation 锁；App 使用独立等待状态机（强确认先卸载/断线 → 基线 bootstrap → POST 与定时器同时启动 → 每 10s 探测、单次 8s 超时、单飞、5 分钟总限 → 运行版本 trim 精确等于目标才成功；旧实例在线或单次探针失败不提前判失败；needsRestart/超时/取消均不报成功；不持久化；详见 `docs/03-api.md` §6.26.2）。审查补丁后：基线期间切后台延迟到回前台才启动 POST/定时器；基线 `hostId` 非空而探测缺 `hostId` 按无结论继续；旧宿主 `pid` 不再当作 `instanceId` 重载证据；`needsRestart` 后停止按钮为「稍后」，只停表并保留 needsRestart/重启入口；停止等待有二次确认（默认继续等待）。#272 期间对 current 的 `canUpdate:false` 与 `POST /plugin-inventory/update` 409 **只保留在旧宿主**；新宿主继续保留 `install {name}`、`install {spec}` 与 `inspect` 的 current 409/保护，不新增宿主端点、锁或持久化。

**接口与 App 契约**：

- 旧自更新路由 `GET/POST /plugin-update/check`、`POST /plugin-update/prepare`、`GET /plugin-update/log`、`POST /plugin-update` 保留登记并受原鉴权/跨站/限流/方法门控；合法方法在读取 body 前返回 **410 `plugin-update-removed`**，不写锁/事务/文件、不调用宿主；未认证仍 401、非法方法仍 405。
- `bootstrap`/`diagnostics` 的 `pluginUpdate` 固定为 `{state:"disabled",reason:"plugin-update-removed",canSelfUpdate:false}`；`updateTarget` 恒 `null`；`currentReleaseHealth` 为 `{runningContentSha256,instanceId,state:"confirmed"|"waiting"}`（无 `transaction`）；`checks.updateTarget="none"`。
- 手机端对齐提示（首页 banner、设置页版本尾注、缺少固定发布/门禁拒绝文案）统一指向「电脑端 DSH 插件页更新 dsh-mobile-remote 后重试」，不再使用旧的「设置页更新/升级电脑端插件」可操作指引；健康 `instanceId` 非空时必须与当前连接实例一致。
- App APK 更新保留全部闭环（`/update/manifest|apk|plugin`、`currentRelease`、`currentReleaseHealth`、`appArtifact`、`alignment`、自动检查/横幅/下载/校验/签名/安装）。`appUpdateGate` 只看固定发布、已加载内容哈希与 health；`installAppUpdate` 下载前/拉起安装器前 refresh 并重跑门禁。
- **行为差异（无跨重启待安装记录）**：移除 App 侧 `pluginUpdateJournal`/resume 后不再保存安装待确认/两端更新接续记录；安装未完成或取消时由下一次自动检查按同一固定候选重新提示（同版本内容更新仍由本机 APK SHA-256 判定）。不新增仅 App 的待安装 journal。
- **安装 spec 与当前插件保护**：`POST /plugin-inventory/install {name}` 对当前连接插件返回 409；`{spec}` 路径先经宿主 `inspect()`：真实 DSH 对已安装的 registry/path 当前包先返回 `refused('already-installed', '<pkg> is already installed')`，`POST /plugin-inventory/inspect` 据此拒绝返回 409 `current-plugin-update-desktop-required`；`POST /plugin-inventory/install {spec}` 同时识别该 `already-installed` 拒绝与兼容宿主 `accepted + name === pluginPackageName` 的形态（开装前检查与 `startPluginInstallBySpec` 防御），在取锁/`installBundle` 前返回 409，零副作用；`inspect` 端点对 `accepted + name` 兼容形态不另做 409（按 accepted 200 回显）。其它插件的 already-installed 保持原 `spec-refused`/`refused` 语义。App 插件页的「手动安装」入口实际存在（可输入任意 spec）；对当前插件提交/预校验会收到该 409，`PluginSpecError` 映射为「当前连接插件不支持手动安装；如需升级请回插件详情使用检查更新。」（中英）；旧宿主 current 升级 409 在升级流程中映射为升级语境提示，且当前插件详情只在旧宿主/`canUpdate:false`/无探针注入时保持兼容只读，新宿主 + 新 App 的升级按 §6.26.2 进行。DSH 当前 `inspect()` 对 git/tarball 形态不返回包名、旧宿主也可能没有 `inspect()`，插件侧无法可靠识别 spec 指向哪个包，因此不猜测拦截；这些形态下用手机「手动安装」提交指向当前插件的 spec 仍是残余风险，需在后续专用适配/宿主提供包名解析后封堵。
- **当前连接插件升级（#279）**：新宿主 + 新 App 时，强确认明确先卸载、手机断线、每 10 秒探测、重连后核对运行版本 vX；确认后先做基线 `GET /api/bootstrap`（8s 超时，不吸收 Store）；POST 4xx/5xx（含旧宿主 409、busy、锁不可用）立即失败停表，网络异常/超时继续等待，200 只表示已接受；每 10 秒探测（单次 8s、单飞），`plugin.version` trim 后精确等于目标才成功（区分大小写/build metadata），旧实例仍在/单次探测失败继续等待，只有 `instanceId` 变化或版本变化且非目标才判版本不符（显示实际/目标、不称回滚）；401/403 认证失效、hostId 不匹配或显式连接切换停止等待（同宿主候选地址轮换继续）；总限 5 分钟（墙钟，后台也计入，到限前最终探测），超时/停止等待只提示未确认、停止不调用宿主取消，超时后清单版本==目标仅追加“可能已安装需重启”提示。无 HMR 时仅当主探测确认仍是旧实例且 POST 有 opId 才 best-effort 查 `/plugin-inventory/op`：`succeeded+restartRequired` 进入 `needsRestart`（不自动重启；`restartSupported` 时复用既有显式确认重启入口，重启后继续探测），`failed/cancelled` → `operationFailed`（不称回滚），404/网络/401/403/畸形忽略，`succeeded&&!restartRequired`/`running` 不改变等待；到 5 分钟仍保持 `needsRestart`。页面销毁/返回清理定时器并忽略迟到结果；切后台暂停周期定时器、回前台立即探测并按墙钟结算；App 被杀不恢复、不自动重试、无新增持久化。等待中禁用 current 检查/升级/启停/卸载与 AppBar 扫描/刷新/下拉刷新，其它插件操作不受影响；成功/失败/需重启/超时/已到目标后刷新清单与 Store 并作废 current 扫描缓存，刷新失败不改写已观察结果。

**新旧组合矩阵**：

| 组合 | 行为 |
|---|---|
| 新宿主 + 新 App | 当前连接插件 registry 升级在手机插件页可用（§6.26.2：强确认 → 断线重连探测 → 运行版本核对；无 HMR 时 needsRestart 不自动重启）；`install`/`inspect` 的 current 409 保护保留；桌面 DSH 插件页仍可更新插件。App APK 更新门禁按 `currentRelease`+`currentReleaseHealth`+`contentSha256`；无 `/plugin-update*` 调用；其它插件手机端原生管理可用。 |
| 新宿主 + 旧 App（#272 版，即自更新移除后、#279 前的版本） | 旧 App 的 APK 更新门禁：`pluginUpdate` 为 disabled 标记、`transaction:null`、`release:null`，`currentRelease`/`health`/`contentSha256` 不变；健康 confirmed 且内容匹配时仍放行 APK 更新。旧 App（#272）仍按旧逻辑隐藏/不升级当前插件（不会发起 current 更新），新宿主已不返回旧 409 兜底但旧 App 不依赖它；旧 App 的「更新电脑端插件」入口触发检查仍会得到 410 `plugin-update-removed`；旧 App 若有历史 journal，因 `transaction:null` 最多等待超时后退出，期间可能短暂阻止 APK 更新（旧二进制无法修改，属残余兼容风险）。 |
| 新宿主 + 更早旧版 App（如 v3.4.3 及更早） | 这些已发布旧版对当前连接插件仍走旧的通用升级/操作轮询，**没有** #279 的强确认/断线重连/运行版本核对；#279 新宿主已不再对 current 返回 409，会接受其 current 升级请求。旧 App 无断线核对流程，HMR 后可能停留在旧进度/超时，属兼容边界，不能按 #279 语义保证结果；需升级 App 才能获得新流程。旧版旧宿主组合下 409 仍由旧宿主返回。 |
| 旧宿主 + 新 App | 新 App 不调用 `/plugin-update*`、不解析 `pluginUpdate`；旧宿主仍可能自动检查/返回 `pluginUpdate`/`updateTarget`，新 App 忽略。新 App 用 `currentRelease`+`currentReleaseHealth` 判定；旧宿主缺 `currentRelease` 时走既有 `/update/manifest` 兜底并核对 `plugin.contentSha256`；无法确认配对则阻止 APK 更新并提示恢复连接/更新宿主。旧宿主（#272）对 current 下发 `canUpdate:false`：新 App 插件页显示兼容只读提示「当前电脑端不支持在手机上升级当前连接插件，请在电脑端 DSH 插件页更新」，不进入 current 等待流程、不发送 current POST；旧宿主无 `/plugin-inventory` 时按既有降级。 |
| 旧宿主 + 旧 App | 行为不变（本变更不会部署到旧宿主，仅作为旧包残留说明）。 |

**未验证/残余**：真实 DSH 0.4 桌面插件页执行 `updateBundle`、carrier 可选依赖随 DSH 更新落位、Android 真机升级配对、浏览器网络面板与旧 App 历史 journal 超时行为未在本仓库自动化验收中实测；设置审计与 `currentRelease` 相关能力不受本变更影响。**#279 当前连接插件升级的真机/真实宿主项均未实测**：真实 DSH 0.4.0-rc.1 的 current HMR 卸载/重装/回滚、旧插件异步闭包是否可靠完成 `finishPluginOperation` 并释放 mutation 锁（若被取消/进程异常可能遗留 fail-closed 锁）、真实断线时长与候选地址轮换、非 HMR `restart-required` 的 `op` 查询与手动重启后核对、慢 pnpm 超过 5 分钟时的未确认与锁持有、Android 真机切后台/返回/杀进程/弱网瞬断/另一设备并发 mutation 均未验证；新宿主与 #272 旧 App、更早旧版 App（≤ v3.4.3）的实际组合行为也未真机验证。现有 Node/Flutter 测试只证明 fake manager/Widget 契约语义。

### 2.9 上游回合修复兼容性（#113/#20/#99，GitLab #275）

- **本地账号选择变化使缓存失效（#113）**：`/account-usage` 60 秒快照按本地账号选择 SHA-256 指纹隔离；Codex 账号切换/登出、OpenCode 账号启用/停用或设置不可读时下一次请求立即重查，旧代 in-flight 不回填；Codex 读取异常/非数组返回 null，设置不可读进入错误态摘要，均 fail-closed 不返回旧快照；指纹不含 OAuth 对象或密钥原文，不改变宿主账号与任何响应字段。旧宿主/旧 App 行为不变。
- **seeded inherited-prefix 错误包装（#20）**：DSH 可能把 seeded 前缀缺陷包进 `SESSION_QUERY_CORRUPT_SESSION` 的 cause 链；`/history` 降级与 `/send`、`/session-config` 的休眠配置事件回退改按 cause 链识别 seeded 标记，避免误判 corrupt；非 seeded corrupt 仍按 corrupt/failed，`SESSION_QUERY_SESSION_NOT_FOUND` 优先 404。旧宿主若直接抛顶层 seeded message 仍被识别（向后兼容）。
- **旧连接迁移归一与首连回滚（#99）**：旧 `dsh_mr_base`/`dsh_mr_urls` 迁移时去路径归一/去重（≤8），`path` 显式 `dsh_mr_path` 优先、否则取旧 base 路径（默认 `/m`），避免旧值含 `/m/` 时拼出 `/m/m`；首连探测失败不留下档案或 token，已有 active 失败保留旧档案/Api/token/缓存身份；过期探测/切换由 generation CAS（`stale-switch`）拒绝；若 switchNow 提交后、commit marker 未写前退出，重启修复识别已提交（active/generation 指向新档案）并保留档案/token/descriptor 仅清 marker；commit marker 写失败则回滚 descriptor/Keystore/Api/scope。旧 prefs 不完整/为空保持原 `legacy-incomplete`/`empty` 状态。

### 2.10 DSH 0.4 工作区路径派生（#280）

DSH 0.4 的 `Workspace` 实体不再带 `path`（只有 `id`/`defaultEnvironmentId`/`title`/`sessionIds` 等）。新增统一 helper `lib/workspace/workspace-path.js`：`workspacePathOf` 优先旧 `w.path`（非空字符串；兼容 DSH 0.3/旧 fixture），否则调用 `registry.environments.mainDirectory(w.defaultEnvironmentId)`；缺字段、非字符串、空串或调用异常一律返回空串 fail-closed，`workspaceRootsOf` 返回去重非空 roots 并跳过异常条目，`workspaceListOf` 投影 `{id,path,title,sessionIds}`。宿主所有相关消费者改为该 helper：`/api/workspaces`、`POST /api/sessions` 默认 cwd 与 resolve/create 后 cwd 规范化/attach、无 session `POST /files/upload` 默认目录、`/workspace-image` 与 consent、`/files` legacy 绝对路径 roots、`lib/git/git-read-service.js` 与 `git-read-bundled-provider.js` 的授权 roots；只统计 `workspaceRegistry.list().length` 的 diagnostics 计数保持不变。

`/api/workspaces` 对异常/缺失环境仍保留条目 `id/path/title/sessionIds`，但 `path` 为空串（不伪造）；非对象条目跳过。所有授权边界不变：仍以派生 roots 做 realpath/containment、图片 consent 与 fail-closed，不新增授权根。App 防御：`workspacePath` 不保存空串、空路径不匹配选中；缺/空 `path` 条目仍可显示标题、按 `sessionIds` 归属会话，但抽屉不可点/不打勾、筛选 chip 不高亮不误选；`refreshWorkspaces` 不再匹配任何有效 path 时回退「全部」，不清其它会话/状态；新建会话默认目录与工作目录选择器均跳过/禁用缺/空 path（选择器仅非空 path 回调，避免旧宿主 null 强转或发送空 cwd）。**未验证**：真实 DSH 0.4 工作区端到端（`/api/workspaces`、新建会话、上传、图片/consent、Git 授权）与真机 UI/截图未验证，仅有 Node 路由/helper 与 Flutter Widget/状态层自动化（含 0.4 形状与旧形状夹具）；不得宣称真实 0.4 宿主/真机通过。

### 2.x 本地 Markdown 图片（issue #95）

`/m/api/workspace-image`（含 consent）在 Linux 保持 `O_NOFOLLOW` + procfs；Windows（Koffi `CreateFileW`/`GetFileType`/`GetFileInformationByHandle`/`GetFinalPathNameByHandleW`/`ReadFile`）与 macOS（`O_NOFOLLOW` + `fcntl(F_GETPATH)`）经可选依赖 `koffi` 做原生句柄校验（#278 C）。缺失 `koffi`、平台不支持或原生加载/路径查询失败仍返回 `501 image-verification-unavailable`，App 不自动回退到路径读取，而是显示 alt/明确占位。HTTP(S) Markdown 图片本轮不自动加载。该限制是安全边界的一部分，不是可静默降级的体验差异。

**平台边界（#278 C）**：仅 legacy `/workspace-image`（含 `/workspace-image/consent`）扩展到 Windows/macOS；`/session-image` 与 #233 checkout roots 仍仅 Linux + procfs（非 Linux 不宣告 `checkoutRoots` 能力位，四个 session-* 端点仍 `503 file-roots-unavailable`）。不要把它与 §1 所述 `/m/api/files*`（文件下载/上传，Linux/macOS；Windows `503`）的平台范围混为一谈。

**文件预览（#276 A）**：`session_files_screen` 与 `turn_file_preview_screen` 的 Markdown 文本预览显示相对本地图片。legacy 预览走 `/workspace-image`（按文档目录解析为 cwd 相对路径；工作区外沿用 #98 consent 交互：首次 `consent-required` 自动弹授权，取消后「授权读取」可再次触发）；`session_files_screen` 进入 #233 关联检出读链时走 `/session-image`（`rootId` + 根内归一化相对路径，不传 `consentId`，跳出根在客户端拒绝）。旧宿主无 `checkoutRoots` 时保持 legacy 单根路径。`session_files_screen` 以预览 generation/当前预览坐标守卫每次图片请求：关闭/切换/预览不可用即递增 generation 并清空图片缓存（迟到授权/响应失效），helper 随页面存活以保留本页会话内目录授权、页面销毁时 dispose；`turn_file_preview_screen` 随页面 dispose。每次请求捕获当前连接代次，旧代在途响应失效，换连接后新请求/新预览可加载。`turn_file_preview` 的绝对路径模式（无 session/root 坐标）不加载本地 Markdown 图片。**轮末 basename/脱敏 display 限制**：轮末坐标模式只有服务端脱敏的 `display` 作为文档路径；当非 cwd 内文件被展示为 basename（或 `~/…`）时，按 cwd 相对解析既可能 404，也可能**解析到 cwd 下同名图片**（错误图片）。`/turn-file` 不提供根坐标，无法可靠区分「cwd 顶层文件」与「cwd 外同名 basename」；本批不新增 host API、不做猜测性 fail-closed，保持该 documented 限制（建议在文件浏览中查看此类文件的相对图片）。单图客户端二次 8 MiB 上限；App 协议与 `/session-image`、`/session-files` 契约不变；`/workspace-image`（含 consent）在 #278 C 中仅增加 Windows/macOS 原生句柄校验且 consent 改走同一 verifier，不回退路径读取；不迁移上游内联图片文件浏览/`previewMedia`、PDF。

**#278 未验证**：本仓库仅在 Linux 容器以 fake koffi / fake fs 验证句柄语义与 consent 单 verifier；真实 Windows `CreateFileW`/`GetFinalPathNameByHandleW`/`ReadFile` 与 Koffi 3.5.1 绑定、真实 macOS `fcntl(F_GETPATH)`、`realpathSync.native` 与 native 路径规范一致性、真实 `koffi` 可选依赖安装加载均未实测，不得宣称 Windows/macOS 平台通过。

**PDF 页面预览（#277 B，Android-only）**：轮末文件坐标的 PDF（≤8 MiB）通过 Android 原生隔离服务 `PdfPageService` 渲染单页 PNG；manifest 声明 `exported=false`、`isolatedProcess=true`、`process=":pdf"`，输入/输出经打开即 unlink 的匿名临时 fd 交换，主进程不解析 PDF、不向服务传路径；输入 1..8 MiB、输出 1..12 MiB、原生绑定/渲染 12s 超时、Dart 15s 超时，失败/超时/通道异常回退文件信息卡+下载。非 Android 平台、`turn_file_preview` 的 `absolutePath` 模式与 `session_files_screen` 文件浏览器 PDF 不加载页面（保持信息卡+下载）；不迁移上游 `previewMedia` 内联图片，无新权限/依赖，服务端契约不变。真机/模拟器不可用：`PdfRenderer` 实际解析（加密/损坏/大页/慢页）、隔离服务绑定/断连/进程死亡、旋转/后台恢复、超时与页面销毁、长时翻页 fd/内存行为均未验证；仅完成 Kotlin/Android `assembleDebug` 编译、合并 Manifest 核对与 Dart 层 mock/Widget 验证。

## 3. Android 多品牌适配

App 为 Flutter 原生 APK（`com.dsh.remote`），渲染后端为 **Impeller（Vulkan，自动回退 OpenGLES）**。

| 维度 | 状态 | 说明 |
|---|---|---|
| 渲染 | ✅ 已验证（小米 17 Pro Max） | Flutter 引擎在无 Vulkan 机型自动回退 GLES；再老机型回退 Skia。历史风险点：部分旧 Mali GPU 的 Impeller 花屏（2024 年问题，现版本基本修复） |
| 系统版本 | Android 7.0+ | minSdk 跟随引擎默认 |
| 明文 HTTP | ✅ | `usesCleartextTraffic=true` 已配置（Android 9+） |
| 扫码 | ✅ | mobile_scanner（CameraX）全品牌通用 |
| 后台存活 | 部分依赖系统 | 国产 ROM 杀后台会断 SSE；App 有指数退避重连 + 回前台自动探测。系统级提醒走推送桥（ntfy/Bark/Server酱），不依赖 App 存活 |
| 深色/字体缩放 | ✅ | Flutter 主题自适应 |

**建议发布前实测**（借 1~2 台其他品牌即可）：① 长时间流式回复渲染；② 上翻深历史（Impeller 表现）；③ 熄屏后回前台自动重连。

**如遇渲染异常**：把 `dsh-mobile-app/android/app/src/main/AndroidManifest.xml` 中 `EnableImpeller` 改为 `false` 出一个 Skia 版验证；App 代码无需改动（列表结构两种后端都验证过）。

## 4. iOS（未开发）

> **原因**：开发者手上没有苹果设备（Mac/iPhone），无法构建、真机调试与签名分发 iOS 版本——因此 iOS 端**暂未开发**。**欢迎社区贡献**：iOS 适配工作量不大，任何有 Mac 的开发者都可以按下面清单完成并提交 PR（见 CONTRIBUTING.md）。

- **Dart 代码零平台依赖**，5 个插件（shared_preferences / http / path_provider / mobile_scanner / url_launcher）均有 iOS 实现；iOS 只有 Impeller 后端，而列表结构恰在 Impeller 下验证过——代码几乎不用改。
- 需要：Mac + Xcode + Apple 开发者账号（自用免签/TestFlight）。
- 必须的配置项（预计半天）：`Info.plist` 放行局域网 http（ATS `NSAllowsLocalNetworking`）、iOS 14+ 本地网络权限文案（`NSLocalNetworkUsageDescription`）、相机权限文案。
- 分发：自用可用免费账号侧载（7 天重签）；公开分发走 TestFlight/App Store（需付费开发者账号）。

## 5. 已知问题清单（发布时如实告知）

| # | 问题 | 影响 | 状态/缓解 |
|---|---|---|---|
| 1 | 问询/审批的**出站结算**依赖网关未文档化的私有方法 `dispatchRpc` | 上游若变更该通路，问询/审批在手机在线时会失效而非降级 | 启动时探测可调用性 → 缺失则 `checks.remoteEvents=false` 且瀑布按 `mobile` 语义工作（不弹出无法应答的卡片）。见 ADR 0001 |
| 2 | 自定义权限预设名在 App 显示「…」 | 纯展示 | 后续拉取预设清单 |
| 3 | 国产 ROM 杀后台导致通知延迟（App 内角标） | 通知不及时 | 推送桥不受影响；App 重连后补拉 |
| 4 | Impeller 在极老 GPU 的潜在渲染问题（未实测） | 少数旧机可能花屏 | manifest 一行回退 Skia |
| 5 | 大体积消息（数万字符）首次滚动定位 | 仅首屏定位，无功能损失 | 列表已按段加载（50 条/页） |
| 6 | 明文 HTTP 通信 | 仅限可信内网 | 设计如此（docs/04-security.md）；公网必须虚拟组网（蒲公英推荐）/ TLS 反代（docs/06 §5/§6b） |
| 7 | 通知记录删除后，同会话同类事件会再生成新通知 | 符合预期（删除≠静音） | 已文档化 |
| 8 | GIF 发送后显示静态 | 与 PC 端一致（内核附件规范化取首帧重编码）| 动态链路已就绪（Flutter 原生支持），待内核保留动画附件 |
| 9 | 思维链块仅标题行（图标+字数+箭头）可点击切换，正文为可选中文本（点正文不切换，属设计） | 轻微认知成本 | 已文档化；折叠状态 v3.1.0 起按消息持久化（滚动/重进/重启保持） |
| 10 | 旧版 App（≤v3.0.0）在 WSL/类 Unix 服务端浏览目录会拼出 `/\home` 形态的路径 | 旧 App 在 WSL 端目录浏览受限 | **v3.1.1 已修复**（服务端 `normalizeServerPath` 归一化）；新版 App 按服务端 `sep` 拼接，任意组合可用 |
| 11 | 与 dsh-web 移动端远程（`@linxin666/dsh-remote-web-ui`）同装冲突 | 两者抢 `/m` 路由前缀（对方写死不可配），可能异常/崩溃 | 本插件 `path` 改 `/mr` 等非 `/m` 单段即可共存（App 自动适配，无需重装）；详见 FAQ |
| 12 | 手机在线时桌面端不弹审批/问询框（v3.1.2，issue #9） | 桌面用户无法在 PC 审批/应答（只能手机答或 120s fail-close） | **v3.1.3 修复**：默认 `approvalMode: both` 双端同卡、先答生效（0.1.2-rc.1+）；旧宿主/历史版本可用 `approvalMode: mobile \| desktop` 明确策略 |
| 13 | `approvalMode: both` 依赖内核 `$events` 通道 | 旧宿主（0.1.1-rc.2 及更早）无法双端同卡 | 自动降级 mobile 并写日志；诊断 `notes` 可查 |
| 14 | 宿主 API 存在**静默语义漂移**（服务在、调用不报错、行为却已变） | 升级宿主后功能"看起来正常但没有内容"，且旧的两分法探测（存在/缺失）看不见它们 | 能力三态报告（`checks.hostCapabilities` 的 `drift` + `checks.hostGeneration`）+ 两代假宿主夹具；见 §2.6、§2.7、ADR 0017 |
| 15 | `0.2.1-rc.2` 起进程内网关调用强制显式 Peer（§2.7） | 未适配的插件版本上：RPC 功能报 `gateway/internal`，`$events` 双端审批静默降级 | 已按能力探测适配（`connection.createPeer`，开流与结算同源）；诊断 `gateway.eventsPeer` 可归因；旧代行为不变 |

## 6. 内置常量与"写死"数据速查

**零敏感写死**：口令、密钥、推送凭据全部在用户配置（`cordis.patch.yml`）或手机本地，代码与仓库中无任何密钥硬编码。

| 类别 | 内容 | 说明 |
|---|---|---|
| 设计令牌（有意） | 品牌色 `#426EFE` / 深色 `#0E1116` 等（App `theme.dart`）、`com.dsh.remote`、QR 协议 `DSHREMOTE\|地址\|口令`、`EnableImpeller=true` | 产品设计/通信契约，勿随意改 |
| 内核耦合词（有意） | 系统消息过滤词 `Current runtime context` / `This snapshot supersedes` / `background job `（App `chat_screen.dart`） | 与内核/PC 端保持一致的隐藏规则；apiProxy 帧桥已于 v3.1.6 删除，见 §1.4 |
| 插件可配置项 | `path` / `authToken` / `cookieName` / `sessionTtlMs` / `rechargeUrl` / `maxConnections` / `pushUrls` / `pushCooldownMs` / `pushContent` / `rateLimit` / `trustedHosts` / `doneGraceMs`（v2.8.0）/ `lanBridge`（v3.0.0：`enabled` 可选；未配置时仅可信 Desktop 自动启用，显式 `false` 关闭，可配 `port`/`host`）/ `approvalMode`（v3.1.3：`both` 默认 \| `mobile` \| `desktop`）/ `turnOutlineTimeoutMs`（轮次大纲端点有界等待，默认 5000ms，契约门禁可调短）/ `sseEvictMinAgeMs`（issue #131：SSE 连接满时允许驱逐的最旧连接最小年龄，默认/硬下限 60000ms，只可调高） | schema 默认值，改配置即可 |
| 插件内置常量 | 通知上限 100、catalog 缓存 15s、SSE 心跳 25s、SSE 超时 15s、登录限流默认 10 次/60s（`rateLimit` 可配）、状态文件 `~/.dsh/mobile-remote/` | 合理默认，无需配置 |
| App 内置常量 | HTTP 超时 15/20s（余额 25s）、连接/探测超时 8s、地址表上限 8、重试退避 1s→15s、看门狗 15s 检查 / 心跳 75s（3 周期）、日志保留 15 天/256KB、聊天初始窗口 50 条、历史分段 30 条、上下文圆环阈值 70%/90%、思维链折叠手动状态键 `dsh_mr_reasoning_overrides`（按会话持久化，每会话软上限 100 条）、App 内提醒策略键 `dsh_mr_in_app_alerts`（`auto`/`on`/`off`，v3.5） | 合理默认；修改点集中在各文件顶部常量 |
| 已消除的写死 | 充值链接（原 App 硬编码 `platform.deepseek.com/top_up`） | v2.4.2 起走 `catalog.rechargeUrl`（插件配置为准） |

## 7. 发布签名

- Release APK 需正式 keystore：`dsh-mobile-app/android/app/dsh-release.jks` + `android/key.properties`（**均已 gitignore，切勿提交**）。
- 干净克隆无 key.properties 时自动回退 debug 签名（仅自用可安装；商店/公开分发必须自建 keystore）。
- 自建方法见 `dsh-mobile-app/README.md`「构建」一节。
- ⚠ 更换签名 = 新应用：用户需卸载重装并重新扫码。
