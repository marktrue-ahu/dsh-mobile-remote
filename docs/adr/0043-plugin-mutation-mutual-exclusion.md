# 0043 跨手机插件写操作互斥：宿主侧单 lease，结果未知 fail-closed

Status: accepted（2026-12-08）；#183 已实施，真机 8 场景验收通过（#183 note 4394）。

日期：2026-12-08

关联：GitLab #183、#153、#145/#146/#147；ADR 0037（插件目录以宿主为权威）、ADR 0019（自更新事务终态）；`docs/03-api.md` §6.28、§6.27。

## 背景

同一台电脑可同时被多部手机连接。插件安装、升级、卸载最终都进入同一个 DSH 宿主进程、写同一 profile 的 `package.json`；并发发起会让宿主 `pluginManager` 的写事务互相打断，用户看到「装了一半」的状态而无法判断结果。

需求侧的三条边界由用户确认（#183 note 4239）：

- 保证范围是**同一电脑连接的所有手机端**的安装/升级/卸载相互排斥；电脑端自身操作是否参与不纳入本保证；
- 插件**启用/停用**不在互斥范围内；
- 不得用 App 本地按钮禁用冒充跨手机互斥。

宿主重启、断网、结果未知时必须能区分「仍在进行」「结果未知」「锁不可读」三种语义，不能猜成功或猜回滚（#183 正文「待进一步考虑完善」）。

## 决策

### 1. 互斥落点是宿主进程内的 profile 级锁文件，不是客户端状态

- 锚点 = profile 目录的 realpath；锁文件 = `<profileDir>/package.json.mobile-mutation.lock`，用 `open(..., 'wx')` 原子占有（`lib/plugin-mutation-lock.js:5-11`、`:64`、`:127-160`；`lib/index.js:5996-6028`）。
- 范围 = 安装（`name`/`spec` 两条入口）、升级、卸载，以及手机自身插件自更新；四者共用同一把锁，不按插件名分别加锁（`lib/index.js:6060`、`:6116`、`:6153`、`:6183`；自更新经 `mutationGate`，同文件 `:6266-6282`）。
- 明确不做：按插件名加锁、禁用客户端按钮、用 App 本地状态冒充互斥（#183 note 4239；§6.28）。
- profile 目录 realpath 化把符号链接别名归并到同一锚点；不同路径别名指向同一 profile 时不会生成两把锁（`lib/index.js:6260-6266`；该归并仅单测覆盖）。

### 2. admission 在最后一次异步预检之后、写事务之前同步占用

- 顺序：只读预检（`listBundles`/`inspect`/版本检查）→ 同步 `acquireMutationLock` → 宿主写事务 → 释放；被拒请求只做过只读预检，不产生任何写副作用（§6.28「admission 时机」；`lib/index.js:5996-6028`）。
- 这样「检查到锁、写入前被另一手机插入」的窗口不存在；冲突响应是终态事实，不会被后台异步 catch 改写成 `host-exception`/`outcomeUnknown`（§6.28）。
- 冲突时透出持有操作：`operation.opId` 可直接用于 `GET /plugin-inventory/op?opId=` 查询进度，用户能看到「谁在装、装到哪」（§6.28 响应示例）。

### 3. 稳定错误分类：busy / result-unknown / lock-unavailable / profile-not-found

| 情况 | HTTP | `error` |
|---|---|---|
| 锁记录属于**当前宿主进程** | 409 | `plugin-mutation-busy` |
| 锁记录属于**其它进程**（重启遗留，结果未知） | 409 | `plugin-mutation-result-unknown` |
| 锁文件/记录不可读或不可发布 | 503 | `plugin-mutation-lock-unavailable` |
| profile 目录不可定位 | 409 | `profile-not-found` |

- 分类由共享分类器 `mutationAdmissionFailure` 决定，管理入口与自更新入口共用，禁止各写一套（`lib/plugin-mutation-lock.js:23-26`、`:233-262`；§6.28 表）。
- **503 不得被表述为「已有插件操作正在进行」**：锁不可读时响应 `operation:null`、`lock:null`，不登记操作、不调用宿主；否则会编造一个不存在的冲突（同文件 `:226-258`；§6.28）。
- 手机端文案按错误码区分：busy →「已有插件安装、升级或卸载正在进行…」；unknown →「结果未知…请在电脑端核对并移除遗留锁后重试」；unavailable →「本次没有开始任何操作」（§6.28）。

### 4. lease 只随宿主写事务 settle 结束，断线不释放

- 锁生命周期只绑定宿主写事务，不绑定手机连接：手机断网/被杀/切后台都不释放；客户端重连后仍得到 409（`lib/plugin-mutation-lock.js:8-10`；§6.28「HTTP 断线不释放」）。
- 不设超时自动解锁：没有 TTL、没有「超时就当失败」；释放只发生在写事务 settle（`releaseMutationLock` 校验 `requestId` 与进程身份后 unlink）或自更新把 lease 转交监督器（`transferMutationLock`）（`lib/plugin-mutation-lock.js:162-195`）。
- 释放失败不改写宿主写入结论：只标记 `lockReleaseFailed` 并告警，遗留锁随后按决策 5 处理（`lib/index.js:6030-6046`、`:5708`）。

### 5. 结果未知 fail-closed；唯一自动出口是有权威证据的结算

