# 0042 通知与提醒管线：单一判据、账本去重与连接代次守卫

Status: accepted（2026-12-08）；#198/#199 已随 3.4.0-rc.1（build 76）真机验收通过（#198 note 4539、#199 note 4540），#205/#207 为同一版本的 P2 修复。

日期：2026-12-08

关联：GitLab #96、#177、#198、#199、#205、#207；ADR 0036（连接档案身份与迟到帧门禁）、ADR 0041（待答条目生命周期）；`docs/11-notification-reliability.md`。

## 背景

App 的提醒原先有三条独立触发路径（系统通知、页内横幅、通知中心列表），同一条审批可能被提醒三次；通知 id 用 `sessionId.hashCode`，Dart VM 跨进程加盐导致撤销必然失败，且同一会话第二条审批会覆盖第一条。v3.4 从上游同步「App 内提醒三档」与「完成/失败系统通知」（#198 F2、#199 F3），并在本仓库补了两处缺口：

- **#199 R4**：上游 `completionAttentionFromNotify` 构造的事件不带 `(profileId, hostId, epoch)`，直接搬入会绕过 #152 的「旧连接迟到帧丢弃」；
- **#207**：收帧层过滤只作用于「收帧那一刻」，事件进入异步队列后仍可能在同 host 重连（`epoch` 递增而 `ProfileNamespace.scope` 不变）后弹出**幽灵完成通知**。

#205 另暴露「进会话标已读」以缓存命中作为跳过依据：缓存里只要留着该会话一条旧未读，后台新到的未读就永久漏标。

## 决策

### 1. 系统通知与 App 内横幅共用一条纯函数判据

- 唯一判据 `decideAttention(event, snapshot, seenRecently)`，输出 `{system, banner, reason}`；`reason` 只用于日志/诊断，不参与业务（`dsh-mobile-app/lib/attention.dart:298-373`）。
- 判据顺序：近期已提醒 → 都不弹（`dedupe`）；正看着该会话 → 都不弹（用会话卡片）；权限/渠道不可用 → 前台横幅兜底（用户选 `off` 时没有兜底）；后台 → 只系统通知；否则 → 系统通知，横幅仅在用户显式选 `on` 时叠加（同文件 `:319-372`）。
- App 内提醒三档 `auto`/`on`/`off` 默认 `auto`，只控制「系统通知可用时要不要再弹一道横幅」，不改变系统通知（`attention.dart:47-67`；设置项 key `dsh_mr_in_app_alerts`，`store.dart:1740`、`:2464-2468`；`screens/settings_screen.dart:2335-2345`）。
- 移除第二条触发路径：旧「新未读通知横幅」不再处理已知 kind（审批/问询走结构化事件；`completed`/`failed` 同样走判据），只剩未知类型的旧路径，且 `off` 时整体跳过（`main.dart:567-593`）。

### 2. 完成/失败只认宿主「真结束」判定

- 终态通知 `completed`/`failed` 与 `approval`/`question` 并列，由宿主 `mobile/notify` 下发，来源只认插件的「真结束」判定：`turn/end` 只暂存，agent 转 `idle` 且稳定 `doneGraceMs`、无 `active goal` 才发一次；App **不**按 `turn/end` 自己弹，否则多轮长任务会退化成刷屏（`lib/index.js:7472-7560`；`store.dart:3635-3660`；`docs/11-notification-reliability.md:34-39`）。
- 身份固定：`terminalAttentionIdentity = '_session'`，同一会话同类结果共用 key 与稳定 id，后一条**原地替换**前一条，通知栏不堆列（`attention.dart:22-45`、`:70`、`:179-215`）。
- `failed` 与 `completed` 是两个 key：失败不会被上一次完成覆盖（`attention.dart:22-45`）。
- 去重窗口 5 分钟；终态通知**不参与** `attention/snapshot` 对账（它们从不出现在 pending 列表，参与就会被每次重连误撤销）（`attention.dart:479-513`、`:538-555`）。

### 3. 账本是去重/撤销的唯一写者，写入串行

- `AttentionLedger` 是唯一写者，调用方串行使用；`reserve` 是原子占位（先查后写同一调用内），避免同批两帧都放行（`attention.dart:456-516`）。
- 状态 `active`/`blocked`/`dismissed`/`resolved` 必须分开：`blocked` 是「系统层面发不出去」，`dismissed` 是「用户/系统清掉」，混用会在对账时把「权限被拒」误判成「用户划掉」（`attention.dart:377-389`）。
- 持久化按 `(profileId, hostId)` 命名空间：key = `ProfileNamespace.forScope(scope, baseKey='dsh_attention_ledger_v1')`；恢复 → 事件 → 持久化全部进同一 `AttentionWriteQueue`（`attention_storage.dart:9-45`；`main.dart:143-231`）。
- 容量 128，逐出优先淘汰**已结算**条目、再淘汰最旧，避免把仍在等待的提醒挤掉（`attention.dart:456-457`、`:591-610`）。

