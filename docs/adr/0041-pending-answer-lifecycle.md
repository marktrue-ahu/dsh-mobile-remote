# 0041 待答条目的生命周期、容量兜底与结算归属

Status: accepted（2026-12-08）；#177 / #202 / #209 的实现已合入 develop，#202 真机验收通过。

日期：2026-12-08

关联：GitLab #177、#202、#209；ADR 0017（能力探测）。

## 背景

手机端审批/提问卡片依赖宿主插件保存“待答条目”。旧实现有两条按时间清理的策略：

- 手机离线超过 `OFFLINE_PENDING_TTL_MS = 70 分钟` 时，`armOfflineReap` 成对删除条目与回放帧，**不结算、不通知**；
- 回放层另有 `PENDING_FRAMES_TTL = 24 小时`，超时不再回放。

用户实测离线约 2 小时后重连看不到提问卡，根因正是 70 分钟 TTL：条目和回放帧被静默清掉，内核侧 waterfall 永远等不到答案（#177 正文“✅ 真因已定位（2026-11-25）”；`lib/index.js:15360-15382` 保留了这段历史说明）。#177 随后删除离线 TTL 与 24 小时回放 TTL，改为容量兜底 `PENDING_ENTRIES_MAX = 200`，并在真机上验证“离线 85 分钟重连仍可见卡”（#177 note 4152）。

#202 又发现：`#197` 让“手机是否在线”的判定更准确后，`$events` 不可用时的本地接管（fallback）路径仍会在手机离线 5 分钟后取消提问、超时拒绝审批，与 #177“离线条目不按时间消失”冲突。去掉离线超时后，容量逐出与插件卸载成为长期离线条目**唯一的时间外收尾路径**，因此必须同时解决“不悬挂 waterfall”和“不误结算网关条目”两个问题（#202 note 4460、4468、4479）。#209 补上 `agent/disposed` 这第三个清理入口（#209 正文）。

## 决策

### 1. 离线条目不按时间消失；在线保留 60 分钟 fail-close

- 删除 `OFFLINE_PENDING_TTL_MS` 与 `armOfflineReap`，同时删除回放层 24 小时 TTL；离线不再 arm 任何定时器（#177 修复内容；`lib/index.js:15360-15382`）。
- 离线条目保留到：结算 / 另一端先答 / Agent Context 释放 / 插件卸载 / 容量逐出（#202 方案 A；`lib/index.js:15386-15405`）。
- 在线路径不变：手机在场时仍按 `pendingTimeoutMs` fail-close，默认 60 分钟（`DEFAULT_PENDING_TIMEOUT_MS`，`lib/index.js:6630-6640`；`PENDING_TIMEOUT_MS` 于 `lib/index.js:15351`；`armTimeout` 于 `:15604-15609`）。
- `config.offlineHoldMs` 只表示“是否允许离线接管”（`> 0` 启用，`0` 恢复 v3.2.0“离线一律交桌面 GUI”）；其数值不再作为等待上限（`lib/index.js:15352-15358`；#202）。
- 实现上 `holdMs = phoneOnline ? PENDING_TIMEOUT_MS : null`，审批与提问一致（`lib/index.js:15632-15634`、`:15675-15677`）。

### 2. 容量兜底 200：逐出必须“结算 + 清理”成对

- 上限 `PENDING_ENTRIES_MAX = 200`，`Map` 按插入序迭代，超限删最旧一条；所有插入点（在线/离线、瀑布/`$events`）都必须调用容量检查，否则在线高频审批仍会无限增长（`lib/index.js:15383`、`:15471-15500`；说明见 `:15360-15382`）。
- 逐出不得只 `map.delete`：必须走 `retirePendingEntry`，由它完成 delete / 清回放帧 / 清 timer / 广播 `resolved` / settle promise（`lib/index.js:15421-15450`；`finishApproval` 于 `:15572-15585`，`finishQuestion` 于 `:15586-15602`）。
- 回放帧与条目必须成对清理；只删一个会留下“手机每次重连都回放一张点不动的幽灵卡”（issue #14 的教训；`lib/index.js:15385-15393`）。
- 容量逐出是长期离线条目的唯一非时间收尾路径，因此**不能静默丢条目**：本地条目必须结算，`$events` 条目必须撤卡但不代结算（#202 note 4460、4479）。

### 3. 两种来源，结算归属不同

- **本地接管条目**（`holdApproval` / `holdQuestion`）：条目由插件自己创建，持有 waterfall 的 resolve/reject，标记 `localTakeover: true`；清理时必须结算，审批按 `rejected`、提问按 `UserQuestionError`（`ASK_CANCELLED`）拒绝（`lib/index.js:15622-15667`、`:15669-15705`；#202 note 4460）。
- **`$events` 条目**：由网关 `pendingRemoteEvents` 持有结算权；插件的 `settle/reject` 只是 `postEventsValue` / `postEventsRejection` 的桥接，条目没有 `localTakeover` 标记（`lib/index.js:15806-15830`、`:15852-15875`）。清理时只删除插件镜像、清回放帧与 timer、向手机广播 `resolved` 撤卡帧（`outcome: "cancelled"`），**绝不调用 `entry.settle/reject`**，否则会替网关提前终结桌面仍可处理的请求（`lib/index.js:15430-15453`；#202 note 4479）。
- 该分支是清理语义的唯一判据：容量逐出、dispose、`agent/disposed` 三处共用 `retirePendingEntry`，避免多处各自实现导致语义漂移（#202 note 4479 修复要求 2；#209 修复 2）。

### 4. 三个清理入口共用同一 helper