- 宿主身份 = `pid` + `/proc/<pid>/stat` 的 `starttime`；按加载时间判定会把「本进程仍在进行的操作」误判成「重启遗留」，因此两边都取（`lib/plugin-mutation-lock.js:46-62`、`:89-96`）。
- 遗留锁按进程身份分成两种语义：同进程 → 409 busy；不同进程 → 409 `plugin-mutation-result-unknown`，`operation.state:"unknown-after-restart"`、`lock.sameHost:false`（`lib/plugin-mutation-lock.js:98-125`）。
- 未知态**不得**表述为成功或已回滚；`recovery` 给出人工核查步骤与删除锁文件的确切命令（`rm -f <lockPath>`），删除只表示放弃该锁，不产生结论（`lib/plugin-mutation-lock.js:203-224`；`lib/index.js:8774-8780`；§6.28）。
- 唯一自动结算：手机自更新把 lease 转交外部监督器后，事务文件里**同一 opId 已写入终态**（`settled`/`rolled-back`/`failed`，ADR 0019）才允许移除遗留锁；事务非终态或记录对不上事务时绝不移除。管理类操作进程内崩溃没有事务可依据 → 保持 fail-closed（`lib/plugin-mutation-lock.js:276-300`；`lib/index.js:5980-5994`、`:6266-6282`）。
- 进程内已结束操作的定点回收是唯一例外：同一宿主进程、同一 opId 且 `pluginOperations` 已非 running 时才回收（settle 后 unlink 失败的情形），跨进程/未知记录永不走这条路（`lib/index.js:5999-6015`）。

### 6. 只读端点不受互斥，启停不在保证范围

- 只读端点始终可读：已安装清单、搜索、`GET /plugin-inventory/op` 进度、`GET /m/api/plugin-inventory/mutation`（GET/HEAD）返回 `{ok, lock, recovery, transaction}`（`lib/index.js:10891-10897`；§6.28）。
- 手机端提示「已有操作进行中」时仍能看到当前进度，不得因为拿不到锁就清空清单或隐藏状态（#183 note 4239；§6.28）。
- 插件启用/停用（`toggle`）**不占**这把锁：它不属于本次互斥范围，也不因此被声明为「与安装互斥」。`POST /plugin-inventory/toggle` 直接 `startPluginToggle`，不经过 `admitMutation`（`lib/index.js:10856-10869`；#183 note 4239）。

### 7. 与 ADR 0037 的边界

- ADR 0037 管的是**目录与来源权威**：已安装清单复用宿主 `pluginManager`，发现/安装只接受宿主解析后的目标，「检查全部更新」是逐插件 advisory 检查（串行/有界并发、失败隔离、可取消），不自动批量安装、更新逐项确认（ADR 0037 决策 3）。
- 本 ADR 管的是**写入互斥**：检查本身不占锁，也不进入互斥范围；一次更新要经过「检查 → 用户确认 → admission → 写事务」，只有 admission 之后的写入被串行化。
- 0037 的「串行/有界并发」是客户端节奏与失败隔离，不能替代跨手机互斥——不同手机各自串行仍会并发写同一 profile，这正是 #183 要解决的问题（#183 背景）。
- 0037 的「不另造安装器/回滚」不变：本 ADR 只加互斥门闩，宿主写事务、失败回滚、`restartRequired` 语义全部沿用（§6.28；ADR 0037 决策 1、3）。

## Consequences

### 收益

- 跨手机的安装/升级/卸载有唯一串行点，冲突得到稳定 409 与可见的持有操作，不再出现「装了一半」的中间态被并发继续写。
- 三种错误语义（进行中/结果未知/锁不可读）互不掩盖；重启遗留不会被误报成成功、回滚或「有操作在跑」。
- 只读端点不受影响，用户在最坏情况下仍能查看进度、事务与恢复步骤；自更新与插件管理双向互斥，避免自更新下载/安装与插件安装互相踩。
- 真机验收覆盖跨手机互斥、断线不释放、重启遗留 unknown、人工恢复、锁不可读 503、自更新双向互斥、只读端点一致性（#183 note 4394）。

### 代价与约束

- 锁是**宿主进程内**的互斥：同一 profile 被多个宿主实例同时打开时，`open(wx)` 仍能互斥，但「结果未知」的进程身份判定会把这些实例都视为「非当前进程」，需要人工核对；该场景未验证（§6.28「未验证」）。
- 没有超时自动解锁意味着：宿主在写事务中途被强杀且没有事务终态时，锁会一直挡住后续操作，直到有人在电脑端核对并删除锁文件（`rm -f <lockPath>`）。这是为「不猜结果」付出的可用性代价。
- 锁文件在 profile 目录内（与 `package.json` 同级），备份/同步工具可能复制它；复制出来的锁记录进程身份不匹配，会被判为结果未知而不是自动失效。
- 启停不互斥：用户仍可能在安装进行中切换其它插件的启用状态；这是明确的范围放弃，不是遗漏（#183 note 4239）。

### 未验证

- 同一 profile 的不同路径别名（符号链接）只由 realpath 归并，仅有单测，未在真机/多实例下验证（§6.28）。
- 同一 profile 多宿主实例同时运行时的裁决（谁算「当前进程」、是否互相阻塞）未验证（§6.28）。
- 跨机器共享 profile 目录（网络文件系统）上的 `open(wx)` 原子性未验证，不在当前承诺范围内。