### 4. 撤销/结算只有四条路径

1. **结算帧**（`approval/resolved`、`question/resolved`）：按 identity 反查并 `cancel(id)`（`attention.dart:523-536`；`main.dart:270-288`）。
2. **重连待办快照**：宿主在 pending 回放后于同一 SSE 流追加 `attention/snapshot{version:1,pending[]}`；只撤该宿主已不在 pending 中的**待办**通知，终态通知与其它宿主/常驻通知不动（`attention.dart:538-555`；`store.dart:3661-3690`）。
3. **进入会话**：撤该会话横幅，并撤销该会话仍活跃的终态通知（终态没有 `resolved` 帧，不靠进会话触发就永不消失）（`attention.dart:556-568`；`main.dart:304-322`）。
4. **切换宿主**：入队清空内存账本、逐个撤销系统通知、再按新 scope 恢复（`main.dart:184-200`；ADR 0036 决策 3）。

### 5. 事件必须带连接三元组，并在队列执行前与关键 await 后复核

- `AttentionEvent` 携带 `profileId`/`hostId`/`epoch`；`AttentionSource.matches` 与 `attentionEventStillCurrent` 是复核判据（`attention.dart:72-110`、`:113-177`）。
- 缺任一字段（空 profile/host 或 `epoch <= 0`）的事件不构造：`completionAttentionFromNotify` 直接返回 `null`，不伪造「无来源」事件（`attention.dart:186-215`）。
- 三次复核：入口 `_handleAttention` 开始、`availability()` await 之后、`showAttentionEvent()` await 之后；展示期间代次变化则撤销刚弹出的通知并清掉占位（`main.dart:487-565`）。
- `onAttentionResolved` / `onAttentionSnapshot` 同样带三元组，账本查询后、真正 `cancel` 前再复核一次（`main.dart:270-303`；`store.dart:1653-1674`）。
- 收帧层的 `current()` 守卫保留不变：它过滤「收到帧那一刻」的旧连接，与队列复核是两层，缺一不可（`store.dart:3414-3425`；#207）。

### 6. 进会话：横幅与已读分开，已读以权威列表为准

- 进会话先收横幅，再标已读；横幅 4 秒到期只更新未读基线，**不代标已读**（`main.dart:304-322`、`:567-609`）。
- 标已读每次先取宿主**权威列表**，不以「缓存里已有该会话未读」作为跳过依据；拉取结果带连接代次守卫（profile/host/epoch/identity），代次变化则丢弃整份列表、不写缓存也不标已读（`store.dart:1677-1712`；#205）。
- 判据：缓存是加速手段不是真源；旧实现命中缓存即标旧 ID 返回，后台期间新到的未读永久漏标（同文件 `:1683-1690`）。

## Consequences

### 收益

- 一条判据决定「弹不弹、走哪条通道」，`reason` 可直接落日志；不再出现系统通知 + 页内横幅 + 通知中心各来一遍（`docs/11-notification-reliability.md:21-32`）。
- 账本提供可撤销、可对账、可跨重启恢复的提醒事实；身份按 approvalId/rpcId 稳定，撤销不再依赖 `sessionId.hashCode`。
- 三元组 + 三次复核把「重连后幽灵通知」关掉，同时保留 #152 的迟到帧门禁语义；缺字段的事件被丢弃而不是绕过门禁。
- 进会话标已读不再依赖缓存新鲜度，后台新到的未读能在进会话时补齐。

### 代价与约束

- 新事件源必须显式构造三元组，否则**不会**产生通知（fail-closed）；把上游事件搬入时必须先补字段（#199 R4 的教训）。
- 账本容量 128：逐出优先淘汰已结算记录，必要时才淘汰更旧的活动条目；最坏情况下丢掉一条仍活跃的提醒记录（已弹出的系统通知不会被远程撤销），但不会误弹。
- 终态通知不参与快照对账是刻意的不对称：它们只能由「进会话」「结算帧」或「宿主重新下发」收尾；任何把终态放进 pending 的改动都会导致每次重连误撤（`attention.dart:538-555` 注释）。
- 判据只覆盖系统通知与 App 内横幅；桌面宠物只呈现宿主通知中心快照，不发系统业务通知、不自行决定已读/去重/撤销（`docs/11-notification-reliability.md:15`）。

### 未验证

- **真机「杀连接 → 重连」端到端**：单测以受控队列暂停 + epoch 递增覆盖（`dsh-mobile-app/test/issue207_attention_queue_epoch_test.dart`），真机上进程被杀/静默断网后的完整链路（收帧 → 队列 → 展示 → 撤销）未专项验收。
- 跨宿主相同 identity 不错撤、权限拒绝/渠道静音、App 被清理后的提醒行为：本仓库只有单测与既有真机矩阵条目，3.4.0 验收清单未逐项列出复测记录，不能宣称本版已逐项复验（`docs/11-notification-reliability.md:51-53`）。
- `attention_storage` 的旧 key 迁移与容量逐出在真机上的表现未验证（仅单测）。