1. **容量逐出**：`evictOldestIfOverCapacity` → `retirePendingEntry`（`lib/index.js:15471-15500`）。
2. **插件 dispose**：遍历两张 Map，逐个 `retirePendingEntry`，再 `clear()`；本地条目结算，`$events` 条目只撤卡（`lib/index.js:16112-16125`；#202 note 4468）。
3. **`agent/disposed`**：按被销毁的 session 遍历两张 Map，只处理该 session 的条目；同时清该 session 的回放帧，其它会话不受影响（`lib/index.js:16600-16645`；#209 正文与 `test/issue209_agent_disposed_retire.test.mjs`）。

三处的结算语义一致：本地接管条目审批 `rejected`、提问 `UserQuestionError`；`$events` 条目一律不调用网关桥接（#202 note 4468、#209 注释；`test/issue202_offline_no_timeout.test.mjs`、`test/issue209_agent_disposed_retire.test.mjs`）。

### 5. `phoneKey` 必须唯一，防同毫秒碰撞

- 审批身份：`${sessionId}:${callRef}:${randomUUID()}`，其中 `callRef` 只作关联，身份由每次请求的 `randomUUID()` 保证唯一（`lib/index.js:15630`；#60 R16）。
- 本地问询身份：`${sessionId}:${Date.now().toString(36)}:${randomUUID()}`；同一 session 的两条**不同内容**问询若落在同一毫秒，仅用时间戳会让第二个 `map.set` 覆盖第一个条目与回放帧，第一个 `held` Promise 从此无索引（`lib/index.js:15674`；#202 note 4474）。
- 去掉离线超时后，这种“丢失条目”不再能靠 5 分钟超时自愈，容量逐出和 dispose 也按 Map 键找不到它，因此 `randomUUID()` 是 P1 修复而不是可选优化（#202 note 4474）。

### 6. `capabilities.hold` 的语义

- bootstrap 与 SSE `hello` 同判据、同形状地下发 `hold`：`{ version: 1, onlineMs: config.pendingTimeoutMs ?? 3600000, offlineMs: 0, offlineNoTimeout: true, offlineTakeover: offlineHoldMs > 0 }`（`lib/index.js:6653-6660`；bootstrap 于 `:9179`，SSE hello 于 `:10357`）。
- `offlineMs: 0` 表示“无时间上限”，**不是立即取消**；`offlineNoTimeout: true` 是给 App 的显式语义位，读到它就不应展示“离线 5 分钟后取消”类倒计时；`offlineTakeover` 表示离线时手机侧是否仍建条目（#202；`docs/03-api.md:135`）。
- 旧宿主没有 `offlineNoTimeout` 位时，App 应保持旧行为；错误的方向是把 `0` 解释成取消（#202；`docs/09-compatibility.md:89`）。
- **未验证/未落地**：截至 2026-12-08，App 代码中没有引用 `offlineNoTimeout` / `offlineMs` / `offlineTakeover`（`dsh-mobile-app` 全量 grep 无命中），即 App 尚未消费该能力位；新旧宿主下“离线卡片是否会被取消”的 UI 提示一致性没有代码或真机证据。

## Consequences

### 收益

- 手机离线数小时后重连仍能看到待答卡片；不再因为固定 70 分钟/5 分钟定时器静默丢卡（#177 note 4152；#202 note 4543）。
- 长期离线条目的内存占用有硬上限 200；逐出时本地 waterfall 必有终态，不会永久悬挂（#202 note 4460）。
- 网关语义不变：`$events` 条目仍由网关结算，插件只撤卡；桌面端仍可先答（#202 note 4479；`docs/03-api.md:135`）。
- 三个清理入口收敛到同一 helper，后续新增清理路径只需复用 `retirePendingEntry`，不会各自实现一套结算规则（#202 note 4479；#209）。

### 代价与约束

- 内存上限是“每张 Map 200 条”；极端情况下会丢最旧的一张卡。代价是用户可能失去最早那条待办，但本地 promise 已结算、回放帧已清，不会悬挂或反复回放（`lib/index.js:15471-15500`；#177 note 4152“容量上限到达后的逐出行为有单测，无真机”）。
- 离线条目不再自动过期，用户可能看到很久以前的卡；这是为了对齐 DSH 本体“网关无 TTL、内核超时后提问仍有效”的语义（`lib/index.js:15360-15382`）。
- `offlineHoldMs` 的配置含义变窄：只控制是否离线接管，不再控制等待时长；旧配置值不会按原意生效（#202；`docs/09-compatibility.md:89`）。
- 清理必须区分来源：任何新入口若对 `$events` 条目调用 `settle/reject`，都会提前终结桌面仍可处理的请求；这是本 ADR 最需要守住的不变量（#202 note 4479）。

### 未验证

- **App 端未消费 `capabilities.hold`**（见决策 6），因此“宿主声明离线不超时 → App 不展示旧倒计时”的完整链路未验证。
- 真机断网的短时场景已由 #202 在 3.4.0-rc.1 验收；离线 **> 24 小时**后重连未验证（#177 只验证了 85 分钟；`test/issue202_offline_no_timeout.test.mjs` 用假时钟推进 61 分钟，不是真实离线一天）。
- 容量 200 的逐出仅有单测，无真机专项验证（#177 note 4152；#202 真机验收覆盖离线保留，未覆盖第 201 条逐出）。
- `agent/disposed` 与内核 signal 的真实时序未实测（#209“未验证”），真机行为归入 3.4.0 验收清单，不在本 ADR 宣称已验证。
- `$events` 路径的真实网关并发（桌面先答 vs 插件撤卡）未做真机竞态验证；单测以假 `$events` 桥覆盖（`test/issue202_offline_no_timeout.test.mjs`、`test/issue209_agent_disposed_retire.test.mjs`）。
