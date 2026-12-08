# 0036 连接档案身份与单活动多连接

状态：**已接受（2026-11-21，方向）**，3.3.1 实施前仍需 UI 细节与契约落地。关联：GitLab #152、#106、#153；#134（SSE 代理泄漏）。

## 背景

当前 App 只保存一份 `baseUrl`/`path`/`token`，token 在 SharedPreferences；`hostId` 只在 bootstrap 下发，SSE hello 不带宿主身份；会话缓存、草稿、通知 ledger、图片缓存、插件更新 journal 等大量 key 只按 `sessionId` 或全局单例存储。跨宿主时 `sessionId` 可能重复，直接切换会串数据。

用户需求是保存多个 DSH 宿主连接实例；本版范围已确认为：

- 保存多个连接档案；
- 同一时刻只激活一个宿主；
- 多宿主同时在线/同时收通知延后。

## 决策

### 1. 身份模型

- `profileId`：本地稳定 UUID，作为连接档案主键；新建/扫码/迁移时生成。
- `hostId`：宿主稳定 UUID，连接成功后从 bootstrap 绑定到档案；作为宿主身份，不因重启变化。
- `instanceId`：宿主运行实例，仅表示本次运行；不作为档案身份。
- `baseUrls[]`、`path`、`displayName`、`tokenRef`、`tlsPolicy`、`lastSeen/lastAppVersion/lastPluginVersion` 存在档案中；地址候选不跨档案合并。
- token 不进入身份字符串、不走日志、不进二维码回显。

### 2. 单活动连接 + staged switch

1. 用目标档案的独立探测客户端执行 bootstrap，不先改当前 `Api`；
2. 校验返回的 `hostId`：
   - 与档案已记录值不同 → 提示“宿主身份变化”，不静默继承 token/cache；
   - **`hostId` 是连接后的宿主身份，不是认证因子，也不能防止 token 发到错误端点**：bootstrap 鉴权发生在比对之前；防护依赖 TLS、`http-private` 显式确认与已保存端点信任。不得把 hostId 检查当作防凭据泄露手段；
   - 首次连接/端点变化必须由用户确认；不得把已保存 token 自动发给未确认的新端点；
3. 探测成功后原子替换 `baseUrl/path/token/hostIdentity`；
4. 递增 `connectionEpoch` 与 `_refreshGeneration`，取消旧 SSE/重连/刷新/超时；
5. 清空当前会话 UI、能力位、agent 状态、pending 问询/审批、jobs、usage、图片缓存等；
6. 加载目标档案的会话缓存/选中会话/工作区/草稿；
7. 任一步失败保留旧活动连接，不删除档案、不进入半切换状态。

旧 SSE 迟到帧必须同时被 `connectionEpoch + generation + hostId` 门禁丢弃。

### 3. 缓存与通知命名空间

至少以下状态以 `(profileId, hostId)` + 原 key 命名空间隔离：

- session cache / selected session / workspace；
- drafts；
- git recent files；
- workspace image cache；
- plugin update journal / last update op；
- local notification ledger；
- attention/pending 状态。

通知只跟随活动宿主；首版不做跨宿主聚合、不在切换时把旧宿主通知当成新宿主通知。

### 4. 凭据与传输

- token 放 Android Keystore/安全存储；普通 prefs 只存非敏感元数据。
- 迁移：读取旧 token → 写 Keystore → 成功后清除旧 key；迁移窗口外不再读旧字段。
- 保持 `allowBackup=false`；token 不允许备份。
- 现有局域网 HTTP 档案迁移为 `http-private` 并保留“未加密”警告。
- 新建非私有地址默认 HTTPS；不提供全局证书校验绕过；证书 pin 可后续按档案配置。

### 4b. Android 原生服务同源凭据（评审补充）

`FloatingBubbleService.kt` 独立于 Dart `Api` 读取旧 `flutter.dsh_mr_token` 并建立原生 SSE/HTTP。只迁移 Flutter 会导致升级后原生悬浮球/通知失去认证。因此：

- 原生服务必须读取**同一活动档案的 Keystore-backed 凭据**，不得继续读明文 `flutter.dsh_mr_token`，不得保留明文回退；
- 切换档案时，Dart 必须把 active profileId/hostId/generation 原子同步给原生服务，原生旧 SSE 必须关闭/重建；
- 旧 token 删除前必须确认 Dart 与原生都已完成迁移并可读新凭据；任一端失败则保留旧值并回滚，不能先删；
- 原生连接迟到帧同样受 generation/hostId 门禁；
- 真机验收必须覆盖：升级迁移、后台悬浮球/通知、切换档案后原生连接、删除档案后凭据清理。

**选择：Kotlin 原生凭据库 + MethodChannel（推荐方案的收敛）**

- Kotlin `CredentialStore` 是唯一凭据所有者：Android Keystore AES-256-GCM，alias `dsh_credentials_v1`，AAD 绑定 profileId，私有 prefs 只存密文；不依赖 `flutter_secure_storage` 的内部文件格式。
- Dart 通过 `dsh/credentials` channel：`readActive` / `writeToken` / `deleteToken` / `activate` / `deactivate` / `status`；`Api` 内存持有 token，不再读写 `dsh_mr_token`。
- 非敏感连接描述符由 Dart 写入 `dsh_native_connection`（profileId/hostId/generation/baseUrl/path/tlsPolicy/migrationState），原生只读；`generation` 仅在 active 切换时递增。
- 激活顺序：writeToken 并 readback 验证 → activate 写 descriptor → 原生关闭旧 SSE/重建 → Dart 更新内存 Api；失败不切换、不删旧 token。
- 旧 token 只在 `writeToken + activate + 原生 readback` 全部成功、`migration_state=complete` 后才删除；删除后读回确认 null。失败保留旧 key，但原生永不读取。
- 原生 `startSse` 必须唤醒/重启现有 generation，不能因旧线程存活拒绝新连接；每帧校验 profileId/generation/connectionSeq，可选 hello.hostId；旧帧不得更新 pet/未读/通知/余额。
- token-bearing 请求禁止跨 origin 重定向；Dart 与原生都校验最终 origin。
- 迁移失败：不自动回退到明文；前台可保留已加载的内存连接，但后台原生 SSE 暂停并提示重新输入/重试。
- 旧公网 HTTP 档案：迁移强制 HTTPS 或让用户重新确认；私网 HTTP 必须显式风险确认；新 origin（DHCP/手动改地址）未确认前不发送 token。


### 5. 宿主侧身份

- SSE hello 增加 `hostId` / `instanceId`；旧插件缺失时 App 用 bootstrap 结果补，不因此断连。
- bootstrap 已有 `hostId` 保持不变；新增字段必须向后兼容。

## 后果

### 收益

- 语义清晰：档案是“本地连接配置”，`hostId` 是宿主，`instanceId` 是运行实例；
- 单活动连接显著降低 SSE、审批、通知、缓存并发复杂度；
- 切换事务化，失败不破坏当前连接；
- 多宿主通知需求可在未来基于 `(profileId,hostId)` 命名空间扩展。

### 代价与约束

- 所有使用 `sessionId` 作为缓存 key 的路径都要审计并迁移；漏一处就会串台。
- 旧插件无 SSE `hostId` 时需要 bootstrap 兜底；切换期间旧流可能晚到，必须保留 generation 门禁。
- token 迁移失败不能清旧值，否则会丢连接；迁移需可重试。
- **hostId 不是防凭据泄露机制**；首次端点信任仍依赖 TLS/用户确认，HTTP 私有地址必须显式承担风险。
- 原生服务漏迁会直接导致后台悬浮球/通知断供；原生迁移与 Dart 迁移必须在同一发布内完成，并在真机验证。
- 本版不做多宿主同时在线；通知/审批不跨宿主聚合。

### 拒绝

- 用 token 当连接身份；
- 用 `hostId` 当档案主键（连接前未知）；
- 首版多宿主并发；
- 默认允许公网明文；
- 把旧 `baseUrls` 合并到新档案。

## 补充（2026-12-08，issue #197 / #207）

**SSE 半开连接不算「手机在线」，这直接决定审批/提问的等待档位。** 旧判据是 `connections.size > 0`：App 进程被杀或静默断网后服务端仍留一条记录，`res.write` 也不报错，于是审批按「手机在线」等满 1 小时才回落桌面（#197 F6）。该修复由上游 3.3.0 引入，本仓库经 #197 于 3.4.0 合入：

- SSE 建链开 TCP keepalive（30s 起探测，内核判失效后 close/error 触发清理），`livePhoneConnections()` 只统计**未销毁的 socket**（`lib/index.js:8840-8857`、`:9169-9178`）；
- `holdMs = phoneOnline ? PENDING_TIMEOUT_MS : null`：在线保留 60 分钟 fail-close（`DEFAULT_PENDING_TIMEOUT_MS`），离线**不挂超时**，由结算/容量逐出收尾（`lib/index.js:6639`、`:15351`、`:15631-15634`；ADR 0041 决策 1）；
- `capabilities.hold = {onlineMs, offlineMs: 0, offlineNoTimeout: true, offlineTakeover}` 在 bootstrap 与 SSE `hello` 同判据下发，`offlineMs: 0` 表示「无时间上限」而不是立即取消（`lib/index.js:6653-6660`；`docs/03-api.md:135`）。

结论：本 ADR 的「旧 SSE 迟到帧必须被门禁丢弃」解决的是**身份串台**；半开判活解决的是**在线状态谎报**。两者都在连接层，但前者影响数据归属，后者影响等待策略——不要用增加心跳频率代替身份门禁，也不要用 `connections.size` 判断在线（#197 F6；#202）。

**通知/提醒的异步队列也必须复核连接代次（#207）。** 本 ADR 决策 2 只要求「递增 `connectionEpoch` + `_refreshGeneration`」与「旧 SSE 迟到帧被门禁丢弃」，但收帧层过滤只覆盖「收到帧那一刻」：事件进入异步队列后，可能因初始化/前项任务/`availability()` 而延后执行，期间同 profile、同 host 重连会让 `connectionEpoch` 递增而 `ProfileNamespace.scope` 不变，仅比较 scope 会让旧连接的完成帧弹出**幽灵通知**。因此补充：

- `AttentionEvent` / resolved / snapshot 都必须携带 `(profileId, hostId, epoch)`；缺字段的事件不构造（`dsh-mobile-app/lib/attention.dart:72-110`、`:186-215`）；
- 队列执行前复核一次，`availability()` 与 `showAttentionEvent()` 等关键 await 之后各再复核一次；展示期间代次变化要撤销刚弹出的通知并清掉账本占位（`dsh-mobile-app/lib/main.dart:176-231`、`:487-565`；`store.dart:1653-1674`）；
- 通知账本按 `(profileId, hostId)` scope 持久化，切换档案时清空内存账本并撤销系统通知（本 ADR 决策 3 的 `local notification ledger` 一条，落地见 `dsh-mobile-app/lib/attention_storage.dart:9-45`、`main.dart:184-200`）。

**未验证**：真机「杀连接 → 重连」的完整链路（收帧 → 队列 → 展示 → 撤销）只由受控队列暂停 + epoch 递增的单测覆盖（`dsh-mobile-app/test/issue207_attention_queue_epoch_test.dart`），未做真机专项验收；半开连接的 keepalive 判定在厂商省电策略下的时延未实测。
