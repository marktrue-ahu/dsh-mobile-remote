# 03 API 接口设计文档 — dsh-mobile-remote

> 版本：v3.1.5 · 状态：已实现；Git API 小节为尚未实现的设计草案 · 配套：00-开发总纲.md、02-architecture.md、04-security.md、09-compatibility.md
> 前缀：`/m`（可配置项 `path`，默认 `/m`）。以下所有路径均以前缀开头。
> 服务端 API 同时服务 Flutter App（dsh-mobile-app）与桌面设置页客户端模块；不含网页版页面（v2.1 起移除）。
## 1. 通用约定

- **内容类型**：JSON API 一律 `application/json; charset=utf-8`；错误统一 `{ "error": string, "detail"?: string }`。
- **鉴权**：`authToken` 配置为空 → 无鉴权；非空 → 除 `GET /m/api/qr-config`（仅 loopback）外，所有端点要求凭证。
- **凭证形式**（二选一，任一通过即可）：
  - 请求头：`X-Mobile-Token: <token>`（App 使用）
  - Cookie：`dsh_mobile_token=<token>`（兼容保留，无登录入口）
- **未认证响应**：`401 { "error": "auth-required", "detail": "访问口令未通过验证" }`。
- **路由匹配**：`/m/api/*` 按前缀注册；未知子路径 → `404 { "error": "not-found" }`；`/m` 之外的裸路径不拦截（fallback 仍归桌面 SPA）。
## 2. 端点总表

| 方法 | 路径 | 用途 | 鉴权 |
|---|---|---|---|
| GET | `/m/api/bootstrap` | 初始状态：地址、认证要求、agent 摘要、会话列表 | 是 |
| GET | `/m/api/update/manifest` | App 自动更新（主机源）：`updateDir` 里的 `manifest.json`（仅含元数据，不含 APK 本体） | 是 |
| GET | `/m/api/update/apk` | 按 manifest 指定文件流式下发 APK（服务端先按 manifest 的 sha256 校验再下发） | 是 |
| POST | `/m/api/send` | 向指定/默认 agent 注入消息（v2.7.2 支持 `mode: "steer"` 插队） | 是 |
| GET | `/m/api/queue` | 排队消息列表（对齐 PC 端 Queue Dock；`placement: "queued"` 可插话、`"steering"` 不可，v2.7.2） | 是 |
| POST | `/m/api/messages` | 排队消息操作：`{ sessionId, itemId, action: { kind: "edit"|"remove"|"steer", content? } }`（转发内核 `session.updateQueue`；内核 `session/queue-item-not-found` 归一为 `queue-item-not-found`，`steer-unavailable` 等错误码透传，v2.7.2 / #283） | 是 |
| GET | `/m/api/sessions` | 会话列表 | 是 |
| GET | `/m/api/history` | 指定会话的 Conversation timeline 历史（按 seq 分页） | 是 |
| GET | `/m/api/event-detail` | 单个 Visible event 无损详情（按 seq） | 是 |
| GET | `/m/api/turn-outline` | 会话轮次大纲（只读投影；轮次号 / 起始序号 / 提示词与回复预览，轮次导航） | 是 |
| GET | `/m/api/events` | SSE 事件流（session/event 摘要） | 是 |
| GET | `/m/api/catalog` | 模型/推理/权限/预设目录 | 是 |
| GET/POST | `/m/api/session-config` | 会话配置（读写；v3.4 起 GET 含 `teamMode`、POST 接受 `teamEnabled`，见 §6.32） | 是 |
| POST | `/m/api/sessions` | 新建会话 | 是 |
| POST | `/m/api/sessions/touch` | 标记会话被打开（最近活跃排序） | 是 |
| POST | `/m/api/sessions/archive` | 归档会话 | 是 |
| POST | `/m/api/sessions/unarchive` | 恢复（取消归档） | 是 |
| POST | `/m/api/sessions/stop` | 停止（取消）会话当前运行 | 是 |
| POST | `/m/api/sessions/fork` | 在新对话中分支（映射内核 `session.fork`） | 是 |
| GET/POST | `/m/api/feedback` | 消息反馈 👍/👎（内核 `messageFeedback` 服务，与 PC 端同一份） | 是 |
| GET | `/m/api/notifications` | 通知列表 | 是 |
| POST | `/m/api/notifications/read` | 标记已读 | 是 |
| POST | `/m/api/notifications/delete` | 删除通知记录（单条/批量/全部） | 是 |
| POST | `/m/api/respond` | 回答内核问询/审批（与 PC 端 GUI 同一 respond 通道） | 是 |
| GET | `/m/api/actions` | 插件动作清单 | 是 |
| POST | `/m/api/actions/:id/invoke` | 执行插件动作 | 是 |
| GET | `/m/api/usage` | 会话 token 用量 | 是 |
| GET | `/m/api/context-stats` | 当前会话上下文四量统计（只读，issue #158） | 是 |
| GET | `/m/api/workspaces` | 已注册工作区 | 是 |
| GET/POST | `/m/api/directories` | 目录浏览/新建文件夹 | 是 |
| GET | `/m/api/file-roots` | 会话关联检出根列表（只读，GitLab #233） | 是 |
| GET | `/m/api/session-directories` | 关联检出根内目录浏览（根相对，GitLab #233） | 是 |
| GET/HEAD | `/m/api/session-files` | 关联检出根内文件读取/预览/下载（根相对，GitLab #233） | 是 |
| GET/HEAD | `/m/api/session-image` | 关联检出根内图片预览（根相对，GitLab #233） | 是 |
| GET | `/m/api/diagnostics` | 环境诊断（插件运行时、services、checks） | 是 |
| GET | `/m/api/changes/summary` | 本轮改动文件摘要（按轮查询，宿主内存态，v3.3） | 是 |
| GET | `/m/api/changes/diff` | 本轮单文件对比（最小闭环 diff，v3.3） | 是 |
| GET | `/m/api/turn-file` | 按轮末记录坐标读取文件（预览/下载，v3.3） | 是 |
| GET/POST | `/m/api/git/*` | Git 只读/写接口（v3.3 已实现，见「Git API」节） | 是 |
| GET | `/m/api/balance` | DeepSeek 官方余额 | 是 |
| GET | `/m/api/account-usage` | 用量与额度（DeepSeek / Codex / OpenCode Go） | 是 |
| GET | `/m/api/qr-config` | 桌面二维码数据（loopback only） | 否（loopback） |
| POST | `/m/api/defaults` | 旧默认预设写入已关闭：409 `dedicated-write-disabled`（见 §6.11/§6.38） | 是 |
| GET/POST | `/m/api/llm-providers` | 模型提供商列表（GET 不再返回 apiKeyRef）；POST 旧写入已关闭：409 `dedicated-write-disabled`（§6.13/§6.38） | 是 |
| POST | `/m/api/llm-providers/probe` | 旧探测入口已关闭：409 `dedicated-write-disabled`（§6.13/§6.38） | 是 |
| GET | `/m/qr.png` | 二维码 PNG | 否 |
| GET | `/m/api/jobs` | 会话后台任务列表（v2.7，内核 jobs 同源） | 是 |
| POST | `/m/api/jobs/kill` | 取消任务（v2.7，映射 `jobs.kill`） | 是 |
| GET | `/m/api/subagents` | 子代理列表（v2.7，按父会话 `subagent.list`） | 是 |
| POST | `/m/api/subagents/interrupt` | 中断子代理（v2.7，`subagent.interrupt`） | 是 |
| GET | `/m/api/team/tasks` | 只读共享任务板（v3.3，issue #143） | 是 |
| GET/POST | `/m/api/goal` | 当前目标 / 创建·暂停·继续·完成（v2.7，goal RPC 同源） | 是 |
| GET/POST | `/m/api/commands` | 斜杠命令目录/执行（v2.8.0；v2.8.2 适配内核 0.1.1-rc.2 四参签名，服务缺失优雅降级） | 是 |

### 2.1 App 自动更新（主机源，v3.x）

**概念**：插件配置 `updateDir`（如 `~/.dsh/mobile-remote/update/`，见 docs/06 §8.5）里放发布脚本产出的 APK 与 `manifest.json`。**manifest 是唯一权威**——App 只读 manifest，不枚举目录。

**`manifest.json` 契约**（由 `tools/gen-manifest.js` 统一生成，双端发布脚本共用）：

```json
{ "version": "3.0.0+8", "apk": "DSH-Remote-v3.0.0.apk", "sha256": "<小写hex>", "size": 72026882, "notes": "CHANGELOG 最新条目全文（可为空）" }
```

- `version`：`X.Y.Z` + 可选 `+build`（App 端精确到 build 判定更新/防降级）。
- `sha256`：APK 字节 SHA-256（小写 hex）；`size`：APK 字节数；`notes`：更新说明（可选）。

**GET `/m/api/update/manifest`**：返回 `{ ok: true, manifest: {...} }`。错误码：
- `503 update-not-configured`：未配置 `updateDir`；
- `404 update-dir-missing` / `404 update-manifest-missing`：目录或 manifest 不存在；
- `404 update-manifest-invalid`：manifest 缺字段/非 JSON。

**GET `/m/api/update/apk`**：按 manifest `apk` 字段流式下发（`application/vnd.android.package-archive`，含 `content-length`）。**服务端先按 manifest 的 sha256 校验 APK 字节**再下发（防目录内文件被替换/损坏）。错误码：
- 继承 manifest 阶段各错误码；`404 update-apk-missing`：文件不存在（含路径越界防御）；
- `500 update-apk-checksum-mismatch`：文件与 manifest sha256 不符（拒发）；
- `500 update-apk-read-failed`：读取失败。

> GitHub 源不经过本插件（App 直连 `api.github.com/repos/201222-L/dsh-mobile-remote/releases/latest`，取首个 `DSH-Remote-*.apk` 资产，`browser_download_url` 直连下载）。

### 2.2 App 更新判定、同版本内容更新与自动检查（issue #236）

本节描述 **App 客户端**的更新判定与确认行为；App 只消费固定发布快照（`currentRelease`）。自 #272 起插件自更新已移除，`updateTarget` 保留键但恒为 `null`，`currentReleaseHealth` 固定为 `{runningContentSha256, instanceId, state:"confirmed"|"waiting"}`（无 `transaction`）。本插件不为同版本更新伪造版本号/build 或跳过大小、sha256、签名校验。

- **版本判定不变**：`verdictFor` 先比较 `major.minor.patch` 与 `build`（远端仅显式带 `+build` 时参与）；`local < remote` → `updateAvailable`；`local > remote` → `remoteOlder`（防降级优先，绝不自动降级）；主版本相等且远端未显式带 build 时维持 `upToDate`。
- **同版本内容更新（仅本地/预发布通道）**：仅当本机与远端的 core（`major.minor.patch`）和 build **完全相等**且均显式带 build、宿主固定发布的配对插件版本 `release.plugin.version` 为**预发布**（含 SemVer prerelease `-`，如 `-alpha.N`/`-rc.N`；stable 版本永不因同版本不同内容提示更新）、且远端 `release.app.sha256` 为合法 64 位十六进制时，读取**本机已安装 base APK 的 SHA-256** 与 `release.app.sha256` 比较：不同 → `updateAvailable`（候选仍为同一 App 版本与 build、携带远端 sha、size、url 与完整固定快照）；相同 → `upToDate`；本机 hash 读取失败/非法/非预发布/远端 sha 非法 → 保守 `upToDate`；`remoteOlder` 优先级高于上述比较。正常版本更新（远端版本更高）与防降级判定不使用本机 hash，也不因该通道受限。
- **本机 APK 哈希来源**：Android 原生 `MainActivity` 的 `dsh/update` 通道新增 `installedApkSha256`：对 `applicationInfo.sourceDir` 做**流式计算** SHA-256，返回小写 hex；文件不存在/IO 异常/旧原生实现未提供时返回 `null`，不打印也不返回路径或内容。Dart `NativeUpdate.installedApkSha256()` 在非 Android/异常时返回 `null`；`AppStore` 支持注入本机 hash provider（测试用），默认走 `NativeUpdate`。只有版本相等且满足预发布/远端摘要合法条件时才读取本机 hash（避免每次检查都对大 APK 做哈希）。
- **候选与安装流程**：同版本候选仍带 `sha256`，`containsCandidate` 固定快照身份继续生效；`appUpdateGate` 只看固定发布、已加载插件内容哈希与 `currentReleaseHealth`（旧宿主无 health 时内容匹配即允许；health 实例身份非空时必须等于当前连接实例），不再读取 `pluginUpdate`/journal/transaction。门禁与 `installAppUpdate` 共用同一固定发布解析（候选内嵌 release 优先，否则 `currentRelease`）；`installAppUpdate` 在下载前与拉起安装器前重新读取当前状态并重跑门禁；下载缓存键使用候选 sha（各内容各自一份）；下载后仍校验 `size`、`sha256`、APK 签名与自身一致，并经 `NativeUpdate.installApk` 拉起系统安装器（Android 仍弹确认，非静默安装）。
- **安装结果与无跨重启记录（#272 决策）**：移除 `pluginUpdateJournal` 后不再保存跨重启的安装待确认记录/两端更新接续记录。安装器返回后的结果由本次流程 toast 反馈；安装器取消/失败/未完成时，下一次自动检查会按同一固定候选重新提示（同版本内容更新仍由本机 APK SHA-256 判定）。不新增仅 App 的待安装 journal；取消/失败/未完成安装不得显示为已更新。
- **自动静默检查接线**：生产触发点为（1）App 启动且 bootstrap 拉取成功（`RootScreen` 等待 `refreshAll()` 返回成功）后；（2）App 回到前台且 `store.resume()` 确认连接 `connected` 后。由 `AppStore.autoCheckAppUpdate` 统一守卫（未配置连接、已销毁、手动/自动检查进行中、并发已存在在飞任务、10 秒内已自动检查均跳过；失败静默且不改变 `updateChecking` 残留），调用 `Updater.autoCheckSilent`；仅命中 `updateAvailable` 时写入 `updateCandidate` 供首页「发现新版本」横幅展示（同版本候选显示同一 App 版本号）；不递归触发 bootstrap/刷新、不改变手动「检查 App 更新」或门禁判定。旧宿主无固定发布且主机清单不可用时静默无候选。
- **边界**：同版本内容更新只在已安装构建包含本判定逻辑且宿主提供预发布固定发布时生效；首次需手动安装包含本逻辑的 APK。Android 系统安装器是否允许同 versionCode 覆盖由系统决定，App 不伪造版本号绕过；若被拒需手动重装或后续改为递增版本策略。上述更新判定/确认/自动检查不改变任何服务端端点字段。

## 3. 端点详述（v1 既有端点）
### 3.1 GET /m/api/bootstrap

**响应 200**

```json
{
  "ok": true,
  "auth": { "enabled": false },
  "server": {
    "port": 3080,
    "urls": ["http://192.168.1.5:3080", "http://100.101.102.103:3080", "http://127.0.0.1:3080"]
  },
  "capabilities": {
    "eventTimeline": {
      "version": 1,
      "live": true,
      "history": true,
      "detail": true,
      "unknownEvents": true,
      "callCorrelation": true
    },
    "turnOutline": { "version": 1, "supported": true, "unloaded": true, "truncated": true }
  },
  "agents": [
    { "id": "session-abc", "status": "running", "hasPending": false }
  ],
  "sessions": [
    { "id": "session-abc", "createdAt": 1750000000000, "cwd": "F:\\DSH-Outpost" }
  ]
}
```

- `urls`：按优先级排列——默认「局域网私有地址优先」（`10./192.168.x` → `172.16-31` → Tailscale CGNAT `100.64/10` → 其他），首个非 internal IPv4 在前，loopback 最后；**仅当机器上没有任何局域网私有地址时**，才把 Tailscale CGNAT 提到最前（issue #49，避免校园网/热点等场景选出不可达地址）；`port` 来自 `ctx.webServer.port`。v3.0.0：`lanBridge` 监听成功时首选地址为桥地址（`http://<IP>:<lanBridge.port>`，端口默认 3080），回环 webserver 地址仅作本机自连兜底。
- `agents[].status`：`"running" | "idle"`（映射自 agent 状态与最近事件推断）。
- `capabilities.turnOutline`：轮次大纲能力位（轮次导航）。宿主**真的注册了** `turnOutline` 投影单元、且投影感知观察面（`sessionQuery.observeSession`）可用时，返回 `{ "version": 1, "supported": true, "unloaded": true, "truncated": true }`——`unloaded` 表示未加载轮次也可跳转、`truncated` 表示超过体积上限会显式截断；否则返回 `{ "version": 1, "supported": false }`。**不按宿主版本号推断**：旧宿主/裁剪宿主显式声明不支持，App 据此退回「只用已加载轮次」的降级行为。SSE hello 的同名字段与该处**同判据、同形状**（见 §3.6 与 §6.18）。

- `capabilities.turnTail`：轮末页脚能力位（v3.3，issue #52/#53）：宿主注册了 `workspaceChanges` 服务时返回 `{ "version": 1, "presented": true, "changed": true, "changesDiff": true }`，否则 `presented` 仍可为真而 `changed`/`changesDiff` 为假；旧插件不下发该字段，App 据此不渲染轮末卡片与展示模式设置。判据与字段详见 §6.20，SSE hello 同名字段与之同判据、同形状。
- `capabilities.toolCards`：工具卡结构化能力位（v3.3，issue #54）：`{ "version": 1, "tools": [本插件实际投影的工具名…] }`；bootstrap 与 SSE hello 同判据，App 逐工具决定专用卡或通用卡，缺失时全部通用卡（见 §6.24）。v3.4（issue #68）追加 `ptc: { "version": 1 }`：新 App 据此把 PTC 子调用合入根工具卡；旧 App 忽略该键，`version`/`tools` 语义不变（见 §6.24.1）。
- `capabilities.voiceDiagnostics`：语音系统识别失败诊断上报能力位（v3.3.2，issue #190）：`{ "version": 1, "supported": true }`；bootstrap 与 SSE hello 同形状。旧宿主不声明 → App 只保留本地诊断卡与复制，不上报、不重试（见 §6.29）。
- `capabilities.contextInjection`：上下文注入标签能力位（v3.3.2，issue #191）：`{ "version": 1, "producers": ["agent-instructions", "skill-invocation", "session-reference"] }`；bootstrap 与 SSE hello 同判据、同形状。它声明宿主**确实会派生** `sourceLabel` 的 producer 清单。App 只在 `version >= 1` 且来源 kind 在 `producers` 内时使用 C1 标签；旧宿主不声明该键（或字段异常）→ App 回退 `sourceKind` 粗标签，原文与布局不变（见 §3.6、§6.30）。
- `capabilities.hold`：手机端待办（提问/审批）等待上限。v3.2.4（issue #55）引入；**GitLab #202 方案 A** 起增加离线语义：`{ "version": 1, "onlineMs": 3600000, "offlineMs": 0, "offlineNoTimeout": true, "offlineTakeover": true }`。`onlineMs` 是在线 fail-close 上限（跟随 `pendingTimeoutMs`，默认 1 小时）；`offlineNoTimeout: true` 表示手机离线时**不按时间取消**提问/审批，此时 `offlineMs` 固定为 `0`——**0 = 无时间上限，不是立即取消**；App 读到 `offlineNoTimeout === true` 时不得展示「离线 5 分钟后取消」类倒计时/提示，缺该位（旧宿主）时保持旧行为。`offlineTakeover` 表示离线时手机侧是否仍建条目（由 `offlineHoldMs > 0` 决定；`false` = 离线一律交桌面 GUI）。离线条目靠结算 / 另一端先答 / Context 释放 / 容量逐出清理；容量逐出与插件卸载均按条目来源收尾：本地接管条目结算（审批 `rejected`、提问 `UserQuestionError`），`$events` 条目只撤卡（`resolved` + `outcome: "cancelled"`）、结算权仍归网关（见 §3.6 与 `docs/09-compatibility.md`）。bootstrap 与 SSE hello 同判据、同形状。
- `plugin.hostId`：宿主**稳定身份**（随机 UUID，持久化于插件状态目录；与访问口令、`instanceId` 无关，issue #60 R15）。手机用它隔离通知账本（同口令的不同宿主不得互相撤销）；旧插件缺失该字段时 App 回退既有 scope。
- `pluginUpdate`（#272 兼容标记）：固定为 `{ "state": "disabled", "reason": "plugin-update-removed", "canSelfUpdate": false }`；不再下发 `release`/`transaction`/`candidate`/`guidance`/`checkLog`/`updateChannel`。bootstrap 不触发任何插件更新检查或出网。
- `currentRelease` / `currentReleaseHealth` / `updateTarget` / `appArtifact`：App 更新三角色保留。`currentReleaseHealth` 只含 `{runningContentSha256, instanceId, state:"confirmed"|"waiting"}`（无 `transaction`）；`updateTarget` 保留键但恒 `null`。`update/manifest|apk|plugin` 与匿名 APK 下载不变。

- 未认证：`401`（见通用约定）。
### 3.2 POST /m/api/send
**请求**

```json
{ "sessionId": "session-abc", "text": "帮我跑一下测试", "mode": "steer" }
```

- `requestId` 可选（**v3.0.0 热修 05**）：客户端生成的 UUID（`^[A-Za-z0-9-]{8,64}$`，非法 → `400 invalid requestId`）。携带时服务端启用**幂等回执**：投递之前占位 in-progress，处理完成后记录结果快照；同一 `sessionId+requestId` 的重复请求**直接返回第一次结果、不再二次投递**（`Connection reset by peer` 后重试不会产生重复消息）。回执经 `GET /m/api/send-receipt` 查询；单进程内 + TTL 15 分钟幂等，持久化于 `~/.dsh/mobile-remote/send-receipts.json`（重启恢复；处理中状态不跨重启保留）。

图片发送（v3.0.0 图像链路，与 PC 端 wire 同形，原始字节不压缩）：

```json
{ "sessionId": "session-abc", "text": "这是什么", "images": [{ "mediaType": "image/png", "data": "<base64>", "name": "photo.png" }] }
```

- `sessionId` 可选：指定会话（必须存在且其 agent 存活）；缺省 → 第一个 root agent。
- `mode` 可选（v2.7.2）：`"followup"`（默认，排队到下一轮）| `"steer"`（插队：消息插到 agent 下一步执行，适合 team 插件子会话向主会话插队）。agent 空闲时 `steer` 自动降级为 `followup`，响应 `note: "agent-idle-followup"`。
- `images` 可选（v3.0.0）：`[{ mediaType(仅 png/jpeg/webp/gif), data(canonical base64 原始字节), name? }]`——经内核 `session.prompt` 图片通道（内核限额/降采样/附件落盘，与 PC 端完全同一通路；纯文本仍走 followup）。超限/非规范 → `attachment-error`（`IMAGE_TOO_LARGE`/`INVALID_IMAGE_BASE64` 等）。请求体上限 64MB；**移动端客户端总量上限 40MB（热修 05）**——64MB body 扣掉 base64 膨胀（×4/3）与 JSON 开销后的安全值，超限在客户端明确提示、不落到服务端 413；内核侧 200MB 能力不受影响（PC 端同源）。**mediaType 纠正（v3.0.0 热修 02）**：服务端按字节魔数（PNG/JPEG/GIF/WebP/HEIC）嗅探真实类型，声明与字节不符自动纠正（warn 记录）；未识别类型原样交内核裁决。图片路径 200 响应带 `accepted: true`（与文本路径语义一致）。
- **v3.0.0（方案 A）**：`followup` 且 agent **运行中**时，消息**不进内核 next-turn**（内核会在当前轮结束瞬间自动认领执行，PC 端同款语义），而是**插件侧持存**——只出现在 Queue Dock/移动端 dock，**不渲染进对话窗口**（与 PC 端一致）；agent 真正空闲（整个任务/目标结束）后按序自动释放为 `followup`。持存期间消息可经 `/messages` 删除/编辑/插队（全部插件侧执行，无认领竞态）。响应 `mode: "queued", note: "held-until-idle"`。持存文件 `~/.dsh/mobile-remote/held-queue.json`，插件重启不丢。图片持存同样支持（base64 随持存落盘，重启恢复；插队=立即 prompt steer）。
**响应**

- `200 { "ok": true, "agentId": "session-abc", "messageId": "m_<uuid>", "mode": "followup" | "steer" | "queued" }`（`mode: "queued"` 时附 `note`；图片路径 `note: "image-prompt"`）
- `400 { "error": "empty-text" }`：text 为空或非字符串
- `404 { "error": "session-not-found" }`：指定会话不存在
- `503 { "error": "no-live-agent" }`：无匹配的运行中 agent
- `503 { "error": "agents-unavailable" }`：agents 服务不可用（非 web 组合或启动中）
**语义**：服务端构造 `createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })` 后调用 `agent.followup(message)`（排队/空闲释放）或 `agent.steer(message)`（插队）；运行中 `followup` 走持存（见上）；含 `images` 时经内核 `session.prompt` 图片通道。`followup` 会持久化消息并唤醒空闲驱动器；不等待执行结果（结果经 SSE 回流）。

### 3.2c GET /m/api/send-receipt（v3.0.0 热修 05，发送回执查询）

**查询参数**：`sessionId`（与发送时一致；缺省按 root agent 解析）、`requestId`（必填，非法 → `400 invalid requestId`）。
**响应**：`200 { "ok": true, "receipt": { "status": "done" | "error" | "in-progress", "result": {...} } }`（`result` 为发送响应快照，含 messageId/accepted/note/mode）；未命中 → `404 receipt-not-found`。
**语义**：客户端在传输层错误（reset/超时）后用**同一个 requestId** 查询——`done` 即确认已送达（请勿重发）；`in-progress` 稍后轮询；`404` 表示第一次请求未到达服务端（可重试，同 id 幂等）。此端点**不投递任何消息**。

### 3.2b GET /m/api/attachment（v3.0.0 图像链路，渲染取图）

**查询参数**：`sessionId`、`attachmentId`（均必填，来自 SSE/history 摘要的 `images[].attachmentId`）。
**响应**：`200` 原始字节（`Content-Type` 按 `mediaType`，`Cache-Control: private, max-age=3600`，`x-attachment-meta` 带 width/height/bytes/name）；`400` 缺参；`404 attachment-not-found`；其他错误透传。鉴权与其他端点一致（`x-mobile-token`/cookie）。

### 3.2d 排队消息同步与校准（issue #283，`GET /api/queue`、`POST /api/messages`、`mobile/queue`）

- **快照来源**：`GET /api/queue?sessionId=` 与 `mobile/queue` 帧的 `rows` 同构、同源（`queueRowsOf`）：内核 `agent.inbox.nextTurn`（`placement:"queued"`）、`nextStep` 中非用户来源（`"context"`）与用户来源（`"steering"`），再加插件 `heldQueue` 行（`placement:"queued"`）。`rows` 为空表示队列已清空。
- **宿主广播（#283）**：`onSessionEvent` 收到 `event.type === "agent/inbox/spliced"` 时按会话**微任务合并**重推 `mobile/queue`（同一 tick 多次 splice 只推一次；不阻塞事件回调、不进入移动时间线），确保读到 `Session.append` 后已折叠的 `agent.inbox`；广播按会话对**相同 rows 快照去重**，不会与 `releaseHeld`/held 操作广播叠加重复，也不会触发事件循环。内核插入、认领（纯删除 splice）、移除/取消、清空都会产生快照更新；held→followup→inbox→claim 的迁移最终必发空快照清 dock。`releaseHeld` / held 编辑删除插队仍保留同步广播。
- **错误码**：`rpcError` 将内核 `session/queue-item-not-found` 归一为 `queue-item-not-found`（`session/not-found`→`session-not-found` 保持不变；其它 code 原样透传，status 仍按 400/502/504 等规则）。App 同时识别 `queue-item-not-found`、`session/queue-item-not-found` 及 detail 中的明确兜底文案 `queued item is no longer pending`（仅匹配该短语，不误伤其它错误），按「已被 agent 认领或已不在队列」语义提示，不回显英文原文；其它错误仍走通用失败提示。
- **App 帧/REST 校准（#283）**：store 维护每会话单调 `frameVersion`。`mobile/queue` 帧到达使版本 +1 并应用；`GET /api/queue` 发起前记录 `expectedFrameVersion`，响应返回时若版本已变（期间有更新帧）则丢弃旧 REST，保持帧优先；否则应用 REST（即使此前收到过帧，空快照也可以清掉陈旧行）。`removeQueueRow` 立即从本地镜像摘除已确认不在队列的行并递增版本，使在飞旧 REST 不能把行写回；切换连接清空队列镜像与版本。聊天页 `_refreshQueue` 使用该版本，并以 store 当前队列决定是否继续 20s 兜底轮询。
- **未验证**：真实 DSH 0.4 `Session.append`/投影与 `session/event` 监听器执行顺序、真实 SSE 帧时序、真机弱网/断线重连端到端未实测；当前以 fake agent/event 与 MockClient/Widget 契约测试验证。
### 3.3 GET /m/api/sessions

**规划中的扩展响应示例**（当前 v3.1.5 仅返回原有字段，仍按 `lastActivity ?? createdAt` 排序；以下新增字段与排序规则待实现）

```json
{
  "ok": true,
  "sessions": [
    {
      "id": "session-abc",
      "createdAt": 1750000000000,
      "cwd": "F:\\DSH-Outpost",
      "live": true,
      "title": "会话标题（活动会话）",
      "archived": false,
      "lastActivity": 1750000123456,
      "lastMessageAt": 1750000111000,
      "origin": "subagent",
      "parentSessionId": "session-parent",
      "parentSession": "session-parent",
      "subagentsRunning": true
    }
  ]
}
```

- **默认排除零可见消息的空会话**（issue #109）：没有 `user/message`（真人发言）或非空 `assistant/message` 的会话不返回，避免“创建过但从未对话”的空会话出现在列表。`?includeEmpty=1` 返回全部（排查/清理用）；其他值（含缺失、`0`、`true`、非法串）按 false 处理。
- “可见消息”与 `lastMessageAt` 同口径：仅 `user/message`（`source.kind` 为 `user`/旧内核无 source）和正文非空的 `assistant/message`；`tool/call`、`tool/result`、权限/sandbox/approval/model selection、`session/end-seed`、系统注入等都不计入。空会话仍可通过 includeEmpty 或深链访问。
- 过滤在标题折叠与消息时间回填之后执行；休眠/归档空会话同样默认隐藏。空会话 = **零可见对话消息且无 `tool/call`/`tool/result`**（工具活动是有价值内容，不能当空会话删除）；纯配置/生命周期/空 assistant/系统注入不算对话。判空**不看 `time`**：可见消息没有时间戳时仍保留（仅排序回退 `lastActivity`/`createdAt`）。
- 优先用 `ctx.sessionPersistence.list()` 的廉价 metadata 判空（请求级 1.5s 上限，失败/超时退回有界 read）：生产 JSONL backend 当前**没有 eventCount**，以 `sizeBytes` 为主。
  · `sizeBytes ≤ 1024` 才直接判空（实测空会话 329–704B；正常对话实测最小 40KB）；若同时有 eventCount 且 `>8` 则视为非空。
  · `1024 < sizeBytes ≤ 2048` 为灰区，**不直接删**，回退 `readSession` 用 tool-aware 事件判定（防小 tool-only/only-user 误删）。
  · `sizeBytes > 2048` 视为非空；`sizeBytes` 缺失为未知，走有界读确认；eventCount 不能单独判空。
- metadata 不足（服务缺失/条目缺失）才退回有界 `readSession`；只删**本次请求成功读到且确认空**的会话；读取失败、超出预算、仍在途、旧回填缓存一律保留可见，宁可多显示也不误删。兜底读取受单次 deadline + 总 2.5s 硬上限约束，并发 ≤4。
- 排序（规划中）：优先按 `lastMessageAt` 倒序，缺失时回退 `lastActivity`，再回退 `createdAt`；等值时以 `id` 为次级键保证顺序稳定。数据源：优先 `sessionQuery.listSessions()`（含休眠会话），回退 `ctx.sessions.list()`（仅活动会话）。
- `archived`：是否已归档（见 3.4 归档接口）。
- `lastActivity`：最近活跃时间（ms）。任意会话事件（SSE）与移动端"打开会话"（3.4 touch）都会更新，持久化于 `~/.dsh/mobile-remote/session-activity.json`。保留给旧版 App，且在消息时间缺失时仍作为排序回退值；旧 App 调用 `touch` 或内部事件发生时，这类会话仍可能重排。
- `lastMessageAt`（规划中，可选）：最近一条用户/助手可见对话消息的时间（ms）；无记录时为 `null`。打开会话不更新，工具活动与生命周期事件也不更新。字段缺失或为 `null` 时，客户端回退 `lastActivity`、再回退 `createdAt`，不提示降级；这项兼容回退不保证打开/内部事件后顺序始终不变。
- `origin`（规划中，可选）：会话来源，子代理会话为 `"subagent"`；其余会话不返回。客户端据此隐藏子代理会话；字段缺失即不过滤。
- `parentSessionId`（issue #140，**始终下发**，可空）：派生的直接父会话 id；根会话为 `null`。供 #141 子代理面板按父聚合子节点、判断是否根会话。用户 fork（只有父关系、无 `origin`）同样带此字段。
- `parentSession`（规划中，可选，兼容保留）：派生来源会话 id；与 `parentSessionId` 同值但保持"可选"的旧语义。**不得**用它判定子代理会话——用户主动 fork 的会话只有该字段而没有 `origin`。
- `subagentsRunning`（int，**始终下发，0 也表示无**；issue #124/#133）：该会话下**递归**运行中的子代理 descendant 数（不含根自身）。服务端用**空会话过滤前**的原始会话 header 建 `origin=subagent → parentSession` 父子映射，再对 `agents.list()` 中 `status=running` 的子代理一次反向计数到各层祖先，**不**逐会话调用 `/subagents` 或 `listDescendants`（88 会话也只读一次 agent 列表）。用户 fork（只有 `parentSession`、无 `origin`）不计入。客户端优先用 SSE 帧的 `subagentsRunning`，其次本字段，缺失时才按本地树递归聚合——三路取并集，不互相门控。

### 3.4 归档 / 活跃时间接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/m/api/sessions/touch` | 标记会话被打开（更新 lastActivity）；新版 App 将不再调用，端点保留给旧版 App |
| POST | `/m/api/sessions/archive` | 归档会话（映射内核 `workspace.archiveSession`，与 PC 端同一份状态） |
| POST | `/m/api/sessions/unarchive` | 恢复（取消归档） |
| POST | `/m/api/sessions/stop` | 停止（取消）会话当前运行（映射核心 RPC `session.cancel`） |

请求体统一为 `{ "sessionId": "session-abc" }`。

- `touch` 响应：`200 { "ok": true, "lastActivity": 1750000123456 }`
- `archive` / `unarchive` 响应：`200 { "ok": true, "archived": true|false }`
- `stop` 响应：`200 { "ok": true, "accepted": true }`；失败时 `400 { "error": "cancel-failed" }`（v2.8.0 起统一 rpcError 映射：内核错误透传 status+code、传输层 502、超时 504；旧版固定 500）
- 归档状态即内核 `workspaceRegistry.archivedSessionIds`（与 PC 端同一份）：PC 端归档的会话在移动端同样显示为已归档，反之亦然。归档会话仍出现在 3.3 列表中（`archived: true`），由客户端分栏展示。

### 3.5 GET /m/api/history

**查询参数**

- `sessionId`（必填）：目标会话
- `after`（可选）：**增量模式**——只返回 `seq > after` 的事件（SSE 重连补漏用）。
- `before`（可选）：**上翻分页**——只返回 `seq < before` 的最近 `limit` 条事件（对话内滚动到顶部加载更早）。
- 三种模式优先级：`after` > `before` > 初始加载（缺省时返回最近 `limit` 条，即尾部）。
- `limit`（可选，默认 500，上限 1000）：最多返回条数
**过滤规则**：返回可进入 Conversation timeline 的事件；`assistant/chunk` / `assistant/live-chunk` 只用于实时草稿，`agent/inbox/spliced` 由队列投影承载，`request/header`（含 system prompt/tool schema）、`request/context`、`session/end-seed`、`step/start`、`step/end`、`system/message`、`assistant/attempt`（重试/中断的原始 stream 记录）与 `compaction/start` / `compaction/summary` / `compaction/prune` / `compaction/end`（压缩生命周期；summary 正文即替换 shadowed 区间后的上下文快照）属于内部/重建/快照元数据，历史、实时与 3.5b 详情三处都不返回。`compaction/end` 作为不落卡片的实时控制帧通知 App 重新加载 durable snapshot。未知 type（即使带 `ignorable: true`）保留 `seq`/`type`，但不提供详情指针；由于详情端点采用 fail-closed allow-list，未知类型请求详情会返回 `404 event-not-found`。只有经审查并列入 allow-list 的可见类型可通过 3.5b 读取详情。

> 客户端呈现约定：`session/title`、`model/selection`、`sandbox/mode`、`agent-preset/selected`、`subagent/*`、`team/*`、`feedback/*`、`command/*`、`approval/policy`、`tool/ptc-dispatch*`、`goal/change` 属协议/运行时元数据；普通模式不渲染，调试模式按摘要可用字段展示。只有 `user/message`、`assistant/message`、`tool/call`、`tool/result`、`todo/write`、`turn/start`、`turn/end` 在服务端详情 allow-list 中，其他事件没有详情指针（见 3.5b）。`approval/asked` / `approval/decided` 是 durable 审批记录，普通模式以可读标题呈现（历史回放的权威源；问询只有瞬态帧，不保证回放）。v3.4（issue #68）：`tool/ptc-dispatch*` 在能力位 `toolCards.ptc` 存在时由新 App 消费结构化 data 合入根工具卡子调用树（普通模式仍不出现裸事件卡）；旧 App / 无能力位 / 坏 data 时保持上述调试模式行为，不伪造根卡。
**响应 200**

```json
{
  "ok": true,
  "sessionId": "session-abc",
  "after": 42,
  "hasMore": false,
  "events": [
    { "seq": 43, "type": "user/message", "detail": { "available": true, "seq": 43 }, "data": { "text": "帮我跑一下测试" } }
  ]
}
```

`events[]` 使用与 SSE 帧相同的摘要格式（见 3.6），保证客户端去重逻辑单一。数据源：`ctx.sessions.get(id).events`（追加式冻结快照，天然按 seq 有序）。
- `404 { "error": "session-not-found" }`
- **休眠会话读取与 seeded 前缀缺陷（#20）**：仅当 `readSession` 的错误链（含 `cause`）携带 seeded 前缀校验缺陷标记且宿主提供 `readSurface` 时，按既有兼容降级返回当前 surface（`degraded:true`、`historyMode:"current-surface"`）；宿主把该缺陷包进 `SESSION_QUERY_CORRUPT_SESSION` 的 `cause` 同样识别。`SESSION_QUERY_SESSION_NOT_FOUND` 始终优先 404；非 seeded 的 corrupt 仍 `500 session-corrupt`，其它读取失败 `500 session-read-failed`。同一 seeded 识别用于 `/send` 休眠恢复读取配置事件（`listEvents`/`readEvent` 回退）与 `/session-config` 的休眠配置折叠。

### 3.5b GET /m/api/event-detail

按会话和 durable `seq` 读取单个 Visible event 的无损详情。该端点需要认证；服务端优先使用 `sessionQuery.readEvent`，旧内核回退到活动会话快照或休眠会话读取。

查询参数：`sessionId`、`seq`。

```json
{
  "ok": true,
  "sessionId": "session-abc",
  "event": {
    "seq": 43,
    "type": "tool/result",
    "time": 1750000000000,
    "surfaceOp": "append",
    "sourceEventSeqs": [42],
    "data": { "callId": "call-1", "isError": false, "text": "完整结果" }
  }
}
```

当服务端只能从 seeded session 的当前 surface 读取时，成功响应额外包含 `"degraded": true, "detailMode": "current-surface"`；客户端必须保留该元数据并提示详情可能不完整。详情不存在或属于内部/敏感类型返回 `404 event-not-found`；单事件详情超过 8 MiB 返回 `413 event-detail-too-large`。

稳定错误矩阵：`session-not-found`（会话不存在）、`event-not-found`（seq 不存在/不可见）、`session-corrupt`（会话数据损坏）、`event-read-failed`（读取失败）和 `event-detail-too-large`（超过 8 MiB）。错误响应不得泄露主机路径或原始异常；旧服务端未保存详情时客户端显示安全错误并提供重试，不猜测重建。

**规范化正文（`text`）**：`assistant/message` 的详情响应额外附 `data.text`，由服务端用**与事件摘要同一个 `blocksToText`** 提取（只拼 `type == "text"` 的块，跳过 `reasoning` 与内部块），因此与摘要下发的 `text` 同源同规则。客户端必须直接采用该字段作为正文，**不得自行递归拼接 `message.content`**——那会把 `reasoning` 块并进正文，使思维链在折叠块之外重复出现（issue #1 需求变更记录）。`tool/result` 等其它类型的详情仍以原始事件载荷为准；原始 `message` 块原样保留。

**长用户消息与完整思考（issue #126 / ADR 0035）**：`user/message` 的详情响应额外附 `data.text`（同一 `blocksToText`，`imagePlaceholder:false`），客户端在摘要 2000 字截断时用它补齐长用户消息。`assistant/message` 的详情响应额外附 `data.reasoning`（完整思维链，与摘要同一 `reasoningText` 口径）；摘要的 `reasoning` 在 20000 字处截断时，客户端在用户首次展开思考行时用它补齐。两者都受单事件详情 8 MiB 上限约束；客户端渲染前仍按 20000 字上限裁剪并明确提示。

### 3.6 GET /m/api/events（SSE）
`Content-Type: text/event-stream`。帧格式（`data:` 单行 JSON）：

```json
{ "type": "session/event", "sessionId": "session-abc", "event": { "seq": 44, "type": "turn/end", "data": { "reason": { "kind": "complete" } }, "detail": { "available": true, "seq": 44 } } }
```

**事件摘要 `event` 字段**：实时和历史使用同一摘要 envelope；摘要可包含 `detail: { available: true, seq }`，长参数/结果通过 3.5b 按需读取，不在列表中静默截断。只有 `/event-detail` 真能取回的事件才带该指针（token delta 与内部/快照记录不带，避免客户端显示必然 404 的详情按钮）。

`assistant/message` 的指针额外带 **`textChars`**：与摘要同 `blocksToText` 口径的**未截断**正文长度。客户端据此**在加载前**判断「详情是否真有正文增量」（`textChars > 当前可见正文长度`），从而普通模式只在确有增量时显示加载入口；调试模式不受此限，始终提供「查看原始事件」。该字段为纯增量，旧客户端忽略即可。

| event.type | event.data 内容 |
|---|---|
| `user/message` | `{ text: string }`（text blocks 拼接，≤2000 字符）；v3.0.0 起附图 `images: [{ attachmentId, mediaType, width?, height?, name? }]`；文件块可带 `files: [{ attachmentId?, path?, name?, mediaType?, size? }]`（**用户自己的附件，保留**；App 只显示文件名/类型/大小，不提供下载——issue #1 需求变更）；v3.3.2（issue #191）起，白名单上下文注入可带 `sourceLabel?: string`（≤120 字符的**生产者短显示名**，见 §6.30），异常/超长/非白名单时整字段缺省 |
| `assistant/message` | `{ text: string, reasoningChars: number, reasoning?: string }`（`reasoning` 为思维链正文，仅当非空时下发，供移动端折叠块；≤20000 字符）；v3.0.0 起附图 `images: [...]`（同上）；**v3.0.0 版本二**：`images` 含嵌套收集——`tool-result.content` 内的图片块（read_image 等工具结果）与顶层图一并带出（对齐 PC 端 contentParts 语义）；**文件块不再下发 `files`**（issue #1 需求变更：时间线不提供产出文件的下载入口） |
| `assistant/chunk` / `assistant/live-chunk` | `{ text: string }` 文本/reasoning delta；工具参数 delta 的 canonical `chunk.id` 归一为摘要 `callId`（仅实时过程，历史过滤） |
| `tool/call` | `{ turn, step, callId, name, arguments }`；长参数可通过详情端点获取 |
| `tool/result` | `{ callId, name, isError, text, images? }`；长结果可通过详情端点获取；**不再下发 `files`**（issue #1 需求变更：工具产出文件不上时间线；图片仍带 `images`） |
| `tool/ptc-dispatch-start` | PTC 子调用开始（v3.4，issue #68）：`{ turn?, step?, rootCallId?, parentCallId, callId, name?, status: "running", summary? }`；`callId` 即内核对 `subCallId`，**不下发** `arguments` 原文 / `meta`；仍属 debug-only（见 §6.24.1） |
| `tool/ptc-dispatch` | PTC 子调用落定（v3.4，issue #68）：同上 + `{ status: "success" \| "failed", isError, text?, error? }`；`text` 仅失败时下发且只含**合法安全码**（`^[A-Za-z][A-Za-z0-9_.-]{0,63}$`：合法 `error.code` 优先、否则合法 `error.name`，≤500），`error` 仅 `{ name, code }` 且两者都合法才下发；超 50 子调用时下发最小 `truncated: true` 通知（见 §6.24.1） |
| `developer/message` | 仅当 `message.source.kind === "tool-registry"` 且 content 每块严格为 `{ type: "tool-addition" \| "tool-removal", toolName }`（≤64 块、单个名称 ≤300 字符、无控制字符/额外字段）时下发 `{ toolChanges: { added: string[], removed: string[] } }`（issue #184，字段级 allow-list）。**不下发** `headerSeq`（request/header 事件序号，不是 callId，不能作为工具调用关联凭据）、`turn`/`step`、原始 `message`/`source`/`content`；其余开发者消息（系统提示、上下文快照、request/header 等）与任何未知形状只保留 `type`/`seq`——**唯一例外**（v3.3.2，issue #191）：白名单 producer 的短显示名可下发为 `{ sourceLabel: string }`（≤120 字符、无控制字符；派生失败同样只保留 `type`/`seq`），用于把 opaque 开发者消息标成「上下文注入 · <生产者>」而不出现裸类型名（Q3 裁决）。`/event-detail` 对 `developer/message` fail-closed 不变（无详情指针） |
| `turn/start` | `{ turn: number }` |
| `turn/end` | `{ turn: number, reason: object }` |
| 其他可见事件 | 保留 `type`、`seq`，未知类型使用通用卡保留顺序；不提供详情指针，也不允许通过 3.5b 读取原始载荷 |

**控制帧**：连接建立后立即 `data: {"type":"hello","serverTime":...,"hostId":"<宿主稳定身份>","instanceId":"<本次运行实例>","capabilities":{"eventTimeline":{...},"turnOutline":{...},"hold":{...}}}`；每 25s `: ping` 注释行。`hostId`/`instanceId` 为 issue #152 新增，旧 App 忽略；旧插件不下发时 App 用 bootstrap 已绑定值，不因此断连（`instanceId` 不作为连接档案身份）。bootstrap 同样返回这些能力；`turnOutline`、`hold` 与 bootstrap 同判据、同形状（见 §3.1、§6.18），客户端应按能力协商而不是按版本号猜测。
**错误语义**：鉴权失败在连接建立阶段以 `401` HTTP 状态返回（EventSource 会触发 error 事件，客户端转登录态）。

**容量与满龄连接驱逐（启发式，issue #131）**：`connections.size >= maxConnections` 时不再直接 `503 too-many-connections`。宿主按「**stalled 优先** → 同 `clientId`（若请求头 `x-mobile-client-id` 带）→ 同来源 IP → 全局最旧」排序，只驱逐 **1 条年龄 ≥ `sseEvictMinAgeMs`（默认 60000ms）** 的满龄候选；没有达标候选才返回 `503`（body 带 `mobileOnline` / `maxConnections` / `oldestAgeMs` / `maxIdleMs` / `evictMinAgeMs`，并带 `Retry-After: 5`）。被驱逐的客户端按既有 SSE 重连逻辑自动回来并用 `/history` 补拉；年龄阈值用于保护多设备与重连风暴，绝不通过调大 `maxConnections` 掩盖泄漏。`GET /m/api/diagnostics` 的 `runtime.metrics` 增量输出 `mobileOldestAgeMs` / `mobileOldestIdleMs` / `mobileStalled` / `mobileEvicted` / `mobileRejected`，`checks.sseConnections` 输出「连接数 / 上限 · 最旧 · 最久未写 · 满龄候选 · stalled · 安全年龄 · 累计驱逐/拒绝」。**边界（Reviewer P3）**：`age >= sseEvictMinAgeMs` 只是可驱逐门槛，不是"活跃/陈旧"判据（活跃设备也可能连接很久）；`stalled`（写失败/背压/50s 无成功写）只用于排序与日志。二者合起来仍是启发式，宿主不宣称已精确区分活跃/陈旧连接；能保证的只有「60s 内不驱逐、stalled 优先、每次最多 1 条、无候选才 503」。

### 3.6b SSE 帧类型汇总（v2.3+ 扩展）

除 3.6 的 `session/event` 外，SSE 还会推送：

| type | 说明 |
|---|---|
| `session/context` | `{ sessionId, contextWindow }`——模型上下文窗口（`request/context` 事件，PC 端圆环同源） |
| `agent/status` | `{ agentId, sessionId, status, child, rootSessionId?, subagentsRunning? }`——`status` 只有 `running` / `idle` 两值（内核 `AgentStatus` 即为二元联合）；`sessionId` 为去 `session:` 前缀的会话 id，`child` 标记子代理会话（v2.7.2 起携带后两字段）。**不存在 `waiting`**：等待用户审批/作答时 agent 仍为 `running`，该事实由 `mobile/frame` 的挂起问询/审批承载。issue #124/#133 起附 `rootSessionId`（该 agent 所属主会话根；根 agent 即自身）与 `subagentsRunning`（该根下递归 running 子代理数，**0 也发**）；子代理 root 解析失败时**省略**两字段、不猜。`agent/disposed` 没有 orchestration idle 帧时，插件补发一条合成 `status=idle` 的 `agent/status`（同字段），供客户端清除运行指示 |
| `notifications/changed` | 通知记录增删（如移动端删除后），客户端刷新列表与角标 |
| `mobile/notify` | `{ notification: { id, kind, sessionId, title, detail, time } }`——插件"真结束"判定后推送的通知（completed / failed / needs-answer），桌面宠物/App 与通知中心同源渲染（v2.7.2） |
| `mobile/frame` | 内核瞬态帧（问询/审批）。`frame` 字段为 `question/requested`（含 `rpcId`、`questions[]`）、`question/resolved`（`questionRpcId`）、`approval/requested`（`rpcId`、`approvalId`、`toolName`、`reason?`）、`approval/resolved`（`approvalId`）。**`approvalId` 标识一次实际审批请求**：同一 `callId` 的 pre-execute 与 sandbox escalation 是两个不同 `approvalId`，`callId` 仅作关联（issue #60 R16）；`$events` 路径的 `rpcId` 使用稳定的 `eventId`。**App 断线重连时服务端补发挂起的待答帧**（`pendingFrames` 回放） |
| `mobile/queue` | `{ sessionId, rows: [{ id, text, placement }] }`——内核 inbox + 插件 held 队列快照（`agent/inbox/spliced` 即时镜像，v3.0.2 / #283）：插入/认领/删除/编辑/清空（含 held→inbox→claim 迁移）实时反映，App 端 dock 以帧为权威源（`placement`: `queued` / `steering` / `context`，与 GET /queue 同款形状）；同 tick splice 合并、相同快照去重；App 另用 GET /queue 按 frameVersion 校准（见 §3.2d），不再依赖 mux 回放 |
| `attention/snapshot` | `{ version: 1, pending: [{ kind, sessionId, identity }] }`——在断线重连的 `mobile/frame` 挂起帧回放**之后**、同一有序 SSE 流上追加的**完整待办快照边界**（v3.3）。App 只据此撤销该宿主已不在 pending 中的业务通知，不得凭超时猜测待办已结束；旧宿主无此帧时保留既有行为 |
| `git/changed`（v3.3） | Git 改动通知帧：至少包含 `{ repositoryId }`，可带 `changeKinds`（`index`/`head`） |

客户端应按 `type` 分派；未知 type 使用通用事件卡保留顺序（前向兼容）。当前服务端故意不给未知 type 详情指针，按需详情端点对其返回 `404 event-not-found`，避免未经审查地暴露事件载荷。
### 3.7 GET /m/qr.png

**查询参数**：`text`（必填，二维码内容，URL 编码）。无 `text` → `400`。 **响应**：`200 image/png`（qrcode 包生成，尺寸 512，纠错级别 M）。
## 4. 错误码汇总
| HTTP | error 值 | 场景 |
|---|---|---|
| 400 | `bad-request` | JSON 解析失败 / 缺参 / 参数类型错误 |
| 400 | `empty-text` | send 的 text 为空 |
| 400 | `queue-item-not-found` | `POST /api/messages` 编辑/删除/插话时队列项已被认领或不再排队（内核 `session/queue-item-not-found` 归一；另兼容 detail `queued item is no longer pending`） |
| 401 | `auth-required` | 未提供有效凭证 |
| 401 | `bad-token` | 登录口令错误 |
| 429 | `rate-limited` | 登录失败超限（v2.6，仅 authToken 启用时；响应带 `Retry-After` 头，默认 60s 后恢复） |
| 404 | `not-found` | 未知路径 |
| 404 | `session-not-found` | 会话不存在 |
| 404 | `event-not-found` | 事件不存在、属于内部/敏感类型，或不在移动端 Visible timeline |
| 413 | `event-detail-too-large` | 单个无损详情超过 8 MiB 上限 |
| 405 | `method-not-allowed` | 方法不支持（GET 端点收到 POST 等） |
| 503 | `no-live-agent` | 无运行中 agent |
| 503 | `agents-unavailable` | agents 服务不可用 |
| 503 | `git-provider-unavailable` | DSH subprocess/git provider 不可用 |
| 403 | `workspace-not-allowed` | 仓库不在已注册工作区边界内 |
| 404 | `not-git-repository` | 工作区不是 Git 仓库 |
| 400 | `git-command-failed` | Git 只读命令失败 |
| 400 | `bad-request`（带 `rootId`） | 旧 `/directories`（含 POST）、`/files`、`/workspace-image`（含 consent）不接受 `rootId`（GitLab #233） |
| 404 | `file-root-unavailable` | 关联检出根不可用：跨会话/已移除/换仓/重建/不可读/未知 rootId（GitLab #233） |
| 503 | `file-roots-unavailable` | 关联检出根发现临时不可用（Git 超时/取消/输出上限）或平台不支持（GitLab #233） |
| 404 | `directory-not-found` | 关联检出根内目录不存在或不可读（GitLab #233） |
| 400 | `not-a-directory` | 关联检出根内路径不是目录（GitLab #233） |

## 5. 版本兼容策略

- 端点仅追加、不破坏性修改；`event` 摘要格式允许增加字段，禁止删除/重命名既有字段。
- 前端与后端同包发布（单文件页面由插件自身服务），无跨版本部署问题。
## 6. 移动端新增端点（Phase 1，v2.0）
> 全部要求鉴权（与既有端点一致）；写操作遵循与 PC 端相同的确认语义（如 Full Access 风险确认由客户端先行，服务端在参数中携带确认标记）。
### 6.1 端点总表

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/m/api/catalog` | 模型目录 + 推理强度 + 权限预设 + Agent 预设（全部枚举，一次拉取） |
| GET | `/m/api/session-config` | 当前会话配置（模型/推理强度/权限/预设） |
| POST | `/m/api/session-config` | 更新当前会话配置 |
| POST | `/m/api/sessions` | 新建会话（preset 参数） |
| GET | `/m/api/notifications` | 通知列表（未读/已读） |
| POST | `/m/api/notifications/read` | 标记已读（单条/全部） |
| POST | `/m/api/notifications/delete` | 删除通知记录（单条/批量/全部，v2.3） |
| GET | `/m/api/actions` | 插件动作清单（实时） |
| POST | `/m/api/actions/:id/invoke` | 执行插件动作 |
| GET | `/m/api/usage` | 会话 token 用量统计（v2.1） |
| GET | `/m/api/context-stats` | 会话上下文统计：pressure / breakdown / tokenUsage / timing（只读，issue #158） |
| GET | `/m/api/workspaces` | 已注册工作区（新建会话默认目录，v2.1） |
| GET | `/m/api/directories` | 目录浏览（盘符/子目录，v2.1；v3.1.1 根视图响应新增 `sep` 字段；issue #45 可选 `includeHidden=1` 显示点开头条目，`.git` 永不返回） |
| POST | `/m/api/directories` | 新建文件夹（v2.1） |
| GET | `/m/api/diagnostics` | 环境诊断（服务端端点实测，v2.1） |
| GET | `/m/api/balance` | DeepSeek 官方余额（服务端代查，v2.1） |
| GET | `/m/api/account-usage` | 用量与额度（服务端代查，v3.1.5） |
| POST | `/m/api/voice/diagnostics` | 系统识别失败诊断摘要（只写宿主日志；v3.3.2，issue #190） |
| GET | `/m/api/voice/catalog` | 语音识别方式能力/上限/凭据三态（只读；无宿主语音服务时仍返回云端可用子集；v3.3.2，issue #192） |
| GET | `/m/api/turn-outline` | 会话轮次大纲（只读；完整阶梯的轮次摘要，轮次导航） |
| GET | `/m/api/qr-config` | 桌面二维码数据（loopback only，v2.1） |
| POST | `/m/api/defaults` | 已关闭：409 `dedicated-write-disabled`，见 §6.38 |

> **路径风格约定（v3.1.1，issue #5）**：`GET /m/api/directories?path=`、`POST /m/api/directories {path}` 与
> `POST /m/api/sessions {cwd}` 的路径允许按客户端平台习惯传分隔符（Windows `\` / WSL·Linux·macOS `/`）；
> 服务端会归一化为**当前平台**分隔符后读盘/建夹/建会话（旧版 App 在 WSL 上拼出的 `/\home` 也能命中真实目录）。
> 根视图响应（`path` 为空）携带 `sep`（服务端真实分隔符），新版 App 据此拼接子目录，不再按 Windows 习惯硬编码 `\`；
> 该字段为纯增量，旧版 App 忽略即可。

> **隐藏条目（issue #45，纯增量）**：`GET /m/api/directories?path=<非空>&includeHidden=1` 时，
> 点开头的目录与文件会同时出现在 `dirs` / `files` / `fileEntries` 三条列表里（排序规则不变）；
> 缺省或 `includeHidden` 不是 `1` 时保持旧行为，全部隐藏点开头条目。无论是否 `includeHidden`，
> 名称恰为 `.git` 的条目（**文件或目录**）永远不返回——避免暴露对象库与可能含凭据的 `.git/config`，
> 列表也不提供进入其内部的入口。根视图（`path` 为空）与 `POST /m/api/directories` 不受该参数影响；
> `/m/api/files` 下载/预览通道对隐藏文件与普通文件一视同仁（可按普通文件路径读取隐藏文件）。
> 隐藏判定只看**名字是否以 `.` 开头**（Windows 隐藏属性不在本次范围）；显式按路径发起的列表/读取
> 仍沿用既有只读信任模型，本参数只影响目录列表的可见性。旧客户端不传该参数即可，契约纯增量，
> 不新增 capability 位。

### 6.1a GET /m/api/workspaces（GitLab #280，v3.5）

返回 `{ ok: true, workspaces: [{ id, path, title, sessionIds }] }`。`sessionIds` 是内核工作区成员关系（App 会话筛选优先据此归属）；`title` 用于显示；非对象条目跳过。

- **DSH 0.4 路径派生**：0.4 的 Workspace 实体不含 `path`（只有 `id`/`defaultEnvironmentId`/`title`/`sessionIds` 等）。宿主统一经 `workspacePathOf` 解析：旧字段 `path` 为非空字符串时优先（兼容 0.3/旧 fixture），否则调用 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`。
- **缺失 fail-closed**：环境缺失/调用抛错/返回空或非字符串时 `path` 返回空串（不伪造），仍保留 `id`/`title`/`sessionIds`，整个 `/workspaces` 响应不失败。App 将空 `path` 视为不可选中（见 docs/02、07、09）。
- 其他宿主消费者共用同一派生：`POST /m/api/sessions` 未指定 cwd 时首个工作区根、无 session `POST /m/api/files/upload` 的默认目录、`GET /workspace-image` 与 `/workspace-image/consent` 的工作区 roots、`GET /m/api/files` legacy 绝对路径工作区 roots、Git 只读 service/bundled provider 的授权 roots。授权边界不变：仍须 realpath/containment/consent 校验，空路径不授予任何根。

### 6.2 GET /m/api/catalog

返回 PC 端真实枚举（单一事实源，客户端不硬编码）：
```json
{
  "ok": true,
  "models": [
    { "provider": "deepseek-official", "id": "deepseek-v4-flash", "name": "DeepSeek-V4-Flash",
      "reasoning": { "efforts": [{ "id": "off", "name": "Off" }, { "id": "high", "name": "High" }], "defaultEffort": "high" } },
    { "provider": "openai-codex", "id": "gpt-6-luna", "name": "GPT-6-Luna",
      "reasoning": { "efforts": [{ "id": "low", "name": "Low" }, { "id": "xhigh", "name": "Xhigh" }] } }
  ],
  "reasoningEfforts": ["off", "high", "low", "xhigh"],
  "permissionPresets": [
    { "id": "read-only", "name": "Read Only", "description": "只读 · 拒绝一切写入操作" },
    { "id": "workspace-write", "name": "Workspace Write", "description": "仅工作区内读写 · 危险操作前询问" },
    { "id": "danger-full-access", "name": "Danger Full Access", "description": "完全访问 · 可执行任何操作" }
  ],
  "agentPresets": [
    { "id": "standard", "name": "标准模式", "description": "功能完整的编码 Agent：文件编辑、Shell、文件与网页检索、Skills、计划、目标、子代理和工作流" },
    { "id": "code", "name": "PTC 模式", "description": "—" },
    { "id": "minimal", "name": "极简模式", "description": "—" },
    { "id": "cordis", "name": "创造模式", "description": "—" }
  ],
  "defaults": {
    "provider": "deepseek-official",
    "model": "deepseek-v4-flash",
    "reasoningEffort": "max",
    "permissionPreset": "workspace-write",
    "agentPreset": "standard"
  }
}
```

`models[].reasoning` 来自内核模型目录，只对该模型有效；没有该字段表示不支持显式强度。`reasoning.defaultEffort` 可以缺省，此时由提供商决定；`off` 是具体等级而不是“跟随默认”。顶层 `reasoningEfforts` 是历史上的跨模型并集，仅为兼容已发布接口保留；客户端必须按当前模型取能力，不能据此绘制或验证当前模型的按钮。`defaults.provider/model` 是部署默认模型，不是第一个活动会话上次使用的模型。目录通常缓存 15 秒；选择失败后的 `GET /m/api/catalog?refresh=1` 绕过缓存，以便重新展示该模型的最新能力。权限、Agent 预设来自对应宿主服务。

**`modelsUnavailable`（issue #211，纯增量字段）**：模型目录取不到时才出现，形状 `{ "code": "gateway/invocation-unavailable", "endpoint": "models/catalog" }`。

- 背景：`0.2.3-alpha.4` 把内核端点 `session/modelCatalog` 改名为 `models/catalog`；旧客户端视图里这类失败会被吞成 **200 + `models: []`**（"暂无模型"），用户无法区分"端点用不了"和"没配模型"。插件改为按候选序探测（旧名优先，只对 `gateway/invocation-unavailable` 回退），并把最后一次失败原因随目录一起下发。
- 语义：`code` 是内核错误码或 `model-catalog-failed`；`endpoint` 是最后一个尝试的端点（`untried` = 还没调用过）。成功时该字段**不出现**，旧客户端忽略它即可。
- 归因入口：`/m/api/diagnostics` 的 `checks.hostCapabilities["models.catalog"]`（`ok` / `missing` / `drift`）、`checks.hostCapabilityReasons["models.catalog"]` 与 `checks.hostGeneration.modelsEndpoint`。

### 6.3 GET /m/api/session-config

```json
{
  "ok": true,
  "sessionId": "session-abc",
  "config": {
    "provider": "openai-codex",
    "model": "gpt-6-luna",
    "reasoningEffort": "low",
    "permissionPreset": "workspace-write",
    "teamMode": { "supported": true, "enabled": false, "tasks": 0, "source": "projection" }
  }
}
```

模型身份与强度读取自 `session/control` 的 `modelSelection.next`（待生效选择），不是可能滞后的 `lastUsed`。内核可能把省略的 effort 具体化为模型默认值，因此返回 `low` 不代表用户曾显式选择了 `low`。

`config.teamMode`（v3.4，GitLab #200）是**可空**的：只有宿主同时具备 `ctx.agentTeams.setEnabled` 与 `agentTeam` 投影时才有对象，否则为 `null`，客户端必须隐藏开关而不是显示一个点不动的假开关。字段语义、`source` 取值、子代理会话与休眠会话规则见 §6.32。

### 6.4 POST /m/api/session-config

**切换模型**（provider、model 必须成对提供，省略强度即使用新模型默认值）：

```json
{ "sessionId": "session-abc", "provider": "openai-codex", "model": "gpt-6-luna" }
```

**只改强度**：`{ "sessionId": "session-abc", "reasoningEffort": "high" }`；**回到模型默认**：`{ "sessionId": "session-abc", "resetReasoningEffort": true }`。两者不可同时提交。服务端使用同一次 `next` 的 provider/model；若 `next` 不可确认，返回 `409 model-selection-unavailable`，不拿 `lastUsed` 或 DeepSeek 兜底。**限定条件（2026-10-04 补充）**：该保证针对**已挂载**会话；对休眠会话，插件在按 `next` 取值后仍会执行 `Object.assign(config, foldFromEvents(events))`，而折叠函数恒返回全部字段（无匹配事件时为 `undefined`），会覆盖投影值——两者同源（都来自 `model/selection` 事件），但休眠会话可能因此报不出 effort。真正的修复方向是核心侧 `readSession` 走 restore 构造路径（见 issue #20）。不支持该模型的显式强度由内核拒绝，目录过期时客户端应刷新目录并显示错误，不静默降级。

- `permissionPreset` 为 `danger-full-access` 时 `confirmDanger` 必须为 `true`，否则 `400 { "error": "risk-confirmation-required" }`（与 PC 端 Full access 需显式确认风险一致）。
- 权限写入走 PC 端同一路径（`permission/preset` + sandbox/approval 旋钮事件）。
- `teamEnabled`（v3.4，GitLab #200）为布尔值，切换**根会话**的智能体团队模式；休眠会话会先走与 `/send` 相同的恢复路径（不要求先有一条本地 Session），恢复失败返回 `409 session-not-live`。语义、`config.teamMode` 字段与错误码见 §6.32。
- **组合字段请求是原子的（v3.4，GitLab #206）**：同一次 POST 可同时携带模型/强度、`permissionPreset` 与 `teamEnabled`。服务端在**任何写操作之前**完成全部校验——模型/强度的静态规则（成立条件、互斥、类型、只改强度时的 `next` 可确认性）、权限预设的可应用性与 `danger-full-access` 的 `confirmDanger`、`teamEnabled` 类型、团队能力位、`TEAM_PENDING` 锁，以及团队路径所需的休眠会话恢复。任一校验失败按对应状态码返回（`400` / `404` / `409` / `422`），且**不会改变**模型、权限或团队设置；全部通过后才按「模型 → 权限 → 团队」顺序执行。团队 pending 锁在组合请求期间覆盖整个写事务，避免检查与写入之间被另一入口插入。组合请求中团队部分依赖内核 `agentTeams.setEnabled` 等动态调用，内核侧拒绝仍按 §6.32 的错误码返回（此时先前已成功的写不会回滚——与单字段请求一致，客户端应按响应重新读取 `GET /session-config`）。
- 模型选择会产生内核 `model/selection` 事件；`404 session-not-found` 通常表示会话不存在——但**请求带 `permissionPreset` 时，休眠（未挂载）会话也会 404**：权限预设需要本地 Session 对象才能 `applyPermissionPreset`，无法像模型/强度那样经内核 `selectModel` 对持久化会话生效（2026-10-04 补充）。
### 6.5 POST /m/api/sessions（新建会话）

**请求**：
```json
{
  "preset": "standard",
  "provider": "openai-codex",
  "model": "gpt-6-luna",
  "reasoningEffort": "high",
  "permissionPreset": "workspace-write"
}
```

- `preset` 未传时使用服务端 Agent 预设默认值；`provider` 和 `model` 必须一起指定，未指定时采用内核部署默认选择（包含部署默认强度），不沿用现有会话配置。主动指定新模型而省略 `reasoningEffort` 时采用该模型默认强度；具体等级由内核校验。
- 新建页模型草稿不修改已有会话。服务端先确定完整模型身份，再创建 agent 并选择模型；选择或附加配置失败时清理新建会话，返回错误而非假报成功。
- **工作目录**：未显式提供 `cwd` 时按「首个注册工作区根 → 活跃会话 cwd → 进程目录」回退。DSH 0.4 的首个工作区根经统一 helper 从 `environments.mainDirectory(defaultEnvironmentId)` 派生；旧宿主/旧 fixture 仍读 `w.path`。`resolveByPath`/`create` 命中的工作区路径也由同一 helper 取规范路径，用于规范化会话 cwd 并 `attachSession`；派生失败不伪造路径（继续既有回退/失败语义）。
**响应**：`200 { "ok": true, "sessionId": "session-xyz", "agentId": "session-xyz" }`——客户端随后即可 `POST /api/send` 或订阅 SSE 该会话。
### 6.6 GET /m/api/notifications

通知由服务端从会话事件流**聚合**（不新增存储）：

```json
{
  "ok": true,
  "unread": 2,
  "items": [
    { "id": "n-1", "kind": "needs-answer", "sessionId": "session-abc", "title": "需要你回答", "detail": "发现 214 个重复文件，是否删除以释放空间？", "time": 1750000000000, "unread": true },
    { "id": "n-2", "kind": "completed", "sessionId": "session-abc", "title": "任务完成", "detail": "备份配置到 E 盘（耗时 4 分钟）", "time": 1750000000000, "unread": true },
    { "id": "n-3", "kind": "failed", "sessionId": "session-def", "title": "任务失败", "detail": "日志分析任务执行失败，已自动重试", "time": 1750000000000, "unread": false }
  ]
}
```

- `kind`：`completed`（turn/end 正常）、`needs-answer`（等待人类决策——从审批/提问相关事件推导，Phase 1 实现时验证语义）、`failed`（turn/end 异常/aborted）。
- **未读状态持久化**：插件在 settings 域保存已读 id 集合（`ctx.settings`），服务重启不丢。
- 排序：时间倒序；上限 100 条。
### 6.7 POST /m/api/notifications/read

```json
{ "ids": ["n-1", "n-2"] }
```
或 `{ "all": true }`。响应 `200 { "ok": true }`。
### 6.7b POST /m/api/notifications/delete（v2.3）

```json
{ "ids": ["n-1", "n-2"] }
```
或 `{ "all": true }`。删除移动端通知镜像中的记录（不影响 PC 端自己的通知中心）；不设墓碑——后续新事件仍会正常生成新通知。删除后经 SSE 广播 `notifications/changed` 帧，客户端刷新列表与未读角标。响应 `200 { "ok": true }`。
### 6.7c POST /m/api/respond（v2.3，问询/审批弹窗）

回答内核人类问询（`ask_user_question` 工具）或权限审批。插件经 `apiProxy.respond` 回写，**与 PC 端 GUI 完全同一 pending 通道与校验**（`matchesQuestions`、审批决策等由内核把关）：

**问询**（`kind: "question"`，answers 顺序与提问一致、每问必答）：

```json
{ "kind": "question", "rpcId": "<frame 携带的 rpcId>", "sessionId": "session-abc",
  "answers": [ { "id": "q1", "selected": ["方案A"] }, { "id": "q2", "selected": [], "custom": "先跳过" } ] }
```

- 单选：`selected` 至多 1 项；给了 `custom` 则 `selected` 必须为空（二选一）。
- 多选：`selected` 多项；`custom` 可与之并存。
- `selected` 必须是提问声明的选项 label。

**审批**（`kind: "approval"`）：

```json
{ "kind": "approval", "rpcId": "...", "sessionId": "session-abc", "approvalId": "a-1", "outcome": "allowed-once" }
```

- `outcome`：`allowed-once` | `rejected`。

**取消**（`kind: "cancel"`）：必须携带对应 `sessionId`；问询以 `UserQuestionError`/`ASK_CANCELLED` rejection 结算，审批以 `cancelled` 结算。

响应：`200 { "ok": true, "accepted": true }`；`accepted: false` + `reason`（如 `not-pending`，PC 端已先回答）。

**SSE 帧**：`question/requested`（含 `questions[]`）、`question/resolved`、`approval/requested`（toolName/reason）、`approval/resolved`，经 `mobile/frame` 帧推送；App 断线重连时服务端补发挂起的待答帧。
### 6.8 GET /m/api/actions

**动作契约 v0.1**（可选能力，插件不注册则返回空数组，客户端隐藏动作区）：

```json
{
  "ok": true,
  "actions": [
    { "id": "fs-cleanup", "title": "清理磁盘", "icon": "trash", "fields": [ { "key": "target", "label": "目标目录", "placeholder": "如 F:\\资料" } ] },
    { "id": "test-run", "title": "跑测试", "icon": "zap", "fields": [] }
  ]
}
```

- 服务端注册表：`ctx.mobileActions.register({ id, title, icon, fields?, handler })`——id 冲突抛错（Cordis 语义）；插件卸载随 fiber dispose 自动移除。
- `icon` 限定为移动端内置图标库的 id（不允许插件自带 UI/图标）。
- `fields`：v0.1 仅支持 `text` 类型字段。
### 6.9 POST /m/api/actions/:id/invoke

**请求**：`{ "args": { "target": "F:\\资料" } }`

- 服务端校验注册表存在与参数类型，调用 `handler(args)`（跑在电脑端）。
- 执行结果**不直接返回**（可能长任务）：`200 { "ok": true, "accepted": true }`；后续进展经 SSE 会话事件回流（动作应通过既有消息/工具通道呈现）。
### 6.10 GET /m/api/qr-config（桌面二维码数据，v2.1）
**仅电脑本机可访问**（TCP 层 socket 来源，仅 loopback 可访问；否则 403 `loopback-only`）—— 桌面 dsh 设置页客户端模块用它生成「连接移动端设备」二维码。
> v2.6.0：`/m/qr.png`（二维码图片渲染，供设置页 `<img>` 使用）同样收口——Host 校验 + loopback 来源，非本机 403。
**响应**：`{ "ok": true, "urls": ["http://192.168.1.100:3080/m", ...], "token": "<authToken>", "path": "/m" }`

> v3.0.0：`lanBridge.enabled` 且监听成功时，`urls` 首选为桥地址（`http://<电脑局域网IP>:<lanBridge.port>/m`，端口默认 3080）；绑定失败自动回退 webserver 地址（不指向死端口）。

二维码内容格式：`DSHREMOTE|<地址>|<口令>`（地址取 `urls` 中首个非回环项，不含 /m 尾巴）。App 扫码解析后自动配置连接。
### 6.11 POST /m/api/defaults（已关闭，v2.1 旧默认配置写入）
> **#249 T11 起已关闭**：`POST /m/api/defaults` 一律返回 `409 { "error": "dedicated-write-disabled", "detail": "默认预设旧写入路径已关闭…" }`，不调用 `settings.update`/`apiRpc`、不产生凭据/配置/审计副作用。旧的无 CAS/确认/审计直调路径禁止绕过；默认 Agent/权限预设由专用页（`/defaults` 前端入口）管理，专用页新版 CAS 提交协议交付前保持只读并提示电脑端/升级。详见 §6.38.2。

原 v2.1 语义（仅历史记录，不再可用）：修改默认 Agent/权限预设，与 PC 端设置页同一通道（走 `/api` 调 `settings.update`），请求 `{ "agentPreset": "code", "permissionPreset": "workspace-write" }`。

### 6.11b GET /m/api/diagnostics（宿主能力自检字段）

环境诊断在 `checks` 下提供宿主兼容自检（ADR 0017，**纯增量字段，旧 App 忽略即可**）：

- `checks.hostCapabilities`：逐项三态 `ok` / `drift` / `missing`。`drift` = 能力语义漂移（服务在、调用不报错、成员形状或实参语义已变）。包含 `jobs.callerShape`、`jobs.eventsApi`、`settings.read`、`gateway.wireStream`、`gateway.eventsPeer`（issue #34，0.2.1 的进程内 Peer 来源）、`permissionPresets.apply`、`permissionPresets.catalog`、`workspaceRegistry.stateWrite`，以及 issue #87 的 `subagents.catalog`（`listDescendants` 或 `listChildren` 至少一个可用）与 `subagents.interrupt`（`interruptByUser` 或 `interruptByParent` 至少一个可用），以及 issue #211 的 `models.catalog`（模型目录端点：候选 `session/modelCatalog` → `models/catalog` 有一个成功应答为 `ok`；候选全被判 `gateway/invocation-unavailable` 为 `missing`；其它网关错误为 `drift`，原因码见下）。
- `checks.hostCapabilityReasons`：仅对 `drift` 项给出的允许清单原因码（如 `settings.read` 的 `settings-get-threw`；`gateway.eventsPeer` 的 `gateway-peer-source-missing`）。
- `checks.hostGeneration`：插件实际走到的代际路径——`jobsCaller`（`sessionId` / `agent`）、`settingsRead`（`describe` / `get`）、`wireStreamArgs`（`controlArg` / `legacyArg`）、`eventsPeer`（`createPeer` / `operatorPeer` / `legacy` / `none` / `unknown`），以及 issue #87 的 `subagents.catalog`（`descendants` / `children` / `none`）与 `subagents.interrupt`（`user` / `parent` / `none`）。issue #211 新增 `modelsEndpoint`（`session/modelCatalog` / `models/catalog` / `untried` / `none`）与 `modelsEndpointCandidates`（候选序列，便于核对插件在找哪些端点名）；对应原因码 `models-endpoint-missing` / `models-arguments-invalid` / `models-result-invalid` / `models-rpc-unavailable`。
- `checks.remoteEvents` / `checks.approvalMode`：`$events` 双端审批通道是否就绪与实际生效的审批呈现策略。

详见 `docs/09-compatibility.md` §2.5/§2.6。

### 6.12 错误码补全
| HTTP | error 值 | 场景 |
|---|---|---|
| 400 | `risk-confirmation-required` | 选 danger-full-access 未带 confirmDanger |
| 400 | `invalid-preset` | preset 不在目录内 |
| 404 | `action-not-found` | 动作 id 未注册 |
| 503 | `action-busy` | 同一动作并发执行限制（v0.1 可先不做） |

### 6.13 模型提供商（v2.6，与 PC 端「设置 → 模型」同一配置通道）
> 全部端点需鉴权；密钥只写不读（响应不含密钥本身）。

**GET `/m/api/llm-providers`** — 提供商列表（live + dormant）
```json
{ "ok": true, "providers": [
  { "id": "deepseek-official", "name": "DeepSeek", "dormant": false,
    "baseURL": "https://api.deepseek.com",
    "keyStatus": "configured", "keyConfigured": true, "keyWritable": false,
    "catalogModels": [{"id":"deepseek-v4-pro","name":"DeepSeek-V4-Pro"}] },
  { "id": "anthropic", "name": "anthropic", "dormant": true, "baseURL": null,
    "keyStatus": "unknown", "keyWritable": false, "catalogModels": null }
]}
```
- dormant = 配置目录已声明但未激活（配好 baseURL/密钥即生效）；37 个内置 dormant 提供商（anthropic/openai/google/groq 等）
- **GET 不返回 `apiKeyRef`/环境变量引用名/内部 `settingsNs`/`settingsPath`**（#249 T11 + #263 A1）：密钥状态三态 `keyStatus: configured|unconfigured|unknown`（`keyConfigured` 仅在确定时给出；`describe` 失败/部分失败/无 ref 为 unknown，不当未配置）；`keyWritable` 恒为 false（A1 只读，绝不从 `credentials.info.writable` 推导）；`baseURL` 仅保留合法 http(s) 的 **origin**（scheme+host+port，去除 userinfo/query/fragment 与任意 path）；`catalogModels` 仅 `{id,name}`。宿主内部从配置的 `apiKeyEnv` 解析后经 `credentials.describe` 仅投影状态，响应/错误不含引用名哨兵。详见 §6.42。
- 目录严格校验：`llm.listConfigurableProviders()` 必须为数组且每项含合法 `provider` 字符串与合法 `settingsNs`（可选 `displayName` 字符串、`settingsPath` 字符串数组）；目录失败或任一项畸形 → `503 { "error": "llm-providers-unavailable" }`，不得静默过滤畸形项后返回成功列表（`/catalog` 同样 fail-closed 为 503 `catalog-directory-unavailable`）。

**POST `/m/api/llm-providers/probe`** — **已关闭**（#249 T11）
- 返回 `409 { "error": "dedicated-write-disabled" }`，不读取/转发 `apiKey`、不调用 `discoverModels`/宿主探测；probe 不得成为秘密传输旁路。详见 §6.38.2。

**POST `/m/api/llm-providers`** — **已关闭**（#249 T11）
- 返回 `409 { "error": "dedicated-write-disabled" }`，不读取/写入凭据、不调用 `settings.mutate`；旧“先写凭据再无 revision mutate/吞 unset”路径不得绕过。旧请求形状（历史记录）：`{ "provider": "deepseek-official", "settingsNs": "llm-deepseek", "baseURL": "https://…", "apiKey": "可选", "removeKey": false }`，原响应含 `apiKeyRef` 的契约已废弃。专用页新版 CAS 协议交付前模型页只读并提示电脑端/升级。详见 §6.38.2。

### 6.14 会话工具（v2.7：任务 / 子代理 / 目标，PC 端 GUI 同源）
> 全部端点需鉴权；数据与 PC 端「任务 / 子代理 / 目标」同一内核服务，手机只读 + 简单操作。

**GET `/m/api/jobs?sessionId=可选`** — 会话后台任务列表（不传 sessionId 返回全部）
```json
{ "ok": true, "sessionId": "…", "jobs": [
  { "id": "…", "kind": "task", "label": "…", "status": "running",
    "startedAt": 1786987923387, "finishedAt": 1786987923387 }
]}
```
- 状态：`running / stopping / completed / failed`；任务视图与 SSE `session/jobs` 帧同源
- 会话不存在 `404 session-not-found`；jobs 服务不可用 `503 jobs-unavailable`

**POST `/m/api/jobs/kill`** — 取消任务
```json
请求: { "sessionId": "可选", "jobId": "…" }
响应: { "ok": true }
```
- 映射内核 `jobs.kill(jobId, agent, reason)`；失败 `400 job-kill-failed`

**GET `/m/api/subagents?parentSessionId=…`** — 子代理列表（按父会话）
```json
{ "ok": true, "parentAvailable": true, "catalogDegraded": true, "multiLevelUnavailable": true, "subagents": [
  { "id": "…", "name": "reviewer", "depth": 1, "parentSessionId": "session-parent",
    "kind": "child", "status": "running", "title": "…", "createdAt": 1730000000000 }
]}
```
- 目录来源按优先级取（能力探测，不看宿主版本号）：
  ① rc.2+ `ctx.subagents.listDescendants(parentSessionId, signal)`（递归全树；**透出整棵树**，不再按 `depth===1` 收窄）→
  ①' rc.1 `ctx.subagents.listChildren(parentSessionId, signal)` → ② 持久化枚举（父会话休眠/归档时入口不消失）→ ③ 会话注册表派生。
  **不调用 `subagents/list` Remote 端点**——该端点在宿主 0.2.0 已被删除
- issue #140 树字段（每行）：
  · `name`（string | null）：代理名（rc.2 目录的 `name`；目录无名字时为 `null`，不伪造）。
  · `depth`（int | null）：距请求根会话的层数，直接子级为 `1`；只有 rc.2 `listDescendants` 提供，旧代/降级路径为 `null`（不伪造）。
  · `parentSessionId`（string | null）：**直接父会话 id**；rc.2 合法行用目录行的 `parentId`，`listChildren`/持久化/注册表等直系路径为请求的父会话；递归路径缺/非法 `parentId` 或父子链不一致时为 `null`（不猜、不回填请求根）。
  · `title`/`kind`/`status`/`createdAt` 语义不变；`title` 仍按目录 label → name → 持久标题 → 短码。
- `multiLevelUnavailable: true`（issue #140，可选）：rc.1/持久化/注册表回退，或 rc.2 递归行缺/非法 `depth`（负数/小数/缺字段）、缺/非法 `parentId`、父子深度链不一致时显式降级。此时无效行及依赖它的后代的 `depth`/`parentSessionId` 输出 `null`（不伪造层级、不挂请求根）；客户端不得把 `null` 当 0/1 推断多层树。
- `kind`：`child`（普通子代理）或 `diagnostic`（rc.2 的 `kind:"diagnostic"` / rc.1 的 `mode:"unknown"`）。
  diagnostic 行**没有 `mode`**，客户端不得用 `row.mode` 判分支。
- `status`：普通行为活 agent 的 AgentStatus 映射（`running`/`inactive`）；diagnostic 行为三枚举原因：
  `unsupported`（该条目自身可继续遍历）/ `corrupt`（目录数据损坏、分支中止）/ `unavailable`（子目录读不到、分支中止）。
- `createdAt`：rc.2 目录无该字段，回落 `session.header.createdAt`；两者都缺失时排到列表末尾（组内 `id` 升序），
  排序仍为 createdAt 降序；`catalogDegraded: true` 表示来源 ②/③ 不完整，客户端据此区分"确实没有子代理"与"目录读不到"
- 缺参数 `400 parentSessionId-required`；三条路径都取不到会话 `404 session-not-found`

**POST `/m/api/subagents/interrupt`** — 中断子代理
```json
请求: { "parentSessionId": "…", "childSessionId": "…" }
响应: { "ok": true, "accepted": true }
```
- rc.2+（宿主暴露 `subagents.interruptByUser`）：映射 `subagents/interruptByUser`，payload **仅** `{ childSessionId }`；
  响应透传 `SubagentInterruptReceipt.accepted`。语义是**中断信号已受理**，不等于目标已静默/已退出。
- rc.1（仅 `subagents.interruptByParent`）：映射旧端点，payload `{ childSessionId, parentSessionId, mode: "continuable" }`；
  旧宿主无 receipt，响应省略 `accepted`。

**GET `/m/api/team?sessionId=…`** — 代理面板「团队」只读摘要 + 开关状态（issue #142）
```json
{ "ok": true, "team": {
  "sessionId": "…", "supported": true, "root": true, "agentLive": true,
  "enabled": false, "modeKnown": true, "modelSelected": true,
  "pending": false, "locked": false, "lockedKnown": true, "canToggle": true, "unavailableReason": null,
  "lead": { "id": "…", "title": "…", "status": "inactive" },
  "members": [ { "id": "…", "name": "reviewer", "title": "…", "kind": "child",
                 "status": "running", "depth": 1, "parentSessionId": "…" } ],
  "membersAvailable": true, "membersDegraded": false,
  "tasks": { "total": 3, "completed": 1, "inProgress": 1, "pending": 1 },
  "tasksAvailable": true
}}
```
- 只读：成员来自 `subagents.listDescendants`（旧代回退 `listChildren` 并标 `membersDegraded`）；任务摘要**只**来自内核 `agentTeams.listTasks`（权威 projection）。**不创建/编辑/删除**团队或成员。
- `enabled/modeKnown/tasks`：只认 live Session + `agentTeams.isEnabled/listTasks` 的权威 projection。休眠会话没有可投影的 Session 对象，**不手工折叠** `team/mode`/`team/task` 事件（fork 继承事件可能把父会话状态误当本会话）→ `modeKnown:false`、`enabled:false`、`tasksAvailable:false`，由客户端显式降级。
- `supported`：宿主是否提供 `agentTeams.isEnabled/setEnabled`；旧宿主为 `false`，客户端隐藏/禁用写操作并显示降级提示，**不伪造**成员或任务。
- `root`：`origin !== "subagent"`；子代理会话不可修改团队设置（POST 返回 `409 team-root-required`）。
- `canToggle/unavailableReason`：固定优先级 `team-unavailable` → `team-root-required` → `team-lock-unknown` → `team-locked` → `team-session-offline` → `team-model-unselected` → `team-pending`。`modelSelected` 取会话待生效模型（provider+model 均有值）。
- `lockedKnown/locked`：锁的权威事实源是 `header.locked`（宿主显式提供时）；否则 live agent 表示本进程持有该会话 writer（单写者，可判定未锁）。休眠会话没有 writer 可判定 → `lockedKnown:false`（客户端禁用开关并显示“当前电脑端未提供团队锁状态”），**不伪称未锁**。
- `members[].status`：活 agent `running`/`inactive`；diagnostic 行为三枚举 `unsupported/corrupt/unavailable`。
- `tasks` 只给计数（#143 任务板单独定义）；`tasksAvailable:false` 表示宿主无团队任务投影/当前会话未激活，不伪造。

**POST `/m/api/team`** — 切换团队协作开关
```json
请求: { "sessionId": "…", "enabled": true }
响应: { "ok": true, "team": { …同上… } }
```
- 映射内核 `agentTeams/setEnabled(rootAgent, enabled)`；成功后返回最新状态（不乐观翻转）。
- 失败稳定码：`400 bad-request`（缺 sessionId / enabled 非布尔）、`404 session-not-found`、`409 team-root-required`、`409 team-session-offline`（未激活，需先发消息）、`409 team-model-unselected`（先选模型）、`409 team-pending`（上一次切换在途）、`409 team-locked`（`header.locked` 或保存时 writer 被占用/lease 失效；POST 二次校验，不只信 GET/客户端）、`500 team-save-failed`（固定文案，不泄漏原始异常）、`503 team-unavailable`（旧宿主）。GET 的 `team-lock-unknown` 只用于状态呈现；休眠会话 POST 仍返回 `team-session-offline`。
- 不改变 `/send`、`/stop`、审批/问询语义。

**GET `/m/api/goal?sessionId=…`** — 当前目标（无目标返回 `{ "goal": null }`）
```json
{ "ok": true, "goal": { "id": "…", "revision": 1, "objective": "…",
  "phase": "active", "maxGoalRounds": 256, "roundsStarted": 0,
  "createdAt": 1786987923387, "updatedAt": 1786987923387, "activation": "armed" } }
```
- `phase`: active / paused / blocked / complete；blocked 时含 `blockedReason`（如轮次耗尽）
- 无会话 `503 goal-unavailable`

**POST `/m/api/goal`** — 创建 / 暂停 / 继续 / 完成
```json
请求: { "action": "create|pause|resume|complete", "sessionId": "…",
        "objective": "create 必填", "maxGoalRounds": "create 可选" }
响应: { "ok": true }
```
- 映射内核 goal RPC（契约一致：create 需 `sessionId + objective`；pause/resume/complete 需 `sessionId + ref`，ref 由插件经 `goals.get(agent)` 自动取得）
- 缺参 `400 sessionId-required / objective-required`；无当前目标 `400 no-active-goal`；非法 action `400 bad-action`

### 6.14b GET /m/api/team/tasks（只读任务板，v3.3 issue #143）

**查询参数**：`sessionId`（必填；缺 → `400 bad-request`，未知会话 → `404 session-not-found`）。仅 GET；无任何写操作。

**响应 200**：

```json
{
  "ok": true,
  "supported": true,
  "enabled": true,
  "tasks": [
    {
      "id": "task-1",
      "subject": "调查 SSE 泄漏",
      "status": "pending",
      "ownerId": "session-abc",
      "ownerName": "lead",
      "blockedBy": ["task-0"],
      "ready": false
    }
  ]
}
```

- 数据源：宿主 `agentTeams.listTasks(caller)`（TeamTaskView）；`caller` 必须是该会话的 live agent。
- `status` 只有 `pending` / `in_progress` / `completed`；已删除任务**永不下发**。`ready` 由服务端按 blockedBy 中依赖是否全部 completed 派生；`blocked` 是客户端派生状态（pending && !ready），不是第四种持久状态。
- 字段白名单：`id/subject/status/ownerId?/ownerName?/blockedBy/ready`；**不返回** `description`、`writeScopes`、`revision`。
- 旧宿主没有 `agentTeams` 服务 → `{ok:true, supported:false, tasks:[]}`，App 显示“不支持”，不伪造空任务板。
- 团队未启用 → `enabled:false, tasks:[]`；启用但无任务 → `enabled:true, tasks:[]`。
- 投影读取失败 → 200 + `failure`（保留 `supported/enabled` 事实，`tasks` 为空）；会话存在但无 live agent → `unavailable:true` 降级，不冒充“无任务”。
- 该端点是 #143 UI 的唯一数据源；不提供创建/编辑/分配/改状态/删除。
- **#180 创建顺序能力 `order`（附加字段，旧客户端忽略）**：两条来源，优先级从高到低。
  ```json
  "order": { "version": 1, "creationOrder": "unconfirmed" }
  "order": { "version": 1, "creationOrder": "confirmed", "direction": "ascending", "source": "declared" }
  "order": { "version": 1, "creationOrder": "confirmed", "direction": "ascending", "source": "response-self-check" }
  ```
  1. **宿主显式声明（最高优先）**：宿主若提供
     `capabilities.agentTeams.taskBoard.creationOrder = { version: 1, direction: "ascending"|"descending" }`，
     只认**已知契约版本 + 明确方向**；缺版本、未知版本、未知方向一律不采信（不当作任何顺序证据），
     继续尝试第 2 条。
  2. **响应自核验（无有效声明时的降级证据）**：本端点用**自己实际下发的任务列表**核验顺序——
     全部 ID 匹配 `^task-(\d+)$`、编号严格递增、无重复、非空 → 下发
     `{creationOrder:"confirmed", direction:"ascending", source:"response-self-check"}`。
     非标准 ID、乱序（含按字符串看起来有序但数字乱序）、重复编号、空列表 → 不确认。
     依据是宿主文档语义（`listTasks` 返回 “numeric creation order”，`dsh-agent-team/lib/types/index.d.ts:63`）
     与 ID 发放方式（`lib/index.js:452` 的 `task-${nextTaskNumber}` 单调递增、删除留墓碑不回收编号），
     **不是宿主显式能力声明**；它只证明“本响应的 ID 单调递增”，不保证宿主未来版本仍保持该语义。
  3. 两条都不成立 → `unconfirmed`（fail-closed）：App 保留宿主顺序、禁用「最新在前/最早在前」并提示原因，
     不把不可靠的 `task-N` 字符串比较或数组顺序冒充创建先后。
  App 用 `source` 区分依据：`response-self-check` 时在控件下方明示「顺序依据宿主任务 ID 单调性核验，
  非宿主显式能力声明」；`unconfirmed` 时禁用排序。已知契约版本外的 `order` 一律按未确认处理。
- **真实宿主现状**（2026-12-01 核验安装版 DSH 0.2.2-rc.5）：不存在任何可机器读取的 `creationOrder`
  声明来源（全库无 `creationOrder` 字样、无 `capabilities`/`hostCapabilities` 服务，`agentTeams` 只注册服务名），
  因此真实宿主默认走**响应自核验**分支；该结论来自宿主文档语义 + 响应形状，不是宿主显式声明，
  也未在真机/真实宿主上端到端验证。
- 端点只声明契约，**不重排** `tasks`：顺序始终是宿主 `listTasks` 返回的顺序；筛选/排序全在 App 侧对副本进行，
  统计仍按全量任务计算。

### 6.15 斜杠命令（v2.8.0 引入 / v2.8.2 适配内核 0.1.1-rc.2）

**GET `/m/api/commands?sessionId=…`** — 命令目录（对齐内核 `ctx.commands`）
```json
{ "ok": true, "commands": [
  { "name": "goal", "description": "set or view the goal for a long-running task",
    "input": { "hint": "[<objective>|clear|edit <objective>|pause|resume]", "attachments": true } }
] }
```
- 命令条目：`name` / `description` 必填；`input`（`hint` / `attachments`）可选，有则返回——**原样透传**内核 `commands.list()` 的描述符，插件不改写字段
- ⚠️ **字段名是 `attachments`，不是 `images`**（内核 `dsh-commands` 与 PC 端客户端均判定 `input.attachments === true`）。本文档 2026-10-04 修正，此前误写为 `images` —— 按旧文档实现会永远读不到该标志
- `commands` 服务未注册（无 dsh-commands host 服务）→ `200 { ok, commands: [], unavailable: true }`（App 端弹「无可用命令」，不硬 503）
- 会话不存在 → `404 session-not-found`；缺 `sessionId` → `400 bad-request`。**GET 要求会话已挂载**（`agents.get(sessionId)` 命中）：休眠/未挂载会话返回 404 —— 这与 `/send`（会先自动 resume 再发）不同，客户端不能假设"能发消息就一定能列命令"

**POST `/m/api/commands`** — 执行斜杠命令
```json
请求: { "sessionId": "…", "line": "/goal" }
响应: { "ok": true, "result": { "commandId": "cmd-…", "result": { "kind": "success", "text": "…" } } }
```
- 映射内核 `commands.execute(agent, line, images, signal)`（0.1.1-rc.2 四参签名；本插件 `images` 恒为空数组，`signal` 为 15s 超时中止；2.8.1 的旧三参调用会把 AbortSignal 误传 images 槽，已改正）
- 缺 `sessionId` → `400 missing-sessionId`（注意与 GET 的 `bad-request` **不同码**）；`line` 必须以 `/` 开头（否则 `400 bad-request`）；未知/畸形命令 `404 command-not-found`；服务未注册 `503 commands-unavailable`（带 detail）；服务在而会话不存在 `404 session-not-found`（与 GET 拆分语义一致）
- **会话必须已挂载**：`agents.get(sessionId)` 未命中即 404。休眠会话需先经 `/send` 唤醒，否则命令无法执行（与 `/send` 的自动 resume 语义不同）
- `commands.execute` 外层套 `AbortSignal.timeout(15000)`：15s 是**整个命令**的上限。`/compact` 之类会等一次完整的 LLM 摘要，长会话可能超时 → `504 commands-execute-failed`；客户端此时**不能断言失败**（结果未知）
- `result` 为内核 settle 对象（`commandId` + `result.{kind,text}`），与 PC 端一致

### Git API（v3.3 已实现）

> `/m/api/git/*` 已注册并可用；以下为当前契约。设计背景见 `docs/design/mobile-git.md` 与 `docs/adr/` 中相关 ADR。

Git 接口计划由项目自有 provider 提供，执行通过 DSH `subprocess`，仓库必须位于
`workspaceRegistry` 已注册工作区内。`repositoryId` 为 provider 分配的不透明仓库标识，客户端不得自行拼接
shell 命令。Slice A 是只读基础；B1/B2 提供受保护的 stage/commit 与本地分支写操作；B3 增加明确目标的 fetch/pull/push/sync 及冲突 abort，仍不提供删除分支、stash、tags、force push 或手机端冲突编辑。

`GET /m/api/git/capabilities` 始终返回 `{ok, git:{available,read,writes,reason,features}}`，不可用时
由 `available=false` 明确表达；实际仓库操作在 provider 不可用时返回 `503 git-provider-unavailable`。
`GET /m/api/git/context?sessionId=…` 返回不透明的稳定 `repositoryId`、仓库名称和能力，不返回主机路径。
其余接口均要求 `repositoryId`：`status` 返回分支与文件状态，`branches` 返回本地/远端分支。
客户端不得将主机路径当作 B1 写操作的 `repositoryId`；服务端仅接受由 `context` 返回、并在授权工作区内解析的仓库标识。
`graph` 支持 `limit/cursor` 和可选 JSON `refs`（GET 最多 32 个、POST 最多 128 个 `{name,tipOid}` 引用对；本地与远程引用合计）；首次请求返回
`snapshotId`、绑定的 `tips`、提交页和 `nextCursor`，后续请求必须使用同一快照的不透明游标。
引用移动、删除、tip 不匹配、仓库变化、游标上下文错误或快照过期返回 `409 graph-stale`，客户端不得
静默回退到全量图。`commit` 要求 `oid`，`diff` 支持 `kind=working|staged|commit`、`oid/path`。
越过工作区边界返回 `403 workspace-not-allowed`，非 Git 目录返回 `404 not-git-repository`。已注册工作区 roots 在 DSH 0.4 经 #280 统一 helper 从 `environments.mainDirectory(defaultEnvironmentId)` 派生，旧宿主仍读 `path`；Git 只读 service 与 bundled provider 共用该 roots，授权边界不变。

#### Slice B0 操作任务

B0 在同一 Git 移动契约下提供持久化任务查询基础设施。`GET /m/api/git/operations` 支持
`repositoryId`、`status`、`limit`（1–100）和不透明 `cursor`；`GET
/m/api/git/operations/:operationId` 查询单项任务。查询响应包含 `operationId`、`requestId`、`repositoryId`、`kind`、`status`、`revision`、阶段、可取消性、结果/脱敏错误和恢复阻塞事实。

`POST /m/api/git/operations/:operationId/cancel` 的 JSON 请求体必须包含新的控制
`requestId` 和查询时的 `expectedRevision`。它只接受 `queued` 或 `running`；排队任务立即进入
`cancelled`，运行任务先持久化取消请求再尽力终止子进程，不能宣称已回滚。重复的相同控制
`requestId` 返回原结果，revision 不匹配返回 `409 state-changed`。

任务状态为 `queued`、`running` 或终态 `succeeded`、`failed`、`cancelled`、`conflicted`、
`unknown-result`。`POST /m/api/git/recovery/acknowledge` 必须携带新的控制
`requestId`、`operationId`、`repositoryId` 和 `expectedRevision`；它只解除用户已查看事实后的
恢复阻塞，不重放旧操作。SSE `/m/api/events` 增加 `git/operation` 帧，包含完整操作视图和单调
`revision`；B1 的 `git/changed` 帧仍至少包含 `repositoryId`，并可带 `changeKinds`（如 `index`、`head`）提示
客户端刷新对应事实。事件重复或丢失都不改变账本事实，客户端重连后必须重新查询 operationId。
B0 不定义具体 Git 写操作；B1/B2 写端点复用 B0 任务账本。所有返回 `202` 的执行端点统一返回 accepted DTO：
`{ok:true,accepted:true,operationId,requestId,status,deduplicated,queryUrl,queryLink,operation}`。
其中 `queryUrl`/`queryLink` 是可直接 GET 的相对链接 `/git/operations/:operationId`；客户端应按该链接查询，不能把 `operation` 快照当作最终结果。
`git.capabilities.operations` 用于声明任务账本、幂等、恢复和取消基础设施是否可用。

#### Slice B1 暂存与精确提交

`POST /m/api/git/change-sets` 请求 `{repositoryId,kind}`，其中 `kind` 为 `working|staged`；响应返回
短期 `changeSetId`、`stateVersion`、`preconditionToken` 和文件/可选 hunk 清单。客户端只提交
`fileId` 与 `hunkId`，不得提交 patch；未跟踪、二进制和重命名首版仅支持整文件操作。

`POST /m/api/git/stage` 与 `/m/api/git/unstage` 请求 `{repositoryId,requestId,changeSetId,
preconditionToken,selections}`，`selections` 为 `[{fileId,hunkIds?}]`，立即返回 `202` 的 Git 操作任务。
服务端在私有临时 index 中执行并通过 Git index lock 原子安装，change-set 事实变化返回
`409 state-changed` 或 `409 hunk-stale`，不会部分应用。

`POST /m/api/git/commit/preflight` 请求 `{repositoryId,message}`，响应返回 staged tree、当前 HEAD、
本地分支、提交身份和绑定这些事实的 `preconditionToken`。随后 `POST /m/api/git/commit` 请求
`{repositoryId,requestId,message,preconditionToken,confirm:true}`，立即返回 `202` 任务；提交任务使用
`commit-tree` 加 expected HEAD 的 `update-ref` CAS，不运行 hooks，HEAD/tree 变化返回
`409 state-changed`。任务成功结果包含新 commit OID、tree OID 和分支。

#### Slice B2 本地分支与受保护切换

`POST /m/api/git/branches/preflight` 的 `action` 只能为 `create|rename`（缺失或其他值均为
`400 invalid-argument`）。预检返回规范化的 `params`；执行请求必须携带**同一个** `params` 对象，另加
`{repositoryId,requestId,preconditionToken}`。创建参数为 `{name,startOid,remoteRef?}`（默认从当前 HEAD，
远端起点必须是已验证且仍存在的精确 `refs/remotes/<remote>/<branch>`）；rename 参数为
`{oldName,name,oldOid}`。创建成功不会自动切换。

`POST /m/api/git/branch-rename` 使用 `{repositoryId,requestId,params:{oldName,name,oldOid},preconditionToken}`，
只重命名本地分支，不修改远端引用。非法/重复/不存在分支分别返回稳定的 `invalid-argument`、
`branch-exists` 或 `branch-not-found`。

`POST /m/api/git/branch-switch/preflight` 的 action 固定为 `switch`，使用 `targetBranch` 或已验证的
`targetRef`。远端引用必须是 provider 精确验证的 `refs/remotes/<remote>/<branch>`；远端切换必须明确
`localName`，该值同时成为规范 `params.targetBranch`，不会隐式猜测本地名称。返回目标 OID 与影响摘要。
干净工作区或 Git 可安全携带的改动返回 `safe:true` 和 token；存在覆盖风险时返回 `safe:false` 及
`allowedActions: ["commit","computer","cancel"]`，不签发强制切换 token。`POST /m/api/git/branch-switch`
必须提交预检返回的同一 `params`，只执行无 force 的安全切换；所有分支写操作均作为 B0 Git 操作任务返回
`202` accepted DTO。

#### Slice B3 远端同步

B3 的写请求必须携带 `X-DSH-Git-Contract: 2.x`（或等价的
`X-DSH-Git-Mobile-Contract`）版本声明；缺失或主版本不兼容返回
`409 client-incompatible`。所有执行端点只接受预检返回的规范 `params` 和短期
`preconditionToken`，不接受远端 URL、任意 refspec、OID 或命令选项。

- `GET /m/api/git/remotes?repositoryId=…` 返回已配置 remote、脱敏 URL、remote-tracking 分支和本地 upstream；远端凭据不进入 DTO、账本或错误。
- `POST /m/api/git/fetch/preflight` 请求 `{repositoryId,remote,branch}`，随后
  `POST /m/api/git/fetch` 执行只更新对应 `refs/remotes/<remote>/<branch>` 的 fetch。
- `POST /m/api/git/pull/preflight` 请求 `{repositoryId,remote?,branch?,localBranch?,strategy?}`，随后
  `POST /m/api/git/pull` 执行 fetch→固定 OID 的 merge/rebase 两阶段；默认策略为 merge。
- `POST /m/api/git/push/preflight` 请求 `{repositoryId,remote,branch,localBranch?,setUpstream?}`，随后
  `POST /m/api/git/push` 执行明确的 `refs/heads/<local>:refs/heads/<branch>` 普通 push；目标不存在时允许创建该单一目标 ref。
  force/force-with-lease 永不支持；只有远端确认成功后才写入 upstream 配置。
- `POST /m/api/git/sync/preflight` 与 `POST /m/api/git/sync` 执行非原子的
  fetch→pull→push；新建的远端目标会跳过没有目标可取的 fetch/integrate 阶段，直接以普通 push 创建单一目标 ref。
  操作查询中的 `stages[]` 保存每阶段状态、跳过原因、前后事实和副作用；任一阶段失败、冲突、取消或不确定都会停止后续阶段并保留部分成功结果。
- `POST /m/api/git/abort/preflight` 返回当前 merge/rebase 中间态的影响摘要；随后先经
  `POST /m/api/git/confirmations` 签发一次性挑战，再由 `POST /m/api/git/abort` 创建独立 abort 任务；签发记录可跨服务重启幂等复用，挑战消费和任务创建在同一持久化账本事务中完成。
  abort 不由普通 cancel 隐式执行。
- `POST /m/api/git/operations/:operationId/handoff` 的 `target` 为 `computer|model`，只记录冲突交接意图；移动端不自动 continue、commit 或 push。

所有 B3 执行端点返回 `202` accepted DTO。fetch/pull/push/sync/abort 使用不同协调域：
fetch/push 序列化 common domain，pull/sync/abort 同时序列化 common 与 worktree domain。
远端认证、网络、远端拒绝、非 fast-forward 分别映射为稳定错误；连接中断或结果无法
从读事实证明时进入 `unknown-result`，而不是自动重试。

### 6.16 GET /m/api/account-usage（用量与额度，v3.1.5；多账号账号投影为 issue #230）

服务端并发查询三个固定来源，凭据只在电脑端解析和使用；手机端只接收成功来源的脱敏投影。默认使用电脑进程内 60 秒快照；详情页顶部刷新使用 `?refresh=1` 绕过快照并发起一轮新的查询（2 秒内重复刷新受保护）。来源固定按 DeepSeek → Codex → OpenCode Go 排列，未配置/未登录来源不返回；**来源级**查询失败也不返回并计入 `failedCount`/`failures`。账号级失败（见下方 `accounts[]`）与来源级失败分层：账号级失败保留来源卡片、不隐藏来源、不计入 `failedCount`。

```json
{
  "ok": true,
  "fetchedAt": "2026-08-30T12:00:00.000Z",
  "availableCount": 3,
  "failedCount": 0,
  "sources": [
    { "id": "deepseek", "title": "DeepSeek", "kind": "balance",
      "amount": "12.50", "currency": "CNY", "available": true },
    { "id": "codex", "title": "Codex", "kind": "quota",
      "account": { "displayName": "Personal", "maskedEmail": "p***@example.com" },
      "windows": [
        { "window": "5h", "remainingPercent": 72, "resetAt": "2026-08-30T13:00:00.000Z" },
        { "window": "weekly", "remainingPercent": 64 }
      ],
      "credits": { "unlimited": false, "balance": "8.00" },
      "individualLimit": { "limit": "100", "used": "28", "remaining": "72", "remainingPercent": 72 }
    },
    { "id": "opencode-go", "title": "OpenCode Go", "kind": "quota",
      "accounts": [
        { "id": "acc-lab", "label": "personal-lab", "active": false, "available": true,
          "windows": [
            { "window": "5h", "remainingPercent": 38 },
            { "window": "weekly", "remainingPercent": 62 },
            { "window": "monthly", "remainingPercent": 88 }
          ] },
        { "id": "acc-work", "label": "work-main", "active": true, "available": true,
          "windows": [
            { "window": "5h", "remainingPercent": 91 },
            { "window": "weekly", "remainingPercent": 83 },
            { "window": "monthly", "remainingPercent": 76 }
          ] },
        { "id": "acc-archive", "label": "team-archive", "active": false, "disabled": true, "available": false },
        { "id": "acc-team", "label": "team-shared", "active": false, "available": false,
          "failure": "needs-relogin" }
      ],
      "windows": [
        { "window": "5h", "remainingPercent": 91 },
        { "window": "weekly", "remainingPercent": 83 },
        { "window": "monthly", "remainingPercent": 76 }
      ]
    }
  ]
}
```

- **多账号 `accounts[]`（issue #230，可选字段）**：DeepSeek 永不返回该字段；Codex / OpenCode Go 在具备多账号能力时返回。旧 App 忽略该字段，仍读取来源顶层字段（活动账号摘要，保持 v3.1.5 兼容）；新 App 仅在 `accounts.length > 1` 时显示账号选择器，单账号/无 `accounts[]`（旧插件）沿用现有 UI。账号项字段：
  - `id`：不透明稳定键、来源内唯一（Codex `accountKey`；OpenCode Go 设置的账号 `id`；OpenCode Go 合法历史 legacy 条目由 `apiKeyEnv` 派生稳定哈希 `legacy-<32hex>`）。OpenCode Go 普通 id 若含 ref、完整邮箱、token 或路径等敏感信息，服务端稳定不透明化为 `account-<32hex>`（保持投影唯一）；不得使用 token/凭据 ref 作为 id，也不返回 `apiKeyEnv` 原文。
  - `label`：非空脱敏显示名（Codex `displayName`；OpenCode Go `account.name`，空名或会泄露 ref 时回退 `Account N`）。显示名含完整邮箱时就地遮罩（先脱敏再截断）：本地部分保留前 2 字符 + `••`、域名保留，如 `ahu.marktrue@qq.com` → `ah••@qq.com`；本地部分仅 2/1 字符时只保留 1/0 字符，确保不出现完整本地部分；非邮箱名（如 `Opencode-HomePC`/`work-main`）保持原样，同前缀邮箱账号仍由唯一 `id` 区分。若 label 遮罩后仍含 ref、token 或路径等敏感内容，则用 `Account N` 序号兜底。
  - `maskedEmail`（可选，Codex）：脱敏邮箱；上游若意外给出完整邮箱，服务端兜底遮罩，响应绝不出现完整邮箱。
  - `active`：bool，每来源至多一个 `true`（Codex 取插件 `active`；OpenCode Go 按 0.7.3 `previewRefOf` 公式：`A=accounts`、`E=A.filter(x => x.enabled !== false)`、`r=apiKeyEnv || "OPENCODE_API_KEY"`、`a=A.find(x => x.apiKeyEnv === r) ?? A[0]`、`p=E.find(x => x.apiKeyEnv === a.apiKeyEnv) ?? E[0]`，仅 `p` 标 `active:true`；停用账号永不为 active，`E` 为空（全停用）时没有任何 active、不回退首项；活动判定不依赖额度成功与否）。
  - `available`：bool；成功账号为 `true`，可带与来源顶层同构的 `windows` / `credits?` / `individualLimit?`；失败/占位账号为 `false` 且不带配额字段。OpenCode Go **停用账号**固定为 `{id,label,active:false,disabled:true,available:false}`（不查询、无 `failure`/`windows`/`credits`/`individualLimit`）；启用账号省略 `disabled` 字段。
  - `failure`：稳定原因码（成功省略）：`unsupported-multi-account`（Codex 非活动账号占位）| `needs-relogin`（Codex 重新登录）| `missing-credential`（无可用凭据）| `timeout`（查询超时）| `provider-unavailable`（其它错误统一归入；不返回原始异常、HTTP 原文、路径或凭据）；停用账号不带 `failure`（由 `disabled` 表达，不伪造失败）。
  - 查看只读：服务端不调用 activate/写接口，不改变宿主活动账号；App 切换账号只改变卡片展示，不发起写请求、不持久化选择。
  - **停用账号（OpenCode Go，issue #235）**：配置了多账号（`accounts` 非空）时始终返回来源与按设置顺序排列的 `accounts[]`；仅 `enabled !== false` 的启用账号进入凭据解析/查询队列（停用账号不调 credentials、不 fetch、不占并发/预算/超时）；停用账号永远 `{id,label,active:false,disabled:true,available:false}`、无配额与 `failure` 字段；全停用时仍返回来源、全部条目停用、无 active、无顶层配额字段、不置 `source.available=false`、不回退旧单凭据链；账号级失败与停用均不计 `failedCount`、不触发 partial；App 所有徽标/触发区/语义/正文先判 `disabled`（显示「已停用 / Disabled」+ 固定中性说明，停用账号可选但非按钮禁用，无 active 时不生成点名只读提示）。
- **账号级失败隔离**：账号级失败（含活动账号失败但来源仍可枚举、其它账号占位、全部账号失败）不隐藏来源、不计入 `failedCount`、不触发 App 来源级 `partial` 横幅，来源顶层配额字段可省略（仅活动账号成功时填充）；`accounts[]` 全量列出。整个来源不可枚举/读取失败（如设置不可读、账号配置非法等非账号级异常）仍按来源级失败处理：计入 `failedCount`/`failures`、不返回 source、不缓存。旧插件无 `accounts[]` 或无 `captured.accounts()` 时沿用现有来源级语义，不虚构 `accounts`。
- Codex 通过 `dsh-codex-connect` 的 `OpenAICodexCredentialStore`、`openAICodexAuthStatus`、`captured.accounts()` 与 `readOpenAICodexRateLimits` 读取：适配层预留多账号列表，**仅活动账号有额度**；非活动账号返回 `available:false, failure:"unsupported-multi-account"`（可选中但 UI 显示中性解释），不调用 `activate`。若 Codex 配置启用代理，额度请求复用其 `OpenAICodexProxyManager`，代理不可用时不直连；不读取/复制 OAuth 文件，不返回 token。**宿主级代理配置错误**（读不到宿主设置 / 未提供代理管理器 / 已启用但未配置地址）保持来源级失败语义与原有具体 `failedReason` 文案（计入 `failedCount`、不缓存、不返回 source/accounts），不降级为账号级；额度请求期间的活动账号失败（reauth/超时/HTTP/网络）映射为账号级 `needs-relogin`/`timeout`/`provider-unavailable` 并保留来源。旧插件/无合法 `accountKey` 的 `accounts()` 走 legacy 分支时保留顶层 `account` 标签（`displayName`/脱敏 `maskedEmail`）；插件缺失/未登录/无账号/旧版无 `accounts()` 时保持原来源级语义。
- OpenCode Go 多账号对齐 dsh-opencode-go **0.7.3** 的 `accountsOf` / `previewRefOf` 契约（0.7.3 起不再合成 legacy 活跃账号、保留设置顺序、不移动；本机版本声明见下）：读取设置行 `opencode-go`（profile 插件条目 id / `dsh-opencode-go` 插件设置命名空间，宿主 `settings.describe()` 以其为 `ns`；该行不存在时兼容回退旧迁移 id `llm-opencode-go`，两行并存时以 `opencode-go` 为准且不合并；设置读取本身失败仍按来源级失败）的 `accounts: [{id,name,apiKeyEnv,plan...}]`：`accountsOf = accounts ?? []`，`accounts` 非空时保留设置顺序、不移动、不合成（恰好 20 项且顶层 ref 未命中仍合法）；宽容旧 `plan`/`participateInSubagentPool` 及其它无关旧字段（忽略不透传）；接受合法历史 `legacy:<自身ref>` 条目（仅该条目容许空 `name`，响应 `id` 沿用稳定哈希 `legacy-<32hex>`），普通/新账号不要求 legacy 前缀且非空 `name` 必填。严格拒绝仍保留并来源级失败（`provider-unavailable` 稳定文案，不查凭据/不 fetch、不泄露原文）：设置/元素非对象、`accounts` 非数组、>20、重复 id/ref、非法 `apiKeyEnv`/ref（沿用现有正则与保留名限制）、非法 id（空/空白/控制字符/>128）、`name` 非字符串/>80/空白（合法历史 legacy 除外）、`enabled` 存在但非 boolean、顶层 ref 非空非法。活动账号按 `previewRefOf`（见 `active` 字段）：命中非首项保持原顺序；`apiKeyEnv` 未命中回退 `accounts[0]`；命中的是停用账号时回退首个启用账号；`E` 为空无 active。每个启用账号按自身 `apiKeyEnv` 独立解析宿主机凭据（credentials service，环境变量兜底；未上手机），并发 ≤4 请求固定官方 `GET https://opencode.ai/zen/go/v1/usage`，单账号超时 15 秒、整体预算 60 秒（到预算未完成账号按账号级 `timeout` 收口）；缺凭据 → `missing-credential`、超时/预算到期 → `timeout`、其它失败 → `provider-unavailable`；`percent` 转为 `remainingPercent = 100 - percent`，`rate-limited` 保留并标 `limited: true`；绝不接受可配置 baseURL。顶层配额仅复制 active 账号成功结果的 `windows`（不合计）；active 失败/不存在/停用时省略。`accounts` 缺失/null/空数组或旧宿主才退化原单凭据路径：先尊重设置行 `apiKeyEnv`（省略默认 `OPENCODE_API_KEY`），再回退旧 `llm-pi-ai` `opencode-go.apiKeyEnv` / `llm-pi-ai/opencode-go` API-key record / `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY` 链，保持原有来源级失败语义。安全：普通 id/label 也不回显 ref、完整邮箱、token 或路径；危险 id 稳定不透明化为 `account-<32hex>`，危险 label 用 `Account N`；所有 ref（含未命中顶层）不外泄；保留 #234 邮箱脱敏（`ah••@qq.com`）。
- **超时预算与旧客户端兼容**：OpenCode Go 多账号查询单账号超时 15 秒、并发 ≤4、整体预算 60 秒（`OPENCODE_MULTI_ACCOUNT_BUDGET_MS`）；App `accountUsage` 默认客户端超时 90 秒（`Api.accountUsage`），大于服务端预算以避免客户端先超时。已知旧 App 降级形态：新后端在活动账号失败时仍保留 source 且 `failedCount=0`，但省略顶层配额字段；旧 App 忽略 `accounts[]` 会显示空配额卡片（无失败提示、不崩溃），账号级失败提示仅新 App 展示（不要求改旧 App）。`disabled`/`available:false` 对不认识该字段的旧版 App 可能显示为普通不可用账号；全停用时旧客户端同样显示空配额卡（不伪造 `failure`、不要求改旧 App）。实现以本机实际安装 `dsh-opencode-go 0.7.3`（多账号契约已对齐 0.7.3）、`dsh-codex-connect 0.2.0-alpha.21` 为准；能力按公开 API 是否存在探测，不依赖版本号硬编码。
- `failedCount` 只统计“已配置但本次查询失败”的**来源级**失败；未配置来源、账号级失败与停用账号不算失败。`failedCount > 0` 时 App 显示汇总提示，不显示失败来源细节。
- 查询快照在电脑进程内缓存 60 秒并共享并发请求；**缓存按本地账号选择 scope 失效（#113）**：每次请求读取本地账号摘要（Codex `accounts()` 的 accountKey/active/displayName/maskedEmail、OpenCode 设置/账号投影）并计算 SHA-256 指纹，不保存 OAuth 对象或密钥原文、不改变宿主活动账号；选择变化（切换/登出/账号启用停用/设置不可读）立即清空快照、2 秒强刷防连点与在途查询，旧代在途结果不回填新快照；Codex 账号读取异常/非数组时 scope 返回 null，OpenCode 设置不可读时进入错误态摘要，两者均使旧快照失效（fail-closed，不返回旧快照）。选择未变时手动 `refresh=1` 的连点在 2 秒内复用快照、超过 2 秒重新查询并**仅查询启用账号**（停用账号永不查询、不占凭据/预算）；**账号级失败/停用快照（`failedCount === 0`）仍缓存 60 秒**，来源级失败（`failedCount > 0`）不缓存并清掉旧快照；整份快照查询完成后原子替换。不写手机或电脑持久化文件。配额窗口不相加，有限 Credits 和个人消费上限分别展示。
- 安全：响应与日志不包含 token、密钥、凭据 ref、`apiKeyEnv` 原文、完整邮箱、原始异常/HTTP 原文或本机路径；普通 id/label 也不得回显 ref、完整邮箱、token 或路径（危险 id 稳定不透明化、危险 label 用 `Account N` 序号兜底）；账号标签使用插件/设置提供的安全投影。
- HTTP 错误只返回通用 `502 account-usage-failed`（单来源失败不会使整体请求失败）。

**桌面宠物面板消费语义（沿用 v3.1.5 的 ADR 0008）**：原生桌面宠物面板把本端点当作「展开时按需读取」的快照——每次展开面板最多触发一次查询（客户端 2 分钟节流，不并入面板打开期间的 5 秒轮询，也不做后台周期轮询）；成功快照在进程内保留，失败时沿用旧值并标注相对时间；投影不可用（旧插件 404 / 未配置 / 全部失败）时，面板整体降级为原有的单行 DeepSeek 余额。面板按「一个来源一行」渲染：金额来源保留文字（CNY 优先），配额来源只显示主 bucket 窗口的细条与颜色、不出百分比数字，每个进度条上方居中显示窗口短标签（5h / 每周 / 每月，与详情页窗口语义一致）；附加 bucket（服务端命名的 `名称 · 5h`）与账户身份不出现 overlay 面板，详情页仍是完整信息入口（`displayName`/`maskedEmail`、Credits、个人消费上限、重置时间）。

### 6.16.1 GET /m/api/context-stats（上下文统计，issue #158）

只读端点：把宿主 `sessionProjections` 的四个**语义不同**的投影薄透出给手机端（ADR 0038）。
插件只读投影并稳定字段形状，不自行把 breakdown 相加成占用、不返回 prompt/正文/工具定义。

**查询参数**：`sessionId`（必填；缺 → `400 bad-request`；不存在 → `404 session-not-found`）。

```json
{
  "ok": true,
  "sessionId": "…",
  "pressure": { "pressureTokens": 1000, "projectedTokens": 1200, "contextWindow": 8000, "percent": 15 },
  "breakdown": { "systemTokens": 400, "toolsTokens": 600, "messageTokens": 800, "estimated": true },
  "tokenUsage": { "uncachedInput": 100, "output": 50, "cacheRead": 300, "cacheWrite": 100, "cacheHitRate": 0.6 },
  "timing": { "turns": 2, "steps": 4, "llmMs": 1000, "toolMs": 500, "ttftMs": 400, "decodeMs": 2000, "avgTtftMs": 200, "tps": 50 },
  "sources": { "pressure": "provider", "breakdown": "heuristic", "tokenUsage": "provider", "timing": "session-stats" },
  "asOfSeq": 42
}
```

- `pressure`：`projectedTokens ?? pressureTokens` 为占用锚点；`percent` 仅在窗口与锚点都存在时计算，上限 100。`pressure`/`projected` 可能来自不同时刻，切换模型时短暂错配是已知边界。
- `breakdown`：三项是**相互独立的启发式估算**，不保证相加等于 `pressure`，不得归一化成占用；`estimated` 固定为 `true`。
- `tokenUsage`：本会话累计 provider 桶；`cacheHitRate = cacheRead / (uncachedInput + cacheRead + cacheWrite)`，分母为 0 时省略。
- `timing`：整份会话累计（不是每轮）；`avgTtftMs = ttftMs / ttftSteps`（仅 `ttftSteps > 0`），`tps = decodeTokens / (decodeMs / 1000)`（仅 `decodeMs > 0`）。
- 任一块的宿主投影缺失时**省略该块**（不返回 0 冒充）；四块都缺失时仅返回 `ok/sessionId`。
- 每块独立读取受控 wire view 并各自容错：某个 unit/viewSchema 抛错只省略该块，不得连坐其它块。
- `sources` 只列出实际返回的块。`asOfSeq` 仅在四块都读取成功且 cut 相同时返回；任一块失败或 cut 不一致时省略全局 `asOfSeq`，改用 `asOfSeqByBlock`（如 `{"pressure":5,"tokenUsage":7}`）如实标注，不伪造同一原子 cut。
- 旧宿主没有该端点（404）：App 回退现有 `/m/api/usage` + `contextWindow`，breakdown/timing 明确降级。

### 6.17 文件传输（v3.1.2，B站 csborbbnc 反馈）

**GET `/m/api/files?path=…&sessionId=…`** — 下载会话工作目录内的文件（GitLab #16）
- 新调用必须带 `sessionId`，`path` 是**该会话 cwd 内的相对路径**：服务端 `realpath` 会话 cwd 后做词法包含校验，再以 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 打开句柄、`fstat` 确认普通文件，并用 `/proc/self/fd/<fd>` 的真实路径复核仍在 cwd 内；绝对路径、`..`、symlink 逃逸、目录/设备/FIFO 一律拒绝。读取固定在该 fd 上，`statSync → createReadStream` 之间的换链无法逃出 cwd。
- **旧调用兼容**：不带 `sessionId` 时只接受**绝对路径**，且必须落在已注册工作区（`workspaceRegistry`）内；不再允许任意宿主路径。新客户端应带 `sessionId` 获得会话级收紧。
- DSH 0.4 的工作区 roots 经 #280 统一 helper 从 `environments.mainDirectory(defaultEnvironmentId)` 派生（旧宿主/旧 fixture 仍读 `path`）；空/异常路径不进入 roots，越界仍返回 `403 path-outside-workspace`。
- 稳定错误码：缺 `path`/NUL → `400 bad-request`；相对路径但无 `sessionId` → `400 session-required`；会话不存在 → `404 session-not-found`；会话无 cwd → `404 workspace-not-found`；绝对路径/`..`/编码绕过/symlink 逃逸/越界 → `403 path-outside-workspace`；目标不存在 → `404 file-not-found`；目录/设备/FIFO → `400 not-a-file`；无权限 → `403 file-forbidden`；无工作区可校验 → `403 workspace-not-authorized`。
- 平台范围：descriptor-relative 保护需 Linux procfs 与 `O_NOFOLLOW`；其它平台一律 `503 files-unavailable`（安全 fail-closed，不回退为路径读取，见 docs/04 §6）
- 流式下载（App 文件浏览「下载」）与预览使用同一 `sessionId` + cwd 相对路径入口；`Range`/`HEAD`/`ETag` 语义不变（GitLab #138）。
- 支持 `HEAD`、单区间 `Range`、`ETag`、`If-None-Match`；有效区间返回 `206 + Content-Range`，越界返回 `416`。续传携带 `Range: bytes=N-` 与此前保存的 `If-Range: <ETag>`；只有标记一致才返回区间，不一致、弱标记或日期标记均返回完整 `200`，客户端截断旧文件后从头写。
- App 侧断点保存在私有支持目录，按地址、API 路径与认证身份摘要隔离（不持久化口令）；恢复时核对 ETag、实际本地长度、完整区间和最终总长度，旧宿主缺标记时从头下载。暂停、断网、锁屏中断与进程退出后可从下载入口继续；保存到系统下载目录失败时保留已下载文件以便重试保存。恢复列表最多八项，七天后清理，可手动删除。
- Android 用户发起下载后启动专用 `dataSync` 前台服务（通知提供进度与暂停，完成、失败或暂停后退出）；服务不可用或通知关闭时明确退回前台下载。服务与宠物 / 提醒保活开关独立，不传递 URL、口令或远端路径。Android 15+ 累计后台时限由系统管理，`onTimeout` 立即停止服务并通知 Dart 暂停、保留私有断点，不通过重启服务绕过预算。

**能力位 `capabilities.files`（bootstrap 与 SSE hello 同形状）**：`{ "version": 1, "sessionRelative": true, "imagePreview": true, "checkoutRoots": 1 }`（`checkoutRoots` 仅 Linux/procfs 平台宣告，详见 §6.33）。新 App 看到 `sessionRelative=true` 才发送 `sessionId` + cwd 相对路径；旧插件缺该能力位时 App 回退旧的绝对路径契约，避免旧服务端把相对路径按宿主 cwd 解析导致 404/错文件。旧 App 忽略该字段，继续走兼容绝对路径通道。

> GitLab #233：旧 `/directories`（含 POST 建目录）、`/files`（含历史绝对路径与 #204 header 分支）、`/workspace-image`（含 consent）**不扩权、不接 `rootId`**：请求带 `rootId`（查询参数；POST 目录/consent 的 body 亦同）一律 `400 bad-request`。新 App 在能力位存在时只走 §6.33 的 `/api/session-*` 端点，绝不回落旧端点。

**POST `/m/api/files/upload`** — 上传文件到电脑（写会话工作目录）
```json
请求: { "sessionId": "…(可选)", "name": "README.md", "data": "<base64>" }
响应: { "ok": true, "path": "F:\\DSH-Outpost\\README.md", "bytes": 1234 }
```
- 目标目录：`sessionId` 对应 agent 的工作目录 → 缺省回退第一个注册工作区根（DSH 0.4 经 #280 helper 从 `environments.mainDirectory(defaultEnvironmentId)` 派生，旧宿主仍读 `path`）；无法确定 → `503 no-workspace`（无 session 时）或 `404 workspace-not-found`（指定会话时），不再静默写入其它 workspace
- 上传目标只允许落在 `sessionId` 对应 cwd（缺省回退首个注册工作区根）；文件名黑名单拒绝分隔符/NUL/`.`/`..`。当前上传路径仍按目标路径直接写入，**未**采用下载侧的 descriptor-relative 句柄保护（不在 #16 本次收口范围，后续另议）。
- `name` 不合法（含 `\ / : * ? " < > |`、`.`/`..`/超 255）→ `400 invalid-name`；同名已存在 → `409 file-exists`；body 上限 64MB → `413 payload-too-large`

### 6.18 GET /m/api/turn-outline（轮次大纲，轮次导航）

> 只读端点：把宿主 `turnOutline` 投影（电脑端刻度轨消费的同一份轮次摘要）**薄透出**为移动端契约。插件只做投影读取与形状稳定化，**不自己折叠会话日志**——轮次边界与预览文字只有宿主一个权威来源，避免桌面端与手机端在边界条件上出现两种答案。不改变会话内容/轮次边界，不写任何持久状态，不新增会话事件类型。

**查询参数**：`sessionId`（必填；缺 → `400 bad-request`）。

**响应 200（可用态）**

```json
{
  "ok": true,
  "sessionId": "session-abc",
  "state": "available",
  "asOfSeq": 12873,
  "turns": [
    { "turn": 1, "seq": 2048, "prompt": "帮我跑一下测试", "response": "测试结果……" },
    { "turn": 2, "seq": 5121, "prompt": "", "response": "纯命令轮的回复" }
  ],
  "truncated": false,
  "dropped": 0
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `state` | string | `available` / `empty` / `capability-missing` / `read-failed`（四态见下） |
| `asOfSeq` | number \| null | 该投影快照对应的 durable 事件序号；`null` 表示无法确定 |
| `turns` | array | 轮次摘要，按 `turn` 升序；元素字段见下 |
| `turns[].turn` | number | 轮次号（从 1 开始） |
| `turns[].seq` | number | 该轮起始事件（`turn/start`）的 durable 序号，作定位锚点 |
| `turns[].prompt` | string | 该轮提示词预览；可能为空（纯图片/纯命令轮） |
| `turns[].response` | string | 该轮回复摘要；可能为空（该轮尚无回复） |
| `truncated` | boolean | 是否因体积上限截断（仅 `available` 有意义） |
| `dropped` | number | 被截掉的轮次数；未截断为 `0` |

**四态必须显式区分，空数组不得表示「没有轮次」**（同一份投影在不同宿主/会话上的语义差别很大）：

| `state` | 含义 | 客户端（刻度轨）行为 |
|---|---|---|
| `available` | 能力可用且该会话有大纲 | 与「已加载轮次」取并集画完整刻度；未加载轮次可点击（先跨页加载再定位） |
| `empty` | 能力可用，但该会话暂无大纲（新会话/投影尚未生成） | 退回「只用已加载轮次」的降级行为，不打扰用户 |
| `capability-missing` | 宿主未注册 `turnOutline` 投影单元，或没有投影感知观察面（**全局能力缺失**） | 同 `empty`；**不得**按宿主版本号自行推断 |
| `read-failed` | 读取失败；带稳定 `code` 与 `degraded: true` | 退回降级行为，在刻度轨可见时说明一次原因 |

`read-failed` 的稳定 `code`：

| `code` | 场景 |
|---|---|
| `turn-outline-timeout` | 有界等待超时（默认 5000 ms，见下「有界与截断」；从请求到达起算、**包含排队时间**） |
| `turn-outline-busy` | 冷折叠执行槽队列已满（并发 1、队列上限 8），立刻明确降级而不是无限排队 |
| `turn-outline-unavailable` | 宿主观察面无法回放完整日志（seeded 前缀校验缺陷等已知兼容问题） |

读取失败响应形状（HTTP 仍为 200；这是**明确的降级结果**，不是错误）：

```json
{ "ok": true, "sessionId": "session-abc", "state": "read-failed", "code": "turn-outline-timeout", "degraded": true, "turns": [] }
```

> 旧宿主路径（无投影感知观察面）返回的 `capability-missing` 形状为 `{ "ok": true, "sessionId": …, "state": "capability-missing", "turns": [] }`，可能不含 `asOfSeq`/`truncated`/`dropped`；客户端应按 `state` 分支，不依赖字段恒在。

**HTTP 错误码**：

| HTTP | error 值 | 场景 |
|---|---|---|
| 400 | `bad-request` | 缺 `sessionId` |
| 401 | `auth-required` / `bad-token` | 未提供 / 口令错误（见 §1） |
| 403 | `host-not-allowed` | Host 不在白名单（见 docs/04） |
| 404 | `session-not-found` | 会话**明确不存在**（只有这一种情况才 404） |
| 405 | `method-not-allowed` | 非 GET（HEAD 与其它 GET 端点一致：路由放行、无响应体） |
| 500 | `session-corrupt` / `event-read-failed` | 会话数据损坏 / 其它读取异常；错误响应不泄露主机路径或原始异常。**明确的超时/繁忙/已知兼容降级不走 5xx**，而是上表的 200 + `read-failed` |

**有界与截断**：

- **有界等待**：配置项 `turnOutlineTimeoutMs`（schema 默认 **5000 ms**；冷折叠单会话最坏实测 1.8 s，约 3× 余量）。截止后立即向仍连接的客户端回 `read-failed`；底层未结束的观察**不强行打断**（同步折叠不可中断），继续占住执行槽直到结束，迟到的投影 lease 随即释放、**不会回写成功**。客户端断开同样取消请求且之后不再写响应。
- **冷折叠串行**：并发 1 + 队列上限 8（3 路并发实测 RSS 峰值 831 MB、耗时近似叠加，故不允许无界并发）；队列满立刻回 `turn-outline-busy`。
- **按体积截断**：下发上限 **256 KB**（实测最大 77 KB / 288 轮、p99 29.5 KB）。从**最新**往回保留、至少保留 1 轮；超出部分丢弃并显式标 `truncated: true` / `dropped: N`——绝不静默截断，也不回空数组（回空数组会被读成「没有轮次」）。
- 实现使用宿主的投影感知观察面 `sessionQuery.observeSession(sessionId, { projectionMode: "all", signal })`；读到即释放 lease（不泄漏 prepared 会话 pin）。

**客户端消费约定（App 刻度轨）**：合并「已加载轮次」与 `turns`——按轮次号升序取并集，两边都有时保留已加载锚点、预览以已加载为准（仅本地为空时用大纲补齐，保证同一轮加载前后文字不跳变）；未加载轮次以短淡刻度呈现，点击后按 **200 条/页**有界跨页加载直至覆盖该轮起始序号，再走既有的按序号跳转定位；`empty` / `capability-missing` 不提示用户，`read-failed` / `truncated` 在刻度轨可见时说明一次。

**能力位**：`GET /m/api/bootstrap` 与 SSE hello 的 `capabilities.turnOutline` 与本节同一判据（见 §3.1、§3.6）：宿主真的注册了投影单元且观察面可用才 `supported: true`，否则 `supported: false`。客户端必须先读能力位再决定是否渲染未加载刻度。

### 6.18 GET /m/api/diagnostics

返回当前插件的运行诊断：`plugin` 标识插件名与版本；`runtime` 描述插件进程、WebServer 监听地址、鉴权、LAN 桥及运行指标；`services` 列出探测到的宿主服务；`checks` 提供功能检查结果；`notes` 提供可读提示。

`checks.approvalMode` 表示问询/审批策略，`checks.remoteEvents` 表示 `$events` 双端通道是否就绪。旧宿主的 `apiProxy` / `respondBridge` / `frameBridge` 项仅在相应服务被探测到时出现。当前响应不包含宿主版本、`host.capabilities` 或统一受支持范围；不能根据插件版本推断宿主能力。

### 6.19 Git 只读浏览接口（contractVersion 1.1.0，issue #42）

> 本节是移动端 Git 只读浏览的**自包含**接口说明（此前的只读 Git 实现没有写入本文档）。全部端点只读、要求鉴权，并且只允许读取「当前会话 `cwd` 所属、且位于已注册 DSH 工作区内的 Git 仓库」。响应不包含 host 发现的仓库绝对路径、remote URL 或作者邮箱；错误只返回稳定 `error` 码，不回传 provider 细节。唯一例外：`/git/file-history` 的 `reason: "path-invalid"` 会原样回显**客户端自己提交的** `path`，供客户端回填/纠错（见 §6.19.8）。对外契约版本 `contractVersion` 自本次起为 **`1.1.0`**：只做加法扩展，旧 App 与外部旧 provider 都不破坏。

**公共参数**：`sessionId`（必填）；除 `/git/capabilities`、`/git/repository` 外，其余端点还需要 `GET /m/api/git/repository` 返回的 `repositoryId`，它与会话绑定，跨会话/跨仓库复用会得到 `403 repository-not-authorized`。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/m/api/git/capabilities` | Git 只读能力与契约版本 |
| GET | `/m/api/git/repository` | 当前会话 cwd 解析出的仓库标识 |
| GET | `/m/api/git/branches` | 本地/远程分支列表 |
| GET | `/m/api/git/tags` | 仓库 tag 列表（v3.3.1 #159） |
| GET | `/m/api/git/graph` | 1–32 tip 的提交拓扑（分页） |
| POST | `/m/api/git/graph` | 1–128 tip 的提交拓扑（JSON body，分页/续页） |
| GET | `/m/api/git/commit` | 提交详情 + 变更文件（分页） |
| GET | `/m/api/git/worktree` | 工作区快照（已暂存/未暂存/未跟踪） |
| GET | `/m/api/git/preview` | 单文件文本差异预览（有界） |
| GET | `/m/api/git/files` | HEAD 已跟踪文件列表（v1.1.0 新增） |
| GET | `/m/api/git/file-history` | 单文件提交历史（v1.1.0 新增） |

#### 6.19.1 GET /m/api/git/capabilities

```json
{
  "ok": true,
  "git": {
    "contractVersion": "1.1.0",
    "available": true,
    "reason": null,
    "readOnly": true,
    "provider": "bundled",
    "features": {
      "graphTips": { "max": 128, "getMax": 32 },
      "repository": true, "branches": true, "graph": true, "commit": true,
      "worktree": true, "preview": true, "refsDetail": true, "fileHistory": true
    }
  }
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `contractVersion` | string | 宿主 Git 契约版本；本次为 `1.1.0`（`1.0.0` 为旧版） |
| `available` / `reason` | bool / string\|null | 当前会话是否可用；`reason` 取值 `git-provider-unavailable` / `workspace-registry-unavailable` / `not-git-repository` / `repository-not-authorized` |
| `readOnly` | bool | 恒为 `true` |
| `provider` | string | `bundled`（包内只读实现）或 `external`（外部 provider） |
| `features` | object | 能力位；App 必须按位判断，不得按版本号推断 |

v1.1.0 新增两个**相互独立**的能力位：

- `refsDetail`：graph/commit 返回结构化 `refsDetail` / `tagsDetail`。宿主总是可以给出名称级结构（旧 provider 的原始 refs 字符串会被解析兜底），因此新宿主恒为 `true`。
- `fileHistory`：`/git/files` 与 `/git/file-history` 可用。**只看当前生效的 provider**：external provider 必须自己实现 `files()` / `fileHistory()`；bundled provider 还要求其 Git subprocess 与工作区注册表可用。外部 provider 缺少新方法时该位为 `false`，宿主**不会**用 bundled 数据补齐 external 的 graph/commit 视图（两个端点返回 `503 provider-incompatible`）。

#### 6.19.2 结构化引用：`refsDetail` / `tagsDetail`（graph 与 commit 共用）

graph 的每个提交与 commit 详情都**保留旧的** `refs: string[]`（deprecated，仍为原始 decoration 字符串），并**新增**以下两个数组：

```json
"refsDetail": [
  { "kind": "head", "name": "HEAD", "shortName": "HEAD", "oid": "<commit>", "current": true },
  { "kind": "localBranch", "name": "refs/heads/main", "shortName": "main", "oid": "<commit>", "current": true },
  { "kind": "remoteBranch", "name": "refs/remotes/origin/main", "shortName": "origin/main", "oid": "<commit>" }
],
"tagsDetail": [
  { "name": "refs/tags/nested", "shortName": "nested", "oid": "<commit>", "annotated": true, "hint": "nested-tag" },
  { "name": "refs/tags/nightly", "shortName": "nightly", "oid": "<commit>", "annotated": false },
  { "name": "refs/tags/v1.0.0", "shortName": "v1.0.0", "oid": "<commit>", "annotated": true,
    "tagger": "Alice", "date": 1700000000, "subject": "Release v1.0.0" }
]
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `refsDetail[].kind` | string | `head` / `localBranch` / `remoteBranch` / `other`（tag 不进 refsDetail） |
| `refsDetail[].name` / `shortName` | string | 完整 ref 名 / 规范化短名（去掉 `refs/heads/`、`refs/remotes/`；`HEAD` 保持 `HEAD`） |
| `refsDetail[].oid` | string | 该引用解析到的提交 OID（与所在提交一致） |
| `refsDetail[].current` | bool? | HEAD 与当前本地分支为 `true`；其余省略 |
| `tagsDetail[].name` / `shortName` | string | 完整 tag ref 名 / 短名 |
| `tagsDetail[].oid` | string | tag 解引用后指向的提交 OID（不是 tag 对象 OID） |
| `tagsDetail[].annotated` | bool | 是否为 annotated tag（旧 provider 兜底无法判断时为 `false`） |
| `tagsDetail[].tagger` / `date` / `subject` | string? / number? / string? | 仅 commit 详情的 annotated tag 提供；`date` 为 Unix 秒；`subject` 截断到 200 字 |
| `tagsDetail[].hint` | string? | 只有 commit 详情可能出现 `nested-tag`（tag→tag→commit；graph 行不返回 `hint`）；`non-commit-target` 只属于 provider 契约的 `refs()` 记录（见 §6.19.11），因为目标不是 commit 的 tag 不会出现在任何提交行上 |

约定：

- **顺序**：`refsDetail` 固定 HEAD → 本地分支 → 远程分支 → 其它；`tagsDetail` 按 tag 全名排序。按 `(kind, shortName)`（tag 为 `shortName`）去重。
- 排除 `refs/stash` 与 `refs/remotes/*/HEAD` 等符号引用。
- **graph 行只保证名称级信息**：`tagsDetail` 条目只含 `name` / `shortName` / `oid` / `annotated`；完整 tag 元数据只在 `commit` 详情返回。
- **目标不是 commit 的 tag 不会出现在 graph/commit 的 `tagsDetail`**：它们不指向任何提交行，无法挂在某个提交上；provider 契约仍通过 `refs()` 暴露这些 tag（`hint: "non-commit-target"`）。`nested-tag` 因为最终解引用到提交而出现在对应提交的 `tagsDetail`；graph 行按名称级规则省略该 `hint`。
- **失败降级**：annotated tag 元数据读不到时静默降级为「名字 + `annotated`」，不影响列表展示，不产生错误。

#### 6.19.2b GET /m/api/git/tags（只读 tag 列表，v3.3.1 issue #159）

- 仓库作用域：`sessionId` + `repositoryId`；调用 `provider.refs()` 一次读取，不执行 checkout/写操作。
- 响应：`{ok:true, repositoryId, tags:[{name,shortName,refOid,targetOid?,annotated,peeled,tagger?,date?,subject?,hint?}], truncated}`。
  - `targetOid` 为 peel 后的 commit OID；轻量 tag 的 `targetOid==refOid`；附注 tag `peeled=true`。
  - 目标不是 commit（blob/tree/不可 peel）→ `targetOid:null` + `hint:"non-commit-target"`，App 不提供定位。
  - 最多 5000 条，超出 `truncated:true`；按 `name` 升序。
- 旧宿主无 `refs`/`tags` 能力：`features.tags=false`，App 隐藏标签子 Tab；旧 App 忽略。
- 错误：未授权 403、非仓库 404、provider 不支持 503 `provider-incompatible`；不泄露主机绝对路径。
- 点击 tag 的图定位复用 `POST /git/graph all=true&focus=targetOid`；tag 不进入选择集。

#### 6.19.3 GET /m/api/git/repository、GET /m/api/git/branches

`repository` 响应：`{ ok, repositoryId, name, headOid?, currentBranch?, detached, empty }`。`headOid` 在空仓库省略；`currentBranch` 为 `refs/heads/*` 全名。

`branches` 响应：`{ ok, repositoryId, branches: [{ name, displayName, oid, kind, current, tracking, ahead, behind }] }`，`kind` 为 `local` / `remote`，`name` 为完整 ref 名。

#### 6.19.4 GET/POST /m/api/git/graph

| 参数 | 说明 |
|---|---|
| `tips` | GET：JSON 数组字符串 `1–32` 个；POST：body `tips` 数组 `1–128` 个。元素 `{"name":"refs/heads/main"\|"HEAD"\|"refs/remotes/origin/main","tipOid":"<可选>"}`，不重复 |
| `snapshotId` / `cursor` | 翻页时成对提交：首次请求省略，响应返回 `snapshotId` 与 `nextCursor` |
| `limit` | 每页条数，1–200，默认 100 |

POST 请求体：`{"sessionId","repositoryId","tips":[...],"limit"?,"snapshotId"?,"cursor"?}`；续页可省略 `tips`，`snapshotId/cursor` 与 GET 互通（传输方式不参与快照身份）。POST body ≤256 KiB、每个 `name` ≤1024 B，超限 `413 payload-too-large`。`HEAD /git/graph` 返回 200 无 body，不创建快照。

**all 模式（仅 POST）**：`{"sessionId","repositoryId","all":true,"focus"?:ref|oid,"limit":16,"snapshotId"?,"cursor"?}`。服务端解析 `refs/heads/* + refs/remotes/*`（排除 `/HEAD`）作为 tips；**tag 不作为 tip/分支线**，只作为分支历史内可达提交上的 label。固定每页 16 提交；`focus` 返回包含该提交的页并带 `focusOid/pageStart/prevCursor/nextCursor/hasNewer/hasOlder`，`prevCursor` 更新、`nextCursor` 更旧。all 快照绑定全部分支 refs 指纹；分支新增/移动/删除返回 `409 graph-stale`。保护超限返回 `400 graph-too-many-refs`、focus 非法/未找到返回 `400 graph-focus-invalid`/`409 graph-focus-not-found`，不静默截断。GET 不接受 `all=true`。

响应：`{ ok, repositoryId, snapshotId, tips, commits, nextCursor }`（all 模式另含 `all/pageSize/pageStart/focusOid/prevCursor/hasNewer/hasOlder`），`commits[]` 含 `oid` / `parents` / `author` / `timestamp` / `subject` / `refs` / `refsDetail` / `tagsDetail`。引用在翻页期间移动、tip 失效、快照过期或游标非法返回 `409 graph-stale`；非法 tip 返回 `409 graph-tip-invalid`；GET 超过 32 / POST 超过 128 返回 `400 graph-too-many-tips`（detail 声明对应上限）；服务端 25s deadline 返回 `504 graph-timeout`。

#### 6.19.5 GET /m/api/git/commit

| 参数 | 说明 |
|---|---|
| `oid` | 提交 OID（必填，40/64 位十六进制） |
| `filesCursor` / `filesLimit` | 变更文件翻页游标 / 每页条数（1–200，默认 100） |

响应：`{ ok, repositoryId, oid, parents, author, timestamp, message, refs, tags, refsDetail, tagsDetail, stats: { additions, deletions, files }, files: { items, total, nextCursor } }`。`files.items[]` 含 `path` / `oldPath?` / `status`（`added` / `modified` / `deleted` / `renamed` / `copied` / `type-changed`）/ `binary` / `additions` / `deletions`。`tagsDetail` 在此返回完整 annotated tag 元数据（见 §6.19.2）。

#### 6.19.6 GET /m/api/git/worktree、GET /m/api/git/preview

- `worktree`：`{ ok, repositoryId, snapshotId, staged, unstaged, untracked, truncated }`。三类条目含 `path` / `oldPath?` / `status` / `conflicted`；快照最多 2000 条，超出 `truncated: true`。
- `preview`：`kind=staged|unstaged|untracked` 需同时带 `worktree` 返回的 `snapshotId`；`kind=commit` 需带 `oid`。响应 `{ ok, repositoryId, kind, path, oldPath?, diff, truncated, binary, additions, deletions, notice? }`；单文件差异上限 512 KiB，二进制/符号链接/子模块/纯模式变化以 `notice` 说明。

#### 6.19.7 GET /m/api/git/files（v1.1.0 新增）

读取 **HEAD 已跟踪**文件（不是工作区目录列表，未跟踪文件不会出现）。

| 参数 | 说明 |
|---|---|
| `q` | 可选；大小写不敏感的路径子串过滤（服务端过滤） |
| `limit` | 1–200，默认 200 |

```json
{ "ok": true, "repositoryId": "repo_…", "files": ["README.md", "docs/guide.md"], "truncated": false }
```

- `files` 按路径升序；`truncated` 表示还有更多匹配文件未返回（`limit` 截断）。
- 空仓库返回 `{ files: [], truncated: false }`（HTTP 200）。
- **规模上限**：实现读取一次 `git ls-tree -r --name-only HEAD`，受宿主 subprocess stdout 上限 **8 MiB** 约束；仓库路径总表超过该上限时返回 `413 git-output-too-large`（fail-closed，不返回可能错位/截断的半份列表）。`q` 过滤在宿主拿到完整路径表之后执行，不能降低该上限。

#### 6.19.8 GET /m/api/git/file-history（v1.1.0 新增）

单文件提交历史（仅当前 HEAD 可达范围；不做 `--follow` 重命名跟随）。

| 参数 | 说明 |
|---|---|
| `path` | 必填；仓库相对路径或工作区绝对路径（宿主归一化，见下） |
| `cursor` | 可选；不透明分页游标（绑定会话/仓库/路径，过期或非法返回 `400 invalid-history-cursor`） |
| `limit` | 1–100，默认 20 |

```json
{
  "ok": true,
  "repositoryId": "repo_…",
  "path": "docs/guide.md",
  "entries": [
    { "oid": "…", "shortOid": "…", "author": "Alice", "timestamp": 1700000000, "subject": "update guide", "status": "M" }
  ],
  "nextCursor": "…",
  "truncated": false
}
```

- `entries` 按提交从新到旧；`status` 是该提交对 `path` 的变更类型（Git 单字母）。本机 bundled provider 使用 `git log --name-status -M`（**不带 `--follow`**）：重命名在旧路径记录为 `D`、在新路径记录为 `A`，因此 bundled 实际只会产生 `A` / `M` / `D`（以及类型变化的 `T`），不会产生 `R` / `C`；`R` / `C` 只在外部 provider 主动上报时出现。App 按单字母徽标渲染，不得假设 `R` 必然出现。
- 空/异常结果**恒为 HTTP 200**，用 `reason` 表达（不让客户端猜 404）：

| `reason` | 场景 |
|---|---|
| `not-tracked` | HEAD 中不存在该路径（未跟踪/从未提交） |
| `no-history` | 仓库尚无提交（空仓库） |
| `path-invalid` | 越界（`..`、仓库外绝对路径、无法映射的 Windows 绝对路径）或无法归一化的路径 |

- **路径归一化由宿主负责**：接受工作区绝对路径或仓库相对路径，归一化到仓库根内；越界/仓库外返回 `path-invalid`。目录路径（含仓库根、`.`）返回 `400 path-invalid`；只接受文件路径。Windows 客户端可能提交 8.3 短别名，宿主会把最近的存在父目录规范化到长名、保留文件名，同一仓库的两种写法视为同一路径。
- `reason: "path-invalid"` 的 200 响应中，`path` 为客户端提交的原值（便于回填/纠错）；这是客户端输入的回显，不是宿主发现的新路径信息。
- **有界**：单次最多扫描 5000 条提交或 20 秒软超时；达到上限时返回已取部分并 `truncated: true`（客户端可提示「仅显示最近 N 条提交」）。
- 缺失 `path` → `400 bad-request`。

#### 6.19.12 GET/HEAD /m/api/workspace-image

只读返回当前会话工作区内的图片字节，供 App 渲染 Markdown 本地图片。**不是任意文件读取接口。**

| 参数 | 说明 |
|---|---|
| `sessionId` | 必填；会话 cwd 必须位于已登记工作区内（工作区 roots 在 DSH 0.4 经 #280 helper 派生，旧宿主仍读 `path`） |
| `path` | 必填；会话 cwd 内的工作区路径（词法前缀 + realpath containment） |

- 仅接受普通图片文件（png/jpeg/gif/webp；扩展名与 magic 必须一致）；目录/FIFO/device/空文件拒绝；**末级符号链接拒绝**。
- 安全读取（句柄绑定，绝不按路径重读）：
  - **Linux**：`open(O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` → `fstat` → `/proc/self/fd/<fd>` 实际路径 containment（cwd + 登记工作区）→ 有界 `readSync` → `close`；无 `O_NOFOLLOW` / 无 procfs 返回 `501 image-verification-unavailable`。
  - **Windows（#278 C）**：经可选依赖 `koffi` 调用 `CreateFileW`（仅本地盘绝对路径，`FILE_FLAG_OPEN_REPARSE_POINT`；拒绝 UNC、设备名、ADS/流、尾点/尾空格、`\\?\`/`\\.\` 别名与保留设备名）→ `GetFileType` 必须为磁盘 → `GetFileInformationByHandle` 属性 `0x410` 拒绝 → `GetFinalPathNameByHandleW` 校验规范路径（去 `\\?\`，拒 UNC/额外冒号/空/超界）→ 同一句柄 `ReadFile`；失败路径必须 `CloseHandle`。
  - **macOS（#278 C）**：`O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 打开 → `fcntl(F_GETPATH)` 取实际路径（严格 UTF-8 解码）；缺 `O_NOFOLLOW`、`fcntl` 失败、空路径或非法 UTF-8 均 fail-closed。
  - **缺失/失败**：缺 `koffi`、平台不支持、原生加载/路径查询失败 → `501 image-verification-unavailable`，**绝不回退为按路径 `stat/readFile` 读取**。
- 上限：8 MiB / 8192px 单边 / 40 MP；超限 `413 image-too-large`；类型不符/无法解析尺寸 `415 unsupported-image-type`；越界/工作区未授权 `403 path-outside-workspace`；不存在 `404 image-not-found`；错误不泄露主机路径。
- 响应：`200` 图片字节 + `content-type` + 强 ETag；`HEAD` 同 headers 无 body；`If-None-Match` 命中 `304`；`cache-control: private, max-age=86400`；`x-content-type-options: nosniff`。POST/其它方法 `405`。
- App：只对工作区本地路径调用此端点；`http(s)` 图片本轮不自动加载（显示 alt/占位），避免第三方请求；本地图片失败显示 alt + 可读原因。
- App 文件预览 Markdown 本地图片（GitLab #276 A）：`session_files_screen` 与 `turn_file_preview_screen` 的 Markdown 文本预览透传 `imageLoader`/`imageUserAction`（`git_file_viewer` → `renderMarkdownBlocks`）；相对图片按文档目录解析，legacy 走本端点并复用 #98 consent 交互（**首次 `consent-required` 自动弹窗**；取消/失效后不自动重弹，用户点「授权读取」/`imageUserAction` 才重新触发）；`session_files_screen` 的关联检出根预览走 §6.33 的 `/session-image`（`rootId` + 根内归一化相对路径，不接受 consent）；`turn_file_preview_screen` 无根坐标，轮末坐标模式按脱敏 `display` 走 legacy（非 cwd 内 basename 限制见 docs/09），`absolutePath` 模式无 session/root 坐标不加载本地图片。客户端图片引用**仅解码一次**并拒绝绝对路径/盘符/冒号/NUL/`?`/`#`/scheme/解码后前导分隔符；内部 `%2F`/`%5C` 解码一次为普通相对路径分隔符（不二次解码，不构成绝对路径）；根模式归一化并拒绝跳出根，legacy 允许前导 `..` 交宿主 consent。`session_files_screen` 以预览 generation/当前预览坐标作为每次图片请求的守卫：关闭/切换/预览不可用即递增 generation 并清空图片缓存，迟到的授权弹窗/响应失效；helper 随页面存活以保留本页会话内已获授权，页面销毁时 dispose（`turn_file_preview_screen` 随页面 dispose）。每次请求捕获当前 `connectionEpoch`，旧代在途响应失效，换连接后新请求/新预览可加载；客户端二次校验 8 MiB 上限。A 切片本身不新增/修改图片端点；C（#278）仅给 legacy `/workspace-image`（含 consent）增加 Windows/macOS 原生句柄校验并把 consent 收敛到同一 verifier，`/session-image` 与 `/session-files` 契约及平台门禁不变（仍仅 Linux）。不迁移上游内联图片文件浏览/PDF。
- `POST /m/api/workspace-image/consent`：`{sessionId, path, scope:"once"|"session-directory"}`。末级 symlink 仍先以 `lstat` 预检返回 `415 unsupported-image-symlink`（安全边界由句柄校验承担）；随后经与 GET 相同的 verifier 以 `consent:{scope:"once", realPath}` 打开并校验实际路径、读取字节，不再按路径 `stat/readFileSync` 重开。授权记录只写 `verified.actualPath`；`session-directory` 拒绝跨平台根（`dirname(realDir) === realDir`）、home 根与登记工作区根（`403 consent-root-not-allowed`）；根外/类型/大小/像素限制与 GET 一致。
- GitLab #233：这仍是**旧协议**端点（`path` 相对会话 cwd，需 cwd 位于已登记工作区）。关联检出根内图片改走 `GET/HEAD /m/api/session-image`（§6.33，`sessionId + rootId + 根相对路径`，不接受 `consentId`）；带 `rootId` 的本端点直接 `400 bad-request`。

#### 6.19.9 Git 只读端点错误码

| HTTP | error 值 | 场景 |
|---|---|---|
| 400 | `bad-request` | 缺 `sessionId` / `repositoryId` / `path`，`tips` 不是 JSON |
| 400 | `invalid-oid` / `invalid-files-cursor` / `invalid-history-cursor` | 非法 OID / 文件分页游标 / 历史分页游标 |
| 400 | `path-invalid` | `/git/file-history` 传入目录路径 |
| 400 | `preview-invalid` | 预览参数非法 |
| 400 | `graph-tip-invalid` / `graph-too-many-tips` / `graph-too-many-refs` / `graph-focus-invalid` | 非法 tip / 超选择集上限 / all refs 超保护 / all focus 非法 |
| 401 | `auth-required` / `bad-token` | 未鉴权（同 §1） |
| 403 | `repository-not-authorized` / `workspace-not-allowed` / `path-outside-workspace` | 会话/仓库不匹配、路径不在工作区、图片实际 fd 越界 |
| 404 | `session-not-found` / `not-git-repository` / `preview-file-not-found` / `image-not-found` | 会话不存在 / cwd 不是仓库 / 提交中无该文件 / 图片不存在或非普通文件 |
| 409 | `graph-stale` / `graph-tip-invalid` / `graph-focus-not-found` | 快照/tip 已变化 / all focus 扫描未命中 |
| 413 | `git-output-too-large` / `payload-too-large` / `image-too-large` | Git 输出/请求体超限；图片超 8 MiB/8192px/40MP |
| 415 | `unsupported-image-type` | 图片扩展名/magic 不符或尺寸不可解析 |
| 501 | `image-verification-unavailable` | 平台或原生绑定无法提供句柄级安全校验（Windows/macOS 缺 `koffi`、Linux 无 `O_NOFOLLOW`/无 procfs 等），fail-closed 不回退路径读取 |
| 504 | `graph-timeout` | graph 25s deadline（任意阶段） |
| 431 | —（HTTP） | GET URL 过长；新 App 在能力允许时自动改 POST 重试一次 |
| 503 | `git-provider-unavailable` / `provider-incompatible` | provider 不可用 / 旧 provider 不支持所需方法 |

#### 6.19.10 兼容与降级

- 契约只做加法：旧 App 忽略新字段即可；旧宿主（无 `refsDetail` / `fileHistory` 能力位）由 App 走字符串解析兜底（`HEAD ->`、`refs/heads/`、`refs/remotes/`、`tag: refs/tags/`）。
- 外部 provider 兼容 `1.0.0`：缺 `refs()` 时宿主用原始 refs 字符串合成名称级 `refsDetail` / `tagsDetail`（`annotated` 按 `false`）；`/git/files`、`/git/file-history` 只在**当前生效的** provider 实现新方法时生效（bundled provider 还要求 subprocess 可用），否则能力位 `fileHistory=false` 且两个端点 `503 provider-incompatible`，**不会**用 bundled 数据补齐 external provider 的视图。
- **成本说明**：graph/commit 读取会额外执行一次 refs 查询（bundled provider 为一次 `for-each-ref`，成本与引用数线性相关；graph 分页每页一次），用于 annotated 元数据与 tag 排序；旧 provider 无 `refs()` 时退回解析 `%D` decoration 字符串。
- `contractVersion` 只随破坏性变更提升主/次版本；`1.x` 内的加法不要求客户端按版本号分支。

#### 6.19.11 外部 provider 契约 v1.1.0（可选加法）

宿主通过内核服务 `gitReadProvider` 读取仓库事实；provider 满足 1.0.0 基础方法即可继续被使用，1.1.0 方法全部**可选**。宿主按**当前生效 provider 的方法存在性**决定能力位，不做跨 provider 混用。

基础契约（`contractVersion` 为 `1.0.0` 或 `1.1.0`）：`capabilities()`、`repositoryRoot(cwd)`、`repositoryInfo(root)`、`branches(root)`、`resolveTip(root, ref)`、`graph(root, { refs, offset, limit })`、`commit(root, oid)`。

1.1.0 可选方法（缺失时宿主按能力位降级）：

| 方法 | 签名 | 返回 | 说明 |
|---|---|---|---|
| `refs` | `refs(root)` | `RefRecord[]` | 全量 ref 记录（见下）。缺失时宿主从 graph/commit 的 `refs` decoration 字符串兜底（annotated 未知，按 `false`） |
| `files` | `files(root, { q, limit })` | `{ files: string[], truncated: boolean }` | HEAD 已跟踪路径；已按 `q`（大小写不敏感子串）过滤并按路径排序；最多 `limit` 条，`truncated` 表示还有更多匹配 |
| `fileHistory` | `fileHistory(root, path, { maxCommits, timeoutMs })` | `{ entries: HistoryEntry[], truncated: boolean, reason?: string }` | `path` 为仓库相对 POSIX 路径；`entries` 从新到旧；`maxCommits` 默认 5000；`timeoutMs` 为软超时（默认 20000ms），超时返回已取部分且 `truncated: true`；`reason` 仅允许 `not-tracked` / `no-history` / `path-invalid` |

`RefRecord`（`refs()` 元素）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | `HEAD` / `refs/heads/*` / `refs/remotes/*` / `refs/tags/*` |
| `shortName` | string | 规范化短名（不带 `refs/heads/`、`refs/remotes/`、`refs/tags/`） |
| `kind` | string | `head` / `localBranch` / `remoteBranch` / `tag` |
| `oid` | string | 引用直接指向的对象 OID；annotated tag 为 tag 对象 OID |
| `commitOid` | string \| null | 解引用后提交 OID；轻量 tag 等于 `oid`；目标不是 commit 时为 `null` |
| `current` | bool | 是否 HEAD / 当前分支 |
| `annotated` | bool | tag 是否为 annotated（非 tag 恒 `false`） |
| `tagger` / `date` / `subject` | string? / number? / string? | annotated tag 元数据；`date` 为 Unix 秒；`tagger` 只含姓名（不得含邮箱）；`subject` 原样（宿主按需截断 200 字） |
| `hint` | string? | `nested-tag`（tag→tag→commit）或 `non-commit-target`（最终目标不是 commit） |

`HistoryEntry`（`fileHistory()` 元素）：`{ oid, shortOid, author, timestamp, subject, status }`；`status` 为 Git 单字母（`A`/`M`/`D`/`R`/`C`/`T`，实际出现哪些由 provider 决定）；`author` 只含姓名；`timestamp` 为 Unix 秒。provider 只返回有界结果，不应抛出宿主未知的错误码（未知错误会被映射为 `git-provider-unavailable`）。

约束：provider 不得返回主机绝对路径、remote URL 或邮箱；路径事实必须限定在 `repositoryRoot` 授权仓库内。

### 6.20 轮次页脚能力位与信号（v3.3，issue #52/#53）

手机端要呈现「轮次过程折叠 + 轮末产出物」，需要的信号与能力都按增量字段下发；旧 App 忽略未知字段，旧插件不提供能力位时新 App 静默降级。

**能力位**（`GET /m/api/bootstrap` 与 SSE `hello` 同判据、同形状）：

```json
"capabilities": {
  "turnTail": { "version": 1, "presented": true, "changed": true, "changesDiff": true }
}
```

- `presented`：事件摘要会下发 `deliverables/presented` 的文件声明（见下）。
- `changed`：`/m/api/changes/summary` 可用；宿主**真的注册了** `workspaceChanges` 服务时才是 `true`，不按宿主版本推断（ADR 0017）。
- `changesDiff`：`/m/api/changes/diff` 可用。
- 三者缺省（旧插件）时 App 不渲染对应卡片，也不显示展示模式设置。

**事件摘要增量 `time`**：所有时间线事件摘要新增顶层 `time`（Unix 毫秒，取自 SessionEvent.time），供轮次/过程组计算用时。旧插件不下发时 App 不显示任何耗时，**不得**用本地接收时间推算。

**交付文件声明**（`deliverables/presented` 摘要 data）：

```json
{ "turn": 12, "callId": "call_abc", "files": [ { "name": "报告.pdf", "display": "~/Documents/报告.pdf", "description": "最终交付" } ] }
```

- 只下发文件名、显示名与说明；**不下发主机绝对路径**。预览坐标 = 该事件 `seq` + `files` 下标。
- 同轮多次 `present` 时由 App 按路径去重，说明取该轮最后一次声明（与桌面一致）。

**`GET /m/api/history` 响应增量 `turnTails`**：

```json
"turnTails": { "12": { "changes": true, "presented": true } }
```

- key 为轮次号的字符串形式；只包含有产出物的轮次；服务端单次遍历已加载事件得出（不额外调用宿主服务）。
- 实时侧：`turn/end` 摘要 data 增量 `tail`，形状相同。App 据此决定是否渲染卡片位置与是否按需拉摘要。

**兼容**：新插件 + 旧 App —— 旧 App 忽略上述字段；`workspace/changes` 事件不再进入移动时间线（见 6.21），旧 App 也不会再渲染裸类型名空卡。旧插件 + 新 App —— 无 `turnTail` 能力位，两卡与展示模式设置不显示；新 App 同时把裸 `workspace/changes` 归入调试可见。

### 6.21 GET /m/api/changes/summary（本轮改动文件摘要，issue #53）

**查询参数**：`sessionId`（必填）、`turn`（必填，非负整数）。

**响应**：

```json
{
  "ok": true,
  "state": "available",
  "turn": 12,
  "files": [
    { "seq": 843, "index": 0, "id": "a1b2c3d4e5f60718", "display": "src/a.ts", "name": "a.ts",
      "added": 12, "deleted": 3, "binary": false, "oversized": false }
  ],
  "total": 5,
  "added": 42,
  "deleted": 7,
  "truncated": false
}
```

- `state` 三态：`available`（宿主仍有该轮摘要）、`absent`（该轮没有改动记录）、`unavailable`（宿主没有 `workspaceChanges` 服务、会话休眠、宿主重启后摘要丢失或读取超时）。后两者 `files` 为空，App 不渲染改动卡、不占位。
- `files[].seq` 是该轮最新 `workspace/changes` 事件的持久序号（供预览与 diff 坐标）；`index` 是该文件在宿主摘要中的下标。
- `files[].display` 由插件按记录路径 + 会话 cwd **重新派生**（工作目录内相对路径、家目录为 `~/…`，其余仅 basename），不透传宿主 display，因此响应**不包含可拼接的绝对路径**（issue #60 R05）。
- `files[].id`：记录路径归一化（相对路径按 cwd 展开、realpath 别名解析）后的 SHA-256 前 16 位，只用于同一逻辑文件在 presented/changed 之间去重与行内链接；不可逆、不携带路径（issue #60 R08/F2）。旧插件无该字段时 App 按坐标保守处理。
- `truncated`：受宿主 `maxFiles`（默认 500）与移动端上限（200）截断时为 `true`，`total` 仍是全量计数。
- 稳定错误：`400 bad-request`（缺参/非法 turn）、`503 sessions-unavailable`。服务不可用**不**返回 5xx，按 `state: "unavailable"` 返回，便于 App 统一降级。

### 6.22 GET /m/api/changes/diff（本轮单文件对比，issue #53）

**查询参数**：`sessionId`、`turn`、`index`（均必填，非负整数）。

**响应（文本）**：

```json
{
  "ok": true,
  "state": "available",
  "diff": {
    "kind": "text",
    "display": "src/a.ts",
    "before": true,
    "after": true,
    "coarse": false,
    "diff": "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,4 @@\n ...",
    "truncated": false
  }
}
```

- 宿主返回 `{ kind, display, before, after, hunks, coarse }`；插件把 hunks 渲染成统一 diff 文本（`---`/`+++`/`@@`），供 App 复用 `GitFileViewer` 差异模式，并限制文本体积（512 KiB，超出 `truncated: true`）。
- `kind` 为 `binary` / `oversized` 时只带 `display` 与原因式 `kind`，App 显示不可比对提示。
- `coarse: true` 表示宿主逐行对比超时后退化为整文件替换。
- `display` 与统一 diff 的 `---/+++` 标头同样由插件按记录 path + 会话 cwd 重新派生；`binary`/`oversized` 分支也只返回安全 display，不直通宿主 display（issue #60 R05）。
- 稳定错误：`400 bad-request`、`404 diff-not-found`（摘要已失效或下标不存在）、`503 changes-unavailable`。

### 6.23 GET /m/api/turn-file（按轮末记录坐标读取文件，issue #53）

**查询参数**：`sessionId`、`kind`（`presented` | `changed`）、`seq`（记录事件序号）、`index`（文件下标，均必填）。

- `kind=presented`：`seq` 为 `deliverables/presented` 事件序号；`index` 为该事件 `files` 下标。
- `kind=changed`：`seq` 为 `workspace/changes` 事件序号；`index` 为摘要 `files` 下标。

**响应**：文件字节流；头部与 `/m/api/files` 一致（`content-type`、`content-length`、`content-disposition`、`etag`、`last-modified`、`accept-ranges`、`connection: close`，支持 `Range`/`HEAD`，见 §6.17）。

**与 `/m/api/files` 的边界**：本端点**不接受客户端指定路径**，路径由服务端从会话记录解析；只允许该记录内的文件（GitLab #16 的收紧方向）。读取失败不泄露主机路径。

- 稳定错误：`400 bad-request`、`404 record-not-found`（事件不存在/不属于该会话/下标越界）、`404 file-not-found`（记录内的文件已被删除）、`503 changes-unavailable`（改动摘要已失效）。
- **App PDF 页面预览（GitLab #277 B，Android-only，不新增/修改本端点）**：轮末坐标 PDF（≤8 MiB）在 App 取前缀（`previewMediaLimit + 1`）后经 `dsh/files` 的 `pdfPage` 交给 Android 隔离进程 `PdfPageService`（manifest `exported=false`、`isolatedProcess=true`、`process=":pdf"`）内 `PdfRenderer` 渲染单页 PNG（长边 1600）；输入/输出各经打开即 unlink 的匿名 fd 传递，不传路径、不把 PDF 交给主进程解析；输入 1..8 MiB、输出 1..12 MiB、原生绑定/渲染 12s 超时与 Dart 15s 超时；失败/超时/通道异常/输出畸形回退文件信息卡（含下载）。`absolutePath` 无 session/root 坐标与 `session_files_screen` 文件浏览中的 PDF 不加载页面（保持信息卡+下载）；不迁移上游 `previewMedia` 内联图片；无新 host API/权限/依赖。

### 6.24 工具卡结构化投影（v3.3–v3.4，issue #54 / #66 / #67 / #68，M3 Batch 1–2）

手机端工具卡从「通用卡」升级为「按工具类型专用卡」。服务端只做**结构化投影**，不改变工具执行语义；所有字段只增不改，旧 App 忽略。

**能力位**（`GET /m/api/bootstrap` 与 SSE `hello` 同判据、同形状）：

```json
"capabilities": {
  "toolCards": {
    "version": 1,
    "tools": ["bash","pwsh","read","write","edit","grep","glob","web_fetch","web_search","read_image","todo_write","ask_user_question","skill"],
    "ptc": { "version": 1 }
  }
}
```

- `tools` 是本插件**实际能投影**的工具名集合；App 逐工具决定是否使用专用卡，不在集合内一律回退通用卡。
- `ptc`（v3.4，issue #68）：PTC 子调用树能力位；App 仅在 `ptc.version >= 1` 时把 `tool/ptc-dispatch*` 的结构化 data 合入根工具卡（见 §6.24.1）。
- 旧插件不下发该字段 → 新 App 全部通用卡（不按版本号推断，ADR 0017）；新插件多出的 `ptc` 键被旧 App 忽略。

**`tool/call` 摘要增量 `summary`**（从原始 `arguments` 解析，先解析后 clamp；非法 JSON/未知工具 fail-open）：

| 字段 | 类型 | 适用 | 说明 |
|---|---|---|---|
| `kind` | string | 全部 | `command` / `file` / `search` / `web` / `image` |
| `tool` | string | 全部 | 工具名 |
| `command` | string | bash/pwsh | 单行化命令，≤200 字 |
| `workdir` | string? | bash/pwsh | 显示用目录（`mobileDisplayPath`），非绝对路径 |
| `background` | bool? | bash/pwsh | 后台调用标志 |
| `description` | string? | bash/pwsh | 工具自带的说明，≤120 字 |
| `filePath` | string | read/write/edit/read_image | 显示用路径，**绝不下发可拼接绝对路径** |
| `relative` | string? | read/write/edit/read_image | 仅当目标完整验证通过时下发：会话 cwd 相对、POSIX `/`、无前导 `/`/盘符/`.`/`..`/空段、≤300 字且**绝不截断**；与 `previewable` 严格同现（issue #67） |
| `previewable` | bool? | read/write/edit/read_image | 唯一值 `true`（与 `relative` 同现，**不发 `false`**）；缺省 = 不可预览（fail-closed，issue #67） |
| `offset` / `limit` | number? | read | 行范围（正整数，可缺省） |
| `sizeKb` | number? | write/edit | `ceil(UTF-16 长度/1024)`，与桌面 `NKB` 同口径 |
| `added` / `deleted` | number? | write/edit | 折叠行行数统计；write 为新增行数，edit 为**行数近似**（见口径） |
| `diff` | string? | write/edit | 统一 diff 文本，仅 ≤8 KiB 时下发 |
| `diffTruncated` | bool? | write/edit | diff 超过上限而为缺省时为 `true`（不截半段） |
| `pattern` | string | grep/glob | 搜索模式，≤200 字 |
| `path` | string? | grep/glob | 搜索路径显示名 |
| `include` | string? | grep | include 过滤 |
| `url` | string? | web_fetch | 目标 URL |
| `query` | string? | web_search | 首个查询词 |

**`tool/result` 摘要增量 `summary`**（从未 clamp 的原始结果文本/宿主 meta 解析，解析不到缺省）：

| 字段 | 类型 | 适用 | 说明 |
|---|---|---|---|
| `exitCode` | number? | bash/pwsh | 从结果文本 `[exit code: N]` 标记解析 |
| `signal` | string? | bash/pwsh | 从 `[killed by signal: X]` 解析 |
| `stopped` | string? | bash/pwsh | 从 `[stopped: …]` 解析；App 显示「已停止」胶囊 |
| `resultCount` | number? | grep/glob | 匹配总数：优先宿主 `meta.total`（meta 本身不透传），缺失时按稳定文本句式解析 |

**显式口径**：

1. `summary.stopped` 为契约外新增的**可选**字段（需求只要求解析 `[stopped: …]`），保留并作为「已停止」语义。
2. write 的 `diff` 为「全新增」统一 diff；edit 的 `added`/`deleted` 是 **old/new 行数近似**，不承诺与宿主精确行级统计一致。
3. `resultCount` 的文本兜底是启发式（如 glob 在结果上限内按非空行计数）；无 meta 且无工具名时保守缺省，不猜。
4. 全部字段 fail-open：字段异常/超长/非法 JSON 一律忽略并回退通用卡，不得让摘要、历史或 SSE 出错。
5. 路径安全：`filePath`/`workdir`/`path` 只下发 `mobileDisplayPath` 派生结果，不提供可直接读取的主机路径。

**路径可预览口径（issue #67，M3 Batch 2-B）**：

折叠行路径可点进「会话文件预览」的安全契约。服务端只做**判定与相对化**，不新增任何读取端点。

1. **计算顺序即安全边界**：原始 `args.file_path`/`args.filePath` 词法校验（零 fs 调用：非空 String、无 NUL、无首尾空白、只剥一次前导 `./`、拒绝空段/`.`/`..`/含 `:` 段；UNC 归一后含空段即在此步拒绝，盘符路径按绝对路径形态处理）→ 会话 cwd `realpath` + `isDirectory`（缺失/非法 fail-closed）→ 词法夹取（绝对路径必须**词法与 realpath 都在 cwd 内**才换算成相对路径；cwd 外绝对路径**不做任何 fs 探测**——此承诺仅指 **preview 判定**；同一摘要的 `display` 派生沿用 #54/#60 既有 `mobileDisplayPath`→`canonicalWorkspacePath`，会为合并 cwd 符号链接别名而对已给出的绝对路径祖先做 realpath，语义未改、不属于 #67 新增探测面）→ 候选 `realpath` containment（拒绝符号链接逃逸）→ `isFile` → `R_OK`。
2. **两字段严格同现**：任一步失败 → `relative` 与 `previewable` **一起省略**（不存在 `previewable:false`）。目录/缺失/不可读/FIFO/设备/超长（>300，不截断）/非法 cwd 一律缺省；符号链接目标仍在 cwd 内则允许，`relative` 保留用户路径的**词法形状**（如 `link/x`，realpath 只当闸门）。
3. **显示与点击分离**：折叠行显示文本仍用 `filePath`（安全 display），点击目标只用 `relative`；二者不得互相推导（display 可能被 clamp，或为 `~/…`/basename）。
4. **App 二次夹取**：只认 `previewable === true && relative` 合法；拼路径前再拒绝绝对/盘符/反斜杠/`.`/`..`/空段/超长/首尾空白/NUL，并用会话 cwd 做 `isWithinRoot` 夹取，失败视为不可点（零请求）。唯一拼接点是与预览页共用的控制器。
5. **边界不变**：不新增端点、不改 `/m/api/files` 语义、不改 `display`；能力位 `toolCards.version` 仍为 `1`（旧 App 忽略新字段，新 App 缺字段即纯文本）。
6. **已知边界**：`tool/call` 摘要发生在工具执行**前**，实时 `write` 新建文件当刻不可预览，历史重投影后才可点；读取侧 realpath 夹取不在本 issue 范围（#16 独立跟踪）。

### 6.24.1 PTC 子调用投影（v3.4，issue #68 / M3 Batch 2-C）

`run_code`（PTC 模式）里每个嵌套工具调用由内核落一对会话事件 `tool/ptc-dispatch-start` / `tool/ptc-dispatch`；本插件把它们投影为**结构化子调用事件**，供 App 挂到根 `run_code` 工具卡下。事件本身仍属 debug-only：普通模式不渲染裸事件卡，`/event-detail` 详情 allow-list **不放行**（无 detail 指针）。

**事件字段**（`{ seq, type, time?, data }`；`data` 投影自内核载荷，只增不改）：

| 字段 | 类型 | start | result | 说明 |
|---|---|---|---|---|
| `turn` / `step` | number? | ✓ | ✓ | 由原始会话事件（`turn/start`/`step/start`）派生；派生不到则省略，**不用 0 伪造** |
| `rootCallId` | string? | ✓ | ✓ | 外层 `run_code` 的 callId；非法/缺失时省略 |
| `parentCallId` | string | 必填 | 必填 | 直接父调用（根或另一子调用）；缺失/非法 → 整条无 `data`（事件仍在） |
| `callId` | string | 必填 | 必填 | **内核 `subCallId`**（形如 `<parentCallId>:ptc:<n>`）；App 按它原地合并 start→result |
| `name` | string? | ✓ | ✓ | 工具名，≤120 字 |
| `status` | string | `"running"` | `"success"` / `"failed"` | `failed` 当且仅当内核 `isError === true` |
| `summary` | object? | ✓ | ✓ | 复用 `tool/call` 的安全摘要（见 §6.24）经 PTC 紧凑白名单裁剪：`kind`/`tool` + command/file/search/web/image/todo/question/skill 的折叠行字段；**丢弃** `diff`/`diffTruncated`/`relative`/`previewable`；自由文本 `command`/`description` 再做主机路径脱敏（cwd→`.`、homedir→`~`、剩余绝对路径→`…/<basename>`；带引号/转义空格的路径整体脱敏，`path:`/`--flag=`/`file:` 边界与盘符边界正确，http(s) URL 保留）；单条 `JSON ≤ 2048` 字节，超限整份降级为 `{kind,tool}` |
| `text` | string? | — | ✓ | **仅失败时**下发，且只含**合法安全码**（`^[A-Za-z][A-Za-z0-9_.-]{0,63}$`，对**原串**严格验证，含空白/换行即非法）：合法 `error.code` 优先、否则合法 `error.name`，≤500；两者都不合法 → 省略；**绝不**取 `content`/`arguments`/`meta`/`error.reason`（工具输出可能含绝对路径） |
| `isError` | bool | — | 必填 | 成功也显式下发 `false` |
| `error` | object? | — | 仅失败 | 只含 `{ name, code }`，且 name 与 code **都**符合安全码语法才整对象下发（各 ≤120 字）；任一不合法 → 省略；**无 `reason`** |
| `truncated` | bool | 可能 | 可能 | 超 50 子调用的最小截断通知（无 turn/step/summary/text/isError/error），见下 |

**安全与体积**：永不下发 `arguments` 原文、`meta`、`content`/`images`、`error.reason`、绝对主机路径（`summary` 内结构路径均为 `mobileDisplayPath` 派生，自由文本 `command`/`description` 另做上述脱敏）。缺 `data`/非法 id → 该事件无 `data`（`{seq,type}`，事件仍保留）；坏 `content`/坏 `error` 被**忽略并正常投影**（`content` 完全不参与投影），绝不抛错（`/history`、SSE 与契约自检共用同一 `summarizeEvent` 分支）。

**50 子调用上限**：按 `rootCallId` 分组、以 `callId` 去重计数（同一子调用的 start/result 只占 1 个名额）。前 50 个正常投影；第 51 个新 `callId` 的首个事件下发**最小截断通知**（仅 `rootCallId?/parentCallId/callId/name?/status` + `truncated: true`，**无 turn/step/summary/text/isError/error**），同一计数作用域最多一条；此后该 root 的其它超限事件降级为**无 `data` 的 `{seq,type}`**（事件仍保留，通用顶层 `time` 等既不删除也不改写；App 据此显示「已截断」）。计数作用域：`/history` 每响应一个，SSE 每会话一个（进程内按插入序 FIFO 有界逐出，不做触碰刷新）。

**App 消费约束**：根工具卡折叠行显示「N 个子调用」；展开后每个子调用只显示名称 + 状态 + 安全摘要，**不提供** args/结果二级展开、不显示图片；子调用不进入 M1 过程行；默认收起、失败不自动展开；无 `toolCards.ptc` 能力位时完全降级（不显示计数/子行）。


### 6.24.2 todo_write / ask_user_question / skill 专用行（v3.4，issue #66 / M3 Batch 2-A）

`toolCards.tools` 追加 `todo_write`、`ask_user_question`、`skill`；三者仍走 `tool/call`/`tool/result` 的 `summary`，字段只增不改，旧 App 忽略。

**`tool/call` 摘要**

| 字段 | 类型 | 适用 | 说明 |
|---|---|---|---|
| `kind` | string | 三者 | `todo` / `question` / `skill` |
| `tool` | string | 全部 | 工具名 |
| `items` | array | todo_write | `[{content,status}]`，≤50 项；`content` ≤200 字、`status ∈ pending/in_progress/completed`（未知归 pending）；`counts` 与归一后的 items 一致（三项和 = items.length） |
| `counts` | object | todo_write | `{pending,inProgress,completed}`（整数，恒带三键） |
| `questions` | array | ask_user_question | `[{header?, question, options?:[{label,description?}], multiSelect?}]`；≤10 题、每题选项 ≤20；`header` ≤120、`question` ≤500、`label` ≤200、`description` ≤300 字 |
| `name` | string | skill | 技能名，≤120 字 |

**`tool/result` 摘要**

| 字段 | 类型 | 适用 | 说明 |
|---|---|---|---|
| `answers` | array | ask_user_question | `[{questionId, values:[string…]}]`；只读回放，题号/取值不做解释或补全；缺失即缺省（不猜） |

**口径**：非法/缺失参数 fail-open（能安全投影的字段才下发，其余省略并回退通用卡）；`todo_write` 的非数组 `todos` 只回 `{kind,tool}`；未知状态归 `pending`；不修改 attention/`/respond` 流程；`answers` 不回写、不做校验错误提示。PTC 子调用内的同名工具走 §6.24.1 的紧凑白名单摘要。

### 6.24.3 客户端侧交付（无 API 变更）

- **图库增强（issue #69）**：附图全屏查看器、多图分页、尺寸/名称/mediaType 元数据、保存/分享、失败重试；仍使用既有 `images[]` 元数据与 `/m/api/attachment`，服务端契约不变。
- **实时思维链（issue #70）**：`assistant/chunk` 的 reasoning delta 仅由 App 生成 provisional 过程行并在落定后去重；无新字段/端点。
- **diff 视图收尾（issue #71）**：整块横向滚动、固定行号列、大 diff 懒构建；`/changes/diff` 契约不变。

### 6.25 GET /m/api/plugin-inventory（当前宿主插件清单/健康，v3.3，issue #145）

只读：返回当前连接宿主的已安装 bundle 清单。事实来自宿主 `pluginManager.listBundles()`（版本/来源/启停/错误）与 `pluginInventory.list()`（运行期 fiber 相位）；App 不自行推断启用/健康/兼容。

```json
{
  "ok": true,
  "supported": true,
  "complete": true,
  "degraded": false,
  "reason": "",
  "host": { "id": "<宿主稳定身份>", "pluginVersion": "3.3.0", "restartSupported": false },
  "classification": {
    "tableVersion": "2026.11", "targetDsh": "0.2.2", "dshVersion": "0.2.2-rc.5",
    "matched": true, "source": "static-table"
  },
  "plugins": [{
    "id": "@scope/pkg", "name": "@scope/pkg", "title": { "zh": "显示名", "en": "Display" },
    "description": null, "packageName": "@scope/pkg", "version": "1.2.3",
    "source": { "kind": "builtin|local|git|registry|entry|unknown", "label": "内置|本地|Git|配置渠道|配置条目|未知" },
    "official": true, "optional": false, "availability": "installation|profile|missing",
    "installed": true, "hidden": false,
    "category": { "kind": "builtin|experimental|custom|unclassified", "label": "内置|实验性|自定义|已安装（未分类）", "reason": "" },
    "enabled": true, "current": true, "independent": false,
    "health": { "state": "ok|starting|disabled|failed|unknown", "reasonCode": "runtime-starting|runtime-unknown|runtime-start-failed|…" },
    "compatibility": { "ok": null, "state": "ok|incompatible|unknown", "requirements": "engines.dsh: >=0.3.0" },
    "updateAvailable": null,
    "management": { "readOnly": true }
  }],
  "installable": [{
    "id": "@scope/new", "name": "@scope/new", "packageName": "@scope/new", "version": "0.7.0",
    "source": { "kind": "registry", "label": "配置渠道" },
    "category": { "kind": "experimental", "label": "实验性", "reason": "" }, "hidden": false,
    "installed": false
  }]
}
```

- **清单完整性**：`supported=true` 仅当宿主 `pluginManager.listBundles()` 与 `pluginInventory.list()` **两侧都成功且返回合法形状**（bundle 为数组、snapshot 非 null 且 `entries` 为数组）；`complete` 同义。任一侧缺失/抛错/**malformed**（null、对象、缺 `entries`、非数组）时 `supported=false`、`degraded=true`、`reason` 为 `host-plugin-manager-unavailable|malformed`、`runtime-inventory-unavailable|malformed` 或 `entry-identity-missing`，仍可返回另一侧的部分行，但**不冒充完整清单**。旧插件没有该路由时 App 按 404 整页降级。
- **bundle 与独立 plugin entry**：bundle 行来自 profile/安装的 bundle 包清单；独立配置/非 bundle-owned 的 plugin entry 来自运行期 snapshot，**按精确 `entryId` 去重**后合并（同 module 的不同 entryId 不合并），`independent=true`、`source.kind="entry"`、无版本。没有可靠 `entryId` 的 entry 无法安全去重：跳过并把清单标为 partial（`entry-identity-missing`）。
- **启用与健康分离**：`enabled` 保留宿主配置启用事实（即使有兼容/加载错误也不改写为停用）；健康/兼容错误由 `health`/`compatibility` 单独表达。`ok` 仅在**所有 bundle rows 都匹配且 fiberPhase 全为 active**（或独立 entry active）时给出。缺失运行期服务/抛错/空 entries/无匹配（`runtime-unknown`）、`pending|loading|unloading`（`starting`）、`failed`（`failed`）都不得冒充健康。不返回 `diagnostic` 原文。
- **兼容事实**：只有宿主明确报告 `incompatible-version` 才是 `state:"incompatible"`（`ok:false`，`requirements` ≤4 项）；其余无判定信息一律 `state:"unknown"`、`ok:null`，不得 `ok:true`。
- **来源本地化**：服务端 `label` 是中文兜底；App 对已知 `kind` 按当前语言映射，未知 kind 才回退 `label`。
- `current=true` 表示该插件是当前手机连接所依赖的插件；自 #279 起，`update:"registry"` 的当前连接插件恢复 `management.canUpdate:true`（`updateKind:"registry"` 仍如实反映来源；内置/Git 等仍 false），App 插件页可检查/升级当前插件（流程见 §6.26.2）。旧宿主（#272）对 current 仍下发 `canUpdate:false`，App 对新宿主/旧注入无 current 探针时保持兼容只读提示「当前电脑端不支持在手机上升级当前连接插件，请在电脑端 DSH 插件页更新。」，不发起升级。
- **`host.restartSupported`（bool，始终下发；issue #156）**：当前宿主形态是否允许手机触发重启（`restartFormOf() !== "unsupported"`）。仅作为能力位，供 App 在 `restartRequired` 时决定是否显示「重启电脑端」；实际重启仍走 `POST /plugin-inventory/restart`（#147，需显式 confirm）。旧宿主缺字段时 App 按 `false` 处理。
- `updateAvailable` 固定 `null`：更新候选检查属于 #146/#147，本端点不触网检查 registry。

#### 6.25.1 插件三分类与隐藏项（v3.3.1，issue #153）

分类**事实由宿主下发**，App 只渲染、不重算：分类谓词与 `EXPERIMENTAL_BUNDLES` 静态表都在插件宿主侧（`lib/plugins/experimental-bundles.js`），因为 App 拿不到当前 DSH 版本。

- 每个行（`plugins[]` 与 `installable[]`）新增**顶层**字段 `official`/`optional`（`boolean|null`，取宿主 `BundleInfo` 同名字段）、`availability`（`installation|profile|missing|null`）、`installed`（`boolean|null`）、`hidden`（`boolean`）、`category`（`{kind,label,reason}`）。**不得塞进 `source`**：`source` 是既有契约（App 与测试都按形状断言）。
- 分类谓词（互斥，一行只落一个 kind；优先级自上而下）：
  | kind | 判据 |
  |---|---|
  | `unclassified` | `official`/`optional` 任一为 `null` → `reason:"host-facts-missing"`；或 `independent:true` → `reason:"independent-entry"` |
  | `experimental` | 包名命中宿主的 `EXPERIMENTAL_BUNDLES` 静态表（**即使随安装附带也算实验性**） |
  | `builtin` | `availability === "installation"` |
  | `custom` | 其余已安装 profile bundle |
- **降级写死**：`official === null || optional === null` → `unclassified` + `host-facts-missing`；独立配置条目 → `unclassified` + `independent-entry`。**不得按包名前缀 / `optional` / 名称猜分类**。
- `hidden`：没有插件页的 bundle（内置模板、常驻终端、独立 worktree 工具，共 8 项）标 `hidden:true`。App 默认不展示，提供「显示隐藏项」开关；**过滤只发生在客户端展示层，不改变 `complete`/`supported` 语义，也不从清单里删行**。
- 根级 `classification`：`{tableVersion,targetDsh,dshVersion,matched,source:"static-table"}`。`dshVersion` 取宿主 `profileContext.installAnchor` 指向的 `package.json` version，读不到为 `""`（fail-closed）；`matched` 只比较 core 版本（忽略 prerelease/build）。`matched === false` 时 App 显示「分类表与当前 DSH 版本不匹配」提示，但**仍按分类展示**（不改判、不挪 Tab）。
- 旧宿主缺 `category` 字段 → App 退回单列表「已安装（未分类）」并提示，不伪造三 Tab。

### 6.26 插件安装/升级（v3.3，issue #146）

只使用宿主**已配置渠道**：App 不传任意 Git/路径；安装候选与升级目标均来自宿主 `listBundles()/listVersions()`。宿主 `installBundle/updateBundle` 负责事务与失败回滚；本插件只做参数校验、进度投影与结果归一，不自行改 profile。**写操作互斥自 v3.3.2 起是跨手机的全局互斥**（§6.28，取代原来按插件名的进程内检查）。

- `GET /m/api/plugin-inventory/versions?name=<name>&registry=<url>`：检查已安装 registry bundle 的更新。返回 `{status:"listed",installedVersion,versions:[{version,prerelease,deprecated,bundle,incompatible:{requirements}}],omitted,requestedRegistry,answeredRegistry,attempts:[{registry,problem}]}` 或 `{status:"refused",problem,reason,requestedRegistry,answeredRegistry,attempts}`；Git/内置/不可升级 → 409（稳定码 `git-update-desktop-required`/`plugin-not-updatable`）。
- `POST /m/api/plugin-inventory/install` `{name, registry?}`：仅接受宿主清单里带 `installTarget` 的候选；spec 由宿主决定，`expected` 固定目标版本。返回 `{ok,operation}`。
- `POST /m/api/plugin-inventory/update` `{name,version, registry?}`：仅接受 `update:"registry"` 的已安装 bundle；App 不能传 `spec`。返回 `{ok,operation}`。自 #279 起，当前连接插件（`name === pluginPackageName`）不再在入口返回 409：与其它插件一样通过 registry/版本校验后 `admitMutation` 取 profile mutation 锁、异步调用宿主 `manager.updateBundle`，200 只表示**已接受并开始异步更新**（不是结果；`operation.status`/`restartRequired` 不作成功依据），锁在宿主写入 settle 后释放。当前插件升级的断线/重连/版本核对流程与结果语义由 App 按 §6.26.2 执行；旧宿主（#272）对该请求仍可能返回 409 `current-plugin-update-desktop-required`，App 映射为旧宿主升级不支持提示。
- `POST /m/api/plugin-inventory/install` 与 `POST /m/api/plugin-inventory/inspect`：current 保护保留。`install {name}` 对当前连接插件返回 409 `current-plugin-update-desktop-required`。预校验/`spec` 路径先交宿主 `inspect()`：
  - `POST /plugin-inventory/inspect` 只从真实宿主对当前插件的 `refused('already-installed', '<pkg> is already installed')` 拒绝识别包名并返回 409；`accepted + name === pluginPackageName` 的兼容宿主形态在 inspect 端点**不另做 409**（按 accepted 200 回显），由 `install {spec}` 路径在开装前拦截。
  - `POST /plugin-inventory/install {spec}` 同时识别 `already-installed` 拒绝与 `accepted + name === pluginPackageName`，在取锁/`installBundle` 前返回 409，零副作用；`startPluginInstallBySpec` 保留同一 current 防御。其它插件的 already-installed 保持原 `spec-refused`/`refused` 语义。git/tarball 或旧宿主 `inspect()` 无法可靠解析当前包名时不臆造拦截，该残余风险见 `docs/09-compatibility.md` §2.8。App `PluginSpecError` 把手动安装/预校验的该 409 映射为「当前连接插件不支持手动安装；如需升级请回插件详情使用检查更新。」（中英）；旧宿主 current 升级 409 在 `pluginOperationErrorText` 中映射为升级语境：「当前电脑端不支持在手机上升级当前连接插件，请在电脑端 DSH 插件页更新」。插件页「手动安装」入口存在，提交当前插件 spec 时收到该 409。
- `GET /m/api/plugin-inventory/op?opId=`：轮询操作快照：`status(running|succeeded|failed|cancelled)`、`steps[{key,state}]`、`version/fromVersion`、`restartRequired`、`rolledBack`、`rollbackFailed`、`unchanged`、`outcomeUnknown`、`cancelled`、`errorCode`，以及 issue #153 的源归因 `registries:[url]`、`attempt:{index,total}|null`、`answeredRegistry:url|null`（卸载/启停恒为空/null）。
- `POST /m/api/plugin-inventory/op/cancel` `{opId}`：委托宿主 `cancelInstall`；返回 `{cancel:"cancelled|too-late|not-running",operation}`。

#### 6.26.1 安装源（registry）选择（v3.3.1，issue #153）

- `GET /m/api/plugin-inventory/registries`（只读，GET/HEAD）：返回 `{ok,supported,complete,reason,writable:false,registries:[{id,kind,url,display,role}]}`。`kind ∈ registry|pnpm`，`role ∈ primary|fallback|resolved`。旧宿主无 `pluginManager.registries()` 或其抛错 → **HTTP 200** + `supported:false`、`reason:"host-registry-unavailable"`、`registries:[]`（不是 404/500）。非 GET/HEAD → 405。`writable` 恒 `false`：App 不能增删电脑端 registry。
- **凭据安全**：带 `username`/`password`/`query`/`fragment` 的条目**整条丢弃**（不做脱敏回显）；被丢弃时 `complete:false` + `reason:"registry-entries-dropped"`。`display` 只给 host+pathname。
- `registry` 参数（`versions` 的 query、`install`/`update` 的 body 字段）只影响**本次**解析用的源，**不持久化**（不写 profile `package.json`/`pnpm-lock.yaml`/`.npmrc`，不写插件状态目录）。安装 spec 仍由宿主 `installTarget` 决定 —— 手动 URL **不能安装任意包**。
- 校验器（`validateRegistryUrl`，三处共用）：失败一律 `400 registry-invalid`，`detail` 只给类别（`not-string|empty|too-long|control-char|whitespace|unparsable|unsupported-protocol|missing-host|has-credentials|has-fragment|has-query`），**不回显原文**。规范化：pathname 末尾补 `/`，输出 `href`（与宿主 `normalizeRegistry` 幂等）。
- 允许 localhost/私网（内网 Verdaccio/Nexus 是合法用例），不加私网黑名单；风险记录见 `docs/04-security.md`。
- 不静默换源：`versions` 与操作快照都带 `requestedRegistry`/`answeredRegistry`/`attempts`；失败时 `answeredRegistry` 为 `null`（不能声称某个源答了）。

口径：
- 安装失败/取消：宿主恢复 profile，`rolledBack:true`；异常逃逸 → `outcomeUnknown:true`（不断言回滚成功）。
- 升级失败：宿主返回 `restore` 时 `rolledBack/rollbackFailed` 如实投影；未进入安装即失败 → `unchanged:true`；成功且 `application:"restart-required"` → `restartRequired:true`（只提示，重启由 #147）。
- 禁止卸载/启停/重启端点；操作记录 15 分钟过期，不持久化。

#### 6.26.2 当前连接插件升级（#279）

**宿主（仅放开 current 升级，不新增端点/锁/持久化）**：

- 清单 `current=true && update:"registry"` → `management.canUpdate:true`（`updateKind:"registry"`）；`POST /plugin-inventory/update` 不再对 current 返回 409，仍走既有 registry 校验、`admitMutation` 跨手机 profile 锁与 `manager.updateBundle`，`finally` 释放锁后 `finishPluginOperation`。保留 `POST /plugin-inventory/install {name}`、`install {spec}` 与 `startPluginInstallBySpec` 的 current 409/防御；`POST /plugin-inventory/inspect` 只拦 `already-installed` 拒绝（§6.26/§6.28），未认证仍 401，无新匿名入口。
- `POST /plugin-inventory/update` 的 200 `{ok,operation}` 只表示已接受；`operation.status`/`restartRequired` 不是最终结果。HMR 卸载后旧 `opId` 在新插件内存表中不存在，`GET /plugin-inventory/op?opId=` 返回 404 `plugin-operation-not-found`，属预期且不持久化结果；宿主 Node 闭包在 manager settle 后仍会释放同一 profile 锁。无 HMR 时 `updateBundle` 返回 `application:"restart-required"`，旧插件继续服务、op 可查 `succeeded+restartRequired:true`、运行版本仍是旧版；失败则 op `failed`。成功/失败/restart-required/异常各路径均在 settle 后释放锁。
- 触发升级仍受既有认证/跨站/限流/方法门控；`POST` 4xx/409/503 等错误响应语义不变（冲突 busy、遗留锁 result-unknown、锁不可用 503 等见 §6.28）。

**App 等待协议（`screens/current_plugin_upgrade.dart` + `plugin_inventory_screen.dart`）**：

- 入口：`PluginInventoryActions.probeCurrentPlugin` 为只读 `GET /api/bootstrap` 探针（默认超时 8s、`logFailure:false`、不吸收 Store）；旧注入无探针或 `plugin.canUpdate:false` 时 current 保持只读兼容提示，不发起升级。批量扫描与候选恢复 current（Git 来源仍跳过；无探针的旧注入由页面过滤保持兼容）。
- 强确认：正文明确先卸载 `dsh-mobile-remote`、手机连接会断开、升级后每 10 秒检测重连、重连后核对运行版本达到目标 vX，并提醒升级期间不要重复点击或操作其他插件；默认焦点取消，取消零请求零计时器；确认框 `scrollable:true`（320×640/2.0x 可滚动）。确认后先做基线探测（8s 超时）：非 200/缺 `plugin.version`/超时 → `baselineFailed` 且不发 POST；baseline 运行版本 trim 后已等于目标 → `alreadyAtTarget` 且不发 POST、不记成功。**基线期间切后台**：记录 `_paused` 并允许基线探针完成以记录基线，但完成时不启动 POST/定时器；回前台 `resumed` 时才启动等待（POST 与定时器同时开始），若回前台时基线探针仍在飞则待其完成后启动。
- 等待阈值与 POST 分类：POST 发出时同步启动 1s UI ticker 与定时器（首次探测 +10s）；探测间隔 10s、单次超时 8s、同一时刻单飞（tick 遇到在飞请求跳过不排队）、总上限 5 分钟（墙钟，后台也计入；到限前先做最终探测）。POST 4xx/5xx（`ApiException.status != null`）立即 `requestRejected` 并取消定时器；网络异常/超时（无 HTTP 状态）不判失败，继续等待；200 只保存 `opId` 供辅助提示（无 opId/operation 状态显示成功也不得据此判成功）。**后台守卫**：`paused` 期间返回的 POST 成功 opId/错误或 `/op` 提示结果不写入等待状态、不结束等待；回前台时先应用待处理 POST 结果（4xx 收口/网络异常忽略/补 opId），再立即探测并按墙钟结算。
- 探测判定（`/api/bootstrap` 的 `plugin.version`/`instanceId`/`hostId`）：401/403 → `authInvalid`；响应 `hostId` 与基线均非空且不同 → `connectionChanged`；**基线 `hostId` 非空而本次 200 响应缺 `hostId` → 无结论**（不按版本判成功/不符，记录中断继续等待）。200 且运行版本 trim 后**精确等于**目标 → `success`（唯一成功条件；区分大小写/build metadata，仅 trim）；否则/非 200/超时/缺版本记录探测中断并继续等待；版本 != 目标且满足重载证据（基线与本次 `instanceId` 均非空且不同，或运行版本 != 基线）→ `versionMismatch`（显示实际/目标，不称回滚）；仍是基线旧实例/旧版本 → 继续等待，**单次探测失败不判失败**，旧宿主缺 `instanceId` 时只能凭版本变化或继续等到超时（**不把旧宿主 `pid` 当作 `instanceId`**；`PluginRuntimeProbe.fromBootstrap` 仅读 `plugin.instanceId`）。总超时 → `timeout`（未确认，不断言失败/回滚）；超时后允许一次只读清单对比，若清单已安装 == 目标而运行版本 != 目标仅追加「可能已安装需重启」提示，仍保持 `timeout`。
- 无 HMR 辅助提示（非权威）：仅在 POST 返回 `opId` 且主探测确认仍是基线实例/旧版本时，best-effort 查询 `GET /plugin-inventory/op?opId=`（5s 超时、单飞、返回 opId 必须匹配、不得阻塞 10s bootstrap 探测）。`status=="succeeded" && restartRequired==true` → `needsRestart`（新版本已安装、仍需重启；不报成功/失败；停止 op 提示查询但继续每 10s 探测，到 5 分钟仍保持 `needsRestart`）；`failed`/`cancelled`（旧实例上）→ `operationFailed`（显示稳定错误码与当前运行版本，不称回滚）；404 `plugin-operation-not-found` 永久忽略；网络/401/403/畸形忽略；`succeeded && !restartRequired`、`overridden`、`running` 不改变等待。进入 `needsRestart` 不自动调用 `POST /plugin-inventory/restart`；`host.restartSupported===true` 时可走既有显式确认重启入口（确认后控制器继续探测），不支持时提示电脑端手动重启；重启后运行版本 == 目标才成功，新实例非目标失败，始终未确认到 5 分钟仍保持 `needsRestart`。
- 生命周期与并发：等待绑定触发时的 profileId/hostIdentity/token/path，不比较 baseUrl（同宿主候选地址自动轮换继续；仅探针 `hostId` 不匹配或显式连接对象变化才 `connectionChanged`）；页面 dispose/返回取消定时器、递增 generation 并忽略迟到 POST/探测/提示结果，不写迟到 setState；App 进入 `paused`/`hidden` 暂停周期定时器（基线阶段同样记录），`resumed` 立即探测并按墙钟结算（超限先做最终探测）；App 被杀不恢复、不自动重试、不新增持久化。等待中禁用 current 检查/升级/启停/卸载、AppBar 扫描/刷新与下拉刷新（不新增跨插件全局锁，其它插件与宿主锁语义不变），重复点击不二次 POST。**停止等待**：点击先弹二次确认（默认焦点「继续等待」，文案说明只停本页检测、不取消电脑端升级）；普通等待确认后 `stopWaiting` 仅停本机并置 `cancelled`（不调用宿主 cancel，提示「升级可能仍在电脑端进行」）；**`needsRestart` 时按钮显示「稍后」**，确认后仅停定时器并保留 `needsRestart` 结果、文案与重启入口，不覆盖成取消/失败/成功，也不自动重启。
- 刷新：`success`/`versionMismatch`/`operationFailed`/`needsRestart`/`timeout`/`alreadyAtTarget` 后刷新清单与 Store 并使 current 扫描缓存失效；刷新失败不改写已观察到的结果事实。结果卡可见时不再同时显示列表通用 `_error` 条，刷新失败提示改在结果卡内显示；版本不符/超时/取消文案明确「关闭本卡后可在插件详情重试/刷新插件页」，不承诺卡内不存在的按钮。
- **未验证**：上述状态机由 fake actions 的 Widget/控制器测试与 `Api.pluginRuntimeProbe` MockClient 单测验证，仅证明契约语义；真实 DSH 0.4.0-rc.1 的 current HMR 卸载/重装/回滚、旧异步闭包是否可靠释放锁、真实断线时长与地址轮换、非 HMR `restart-required`、真机切后台/杀进程/弱网重连均未实测。

### 6.27 插件卸载/启停/重启（v3.3，issue #147）

在 §6.26 的安装/升级端点之外，补当前宿主的危险写操作收口；仍只操作当前宿主、不接收任意源。

- `POST /m/api/plugin-inventory/uninstall` `{name}`：调用宿主 `removeBundle(name)`；`readOnlyReason`/`removable=false` → 409（`management-required`/`plugin-not-removable`）。返回 `{operation}`；操作记录 `action:"uninstall"`，失败时 `outcomeUnknown:true`（不能断言是否留下半卸载），成功后 `restartRequired` 如实透传。
- `POST /m/api/plugin-inventory/toggle` `{name,enabled:boolean}`：调用宿主 `setBundleEnabled(name, enabled)`；独立配置条目/`readOnlyReason` 不允许 → 409 并返回原因码。失败按宿主事务保持原状态，操作记录 `unchanged:true`。
- `POST /m/api/plugin-inventory/restart` `{confirm:true}`：**必须显式 confirm**；未确认 → 400 `restart-confirmation-required`。复用既有重启通道（systemd/前台 respawn），受理后返回 `{accepted:true,mode}`；不自动重启、不在后台静默重试。不可重启形态 → 409 `restart-unsupported`。
- 清单 `management` 增加 `canUninstall/canToggle/toggleReasonCode`；`host.restartSupported` 表示当前宿主是否允许手机触发重启。
- 操作进度/取消仍走 `/plugin-inventory/op`；仅 install/update 可取消，卸载/启停对 cancel 返回 409 `plugin-operation-not-cancellable`。
- UI：当前连接插件停用/卸载强提示断连；重启只从结果横幅的显式按钮进入二次确认。

### 6.28 跨手机插件写操作互斥（v3.3.2，issue #183）

**保证范围**：同一台电脑上**所有手机端**对插件（含自 #279 起可升级的当前连接插件 registry 升级）的安装、升级、卸载相互排斥；任一进行中时，其余请求**不进入宿主写事务**。插件启用/停用、电脑端本机的 `dsh plugin` 操作**不在**本保证范围内。插件自更新已移除（`POST /plugin-update*` 仅返回 410，见 §6.28.1）。

- **落点**：宿主进程内以 profile 目录（`profileContext.dir` 的 realpath）为锚点，原子独占 `<profileDir>/package.json.mobile-mutation.lock`（`open(..., 'wx')`）。不按插件名、不按按钮禁用、不用 App 本地状态冒充互斥；`name`/`spec` 两条安装路径共用同一把锁。
- **admission 时机**：在最后一次异步预检（`listBundles`/`inspect`/版本检查）之后、宿主写事务之前**同步**占用；被拒请求只做过只读预检。
- **冲突响应（稳定 409）**：

  ```json
  {
    "ok": false,
    "error": "plugin-mutation-busy",
    "message": "已有插件安装正在进行，请查看当前进度并等待完成后重试",
    "operation": { "state": "running", "action": "install", "name": "dsh-x", "opId": "…", "requestId": "…", "scope": "plugin-management", "sameHost": true, "acquiredAt": 0, "profileName": "web" },
    "lock": { "…": "与 operation 相同" },
    "recovery": null
  }
  ```

  `operation.opId` 可直接用于 `GET /plugin-inventory/op?opId=` 查询进度；冲突响应是终态事实，**不会**被后台异步 catch 改写成 `host-exception`/`outcomeUnknown`。
- **admission 错误分类（管理入口共用同一判断，禁止各写一套）**：
  | 情况 | HTTP | `error` | 响应要点 |
  |---|---|---|---|
  | 锁记录属于**当前宿主进程**（确有操作进行中） | 409 | `plugin-mutation-busy` | `operation`/`lock` 透出持有操作，`recovery:null` |
  | 锁记录属于**其它进程**（宿主重启遗留，结果未知） | 409 | `plugin-mutation-result-unknown` | `operation.state:"unknown-after-restart"`、`lock.sameHost:false`、`recovery` 人工核查步骤 |
  | 锁文件/记录**不可读或不可发布**（权限、写入故障、`open(wx)` 与写入之间的半写窗口） | 503 | `plugin-mutation-lock-unavailable` | `operation:null`、`lock:null`、`recovery:null`，**不声称已有操作**；不登记操作、不调用宿主 |
  | profile 目录不可定位 | 409 | `profile-not-found` | 既有语义，未开始任何操作 |

  这条分类约束 `POST /plugin-inventory/install|update|uninstall`（#279 起 current 的 registry 升级也在 admission 取锁，与其它 update 相同）：管理入口遇到 503 时不写事务、不排 worker；遇到 409 时同样不写事务。`install {name}`/`install {spec}`/`inspect` 对当前插件的 409 `current-plugin-update-desktop-required` 仍发生在 admission 之前，不取锁、不登记操作、不调用宿主。锁不可读**不得**被表述为「已有插件操作正在进行」——那会编造一个不存在的冲突。
- **HTTP 断线不释放**：锁的生命周期只随宿主写事务 settle 结束，不绑手机连接；重连后仍是 409。
- **结果未知（`plugin-mutation-result-unknown`）**：宿主进程已重启而遗留锁记录不属于当前进程（pid + `/proc/<pid>/stat` starttime 都不同）时，写入一律 fail-closed。响应仍为 409，`operation.state:"unknown-after-restart"`、`lock.sameHost:false`，`recovery` 给出人工核查步骤。**不得**把这种状态表述为成功或已回滚。
- **唯一自动结算（只读旧事务）**：自更新已移除，旧版本曾把 lease 交给外部监督器并留下事务文件；插件只在启动、admission 与查询时**只读**该文件，若里面**同一 opId 已写入终态**（`settled`/`rolled-back`/`failed`，ADR 0019），才移除遗留锁。事务非终态（`staging`/`installing`/`restart-pending`/`rolling-back`）或记录对不上时**绝不移除**；不再写入新事务。管理类操作进程内崩溃没有事务可依据 → 保持 fail-closed，交电脑端人工核对。
- `GET /m/api/plugin-inventory/mutation`（只读，GET/HEAD）：返回 `{ok, lock, recovery, transaction}`。
  - `lock`：当前冲突视图（无锁 → `null`；进行中 → `error:"plugin-mutation-busy"`；未知 → `error:"plugin-mutation-result-unknown"`）。
  - `recovery`：仅未知态非空，`{state:"manual-verification-required", automaticRecovery:false, steps:[…], lockPath}`；步骤包含核对 profile/事务、确认无在跑的安装/监督器、以及删除遗留锁文件的**确切命令**（`rm -f <lockPath>`）。删除只是放弃该锁，不会被判定为成功或已回滚。
  - `transaction`：`{opId, phase, rolledBack, terminal, result:{ok,reason}}` 的窄投影（**只读**旧自更新事务事实，供人工核对；不含 release/路径原文；新版本不再写该文件）。
- 手机端提示：`plugin-mutation-busy` →「已有插件安装、升级或卸载正在进行，请查看当前进度并等待完成后重试」；`plugin-mutation-result-unknown` → 明确写出「结果未知，手机端不能自动恢复，也不会判定为成功或已回滚，请在电脑端核对并移除遗留锁后重试」；`plugin-mutation-lock-unavailable` →「电脑端插件锁暂时不可用，本次没有开始任何操作，请稍后重试」（不暗示有操作在跑）。
- 未验证（真机/多实例边界）：跨手机真机并发验收；同一 profile 的不同路径别名（符号链接已由 realpath 归并，仅单测覆盖）；同一 profile 多宿主实例同时运行。


### 6.28.1 插件自更新移除与旧客户端兼容（#272）

本插件不再提供自更新：插件更新统一由用户在电脑端 DSH「插件」页完成（宿主 `pluginManager`）。手机端保留 DSH 原生插件管理能力；自 #279 起**当前连接插件**的 registry 升级在手机端恢复（§6.25/§6.26.2，install/inspect 保护保留）。

| 保留的旧路由 | 允许方法 | 响应 |
|---|---|---|
| `/m/api/plugin-update/check` | GET / POST | `410 {ok:false,error:"plugin-update-removed",detail:"插件自更新已移除；请在电脑端 DSH 插件页更新插件。"}` |
| `/m/api/plugin-update/prepare` | POST | 同上 |
| `/m/api/plugin-update/log` | GET | 同上 |
| `/m/api/plugin-update` | POST | 同上 |

- 四条路由仍登记在端点表并受同一鉴权/跨站/限流/方法门控：未带或错误口令仍先 `401 auth-required`，跨站写请求仍 `403`，非法方法仍 `405`；合法方法在读取 body 前返回 410（畸形/非 JSON body 也仍为 410，不进入 400 解析），不写锁/事务/文件、不调用宿主。旧的 `checkId`/`opId`/`afterSeq` 参数不再有语义。
- `bootstrap`/`diagnostics` 的 `pluginUpdate` 固定为 `{state:"disabled",reason:"plugin-update-removed",canSelfUpdate:false}`，不再有 `release/transaction/candidate/guidance/checkLog/updateChannel`；`updateTarget` 恒 `null`，`checks.updateTarget` 恒 `"none"`；`currentReleaseHealth` 不再由事务驱动且无 `transaction`。
- `pluginUpdateManifest` 配置已删除；旧配置中残留该键被忽略（无迁移要求）。`updateDir`（App/载体发布及 `/update/*`）、`updateProfileDir`（profile 定位）保留；`pluginUpdateStateFile` 仅作旧锁核对只读（§6.28）。
- App 侧删除自更新入口/「更新电脑端插件」/journal/resume 与相关解析；App APK 更新（`/update/manifest|apk|plugin`、`currentRelease`/`currentReleaseHealth`/`appArtifact`/`alignment`）保留，门禁按固定发布、已加载内容哈希与 health 判定。安装未完成不跨重启记录，由下一次自动检查按同一固定候选重新提示（本插件不新增仅 App 的待安装 journal）。
- 新旧组合行为矩阵与残余风险见 `docs/09-compatibility.md` §2.8。

### 6.29 POST /m/api/voice/diagnostics（语音系统识别失败诊断摘要，v3.3.2，issue #190）

**用途**：手机端系统识别（Android `SpeechRecognizer`）失败时，把一条**已白名单化**的摘要交给电脑端日志，便于用户贴日志定位（无识别服务 / 语言包缺失 / 网络不可达 / 识别器忙 / 录音链路异常）。宿主只写一行日志，不落盘、不转发、不进会话/SSE/`/diagnostics`。

- **方法/鉴权**：仅 `POST`；走全局 `/m/api` 鉴权门（`x-mobile-token`/cookie），非 GET/HEAD 同时受既有跨站拦截与失败限流。GET/HEAD → 405。
- **请求体（≤4 KiB；未知键整条拒绝，不做宽容解析）**：

  ```json
  {
    "schema": 1,
    "method": "system",
    "reason": "audio",
    "errorCode": 5,
    "diagnostics": {
      "recognitionAvailable": true,
      "recognizerService": "com.google.android.googlequicksearchbox",
      "languageTag": "zh-CN",
      "deviceLocale": "zh-CN",
      "sdkInt": 34
    },
    "occurredAt": "2026-12-02T17:00:00.000Z"
  }
  ```

  | 字段 | 类型 | 约束 |
  |---|---|---|
  | `schema` | int | 必须为 `1` |
  | `method` | string | `system` / `host-local` / `deepseek-cloud`；**当前 App 只上报 `system`**（宿主本地/云端失败已由 `voice-adapter` 以稳定码写宿主日志） |
  | `reason` | string | 契约 §3.5 短码：`permission`/`audio`/`busy`/`no-match`/`timeout`/`network`/`system` |
  | `errorCode` | int? | `null` 或 `-1..10000`（Android numeric code） |
  | `diagnostics` | object? | 可选；出现时五个键必须齐全：`recognitionAvailable`(bool)、`recognizerService`(`[A-Za-z0-9._-]{0,128}`)、`languageTag`/`deviceLocale`(`[A-Za-z0-9-]{0,35}`)、`sdkInt`(0..1000) |
  | `occurredAt` | string | ISO-8601，≤32 字符，可被 `Date.parse` 解析 |

  **明确不接受**：音频/字节/base64、转写文本、用户名、token、绝对路径、自由文本 message、sessionId、宿主地址。
- **大小上限**：声明 `content-length > 4096` → 413 `payload-too-large`；读取时以 4096 为硬上限。
- **限流**：进程内滑动窗口，60s 最多 10 条、两条之间至少 2s；超限 429 `diagnostic-rate-limited` + `retry-after`（秒）。App 侧 best-effort：不重试、不影响 UI。
- **落盘与级别**：仅 `ctx.logger.warn` 一行：

  ```text
  mobile-remote: voice-diagnostic method=system reason=audio code=5 at=2026-12-02T17:00:00.000Z recognitionAvailable=true service=com.google.android.googlequicksearchbox language=zh-CN locale=zh-CN sdk=34
  ```

  所有值先经白名单/正则/数值范围校验后才拼接；拒绝路径不打印请求体（防日志注入）。
- **成功/失败**：200 `{ok:true, logged:true}`；400 `invalid-diagnostic`（固定 `detail` 省略，不回显）；413 `payload-too-large`；429 `diagnostic-rate-limited`；503 `diagnostic-unavailable`（日志写入异常）。任何失败都不产生副作用。
- **旧宿主回退**：bootstrap 与 SSE `hello` 的 `capabilities.voiceDiagnostics` 为 `{version:1, supported:true}`；旧宿主不声明该键 → App 只显示本地诊断卡与复制入口，**不上报、不重试**。
- **隐私**：本端点不接收也不记录音频、转写文本、用户名、token、绝对路径或自由文本；`recognizerService` 只允许包名样式，`languageTag`/`deviceLocale` 只允许 BCP47 样式。
- **未验证**：真机系统识别失败的真实分布、真实宿主日志落盘、真实旧宿主回退（单测只覆盖路由/白名单/限流/日志格式）。

### 6.30 上下文注入标签 `sourceLabel` 与能力位（v3.3.2，issue #191）

**用途**：手机端普通模式把系统注入（skill 内容、指令文件变更、跨会话召回）呈现为**原位独立折叠行**，并在标题上说明「这是上下文注入 / 跨会话召回」与**生产者短名**；不再只剩 `sourceKind` 粗分类或裸类型名（#188 调研 M1/M2，裁决 note 4327 Q1–Q4）。DSH 侧同语义：标题按角色选「上下文注入 / 跨会话召回」，右侧是生产者标签。

- **唯一新增字段（C1）**：`user/message.data.sourceLabel?: string` 与 `developer/message.data.sourceLabel?: string`。
  - **派生来源**（宿主从 `message.source` 白名单派生，客户端不解析原始 source）：

    | `source.kind` | 标签来源 | 示例 |
    |---|---|---|
    | `agent-instructions` | `changes[].path`（同一文件多 scope 去重，按出现顺序用 `、` 连接） | `AGENTS.md、.dsh/AGENTS.md` |
    | `skill-invocation` | `name` | `gitlab-api` |
    | `session-reference` | `references[].label`（多个用 `、` 连接） | `上一轮排障` |
    | `tool-registry` | **不发**（工具变更走既有 `toolChanges`，见 §3.6 / §6.24） | — |
    | 其它 kind（`plugin` / `tool` / `model` / `system-prompt` / `runtime-context` / …） | **不发** | — |

  - **长度/形状**：非空且 ≤120 字符、无 C0/DEL 控制字符；**超长或含控制字符 → 整个字段省略**（不截断、不猜测）。派生所需字段缺失/类型异常/空段同样整字段省略。
  - **不下发**：`form` 原文、`references`/`changes` 数组、`source` 对象、消息正文增量；`user/message.text` 的 2000 字符 clamp 与 `developer/message` 的 opaque fail-closed（无原始载荷、无详情指针）全部不变。
- **能力位（C2）**：bootstrap 与 SSE `hello` 的 `capabilities.contextInjection = { "version": 1, "producers": ["agent-instructions", "skill-invocation", "session-reference"] }`，两处同判据、同形状。App 仅在 `version >= 1` 且来源 kind 在 `producers` 内时使用 `sourceLabel`；版本缺失/<1、`producers` 非字符串数组或字段异常 → 视为不支持（整项忽略）。
- **App 呈现（#188 切片 1/2 形态）**：注入行保持**原位独立折叠行**、默认折叠、**无正文**；标题 = `上下文注入 · <sourceLabel>`（`session-reference` 为 `跨会话召回 · <sourceLabel>`）。opaque `developer/message` 在普通模式走该行（不出现裸类型名），调试模式仍渲染原始事件卡；`toolChanges` 工具变更行不变。
- **可见面变更（#188 note 4327 Q1，取代 issue #101 的隐藏决定）**：普通模式下 `agent-instructions` / `skill-invocation` / `session-reference` 三类**非 trigger 注入**由「整条隐藏」改为「可见、默认折叠、无正文」（标题行只表达角色 + 生产者短名；不展开正文、不加载详情、不显示图片/文件）。`plugin` / `tool` / `runtime-context` 等白名单外注入仍整条隐藏；`agent-message` / `team-message` 触发卡不变。**这不是载荷可见面的扩大**：#184 的 64 项 / 300 字符 / 控制字符降级、`/event-detail` fail-closed、正文 2000 字符 clamp 全部原样；调试模式仍可审阅正文与原始事件。
- **双向降级**：
  - 旧宿主（无能力位、无 `sourceLabel`）→ App 回退 `sourceKind` 粗标签（如「系统指令注入」）/ 固定「上下文注入」标题，不崩、不出现空行；
  - 旧 App（不认识该字段）→ 忽略 `sourceLabel` 与能力位，行为与今天完全一致；
  - 新增字段/能力位**本身**不扩大可见面（它们只影响标题上的生产者短名）；普通模式可见面的唯一变更来自上面 Q1 的裁定。#184 的 64 项 / 300 字符 / 控制字符降级与 `/event-detail` fail-closed 原样保留。
- **契约自检**：`tools/gates/timeline-contract-check.mjs` 覆盖白名单派生、120 字符边界、控制字符、形状异常整字段省略、opaque 只增 `sourceLabel`、能力位同形与 SSE hello；宿主 `node --test` 另有等价用例。
- **未验证**：真机视觉、DSH Web 截图基准（#188 Q6 待用户提供）。

### 6.31 GET /m/api/voice/catalog（语音识别方式能力投影，v3.3.2 契约补记，issue #192；#196 原因细分）

**用途**：手机端「语音识别方式」（系统 / 电脑端本地 / DeepSeek 云端）的权威能力投影：录音上限、音频格式、每个 provider 的准备状态、云端凭据是否存在。只读，不 prepare、不下载、不转写、不写 profile。

- **方法/鉴权**：仅 `GET`；走全局 `/m/api` 鉴权门（`x-mobile-token`/cookie）。非 GET → 405。
- **正常形状（宿主启用了 `speechToText`）**：与 issue #181 契约 `docs/history/181-voice-contract-20261201.md` §4.2 完全一致：

  ```json
  {
    "ok": true,
    "supported": true,
    "maxAudioBytes": 4194304,
    "maxDurationSeconds": 120,
    "audioFormat": {"container":"wav","codec":"pcm16","sampleRate":16000,"channels":1,"bitsPerSample":16},
    "providers": [
      {"id":"sensevoice-local","name":"SenseVoiceSmall (INT8)","location":"host-local","languages":["auto","zh","en"],"preparation":"ready","configured":true},
      {"id":"deepseek-cloud","name":"DeepSeek ASR (cloud)","location":"cloud","languages":["auto","zh"],"preparation":"","configured":true}
    ]
  }
  ```

- **无 `speechToText` 的宿主（issue #192：不再返回 503；#196：原因细分）**：仍返回 `200` + `ok:true` 的**可用子集**。云端 provider 与宿主本地语音栈无关（它只走电脑端解析的 Key → DeepSeek HTTP ASR），因此必须继续可见；host-local 以 `available:false` + 稳定 `reason` 显式标记不可用（**绝不伪造为可用或「需准备」**）。`reason` 取值由 profile 的 `dsh.profile.bundles` 声明判定（见下方字段纪律）：

  ```json
  {
    "ok": true,
    "supported": true,
    "maxAudioBytes": 4194304,
    "maxDurationSeconds": 120,
    "audioFormat": {"container":"wav","codec":"pcm16","sampleRate":16000,"channels":1,"bitsPerSample":16},
    "providers": [
      {"id":"deepseek-cloud","name":"DeepSeek ASR (cloud)","location":"cloud","languages":["auto","zh","en","yue","ja","ko"],"preparation":"ready","configured":true},
      {"id":"sensevoice-local","name":"SenseVoice (host-local)","location":"host-local","languages":[],"preparation":"","available":false,"reason":"voice-input-bundle-pending-restart"}
    ]
  }
  ```

  字段纪律：
  - `available`/`reason` 是**纯增量**字段：只在宿主明确标记不可用时出现；旧 App 忽略即可（仍按 provider 是否存在 + `preparation` 推导，不会崩）。形状不变（不新增字段名）。
  - `reason` 只允许 `lib/voice/voice-capabilities.js` 的稳定原因码，不含路径、凭据或底层错误原文：

    | `reason` | 含义 | 用户可操作项 |
    |---|---|---|
    | `voice-input-bundle-disabled` | 当前 profile 的 `dsh.profile.bundles` **未声明** `@deepseek-ai/dsh-experimental-voice-input-bundle` | 到电脑端插件管理启用该实验性 bundle |
    | `voice-input-bundle-pending-restart` | bundle **已声明**，但 `speechToText` 服务不存在（进程启动时尚未加载） | 重启电脑端 DSH 后生效 |
    | `speech-service-missing` | 无法判定 bundle 状态（profile `package.json` 读取/解析失败、`bundles` 形状异常、无 `profileContext`），或旧宿主 | 保持 #192 语义的通用「未启用语音服务」提示 |
    | `provider-unprepared` / 既有 `preparation` | 服务已加载，host-local provider 存在但未 ready/standby | 复用既有 prepare/进度/失败重试引导（本端点不新增字段） |

  - 判定**只读**当前活跃 profile 的 `package.json`（`profileContext.dir`）里的 `dsh.profile.bundles`：不写 profile、不 import/加载/探测该 bundle、不读凭据；任何异常一律 fail-closed 回 `speech-service-missing`。bundle 声明变更后需重启宿主才可能改变 `speechToText` 是否存在，因此「待重启」是稳态而非短暂抖动。
  - `configured` 仍只对**可用**的云端 provider 有意义（只探 Key 存在性，绝不返回 Key）；不可用 provider 不带 `configured`。
  - `supported:true` 表示「宿主成功投影了可用子集」，**不代表** host-local 可用；App 必须以每个 provider 的 `available`/`preparation` 为准。
  - App 呈现（#196）：设置页「语音识别方式」与语音面板把上述状态映射成可操作文案——未启用 →「在电脑端插件管理启用 `@deepseek-ai/dsh-experimental-voice-input-bundle`」；待重启 →「已启用但未生效：重启电脑端 DSH 后可用」；模型未准备 → 既有 prepare 引导；就绪 → 正常可选。**不自动切换方式**，云端仍是默认（#194）。
- **转写（无 `speechToText` 时）**：`POST /m/api/voice/transcribe` 仍要求显式 `providerId`；`deepseek-cloud` 由 adapter **直连** provider（不经过 `speechController`），校验顺序、体限、canonical WAV、并发闸门与错误码完全不变。host-local 在缺 controller 时仍 `503 speech-service-missing`（fail-closed）。
- **`prepare` / `prepare/cancel`**：仍要求宿主 `speechController`；缺服务 → `503 speech-service-missing`（云端本就不可准备，返回 400 `provider-not-preparable` 的前提是有 controller）。
- **不再周期性重试**：App 侧对 catalog 失败做退避（失败后在窗口内复用缓存失败态；进入设置/语音面板或用户手动「刷新状态」才 `force` 现取），同一失败只在状态变化时记一条 WARN，重复失败降为 debug。旧宿主（无该端点 / 旧形状）仍 fail-closed 降级，不崩。
- **安全边界不变**：Key 只在电脑端解析并只出现在上游 `Authorization` 头；音频不落盘、不写会话事件；云端仍必须用户显式同意后才发起（计费提示保留）。catalog 响应与日志均不含 Key、音频、转写文本、路径或上游原文；#196 的 bundle 判定只多读一个 profile `package.json`，不新增写操作。
- **未验证**：#196 四态中的「启用 bundle 后真实重启宿主 → `speechToText` 加载 → host-local 转为可用」链路、SenseVoice 模型真实下载/识别，以及真机文案呈现；真实「无 speechToText 宿主 + 已配置 Key + 手机录音 → 云端转写」与真实 DeepSeek 计费调用亦未验证。本契约由宿主/App 单测覆盖（假 profile 目录/假 ctx 与假宿主投影）。

### 6.32 智能体团队（Team）模式与能力位（v3.4，GitLab #200 / 上游 F4）

> 上游 `@deepseek-ai/dsh-agent-team` 把「使用智能体团队」做成**根会话级**选择：开关写在根会话日志的必读事件 `team/mode` 里，选择控制整棵子代理树的任务工具与 Team 提示词。插件只做**透出 + 透传**，不自己实现 Team，也不在 App 侧按 `turn/end` 或子代理事件猜测。本 fork 通过上游 `eafd991`（团队开关部分；同提交的通知部分由 #199 吸收）与 `4a106e6`（子代理会话不下发）补入。

**能力位（`/m/api/bootstrap` 与 SSE `hello` 的 `capabilities`，同判据同形状）**

```json
{ "teamMode": { "supported": true, "readable": true, "writable": true } }
```

- `readable` = 宿主注册了 `agentTeam` 会话投影（**活动的投影注册**）。宿主 0.2.x 的 `sessionProjections.registrations.has(key)` 与 0.3.0 的 `viewCells` 形状不同（`{def,cells,refs}`，只认数值正计数），插件按形状探测、不按版本门禁；字段级细节与降级规则见[兼容性说明 §2.1](09-compatibility.md)；
- `writable` = 宿主存在 `ctx.agentTeams.setEnabled`；
- `supported = readable && writable`。**只有一边时 `supported=false`**：只有服务读不到当前值，只有投影则开关点了没反应，都会让 App 渲染假开关（ADR 0017：按能力探测，不按宿主版本推断）。
- 旧插件不下发该键 → 新 App 一律隐藏入口；旧 App 忽略该键，行为不变。

**读：`config.teamMode`（`GET /m/api/session-config`）**

| 字段 | 类型 | 说明 |
|---|---|---|
| `supported` | boolean | 恒为 `true`（对象只在支持时出现） |
| `enabled` | boolean | 根会话当前选择 |
| `tasks` | int | 任务板上**未删除**任务数（已完成/进行中/待处理都算） |
| `failure` | string? | 投影报告的持久化失败（`agentTeam.failure`），有值时任务板可能停在最后一个有效状态 |
| `source` | string | 值从哪来：`projection`（活会话）/ `event`（休眠会话折叠到显式 `team/mode`）/ `task-board`（休眠会话无显式选择，但历史任务使其视为开启） |

- 活会话：读 `agentTeam` 投影，`enabled` 是内核回放日志后的权威值；投影尚未算出时 `teamMode` 为 `null`，不冒充「已关闭」。
- **子代理会话**（活会话 `header.origin === "subagent"`）：插件直接不下发 `teamMode`。休眠子代理会话在插件侧没有 header 可判，由 App 按会话 `origin` 二次校验兜住；**用户 fork 出来的会话只带 `parentSession`、没有 `origin`，它是新的根，照常可切换**。
- 休眠会话（`sessions.get` 未命中）：用与配置折叠**同一份** `readSession()` 事件折叠，规则与内核一致（显式 `team/mode` 优先；无显式选择时，有未删除任务即视为开启），不额外读一次日志。事件折叠失败（seeded 缺陷等）→ `teamMode` 保持 `null`，不冒充已关闭。
- 读写能力缺失（旧宿主 / 只装了一半）→ `teamMode` 为 `null`。

**写：`POST /m/api/session-config { sessionId, teamEnabled }`**

```json
{ "sessionId": "session-abc", "teamEnabled": true }
```

- 走内核 `ctx.agentTeams.setEnabled(agent, enabled)`（与 PC 端 `remote.agentTeams.setEnabled`、代理面板 `POST /m/api/team` 同一方法），**不**直接追加 `team/mode` 事件；
- 内核要求**活着的根 Agent**：休眠会话先走与 `/send`、`/commands` 同一条 `agents.resume` 路径（带折叠出的模型，避免恢复时静默降级），再切换；恢复不出来 → `409 session-not-live`；
- 子代理会话由内核判定并拒绝（`TEAM_NOT_ROOT` 等错误码原样透传）；
- 与 `POST /m/api/team`（§6.14 代理面板）共用同一把进程内 pending 锁：任一路径在写时，另一路径返回 `409 team-pending`，避免两个入口互相覆盖状态；
- GitLab #206：与模型/权限字段组合提交时，该端点先完成全部预检（含本节的类型/能力/pending 锁与休眠恢复）再写任何字段；预检失败返回 `400`/`422`/`409`，请求里的模型/权限变更不会生效（详见 §6.4）；
- 响应体与 GET 同形（`{ ok, sessionId, config }`），切换后即可看到新的 `config.teamMode`。

**与代理面板（`/m/api/team`，issue #142）的划界（#200 取舍）**

| | 会话级团队开关（本节） | 代理面板「团队」（§6.14） |
|---|---|---|
| 位置 | 模型与权限抽屉 → 模型与推理 Tab | 代理面板 → 团队 Tab |
| 职责 | 只切换「当前根会话是否启用团队模式」 | 代理/子代理树、成员状态、共享任务板摘要与团队开关 |
| 读模型 | `config.teamMode`（投影：enabled/tasks/failure） | `team`（supported/root/live/lock/pending/members/tasks 等完整状态） |
| 写通道 | `POST /session-config { teamEnabled }` | `POST /team { enabled }` |
| 休眠会话 | 先恢复再切换（同一 `/send` 路径） | 显式 `409 team-session-offline`（面板只操作活会话） |

两个入口写的是**同一个内核选择**（`agentTeams.setEnabled`），因此不会出现两套状态；客户端均不做乐观更新，写完重新读权威投影。会话级开关只提供最小操作，不复制代理面板的成员/任务视图；代理面板仍是代理与子代理树（含任务板）的唯一入口。

**App 呈现**

- 模型与权限抽屉的「模型与推理」Tab 底部显示「智能体团队」开关（独立 `TeamModeSwitch` widget）；不支持/无投影（`teamMode` 为 `null`）时整块隐藏；
- 子代理会话（只认 `origin === "subagent"`）隐藏；fork 会话照常显示；
- 新建会话草稿不提供团队开关（内核在创建时决定默认）；
- 切换走 `POST /m/api/session-config`，值只认插件回传的投影，不做乐观更新；失败时开关保持原状并 toast 报错。

**错误码**

| code | HTTP | 含义 |
|---|---|---|
| `team-mode-unsupported` | 422 | 宿主未装/未启用 agent-team 插件（能力位 `supported=false`） |
| `session-not-live` | 409 | 会话唤醒失败，先发一条消息再切换 |
| `team-pending` | 409 | 另一个团队写入（会话开关或代理面板）正在进行 |
| `team-mode-failed` | 400/502 | 内核拒绝或持久化失败（`TEAM_*` 原码优先，`message` 已脱敏） |
| `bad-request` | 400 | `teamEnabled` 不是布尔值 |

**与 PC 端的行为差异（刻意）**

- PC 端关闭 Team 且当前模型有 `lastUsed` 时会弹「关闭确认」浮层；移动端会话开关不弹第二层确认，改为开关 + 一行说明（代理面板的停用确认仍保留）。这是交互取舍，不是契约差异。
- 会话级抽屉里团队开关是**当前会话**的即时生效路径，不进入新建草稿。

**双向降级**

- 旧宿主（无 `teamMode` 能力位/字段）→ App 隐藏开关，不报错、不发请求；
- 旧 App（不认识 `teamEnabled`/`teamMode`）→ 忽略未知字段，`POST` 不带该字段时行为与今天完全一致；
- 能力只有一半（只读或只写）→ `supported=false`，App 隐藏入口。

> 验证：`test/team-mode.test.mjs`（能力位三态、投影归一、事件折叠与任务去重、活/休眠/子代理读、活/休眠写、422/400/409 与内核错误码透传）、`dsh-mobile-app/test/team_mode_test.dart`（解析降级、抽屉显隐、子代理/fork/新建草稿、失败提示）。未验证：真实宿主启用 agent-team 插件后的实际 `setEnabled` 链路与真机视觉（需真机）。


### 6.33 会话文件浏览·关联检出（GitLab #233，只读增量协议）

**目的**：会话文件浏览页可在「关联检出」之间切换只读查看——当前会话工作目录（cwd 根）+ 该 Git 仓库的主检出 + 全部已登记链接工作树（允许仓库外路径，如 `dsh-mobile-remote-worktrees/*`、`.agents/worktrees/*`）。只改变文件浏览视图：不改会话 cwd/Git 导航/上下文抽屉/本地或宿主偏好；不提供新建/删除 worktree 或写操作。

**能力位**：`capabilities.files.checkoutRoots = 1`（与 `version/sessionRelative/imagePreview` 同对象，bootstrap 与 SSE hello 共用）。仅 Linux + procfs + `O_NOFOLLOW`/`O_DIRECTORY` 平台宣告；其它平台不宣告且四个新端点均 `503 file-roots-unavailable`（不宣告也不开放）。App 同时要求 `files.sessionRelative` 才进入新读链；旧宿主（缺失能力位）不探测 `/api/file-roots`，保持旧单根行为。

#### 6.33.1 根发现与根 id（服务端 `lib/session/session-file-roots.js`）

- **会话解析**沿用 `/files`：`sessionId` 必填唯一；`agents.session` → `sessions` → `sessionQuery`/`loadDormantSession`（`snapshot.session/header.cwd`）；错误沿用 `session-not-found` / `session-corrupt` / `session-read-failed` / `workspace-not-found`。cwd 必须 canonicalize 为目录且可读可遍历；当前不可用直接报错，不找其它仓库替代。
- **宿主可信 Git**：`execFile`（`shell:false`、固定参数；清理 `GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR/GIT_INDEX_FILE/GIT_OBJECT_DIRECTORY/GIT_ALTERNATE_OBJECT_DIRECTORIES/GIT_CONFIG*/GIT_TRACE*` 等覆盖；`--no-pager`、`-c core.fsmonitor=false`、`-c core.quotepath=false`、`--no-optional-locks`；不绕过 `safe.directory`）。命令：`rev-parse --show-toplevel`、`rev-parse --path-format=absolute --git-common-dir`、`worktree list --porcelain -z`、候选复核的 `rev-parse` 两条。单条 2s / 1MiB；发现总预算 6s、并发 ≤4；同会话同一轮在途发现合并（不缓存已完成列表，避免过期授权）；等待方全部取消时终止子进程；错误与日志不含原始路径/Git stderr/异常。
- **porcelain 解析**：NUL 字段、空字段分记录、以 `\0\0` 收尾；拒截断/畸形/未知字段/重复键/替换字符。首记录为主检出（`bare` 跳过且不把下一条提升为主检出），其余为 linked；跳 `prunable`/缺失/不可读；`locked` 可读保留；`branch` 去 `refs/heads/` 前缀；`detached` 为单标志。
- **候选校验**：只把 Git 元数据登记当候选；逐根真实目录（根末端符号链接拒绝）、可读可遍历；从候选重查 `show-toplevel == 候选` 且 `common-dir` 同源；主根 `.git` 必须是 common dir；linked 的 `.git` 文件必须指向 `common/worktrees` 的直接真实子目录且该目录 `gitdir` 回指候选 `.git`（拒伪登记/子目录冒充/元数据链接重定向）；当前 checkout top 必须有匹配登记。非 Git/裸仓/畸形/校验失败时列表只返回 cwd 根，不报错。
- **顺序与展示**：cwd 根 → 不同主根 → 其它按 `git worktree list` 输出顺序；按真实路径/目录身份去重；`name` = basename 过滤控制字符（空名回退 `/`）。**顺序号由 App 生成**：同名且同分支状态（`branch` 相同或同为 detached）按服务端顺序追加 ` (2)`/` (3)`；服务端返回原始 `name`，避免双重编号。响应不回传其它根的绝对路径。
- **根 id（选择器，不是授权令牌）**：cwd 根固定保留字 `cwd`；其它根 = `base64url(SHA256(JSON.stringify(["dsh-file-root",1,sessionId,cwd真实路径,cwd dev,cwd ino,common真实路径,根真实路径,根 dev,根 ino,gitdir])))`（不含分支/序号）。服务端不解码 id 为路径、不落永久授权表；**每次读取都重解会话并重新核验成员资格**：`rootId=cwd` 只重验会话 cwd；其它 rootId 重新发现并只对「目标 + 当前」做全量校验（不逐根启动 Git）。跨会话、移除、换仓、重建、不可读或未知 id 统一 `404 file-root-unavailable`。

#### 6.33.2 端点（均只读；认证沿用；前缀 `/m/api`）

通用约定：查询参数仅允许白名单键，重复键或未知键 → `400 bad-request`；缺必填字段 → `400 bad-request`；写方法（POST/PUT/DELETE/PATCH 等）→ `405 method-not-allowed`。`GET /file-roots` 与 `GET /session-directories` 仅 GET；`/session-files`、`/session-image` 支持 GET/HEAD。

| 端点 | 参数 | 成功响应 |
|---|---|---|
| `GET /file-roots` | `sessionId` | `{ok:true, roots:[{id,name,kind:'cwd'|'main'|'linked',current,branch?,detached}]}`。唯一 `current` 为 cwd 根（`id:"cwd"`）；不回传其它绝对路径。发现失败（超时/非 Git/畸形）只返回 cwd 根（200，不报错） |
| `GET /session-directories` | `sessionId, rootId, path?（顶层空串）, includeHidden?` | `{ok:true, path, parent, dirs, files, fileEntries}`：复用 `/directories` 条目字段/排序（`localeCompare zh-CN`）/大小/mtime/MIME/隐藏开关；`path/parent/条目` 均根相对、分隔符 `/`，顶层 `parent:null`；不枚举主机盘符；`.git` 永远排除 |
| `GET/HEAD /session-files` | `sessionId, rootId, path（非空）` | 与 `/files` 共用校验后**同一 fd** 的响应：`content-type/length/disposition`、`etag`（size-mtime-ctime）、`last-modified`、`accept-ranges: bytes`、`cache-control: no-store`、`connection: close`；`Range`/`If-Range`（不匹配回 200 完整内容）/`If-None-Match` 304/`206`/`416`/`HEAD`。**不发主机绝对路径** |
| `GET/HEAD /session-image` | `sessionId, rootId, path（非空）` | 复用 `/workspace-image` 已授权后的类型（扩展名白名单 + magic 嗅探，按内容声明）/尺寸/像素/大小限制与响应头（强 ETag、`private,max-age=86400`、`nosniff`、304/HEAD）；**不接受 `consentId`**（未知参数 `400`），不进入聊天外部图片授权链 |

稳定错误码：路径守卫失败 `403 path-outside-workspace`；普通文件缺失 `404 file-not-found`；非普通文件 `400 not-a-file`；目录缺失/不可读 `404 directory-not-found`、非目录 `400 not-a-directory`；图片不存在 `404 image-not-found`、类型不支持 `415 unsupported-image-type`、超限 `413 image-too-large`；根失效 `404 file-root-unavailable`；发现临时不可用 `503 file-roots-unavailable`；平台不支持 `503 file-roots-unavailable`。错误体不包含路径/Git stderr/异常原文。

#### 6.33.3 路径守卫与句柄绑定（Linux）

- **URL 只解码一次**（`URLSearchParams`）；解码后仍含残余编码的分隔符/点/百分号/控制字符（如 `%2e`、`%2f`、`%252e`）一律拒绝。
- 禁止：NUL、绝对路径、盘符、UNC、反斜杠、冒号、空段、`.`/`..`、`.git` 任一段（含大小写与 Windows 尾点/空格别名）；**不得先 normalize 消去危险段**；用 `path.relative` 段边界校验包含关系，不用字符串前缀。
- 只允许所选 canonical root；**逐段 lstat 拒符号链接/junction**（目录列表也不跟随链接取属性，符号链接条目直接不列出）；`realpath` 复核包含并排除 `.git`。隐藏文件开关只影响列表过滤，`.git` 永远禁止。
- 文件读取与图片读取复用句柄守卫（`openVerifiedContainedFile` 同源约束）：从根目录 fd 起逐段用 `/proc/self/fd/<parent>/<seg>` + `O_NOFOLLOW|O_DIRECTORY` 打开并校验身份/实际路径，末段 `O_NOFOLLOW|O_NONBLOCK` 打开、`fstat` 必须普通文件、打开 fd 的真实路径与身份复核；流式读取绑定同一 fd。目录列举同样绑定已验证目录 fd（`/proc/self/fd/N` 枚举、子项 nofollow、回包前复验身份/路径）。换向/身份不符/无法验证一律拒绝。
- 平台不支持可靠句柄校验（非 Linux、无 procfs、无 `O_NOFOLLOW`/`O_DIRECTORY`）时：不宣告 `checkoutRoots` 能力位，四个端点返回 `503 file-roots-unavailable`，不回退为路径读取。**#278 C 的 Windows/macOS 原生句柄只作用于 legacy `/workspace-image`（含 consent），不改变本节 `/session-image` / checkout roots 的 Linux-only 门禁。**

#### 6.33.4 旧路由隔离与兼容

- 旧 `/directories`（含 `POST` 建目录）、`/files`（含历史绝对路径与 #204 header 分支、`x-mobile-files-absolute`）、`/workspace-image`（含 consent 申请/校验）**不扩权、不接 `rootId`**：带 `rootId`（查询参数；POST 目录/consent 的 JSON body 字段亦拒绝）→ `400 bad-request`。
- 旧 App 无能力位继续走旧协议；新 App 连旧宿主（无 `checkoutRoots`）不发新请求、保持旧单根行为；新 App 在新宿主上只用 `/api/session-*`，**绝不回落旧端点/绝对路径兜底**。
- 聊天、产出物（`/turn-file`）、Git 只读接口、目录选择器的 `/directories` 不迁移。

#### 6.33.5 App 读链、状态机与本地模型（摘要）

- `api.dart`：解析 `files.checkoutRoots === 1`；独立构造 `/file-roots`、`/session-directories`、`/session-files`（`downloadFilePrefix/ToFile` 新增 `rootId`，与 `absolutePathCompat` 互斥）、`/session-image`。
- `session_file_roots.dart`：根 DTO（严格解析，整表非法则保持旧根列表）、展示名顺序号、`SessionFilePickTarget`（cwd 根 → cwd 绝对路径交宿主转仓库相对；main/linked → 检出相对路径）、`BrowseTarget`。
- `session_files_controller.dart`：分离会话 cwd 展示与 `{rootId, relativePath}`；启动默认 cwd 根；切换根清预览/面包屑/目录/错误并加载新根顶层；刷新重列根、保留仍在的 token 与相对目录、预览刷新绑定原根；请求代号 + 当前 session/root/路径比对丢弃迟到响应；非 cwd 根 `404 file-root-unavailable/workspace-not-found` 时清状态、回退 cwd 顶层 + 提示一次、绝不重放原文件；网络/5xx 保留所选根可重试；`dispose` 清空内存状态、不写偏好/上下文/会话 cwd。
- `screens/session_files_screen.dart`：根数 >1 显示全宽切换字段 + 内联列表（非弹层；面板限高约屏高 50% 内部滚动）；仅显示 DTO 的 `name/branch/detached/current`（不显示/不拼绝对路径）；「当前」徽标= `current` 根（列表始终标；字段仅当前根时标）；选中=勾选 + `brandSoft`；查看非当前根显示只读提示点名会话目录；失效回退错误条 `“根名”已不可用，已回到会话目录` + `重试`；`textScale>=1.3` 时列表「当前」徽标移到分支下方；系统返回先收面板；选择模式同一控件，返回所选检出相对仓库根路径（cwd 根保留绝对路径转换），无法映射则禁确认并提示。
- 下载：`ResumableDownloads` 记录 v2 按 `{hostId, sessionId, rootId, relativePath}` 生成存储键/元数据；`SessionFileDownloadController.startRoot` 捕获同一坐标元组，暂停/重试/Range/If-Range 沿用该元组；切根不改写在途任务；`ETag` 绑定根与文件版本（跨根不共享断点，If-Range 不匹配 → 200 重置）；旧 v1 无根记录只按旧 cwd 包含规则升级恢复（`legacyResumePath`），请求仍走新端点，不推断为外部根。
- 图片预览：`/session-image` 按 `rootId + 根相对路径` 读取；图片缓存键加入 rootId 隔离；查看器失根（`file-root-unavailable`）通知父页回退会话目录顶层并提示。
- 选择模式（Git 文件历史）：文字/图片确认统一经 `SessionFilePickTarget` 转换；Git 历史入口只按原仓库/原 ref 查询映射后的相对路径（或 cwd 绝对路径），不猜绝对路径、不切分支；选择模式仍不下载。

> 验证（实现交付时）：`test/file-roots-routes.test.mjs`（真实临时 Git：主/外部/嵌套/子目录/空格换行/游离/locked/prunable/裸/非 Git、各端点、路径守卫与双重编码、符号链接、跨会话/移除/伪造 rootId、旧路由拒 rootId、能力位 bootstrap+hello、超时/输出上限/取消、porcelain 严格解析）；`dsh-mobile-app/test/issue233_*`（根 DTO/展示名/选择转换、Api URI、控制器根切换/回退/迟到响应、widget 控件/只读提示/错误条/320+1.5×/2.0×/深色/英文/选择模式/图片失根、根坐标下载/断点隔离/旧断点升级/恢复选择器）。未验证：真实宿主/真机端到端与视觉截图（需真机）；Windows/macOS 平台不宣告（fail-closed）。

### 6.34 电脑端设置只读发现 v2（GitLab #231 / #245 Slice 1；写入扩展见 §6.35）

**范围**：§6.34 记录动态只读发现与能力握手；#246（Slice 2）在此之上加入标量写入 `prepare/mutate` 与写入审计，见 §6.35。旧 `GET/HEAD /m/api/host-settings` 契约（固定白名单只读查看器）保持原样兼容；新端点相对 `${basePath}/api/host-settings/v2`（默认 `/m`）。

| 方法与路径 | 说明 |
|---|---|
| `GET/HEAD /api/host-settings/v2/capabilities` | 能力握手：`{ok:true,contractVersion:2,epoch,policyVersion,features,reasons,limits,host}`；`policyVersion=6` 标识显式版本化读取/写入策略表（`HOST_SETTINGS_V2_POLICY` + #246/#247/#248 写入策略）；`features.dynamicRead` 按当前 `settings.describe` 可用性动态计算；`features.scalarWrite` 按 §6.35 的写入门禁动态计算（CAS + `settings.writable===true` + 审计可用时才是 `true`，否则 `false` 并在 `reasons.scalarWrite` 给出稳定原因）；`features.structuredWrite` 在实际结构化写能力可用时同步为 `true`（与 scalarWrite 使用同一 CAS/writable/audit 门禁，T9；失败时 `reasons.structuredWrite` 同样给稳定原因）；`features.secretWrite`/`features.credentialWrite` 按 T10 写门禁+传输策略+credentials 服务可用性动态计算（默认 LAN 明文关闭；见 §6.37），并在顶层附加 `secretWrite:{enabled,optedIn,secureTransport,transport}` 与 `credentialWrite:{...}` 状态；`auditRead` 由审计存储可用性决定（审计可用即 `true`，独立于设置写能力与安全传输，见 §6.38.1）。旧宿主/无设置服务时仍 200，`dynamicRead:false` 并给稳定 `reasons.dynamicRead`（`settings-service-missing` / `settings-describe-unavailable` / `settings-describe-threw` / `settings-describe-shape-invalid`）。 |
| `GET/HEAD /api/host-settings/v2/namespaces?limit=50&cursor=…` | 目录：`{ok:true,contractVersion:2,epoch,generatedAt,items,nextCursor}`。动态发现所有可 `describe({redactSecrets:true})` 的 volatile 命名空间（含 `autoGenerate:false`），按 `ns` 稳定排序；`limit` 1–100（默认 50），游标不透明、带 HMAC 且绑定 `epoch`，篡改/换实例/非法 limit → 400。每个 item：`ns,title,revision,autoGenerate,applies,editor,desktopUi,readOnlyReason?,fieldCount,overrideCount,deltaCount`；不含配置值。`overrideCount`/`deltaCount` 为 contractVersion 2 附加字段，由与 `describe` 相同的字段投影推导：`overrideCount`=覆盖计数、`deltaCount`=来源为 user/inherited 的字段计数（**来源口径，不等于值差异**；App 筛选标签用「有覆盖/继承」），不是写授权。`editor`：`dynamic` / `dedicated`（`llm.*.settingsNs` + `permission`、`agent-preset-registry/agent-presets`、`plugin-market`）/ `desktop`；`desktopUi` 只在明确已知自定义桌面页时为 `known`，未知/纯 React/仅 `autoGenerate:false` 为 `unknown`，不伪造页面条目。 |
| `GET/HEAD /api/host-settings/v2/describe?ns=…` | 详情：`{ok:true,contractVersion:2,view}`。`ns` 必须与当前目录精确匹配；不存在 → 404 `namespace-gone`；重复描述符 → 409 `namespace-ambiguous`；缺 ns → 400 `bad-request`。`view` 含 `epoch,policyVersion,ns,title,revision,autoGenerate,applies,editor,desktopUi,complete,readOnlyReason?,fields[]`。`complete` 仅在全部字段结构投影完整时才是 `true`；出现 hidden/业务对象/策略拒绝/未知形状/未知角色/超限/值擦除/默认值或继承值清洗失败/层缺失或非法/对象层形状不符时为 `false`（`readOnlyReason:"projection-incomplete"` 或专用页原因）；根 `meta.hidden:true` → `complete:false, fields:[], readOnlyReason:"hidden-root"` 且不使用动态根标题。**`complete:true` 只是投影完整诊断，不是写授权**：写入必须通过 §6.35 的 capability、字段级 policy、prepare 票据/确认与审计门禁；不得以 `complete` 单独放行写入。 |
| `POST /api/host-settings/v2/prepare` / `POST /api/host-settings/v2/mutate` | T8/T9 通用单 ns 标量/结构化 set/unset（§6.35/§6.36）；不得提交 role=secret/credential-ref 字段（403 `policy-denied`）。 |
| `POST /api/host-settings/v2/secret` / `POST /api/host-settings/v2/credential` | T10 config secret / credential-ref 单槽只写替换/清除；无 ticket 调用为预检（返回短期票据/强确认/风险），带 ticket+confirmation:"strong" 为提交；请求体 `slot:{fieldId,op,value?}`（或 `ops` 单元素），`channel` 省略或与端点一致；成功返回 `{requestId,result:"applied",fieldId,configured,effect,revision?,...}`，绝不返回值/ref/掩码；错误 400/401/403/409/413/415/422/429/503 与 §6.35 同形（见 §6.37）。 |

**鉴权与传输**：沿用既有 Host/Origin、口令失败桶与跨站防护；v2 额外要求显式有效 `x-mobile-token` 头（仅 Cookie 不通过，401 `auth-required`）。所有 v2 响应 `cache-control: no-store`；仅 GET/HEAD，其他方法 405 `method-not-allowed`；HEAD 无 body。T8/T9 的 `POST /api/host-settings/v2/{prepare,mutate}` 见 §6.35/§6.36；T10 的 `POST /api/host-settings/v2/{secret,credential}` 见 §6.37；T11 审计查询未实现。

**字段投影（安全边界）**：

- 数据源只用宿主 `settings.describe({redactSecrets:true})`；不通过 `get()`、原始 Config 或 patch 文件补齐。投影失败/描述符缺失按命名空间隔离（`complete:false` + 稳定 `readOnlyReason`，`fields:[]`），不返回半份/未脱敏数据。
- **根/字段顺序**：根 `meta.hidden:true` 优先于标题投影与子树展开（固定 `readOnlyReason:"hidden-root"`、空字段、静态标题）；字段级 `hidden`/业务对象/策略拒绝先于 `role=secret/credential-ref` 分支。
- **对象/枚举形状**：object 分支逐层校验 value/base/user 在该路径为普通对象，否则 `shape-mismatch` 只读占位并标 incomplete；union 枚举分支任一 const 分支 `hidden`/`secret`/`credential-ref`/未知角色或值/标签未通过安全校验，整字段降级 `policy-denied`（`unionBranchPolicy`）并标 incomplete，不输出 options/值。
- `Field`：`fieldId`（不透明、绑定 `epoch/ns/revision/schema/policy/路径`，同快照重读稳定）、`path`（段数组；动态账号名/敏感 dict 键匿名成 `*`）、`kind`（`string/integer/number/boolean/enum/object/dict/array/union/unsupported`）、`role`（`plain/secret/credential-ref`）、`title/description`（纯文本、去控制字符/标签、截长）、`constraints`/`options`、`value/defaultValue/inheritedValue`、`source`（`user/inherited/default/unknown`）、`hasUserOverride`（容器为子字段聚合）、`hidden`、`businessObject`、`readable`、`writable`/`allowedOps`（由 §6.35/§6.36 写策略动态判定；T7 只读投影恒 false/空）、`applies`、`risk`/`riskReasons`/`requiresConfirmation`、`readOnlyReason`、嵌套 `children`/`item`（item 模板携带 constraints/options/defaultValue 供新增项初始化与递归校验）、数组有效长度 `length` 与成员 `present`（仅 value 有效层成员 present:true，分层更长层的已删除/继承项不纳入有效成员）。
- **读取授权先于风险元数据**：`hidden`（`meta.hidden`）、业务对象、拒绝节点在 `role=secret/credential-ref` 分支之前判定；`role=secret,hidden:true` 只返回 hidden 占位（`hidden:true, readable:false`，无 configured/描述/默认/值）；hidden/业务对象/拒绝节点不展开子树、不输出父对象原值。
- `role=secret/credential-ref`：只给 `configured:true/false/null`（未知不是未设置）；省略值/默认/继承/来源/长度/前缀等；不输出原始 description。**状态来源**：secret 的 configured 来自 `describe.secrets` 侧车；credential-ref **不在** 真实 DSH 0.3.0-rc.4 的 secrets 侧车中，其 configured 必须由 `credentials.describe(ref)` 提供：`GET /describe` 路由异步调用 `enrichCredentialView` 按可信映射/允许 ref 补全（直接 reader 投影为 null 未知），绝不使用 `row.secrets` 或 base/user 值猜测。
- **显式版本化策略表（policyVersion=6，closed-world）**：仅对 **ASCII** 键名归一化为纯小写字母数字（折叠大小写/下划线/连字符/分隔符）；非 ASCII/全角/组合字符**不剥除成别名**，直接按未登记键 `policy-denied`/`unclassifiedKey`（`titleπ`/`ｔｉｔｌｅ` 不会与 `title` 碰撞）。随后判显式敏感键集合 + 敏感子串（覆盖旧 `host-settings.js` `DENY_KEY_NAMES` 全部、`apikey`/`accesstoken`/`refreshtoken`/`sessiontoken`/`bearertoken`/`apitoken`/`apikeyenv`/`clientsecret`/`privatekey`/`httpheaders`/`trustedhosts`/`memberaccountids`/`autoreviewdisclosureacknowledged` 等单复数与无分隔符小写拼接；`maxTokens` 例外**仅限 `type:"number"` 的 number/integer 节点**，同名字符串/布尔节点仍按敏感键拒绝）→ 命中即 `readable:false`、`readOnlyReason:"policy-denied"`、`risk:"blocked"`，不返回值/默认/继承/子项；**无法证明安全的未登记静态键也默认拒绝**（`riskReasons:["unclassifiedKey"]`），只有显式安全 allowlist 的静态键可读。自由 `dict`/动态键始终默认拒绝（键匿名不展开、不输出子值/模板；`allowedDynamicDictPaths` 当前为空）。`risk` 元数据不作为放行依据；normal 风险字段才可能可读（未知第三方仍默认 `sensitive`/`strong` 元数据）。
- 字段值：绝对/相对路径、URL、连接串、凭据/引用名样字符串逐字段降级为 `readable:false`（`value-redacted`），同级正常字段不受连坐；动态值 `source` 仅按 own-property 证据判定（user own-property → `user`；base 路径存在 → `inherited`，即使与默认值相等也不按值相等猜 `default`；层缺失/形状非法/证据不足 → `unknown`，非法或缺失 user 层 `hasUserOverride:null`）。
- 标题/描述/枚举标签/根标题统一清洗：去标签/控制字符、截长，并拒绝 URL/路径/凭据/引用名样内容（清洗失败回落静态键/已知标题或空描述），不借元数据带出秘密或引用名。
- 已知约束：本机 `autoGenerate:false` 不等于存在桌面自定义页；`applies` 归一为 `reportedLive`（`live`）/`reloadPlugin`/`restartHost`/`reconnect`/`unknown`。

**App**：设置 → 通用 → 电脑端设置打开 `HostSettingsV2Screen`。T7 只读阶段的入口文案只承诺查看；#246（§6.35）实现标量写入后改为「查看这台电脑的 DSH 设置（普通字段可修改，敏感项需确认）」，旧宿主提示仍只承诺只读查看。先握手 capabilities：`dynamicRead=true` 时展示列表 → 详情；404/405 或明确 `dynamicRead=false` 回退旧 `/api/host-settings` 只读页；401/403/429/网络/5xx 不当作旧宿主。App 写控件以 capabilities 的 `scalarWrite`（标量）与 `structuredWrite`（结构化容器/union）分项授权并叠加字段 `writable/allowedOps`（见 §6.35.5/§6.36）；任一能力为真可解除写能力阻塞，但不使用 `anyWrite` 汇总代替字段级写授权。App 字段模型先判 `hidden`/业务对象/`readable:false`/未知角色/不支持形状，再进入 secret/credential-ref 状态分支；不可用 secret 清空 `description`/`configured`/值/子项/options，保留 `hidden`/`businessObject` 标志且 `readable:false`。详情 404/`namespace-gone` 显示「设置已不可用 / 返回列表」，不误报升级插件；旧宿主回退仅有失败命名空间时仍显示失败卡（不被空态隐藏）；`complete:false` 但仍有可用字段时显示局部字段与部分投影提示。列表/详情支持搜索（只匹配标题/命名空间/字段路径，不搜值/密钥/状态）、全部/已覆盖/有覆盖继承筛选（基于来源计数，不宣称值差异）、加载/空/错误/离线过期/旧宿主降级状态、已知自定义页「电脑端操作」说明与通用提示。`docs/05-test-cases.md` 与 `test/host-settings-v2.test.mjs` / `dsh-mobile-app/test/issue245_host_settings_v2_test.dart` 覆盖只读阶段，写入见 §6.35。


### 6.35 电脑端设置 v2 标量写入（GitLab #246 / #231 Slice 2）

**范围**：单命名空间标量叶字段 `set/unset`（`string/integer/number/boolean/enum`，含静态 object 链下的标量叶），强制 `expectedRevision`、短期 `prepare` 票据、敏感强化确认、审计写入。T9 安全子树结构化整体 set 见 §6.36；**不做**：secret/credential-ref 写（T10）、审计查询 UI（T11），也不回退无 revision 的 `update`/`replace`。

#### 6.35.1 能力门禁（fail-closed）

- `features.scalarWrite=true` 仅当同时满足：`settings.writable === true`、具备**受校验的 CAS mutate**、审计可用；任一不满足 → `false` + `reasons.scalarWrite`（`settings-not-writable` / `mutate-cas-unverified` / `audit-unavailable` / `settings-describe-unavailable` 等）。CAS 校验不使用源码正则作为授权依据：先解包 Cordis 可追踪代理（`Symbol.for("cordis.original")`；代理方法 `toString()` 为 `[native code]` 不可直接判断），仅接受两种可信来源之一：① **已知已核实 DSH `SettingsForms` 实现的完整运行时指纹**（`mutate`/`write` 方法源码 SHA-256 + 构造名 + 参数个数与 `KNOWN_DSH_SETTINGS_FORMS_FINGERPRINTS` 逐字节匹配，仅归一 CRLF；当前已登记 `@deepseek-ai/dsh-settings@0.3.0-rc.4`，夹具见 `test/fixtures/dsh-settings-forms-runtime.json`；打包/压缩/空白/版本变化即指纹不匹配 → fail-closed 只读）；② 宿主运行时显式可信 attestation：推荐 `runtime.settingsWriteAttestation:{contract:"dsh-settings-cas-v1",service}`（或字符串 `"dsh-settings-cas-v1"` + `runtime.settingsWriteAttestedService`），每次能力检查都解包并绑定该服务实例，服务热替换后旧 attestation 重新验证失败 → 只读；若宿主仅注入固定字符串（无实例绑定），须由宿主保证注入可信且生命周期稳定（残余信任边界，本切片无法跨宿主进程强制）。未知实现/关键字/签名伪造一律只读，更新 DSH 需重新采集指纹或由宿主注入 attestation。
- 字段/子树可写（T9 起写授权下沉到目标字段/目标子树，不因同 namespace 无关 blocked/hidden/secret/dict 字段被连带封死；`view.complete` 仍为投影完整性诊断而非全局写门禁）：不是专用页/桌面自定义页/模型提供商等排除入口（`editor!=="dynamic"`、`desktopUi==="known"`、`ns` 以 `llm-` 开头或专用名单）；目标为 `role=plain`、可读、非 hidden/业务对象/策略拒绝/未知形状；仅**静态 object 祖先链**下的标量叶可独立 `writable:true`、`allowedOps:["set","unset"]`（数组内成员不可独立 set/unset，数组编辑只对最外层数组字段整体 set）；安全 object/array 容器整体 `writable:true`、`allowedOps:["set"]`，完整子树证明见 §6.36。
- **动态专用页目录 fail-closed**：`llm.listConfigurableProviders()` 缺失/抛错/非数组视为“目录不可用”，与“空集合”严格区分；prepare/mutate 路由及 mutate 锁内若目录不可用 → 503 `capability-unavailable`（不调用宿主写；mutate 记 rejected 占位审计），绝不沿用锁外旧集合或空数组默认放行；锁内重新解析到新增专用 namespace → 403 `policy-denied`（不能证明非专用则拒绝写）。
- **身份/策略快照性能**：`configEditor.entries()`/`configEditor.load()` 在每个 `namespaces`/`describe`/`prepare`/`mutate` 请求（mutate 在 ns 锁内及其回读）**最多加载一次**，快照传入 `authorizeField`/`resolveWriteIdentity`/`matchTrustedWritePolicy`；已 blocked/明显不可写字段跳过身份解析；禁止跨请求/跨实例持久缓存（每次请求重新采样）。
- 风险/确认：宿主写入策略表（`HOST_SETTINGS_V2_WRITE_POLICY.version=3`）覆盖权限/安全、网络/代理、更新源、路径/URL、headers/凭据、脚本/工具、删除/恢复覆盖等类别。**可信来源必须是显式映射**（`HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY`：可信 bundle 来源 + 具体包名 + entry/ns + 路径模板 + 动作），且必须同时证明：来源在 `profileContext.startedBundles`、`PatchIndex` 的 `index.entry(entryId)` 明确归属 embedded/insert 且按展平 patch 下标映射到该来源 bundle 层，并且该 patch 顶层 `insert` 数组确有同 id/同包名行；`PatchIndex` 缺失/空归属/metadata.insert/非语义 insert/同名覆盖/归属层不符一律 false（不回退递归扫描）；缺任一条件默认 `sensitive`+`strong`（`writeIdentityUnproven`/`packageUnverified`/`thirdPartyUnclassified`）；**仅同 ID entry 的 `options.name` 前缀/同名包/仅出现在 startedBundles 不构成可信证明**。当前登记的可信映射含 `@deepseek-ai/dsh-web-app → action-cards(enabled,set)` 等已知内置入口（专页/桌面页仍排除通用写）。字段/路径动作身份（source、package、rule、pathTemplate、action）纳入 prepare 票据摘要，身份变化后旧票据必须重新 prepare（403 `confirmation-required`）。**所有 unset/恢复继承动作强制 `sensitive`+`strong`**（`unsetOverride`），即使同字段 set 走普通确认；`risk` 元数据不是读/写授权。

#### 6.35.2 端点与错误

| 方法与路径 | 请求 → 响应 |
|---|---|
| `POST /api/host-settings/v2/prepare` | 仅预检范围/策略/风险，不写配置、不调用 mutate、不写审计；成功 `{ok:true,contractVersion:2,ticket,expiresAt,requiredConfirmation:"review"\|"strong",riskReasons:[],revision}`。票据随机 60 秒、一次性、内存保存，绑定认证上下文（token 指纹）、epoch、policyVersion、ns、expectedRevision、channel、requestId、**有序**字段/动作摘要；不含/不接受值。 |
| `POST /api/host-settings/v2/mutate` | 正式提交同信封 + `ticket`、`confirmation`（set 项附同类型 `value`）；成功 `{ok:true,contractVersion:2,requestId,result:"applied",revision,view}`（`view` 为写后重新 describe 的脱敏视图）。写后回读失败仍写成功：`{ok:true,result:"applied",refreshRequired:true}`（无 view）；写已生效但审计终态落盘失败：`503 audit-unavailable` 且 `result:"applied"`（绝不伪报未执行）。 |

- 传输：POST only、显式 `x-mobile-token`（Cookie-only 401）、**严格 JSON 媒体类型**：`Content-Type` 主类型必须精确为 `application/json`（可带参数如 charset；缺失、`text/plain`、`application/json-patch+json` 等一律 415 `not-json`）、请求体上限 65536B（413 `too-large`）、ops 上限 64（413 `too-large`）；每来源 `prepare`/`mutate` 各 20 次/分钟、全局 200 次/分钟（429 `rate-limited` + `Retry-After: 60`）；所有响应 `no-store`。
- 请求信封严格白名单：`epoch,policyVersion,requestId,ns,expectedRevision,channel,ops`（mutate 另 `ticket,confirmation`）；`requestId` 必须为严格 UUID（`8-4-4-4-12` 十六进制，版本/变体位合法），`expectedRevision` 非负整数，`channel:"mutate"`、`ops` 非空；未知键/重复 fieldId/根路径/原型键/祖孙重叠/格式错误 → 400 `malformed`。
- 固定错误体 `{ok:false,contractVersion:2,error,requestId?,fieldErrors?:[{fieldId,code}],latestRevision?,view?,result?,refreshRequired?}`；错误码：
  - 400 `malformed` / 401 `auth-required` / 403 `policy-denied`、`confirmation-required` / 404 `namespace-gone`；
  - 409 `revision-conflict`、`epoch-changed`、`schema-changed`、`request-reused`、`in-progress`；
  - 413 `too-large` / 415 `not-json` / 422 `validation` / 429 `rate-limited` / 503 `capability-unavailable`、`audit-unavailable`、`outcome-unknown`。
- 409 冲突在仍可读时附最新 `latestRevision` 与重新脱敏的 `view`；`latestRevision` 与最新 `view.revision` **同源**（有 view 时取 view.revision，仅无 view 时回退宿主 `actual`）；不要在旧 fieldId 上强写。字段身份失效/未知 fieldId 用 422 `validation` + `fieldErrors:[{fieldId,code:"unknown-field"}]`；不可写/数组成员独立写/专用入口/目标或子树含隐藏/秘密/业务对象/未知形状/额外键 → 403 `policy-denied`（同 namespace 无关不可写字段不连坐安全目标；`view.complete:false` 本身不是拒绝理由）。
- 校验（422）：错类型、越界、step、长度、枚举值不在 options，以及字符串/数字内容安全判定与**读投影同源**（`checkScalarContent`：`scrubScalar` + `isUnsafeScalarString` + trim 后 UTF-16 长度 ≤512；`sk-…`、≥40 令牌、`Server=x;Password=y;`、URL/路径/控制字符/环境变量引用名等均拒绝），任何字段失败整批零写；写入值按读侧规范化（trim）。`fieldErrors` 稳定 code（`invalid-type/out-of-range/invalid-step/too-short/too-long/not-in-enum/invalid-value/unknown-field/not-writable`）。

#### 6.35.3 票据、幂等与原子写

- mutate 在同 ns 串行锁内重新解析动态专用页集合、重新 describe/校验 epoch/policy/revision/字段映射；**一次** `settings.mutate(ns, ops, expectedRevision)`，无跨 ns、无循环多写、无 `update/replace` 回退；写成功后再 describe 生成脱敏 view（不把回读一致当成功依据）。锁内消费票据时重新取时判断 60s 过期（排队超过 TTL 不得接受）。
- 票据在绑定/确认检查通过后消费；错确认、过期、篡改、改字段/动作/requestId、已消费再接新请求 → 403 `confirmation-required`。`requiredConfirmation=strong` 必须提交 `confirmation:"strong"`；normal 可 `"review"`（`"strong"` 亦可）。
- 认证后按 `authContext+epoch+requestId` 防重（内存，进程随机密钥 HMAC 意图摘要，10 分钟/512 条，不落盘不写审计）：执行中同意图 → 409 `in-progress`；完成后同意图重复 → 只回原结果元数据 + `refreshRequired:true`（不重放旧值/view、不再 mutate）；同 requestId 不同意图 → 409 `request-reused`；重启后旧 epoch/票据/去重失效。**预检/确认/校验等未调用宿主写的拒绝释放该 requestId**（允许修正后同 ID 重试，与文档一致）；一旦进入宿主写调用后的成功/冲突/unknown 终态则保留去重拒绝重放。
- 宿主 CAS 错误（`SETTINGS_CONFLICT`）→ 409 `revision-conflict` + 最新 revision/脱敏 view；其它宿主异常/网络中断/无法解析的 5xx → `503 outcome-unknown` + `result:"unknown"`，不自动重试；写后回读失败不改变已生效结论。

#### 6.35.4 写入审计（元数据，不含值）

- 存储：`<profileDir>/mobile-remote/settings-audit/v1.json`（**仅**当前 `profileContext.dir`，不得回退到更新配置/插件更新目录；`mobile-remote/` 与 `settings-audit/` 目录 0700、文件 0600、拒绝符号链接/归属不符/损坏）。锁内读改写、临时文件原子替换 + fsync（目录 fsync 失败同样 fail-closed）。**每次读改前在锁内重新采样目录/文件属性**（符号链接/归属/权限/存在/realpath）：目录固定 dev/ino 复核，审计文件不以跨实例 inode 缓存作不变量，合法的原子替换（dev/ino 变化但属性合法）会被接受；文件消失不得当空存储重建；异常即关闭写。保留最近 **500** 条终态且不超过 **90 天**（先到者；启动、每次读写及每日定时 `cleanup()` 清理），**未完成 pending 不得被留存/数量淘汰**。
- `Audit={id,at,source:"mobile"|"mobileDedicated",ns,fields:[{pathTemplate,action}],result,reasonCode?,revisionBefore?,revisionAfter?,requestId}`；只记录规范化元数据，**不记录值、密钥、引用名、摘要、差异、草稿、动态键或原始异常**；`requestId`/`ns`/路径非法时用安全占位（`invalid`/`unknown`）与匿名路径；不使用原始 IP/自由设备名。
- 生命周期：正式 mutate 在调用宿主前**先持久化 `pending`**（失败则不写并返回 503 `audit-unavailable`）；成功后更新同一记录为 `applied`（附 revisionAfter）；已知拒绝/校验失败/冲突/宿主异常分别写 `rejected`/`validation-failed`/`conflict`/`unknown`（被拒绝请求可单次落终态）；**prepare 的任何拒绝路径（malformed/415/413/400/冲突/能力不足）不写审计**；鉴权后 mutate 的路由级拒绝写占位元数据（ns `unknown`、requestId `invalid`），未确认目录前 ns 用 `unknown`，用于审计的 ns 不采信未确认输入。pending 带实例所有权（pid+instanceId）：新实例启动只把**所属实例已死亡/同进程已 close/非活跃实例**的 pending 改 `unknown`+`reasonCode:"process-restart"`，仍在执行的另一实例 pending 保持不变（不自动补写）；审计 store `close()` 从活跃实例集合移除并关闭自身（`lib/index.js` dispose 调用），同 pid 旧 store close 后新 store init 可恢复旧 pending；终态落盘失败保留 pending、关闭后续写（能力握手随即 `scalarWrite:false`），已生效写响应仍带 `result:"applied"`。锁文件带 token/pid；创建锁后写入/fsync/身份核验失败按 fd 的 dev/ino 安全清理自己刚创建的锁；释放校验 dev/ino 与 token 所有权；锁过期检查与回收先确认 pid 已死，再原子重命名后校验移走文件确为观察到的旧锁（dev/ino/pid/token），若发现不是原锁（竞态新锁）则以 `linkSync(stale, lock)` 不覆盖目标方式恢复（EEXIST 时保留隔离文件），**绝不覆盖/删除他人新锁**；锁超时关闭写。留存数量边界：pending 已满 500 时终态不因 `slice(-0)` 被保留；dispose 调用审计 `close()`，新插件实例 init 可将旧实例 pending 标 unknown。

#### 6.35.5 App 行为

- 标量编辑以 `features.scalarWrite` 为准、结构化容器/联合分支编辑以 `features.structuredWrite` 为准；只有宿主 `writable:true` 且 `allowedOps` 含对应动作时显示控件；复杂字段递归编辑见 §6.36；secret/credential-ref 的只写替换/清除见 §6.37（默认 LAN 明文关闭、显式 opt-in 或 loopback/HTTPS 才可写）；只读占位保持只读；凭据类只显示配置状态。
- 草稿按命名空间保存在详情页内存（不落盘、不写日志/搜索）；本地校验数字/范围/step/长度/枚举；保存先 `prepare`（不含值、不发 mutate）→ diff 确认弹层（旧值→新值/恢复继承）→ 敏感项（`requiredConfirmation="strong"`）必须勾选风险确认 → `mutate` 带票据/确认/值；成功后清草稿并用返回 view 或刷新显示。
- 409 冲突弹层提供「保留草稿」「重新加载」「显式覆盖」：保留草稿不丢输入；重新加载/显式覆盖拉取或使用最新 view，按**路径**把草稿映射到新 fieldId/revision，显式覆盖重新 prepare/确认（旧 fieldId/旧票据不可复用）。**409 `epoch-changed`/`schema-changed`** 必须重新拉取 capabilities，更新可变 epoch/policyVersion 后再按新握手结果加载最新 view、重基草稿并重新 prepare/确认；握手后 `scalarWrite` 与 `structuredWrite` 任一为 `true` 可解除可写阻塞（两者都 `false` 才保持禁写并提示）。422 显示字段错误并保留草稿；离线/数据过期禁用保存；`outcome-unknown` 提示结果未知、禁重复提交、不自动重试，刷新核对后恢复；`audit-unavailable + result:applied` 清草稿并提示已生效但后续写入关闭。手动刷新先重新握手 capabilities：新握手 `scalarWrite=true` 或 `structuredWrite=true` 即解除 capability/audit blocked（普通 describe 刷新不清除 blocked）；旧 blocked 期间若握手仍失败/两者均不可用保持关闭。
- 入口/旧宿主文案只承诺当前支持的范围（不承诺未实现写能力）；T7 只读发现与旧 `/host-settings` 兼容路径保持不变。


### 6.36 电脑端设置 v2 复杂字段结构化写入（GitLab #247 / #231 Slice 3）

**范围**：在 §6.35 标量 set/unset 基础上，支持 object / array 安全子树**整体 `set`**；列表增删/对象数组/嵌套对象修改均以完整安全值一次提交（简单列表增删用完整列表一次 set，避免多索引漂移）。**dict 可达性声明（T9）**：本切片不启用真实动态自由 dict —— T7 closed-world 策略 `allowedDynamicDictPaths` 保持为空，host 不投影/不授权自由 dict；宿主写校验器与 App 通用字典编辑控件仅作为未来显式可信字典模板策略的预留能力，不宣称本切片已交付真实 dict 编辑。secret/credential-ref 只写能力见 §6.37（T10）；不实现审计查询（T11），不提供裸 JSON 编辑器。

- **协议**：沿用 `prepare/mutate` 信封与 `_PreparedOp` 契约；容器字段使用宿主签发的容器 `fieldId`，mutate 的 `set` op 携带结构化 `value`（object 为纯 JSON 对象，array 为数组，dict 为字符串键对象）；容器 `allowedOps:["set"]`（不允许整体 `unset`）。同一批同时提交父容器与子字段按祖孙重叠拒绝（400 `malformed`）。prepare 仍不带值；ticket/确认/CAS/审计/去重/限流/快照门禁与 §6.35 一致。
- **完整子树安全证明（与命名空间 global complete 解耦）**：写授权下沉到目标字段/目标子树；容器在非专用/桌面/llm- 入口、`role=plain`、可读、非 hidden/业务对象、子树内不存在 secret/credential-ref/未知角色/unsupported/blocked/策略拒绝/额外键时标记可写（即使同 namespace 的无关 sibling 字段被策略拒绝导致 `complete:false`，安全复杂字段仍可写；T8 的 namespace 级连坐门禁已按此收紧）。object 必须具备全部静态可标识子字段，array 必须具备可递归校验的 `item` 模板（嵌套数组/对象，模板保留 `constraints` 与标量 `defaultValue`），且**还必须逐个核验实际投影成员**（脱敏字符串、非法枚举、不可读嵌套对象等任一实际成员不安全 → 父数组只读）；任一子树节点不安全则父容器只读，绝不覆盖隐藏/秘密/业务对象/未知形状。读投影对 object 当前 `value/base/user` 层出现 schema 外额外键时标 `readOnlyReason:"extra-keys"`、`complete:false` 且不泄漏额外键/值。数组最多 50 项限制按 `value` **有效长度**计算（更长 base/user 层不导致 limit-exceeded，也不进入有效成员）。
- **值校验（422，整批零写）**：`validateStructuredValue` 递归按投影同源校验：
  - object：必须是普通对象，键集合与投影子字段精确一致（缺键/额外键/非法键/重复键 → `invalid-value`）；
  - array：必须是数组，遵守 `minItems/maxItems` 与最多 50 项，逐项按 `item` 模板递归校验（元素对象同样精确键集合）；嵌套数组/对象模板保留 min/max 约束，App 新增项默认值/约束从模板 defaultValue/constraints 初始化；
  - 标量叶：沿用 §6.35 同源标量校验（类型/范围/step/长度/枚举/安全内容规则）并对嵌套值递归；错误 `fieldErrors` 指向容器 fieldId（`invalid-type/out-of-range/invalid-step/too-short/too-long/invalid-value/not-in-enum/not-writable`）；
  - **投影预算（B4 对齐）**：写前按**整批最终态**预检 namespace 投影节点预算（先汇总所有替换的节点增减量再判断，与操作顺序无关；对齐读 `HOST_SETTINGS_V2_MAX_FIELDS=200`，含递归模板展开总量），超限 422 `validation`/`fieldErrors:[{fieldId,code:"too-many-fields"}]`、整批零写、不调用宿主 mutate；成功写入后 describe 不会出现 `too-many-fields`。
  - **数组成员不可独立写**：只有静态 object 祖先链下的标量叶可独立 set/unset；数组内成员（含对象数组元素字段）即使被投影出 fieldId 也 `writable:false`/allowedOps 空，直接提交成员 set/unset 一律 403 `policy-denied`；数组增删改只对最外层数组容器整体 set。
- **宿主原子写**：一次 `settings.mutate(ns, ops, expectedRevision)` 写入容器完整路径（如 `["webSearch"]` / `["tags"]` / `["entries"]`）；写前持久化 pending 审计、写后 describe 脱敏视图/回读失败 `applied+refreshRequired`、审计终态失败 `503 audit-unavailable+result:applied` 等均与 §6.35 相同。结构值/键绝不进入日志或审计（审计仅记录容器路径模板/动作/结果/revision/requestId）。
- **能力位**：`features.structuredWrite` 与实际结构化写能力同步（与 scalarWrite 共用 CAS/writable/audit 门禁；失败时 `reasons.structuredWrite` 同原因）；App 复杂容器/union 编辑以 `structuredWrite` 为准，标量编辑以 `scalarWrite` 为准，并保留字段级 writable/allowedOps。policyVersion=6。
- **App**：递归展示 object 子字段（子标量/子容器沿用各自编辑控件）；可写 array 渲染结构化编辑器（按 item 模板递归；添加/删除/编辑、对象数组/嵌套数组、新增项用模板默认值/约束初始化；不提供裸 JSON/文本整体输入）；本地递归校验与字段错误、内存草稿（按容器路径整体草稿，未变即清除）、diff 确认弹层用当前 view/children 重建的**真实旧容器值** → 新值（不显示 `—`）、敏感强化确认、409 冲突保留草稿与重基、422/离线/未知结果/审计阻塞行为与 §6.35 一致；只读/隐藏/业务对象/unsupported 不显示结构化写控件；容器筛选/搜索递归聚合子字段（含已覆盖/有覆盖继承与嵌套路径命中容器；容器 source 仅在 user 层有效且 base 路径存在/child inherited 时标 inherited、child user 时标 user，user 缺失/非法时保持 unknown/hasUserOverride null）；部分投影 `view.complete=false` 且存在可写安全字段时提示“仅安全字段可修改”并正常启用可写字段（`scalarWrite`/`structuredWrite` 任一为真即可解除能力阻塞）。数组初始值只使用有效 value 层成员（`length`/`present`，不把 base/user 更长层的已删除成员写回）。union 的 const 分支继续以 enum 下拉选择（T8）；无安全 variants 的结构化 union 保持只读。320dp / 2.0x / 深色无溢出；通用字典编辑 UI 仅作为未来显式动态 dict 策略预留（本切片真实自由 dict 不可达）。

### 6.37 电脑端设置 v2 密钥 / 凭据引用只写替换与清除（GitLab #248 / #231 Slice 4）

**范围**：config `role=secret` 与 `role=credential-ref` 的只写替换/清除；不实现 T11 审计查询 UI。所有响应仍 `cache-control: no-store`，显式 `x-mobile-token`；不提供任意 ref 查询/写入、明文回显、复制、搜索/列表值或持久草稿。

#### 6.37.1 能力、传输 opt-in 与限流

- `features.secretWrite` / `features.credentialWrite` 默认 `false`；需同时满足 T8 写门禁（`settings.writable` + 受验证 CAS mutate + 审计可用）、命名空间/字段非专用页排除、以及**传输策略**：
  - 安全传输：loopback 直连（`isLoopback(socket.remoteAddress)` 且可信客户端来源为 loopback，未经 LAN 桥转发）或真实 TLS（`socket.encrypted === true`）→ 默认可用 `secretWrite`（`credentialWrite` 还需 credentials 服务具备 `describe/set/unset`）；
  - LAN/非 loopback 明文 HTTP：**默认关闭**（`features.*=false`，`reasons.secretWrite="insecure-transport"` / `reasons.credentialWrite="insecure-transport"`，`secretWrite:{enabled:false,optedIn:false,secureTransport:false,transport:"insecure"}`）；
  - 宿主显式 opt-in `allowInsecureSecretWrites=true`（已在插件 `Config` schema 正式声明为 `z.boolean().default(false)`，非布尔类型由 Config schema 拒绝；测试通过 Config 解析后的实例验证默认 false/LAN 拒绝、显式 true/LAN 开启、错误类型抛错；runtime 同名布尔仍可作测试/注入覆盖）→ 允许 LAN 明文并暴露 `optedIn:true, secureTransport:false, transport:"insecure-opt-in"`；App 显示强风险横幅与确认弹层二次确认（强确认勾选），文档明确 token 不等于加密、无端到端保密承诺。
  - `credentials` 服务缺失只关闭 `credentialWrite`（`reasons.credentialWrite="credentials-unavailable"`），不影响 `secretWrite`/普通标量/结构化写。capabilities 顶层 `secretWrite`/`credentialWrite` 对象暴露 `{enabled,optedIn,secureTransport,transport}`。
- 独立端点 `POST /host-settings/v2/secret`、`POST /host-settings/v2/credential`：POST-only（GET 405）、显式 token（401）、严格 `application/json`（415）、非 JSON/非法 JSON 400、body 上限 65536（413）、秘密写入独立限流：每来源 5 次/分钟 + 全局 100 次/分钟（429 `retry-after:60`）；预检与提交共用同一配额。
- 请求信封（严格白名单）：`{epoch,policyVersion,requestId,ns,expectedRevision,channel?,slot}`，可选 `ticket,confirmation`；`slot` 为单槽 `{op:"set",fieldId,value?}` 或 `{op:"unset",fieldId}`；也兼容 `ops:[slot]` 单元素形式。`channel` 省略或必须等于端点（`secret`/`credential`）；禁止 `ref`、`path`、值以外的任意字段。无 `ticket`/`confirmation` 调用为预检（**不得携带 value**；无 ticket 携带 value 一律 400 `malformed`；不写配置/凭据、不上传/不保存秘密值、不写审计）；带 `ticket`+`confirmation:"strong"` 为提交；错误确认/过期/重复票据 403 `confirmation-required`。预检响应含 `{ticket,expiresAt,requiredConfirmation:"strong",riskReasons,revision,channel,optedIn,secureTransport,transport}`，不含值/ref。**畸形请求审计**：合法预检及无 ticket 的传输级畸形（415/413/非法 JSON/无 ticket 字段错误）不写审计；带 ticket/confirmation 的解析后畸形按 rejected 记录；所有通过确认的正式提交拒绝/校验失败/冲突/失败/未知按 T8 审计。

#### 6.37.2 config secret

- 字段来源与投影：仅 `role=secret`（schema `meta.role=secret` 与 describe.secrets 路径/set 状态交叉核实），静态 object 祖先链下独立可写；容器/数组内成员不可独立写；专用页/桌面页/llm- 入口仍排除（403 `policy-denied`）。字段读投影仍只给 `configured:true/false/null`，不含 value/default/inherited/source/长度/掩码。
- 预检/提交均校验字段 `writable/allowedOps/role` 与内部原始路径；`set` 值必须非空字符串（空白/空串/含 NUL/超 4096 → 422 `validation`，空串不表示清除），按原样写用户层（不 trim、不记日志/审计）；`unset` 在 `configured===null`（无法确认是否已设置）时 403 `policy-denied`（`configured-unknown`）；允许清除并可能回落到继承/其他来源，不推测用户层。
- 提交通过 `settings.mutate(ns,[{op:"set",path,value}]|[{op:"unset",path}],expectedRevision)` 与同一 CAS/票据/确认/去重/审计 pending/终态/回读门禁；`unset` 必须同时证明 `configured===true` 且**用户层 own-property 覆盖存在**：真实 DSH 0.3.0-rc.4 会把 secret 从 value/base/user 三层脱敏剥离，且 `configEditor.entries()` 返回的 Loader Entry 不含 row；故 witness 来自 `configEditor.configuration()` 返回项的 `override`（用户层），按唯一 Entry 身份（`entry.options.id===ns`）关联，仅遍历 `override` 的 own-property 路径存在性（不复制/缓存/序列化/输出秘密值，不进入响应/审计/日志/错误）；`configuration()` 缺失/抛错/Entry 不唯一/缺 override 均视为不可证明，该字段 `allowedOps` 仅 `["set"]`（App 不显示清除入口），端点 unset 仍拒绝：继承-only/无法证明 → 403 `policy-denied`（code `override-unproven`），configured 非 true → `configured-unknown`；成功回读 describe 返回 `{requestId,result:"applied",fieldId,configured,effect:"replaced"|"overrideRemoved",revision}`，不返回 view/值；回读失败 `refreshRequired:true`。审计只记动作/路径模板/结果/时间/ns/requestId/revision，不含值/长度/摘要/掩码；重复 requestId 直接 409 `request-reused`，不保存秘密摘要（仅在通过票据+强确认后登记已见 requestId，不毒化失败确认/校验前的同 ID 重试）。

#### 6.37.3 credential-ref

- 显式可信映射表 `HOST_SETTINGS_V2_CREDENTIAL_WRITE_POLICY`（版本 1；namespace+规范字段路径→当前有效 ref）：当前登记 `web-deepseek-api` 的 `searchApiKeyEnv`、`fetchApiKeyEnv`。未登记 namespace/字段即使声明 `role=credential-ref` 也保持只读（`credential-policy-denied`）；host 从当前有效配置内部读取 ref 并校验 POSIX 环境变量名格式，**不接受客户端传 ref/path**、不开放任意 ref 查询/写入/枚举/record 接口。
- **有效 ref 来源**：credential-ref 的当前有效 ref 来自 reader 从脱敏 describe 的 `value` 有效层解析的内部元数据（真实 DSH 0.3.0-rc.4 只剥离 role=secret，credential-ref 值保留在 value；不使用 `entry.row`，也不从 base/user 层回退猜测）；缺失/非法 → 只读 + 403（`error:"policy-denied"`，`fieldErrors:[{fieldId,code:"credential-ref-unresolved"}]`）。
- **可信身份/允许范围证明**：策略表每条显式包含 `source`（可信 bundle）、`packageName`、`entryId`、`allowedRefs`。写前/状态读取必须同时满足 `configEditor.entries()` 恰有一条 `options.id=ns` 且 `options.name===packageName`、`startedBundles` 含 `source`、`PatchIndex` 证明该 entry 由可信 bundle patch `insert` 提供（`entryProvidedByBundle`，metadata-only/非 embedded insert/缺 index 均拒绝）；有效 ref 必须属于该条 `allowedRefs`。身份漂移/未证明/映射越界时字段只读且端点返回 `403`，错误体统一 `error:"policy-denied"`，`fieldErrors` code 分别为 `credential-identity-unproven` / `credential-ref-out-of-scope` / `credential-policy-denied`（文档与实现统一：对外稳定错误码始终是 policy-denied，细分原因在 fieldErrors）。
- 预检/提交在锁内重读当前映射与 `credentials.describe(ref)`：要求 `writable===true`；`set` 只写受管存储（`credentials.set`），允许覆盖 `env`/`project-env`/`user-env` 等已知 ambient 来源并在响应标记 `overriddenAmbient:true`；`unset` 仅在 `configured===true && source==="file"`（确认存在的受管 file 值）时允许，`env`/回退/未配置 → 403 `policy-denied`（`credential-not-managed`）；未知来源（configured 但 source 非 `file/env/project-env/user-env`）→ 403（`credential-source-unknown`）；不支持的字段/服务缺失/来源不可写均 fail-closed。
- **共享引用（完整归属证明）**：跨当前目录全部命名空间扫描所有 `role=credential-ref` 字段的有效 ref；要求目标 namespace 与所有其他目录 namespace 投影 `complete:true`，目录行必须是合法唯一 ns 对象；任一 namespace 不完整/含 hidden/截断（too-many-fields）/投影失败/重复或非法目录项 → 403 `policy-denied`（code `credential-shared-unconfirmed`）；完整扫描后目标 ref 的引用计数必须**精确等于 1**（仅目标字段本身），否则 403 `policy-denied`（code `credential-shared-ref`）；不对共享或无法确认的引用写入/清除。
- **锁内映射一致性**：per-ref 串行锁的 key 基于预检解析的 ref；锁内重读映射得到最终 ref 后必须与锁 key 的 ref 完全一致，不一致（读取/加锁窗口发生映射漂移）→ 409 `schema-changed`（`fieldErrors:[{code:"credential-mapping-changed"}]`，附最新 revision/view），不调用 `credentials.set/unset`，需刷新重做。
- **credentials 无 CAS**：`expectedRevision` 只保护配置/映射快照；同一进程按 ref 串行（hash 分槽锁），锁内与写前重读映射、来源与状态，但**不承诺跨服务原子**，不排除外部并发；配置 revision 不因凭据写入递增。成功返回 `{requestId,result:"applied",fieldId,configured,effect:"replaced"|"managedRemoved",revision?}`，revision 取当前配置 describe 的 revision（不伪造递增）；清除后 `configured` 可能仍为 `true`（回落 env/其他来源）并返回 `fallbackRemaining:true` 提示，App 明确提示核对。写后重读配置映射：若字段当前 ref 已变化返回 `mappingChanged:true,refreshRequired:true`，只提示核对，**不向新目标补写**。
- 写失败按无 CAS 语义：调用异常/超时无法判断是否生效 → 503 `outcome-unknown` + **仅一条** unknown 审计（不二次记 rejected/unknown），不自动重试；写成功后凭据回读抛错或描述非法/缺 `configured` 字段 → 仍返回 applied 且 `configured:null` + `refreshRequired:true`；配置映射回读失败 → applied（凭据状态可用时返回该状态）+ `refreshRequired:true`；已生效但审计终态落盘失败保留 pending 并 503 `audit-unavailable`（`result:"applied",refreshRequired:true`）关闭后续写，不伪报未执行。审计与响应均不含 ref、值、掩码、长度、摘要；重复 requestId 在通过强确认后直接 409 `request-reused`；并发/双票据同 requestId 在锁内以同步 claim（检查与登记间无 await）保证仅一次写，失败方直接 409 不调用 credentials 写。

#### 6.37.4 App（`HostSettingsV2DetailScreen`）

- 能力关闭/传输未 opt-in 时不显示密钥/凭据输入与清除控件；`features.secretWrite/credentialWrite` 与字段 `writable/allowedOps` 同时满足才显示。**清除入口按 `allowedOps`/可写能力显示**（不以 `configured==true` 为唯一门禁；credential configured 可为 null/来自其他来源；secret 无用户层 witness 时宿主只给 `["set"]`，App 不显示清除）。
- **一次仅编辑一个密钥/凭据槽位**：某个槽位存在未保存输入时，其它密钥/凭据槽位输入与清除按钮禁用并显示提示（`host-settings-v2-secret-single-slot-<fieldId>`），保存/清空当前槽位后恢复，避免静默丢弃第二条草稿。
- **503 终态**：`audit-unavailable + result:"applied"` 清空密钥输入、显示“已生效但审计异常”提示、刷新 describe 并关闭后续写（`_capabilityBlocked`）；`outcome-unknown`（结构化 503 或网络异常）清空输入、设置 `_outcomeUnknown` 禁止重复提交且不自动重试；冲突/重基/重新握手同步清空密钥输入控制器与 `_secretDrafts`，不得重放旧密钥。
- 密钥/凭据字段显示“已设置/未设置/未知”（credential 为已配置/未配置/未知）状态，不显示值、长度、ref、掩码；编辑器使用密码框（`obscureText`、禁用选择/复制/建议/自动更正、`TextInputType.visiblePassword`），**每次打开/每次操作输入为空，留空不写**，纯空白本地拦截；值仅存在于本次内存输入，不进入搜索、复制、日志、审计或持久草稿；成功后立即清空输入。
- 替换流程：输入新值 →「保存修改」→ 调 `/secret` 或 `/credential` 预检（不含值）→ 强确认弹层（不含值；勾选风险确认；若为 LAN opt-in 显示 `host-settings-v2-secret-insecure-warning` 二次确认）→ 携带 ticket/`confirmation:"strong"` 与值提交 → 显示已更新提示并清空；失败显示固定字段错误/错误码、清空输入，不回显值。
- 清除流程：独立「清除密钥覆盖 / 移除受管凭据」→ 独立确认弹层（强确认勾选；明确 config secret 可能回落继承、credential 只移除受管 file 且可能仍由 env/回退配置，不承诺变为未设置）→ 预检+提交 unset；成功后提示对应回落语义；清除后状态以重新 describe/响应 configured 为准。若入口为 LAN 明文 opt-in，页面顶部显示强风险横幅并在确认弹层再次提示。
- 320dp + 2.0x + 深色无溢出；失败/冲突/审计异常/未知结果沿用 T8/T9 的禁写与提示策略（未知结果立即清空秘密输入且不自动重试）。

### 6.38 宿主设置审计查询与单一编辑入口收口（GitLab #249 / #231 Slice 5）

**范围（T11）**：交付修改记录查询（宿主读取 API + App 修改记录页）与单一编辑入口安全收口：旧专用写/探测路径关闭并保留浏览，通用动态表单不重复开放专页命名空间。**未交付项**：专用页新版 CAS 提交协议（expectedRevision/票据/强确认/审计的 `mobileDedicated` 写入）尚未实现；模型提供商、权限/默认预设、插件市场索引当前在 App 与宿主均只读，写入口关闭并提示升级/电脑端操作。不实现 T12 真机最终验收。

#### 6.38.1 审计查询 `GET /host-settings/v2/audit`

- 端点登记：`GET/HEAD /host-settings/v2/audit`，显式 `x-mobile-token`（401）、同 v2 鉴权/跨站防护、`Cache-Control: no-store`、仅支持 GET/HEAD（其它 405）、查询独立限流（每来源 20 次/分钟 + 全局 200 次/分钟，429 + `retry-after:60`）；审计存储不可用/读锁失败/损坏/schema 不符 → 503 `{ok:false,contractVersion:2,error:"audit-unavailable"}`，**不伪装空列表**。
- 能力位：`features.auditRead` 仅取决于审计存储当前可用（`hostSettingsAudit.status().available`），**不依赖设置可写能力或传输安全策略**；写能力关闭或 LAN 明文 secretWrite 关闭时审计仍可读。旧宿主/审计不可用时审计入口隐藏。
- 查询参数（精确白名单，未知参数/重复参数 400 `bad-request`）：`limit` 严格十进制整数 1–100（默认 50，非法 400 `invalid-limit`）；`ns` 可选合法命名空间（400 `invalid-ns`）；`requestId` 可选 UUID（400 `invalid-request-id`）；`cursor` 不透明短期游标；`ns` 与 `requestId` 同时存在为精确 AND。
- 游标与快照：首次查询在锁内按记录数组追加顺序倒序取过滤后 UUID 向量（最多 500 条，不缓存详情），进程内有界快照（最多 64 份、5 分钟）；游标带**进程随机 kid 前缀** + HMAC 签名，绑定调用方认证上下文、profile/实例（旧进程/签名密钥轮换 kid 不匹配 → **410 `cursor-expired`**，不是 400；同进程实例重建/快照淘汰/过期 → 410 `cursor-expired`）、过滤条件（错筛选/错调用方/当前 kid 下坏签名/畸形 → 400 `invalid-cursor`）与下一位置。后续查询锁内按向量读取最新记录（finish 原位更新、新增写不插队、同毫秒/时钟回拨不乱序、已清理/超龄记录跳过，耗尽 `nextCursor:null`）。快照淘汰/过期/旧进程 → 410 `cursor-expired`，App 自动从首页刷新替换；App 加载更多遇到 400 `invalid-cursor` 也自动从头刷新（服务端优先统一 410）。
- 留存/清理：沿用最近 500 条或 90 天（先到者）；启动、读写和每日定时清理（dispose 取消定时器并关闭存储）；活跃 pending 内部保留但不对外展示，超龄不展示；孤儿 pending 由既有 owner 恢复机制转 unknown 后按留存清理。**容量边界**：活跃 pending 已达 500 时 `audit.begin` 拒绝新写（不关闭存储、不删在途事务，已有 pending 仍可 `finish`）；终态完成记录按 500 上限淘汰最旧。无清空/撤销/重放接口。
- 响应：`{ok:true,contractVersion:2,items,nextCursor:null|string,retention:{maxRecords:500,maxDays:90}}`；DTO **逐项重建白名单**，严格校验：`id` 必须 UUID（非 UUID 旧记录跳过不输出）、`revisionBefore/After` 只接受非负**安全整数**（非安全省略）、`fields[].pathTemplate` 只接受**显式可信静态路径段白名单或 `*`/`unknown`**（动态值/非白名单段如 `accounts.alice` 折叠为 `unknown`，不只靠字符过滤）。仅输出 `id,at,source("mobile"|"mobileDedicated"),ns,fields:[{pathTemplate,action("set"|"unset")}],result,requestId`，以及可选 `reasonCode`（固定稳定码枚举，未知省略）、`revisionBefore?`、`revisionAfter?`。**绝不输出**值、密钥、ref、摘要、长度、掩码、原始异常、IP、owner、票据或动态键；旧 `failed` 结果保留并单列显示。
- result 枚举：`pending`（未确认/处理中）、`unknown`（结果未知，不重试；回读一致非成功）、`applied`（已应用，不保证重启后效果）、`conflict`（未覆盖）、`validation-failed`（校验未通过）、`rejected`（策略/前置拒绝）、`failed`（旧记录执行失败）；未知枚举保守显示「未知」不整页 fail-closed，仅 `applied` 报已保存/成功。

#### 6.38.2 单一编辑入口与旧写路径关闭

- 专页命名空间集合：固定保留 `llm-deepseek/llm-pi-ai/permission/agent-presets/agent-preset-registry/plugin-market` + 运行时 `llm.listConfigurableProviders().settingsNs` 动态目录；目录严格校验：必须为数组且每项为对象、`provider` 非空字符串、`settingsNs` 合法命名空间（可选 `displayName` 字符串、`settingsPath` 字符串数组）；**任一项畸形不得静默过滤后成功**，目录失败/畸形 → 写入通道 503 `capability-unavailable`、capabilities 写能力 false（`reasons.*="dedicated-directory-unavailable"`）、namespaces/describe `readOnlyReason:"dedicated-directory-unavailable"` 且字段全部不可写（`/catalog` 也 503 `catalog-directory-unavailable`）；通用 prepare/mutate/secret/credential 与 T10 凭据/密钥写**锁内重新解析**动态目录（不沿用锁前/路由集合），目录锁内失败/畸形 503 或新增专页 403，零宿主写。静态专页在 namespaces/describe 标 `editor:"dedicated"`、`readOnlyReason:"dedicated-page"`、字段 `writable:false/allowedOps:[]`。
- 旧写/探测路由关闭（保留 GET 浏览；写 POST 返回 409 `dedicated-write-disabled`，零凭据/配置/审计副作用）：
  - `POST /llm-providers` 与 `POST /llm-providers/probe`：关闭先写凭据再 `settings.mutate`（无 revision、吞 unset）的路径及 probe 密钥旁路；GET 仍按当前配置返回提供商浏览，且**不再返回 `apiKeyRef`/引用名**（保留 `keyConfigured`/`keyWritable`）。
  - `POST /defaults`：关闭 `settings.update` 直调（无 CAS/确认/审计），不再修改默认 Agent/权限预设。
  - `POST /plugin-inventory/market/indexes`：`plugin-market` 的 `setIndexes` 无可靠 CAS；GET 恒返回 `writable:false,reason:"dedicated-write-disabled"` 并保留索引浏览/市场搜索；POST 关闭且不调用 `setIndexes/settings.update`（章节见 `docs/04-security.md` 插件市场索引）。
- App 收口：模型提供商页移除编辑/探测入口并显示旧写入关闭提示（仅浏览）；设置页默认 Agent/权限预设点击只显示电脑端/升级提示，不发 `updateDefaults`；插件市场生产 `PluginMarketActions.fromApi` 不再注入 `saveIndexes`，非可写/无新协议时不提供「管理索引」入口，搜索/安装浏览保留；通用命名空间列表/详情只对非专页显示写控件。
- 后续专用页新协议必须：独立目标 ID 与 `expectedRevision`、票据/强确认、ns 锁与 CAS 证明、配置与凭据独立提交/结果/审计（source=`mobileDedicated`），失败不自动补偿；在此之前写入口保持关闭。

### 6.39 T12 验收收口：设置交互/视觉契约与验收口径（GitLab #250 / #231）

**范围**：修复 #250 note 5268 的 G1–G6，明确 G8/G9 口径；保留 T11 审计与「专用页只读、后续 #259 CAS 协议」现状，不实现 #259。本节为已实现交互契约，不等同真机截图通过。

- **G1 入口副标题**：设置 → 通用 →「电脑端设置」副标题统一为「查看或修改这台电脑的 DSH 设置」（英文 `View or modify DSH settings on this computer`）；不再写死只读或「普通字段可修改」旧文案。
- **G2 列表/行级徽标与归属**：
  - 列表页/顶部摘要徽标按实际能力与字段可写性显示：`部分不可用`（投影部分失败优先）→ `可修改`（`features.anyWrite===true` 且至少一个命名空间 `writable===true`）→ `只读`；旧宿主降级固定 `只读`；不再按 `anyWrite` 单独宣称可修改。
  - `GET /host-settings/v2/namespaces` 每项新增可选/增量字段：`writable:boolean`（按当前能力/传输/字段可写性是否有可写字段，专用页/只读/目录异常为 false）与 `pluginId?:string`（宿主 `configEditor.entries()` 唯一 `options.id===ns` 的 `options.name`，仅安全包名字符集，纯展示、不用于写授权；缺失/畸形省略，不伪造）；`GET /describe` 视图同步带可选 `pluginId`。
  - 行级徽标：专用页 `由专用页面管理`、已知电脑端自定义页 `电脑端操作`、普通命名空间按 `writable && features.anyWrite` 显示 `可修改` 否则 `只读`（错误命名空间 `部分不可用`）；列表/详情显示 `插件：<pluginId>`（宿主提供时；缺失不显示）。
- **G3 保存条固定安全区**：保存条不再位于列表滚动内容末尾，固定在页面底部 `SafeArea` 内（`SafeArea(top:false)`），随键盘（`resizeToAvoidBottomInset`）上移，不遮挡正在编辑字段；显示 `N 项未保存` + `放弃` + `保存`；`放弃`/AppBar 返回/系统返回在有草稿（含密钥输入）时先弹「放弃未保存的修改？/放弃未保存的修改并加载最新值？」确认（默认聚焦/强调安全项「继续编辑」，危险样式「放弃修改」）；取消留在当前页并保留草稿；确认才丢弃内存草稿/密钥输入。
- **G4 普通/敏感 diff 确认**：标题「确认修改 N 项设置」；正文显示目标电脑（+ DSH 版本）、逐项旧→新、风险原因；生效说明：`applies` 为 `live`/`reportedLive` 显示「生效说明：保存后立即生效（以电脑端为准）」，其他值如实显示 `applies`（不承诺立即生效）；按钮「取消」/「确认保存」；敏感强化确认主按钮「确认修改敏感设置」，必选复选框文案「我已了解风险，仍要修改」。
- **G5 409 冲突弹层**：标题「电脑端设置已更新」；逐字段对比「电脑端当前：… / 我的草稿：…」（普通字段按最新视图显示当前值，草稿按内存草稿值；密钥只显示状态，绝不显示值/长度/长度或草稿密文）；密钥/凭据草稿被清空时明确提示「密钥输入已清空，需要重新输入」。动作顺序与文案固定为「重新加载」→「保留草稿」→「用我的草稿覆盖」；`保留草稿` 保留普通草稿并进入冲突保留态；`重新加载` 若仍有草稿必须先经放弃确认，取消回到冲突弹层，确认后丢弃全部普通草稿与密钥输入、拉取最新值/重建 fieldId/revision；`用我的草稿覆盖` 保留普通草稿、以新 revision/新 fieldId 重新 prepare+diff+确认（清空的密钥须重新输入，不能覆盖密钥）。
- **G6 未知结果**：保存结果未知（网络中断/5xx/结构化 `outcome-unknown`）时不再只停在旧视图：自动调用 `describe` 重建基线；密钥/凭据输入清空；普通草稿仅当当前值仍与用户期望不同时保留（当前值已与草稿一致则不再作为未保存草稿，且**绝不显示已保存/成功**）。横幅在自动重读成功时显示「保存结果未知：已自动重新读取电脑端设置…」；若自动重读请求失败或返回不同 epoch，则显示「自动重新读取电脑端设置失败（连接或实例已变化）…」，不得谎称已重读，并保持未知/禁写；若所有草稿均与当前值一致且无密钥草稿，明确显示「当前值与你的草稿一致，但无法确认本次保存成功；请确认当前值」。不自动重试写入；在用户刷新核对解除未知态前保持禁写（需用户再次明确保存才重新走 prepare+diff+确认）。密钥/凭据未知结果同样自动重读、清输入、保留未知横幅。
- **G8 dict/union 口径**：不宣称真实自由 dict 可写。T9 决定的真实自由 dict 不可达且只读、无安全 `variants` 的 union 只读、仅安全 `const` union 折为枚举按枚举编辑的边界保持不变；S10/验收仅要求 object/array/对象数组/嵌套结构化编辑与只读占位，不要求真实 dict 编辑。
- **G9 筛选标签口径**：筛选固定「全部 / 已覆盖 / 有覆盖继承（或等价来源口径）」，`有覆盖/继承` 是**来源**（user/base/default）聚合口径，不宣称“有默认差异/值不同”；T7 来源语义与 T9 容器聚合保持不变。
- **T11 保留**：修改记录 API/页、`features.auditRead` 独立、旧宿主回退、专用页只读提示与旧专用写/探测 409 关闭均保留；S17/S21/W07 按 T11 现状验收，专页写协议待 #259。

### 6.40 T12 代码级复核修复（#250；ui-designer-3 + reviewer-20）

- **P1 风险码本地化**：`hostSettingV2RiskReasonLabel(s)` 把 `thirdPartyUnclassified`→「未知第三方设置，按敏感处理」、`packageUnverified`→「插件来源/包未验证，按敏感处理」、`writeIdentityUnproven`→「写入身份/归属未能验证，按敏感处理」、`secret`/`credentialRef`/`unsetOverride`/`insecureTransport` 等映射为稳定中文；未知码回落「存在未列明的敏感风险，已按敏感处理」，diff 普通确认与敏感/密钥确认均不直出内部风险码。
- **P1 非 live applies 只读**：`applies` 非 `reportedLive`/`live`（`reloadPlugin`/`restartHost`/`reconnect`/`unknown` 等）一律不承诺立即生效、本地化说明（需重新加载插件/重启电脑端/重新连接/生效方式未知；手机端暂不提供修改，请在电脑端操作），并禁止通用写入：不显示编辑控件/保存条、`_canSave` 与 prepare 前双重拦截；列表/详情显示「仅电脑端」「只读」；不直出内部 applies 码。`reportedLive`/`live` 才允许编辑并在 diff 确认显示「保存后立即生效（以电脑端为准）」。
- **P1 409 无 view 先重读**：冲突 `latestView==null` 时先 `fetchDescribe` 再展示冲突弹层；重读期间不弹冲突、不拿旧 `_view` 当「电脑端当前」；重读失败（含离线）置 `reload-failed`（离线保留 stale 标记），不弹冲突、不显示旧值当前项；重读成功复用该最新视图供重载/覆盖（不重复 describe）。密钥冲突不再由调用方提前清空，统一在 `_handleConflict` 内先采集「电脑端当前 vs 我的草稿（密钥仅状态）」再清输入，保证密钥草稿分支可见可达。
- **P2 自动重读/刷新/重基/清草稿竞态与刷新禁写**：详情节引入 `_baselineGeneration`/`_refreshGeneration`/`_autoRereadGen`；自动重读返回仅在序号未变、仍为未知结果且 ns 一致时应用；手动刷新、重基、清草稿、新编辑均递增序号使过期响应失效；保存中/自动重读中禁用刷新按钮与 `_load`/`_refreshAll`，刷新响应过期时仅由当前 owner 复位状态；保存或自动重读中返回不再静默阻止，提示「保存尚未结束，请等待结果后再返回」。
- **P2 pluginId 白名单**：`pluginId` 规范化为 npm 包名白名单（可选 `@scope/`，仅小写字母/数字/`._-`，最多一个相较原规则更严的斜杠，禁 `:`、`\`、`..`、`//`、路径前缀/大写），`file:`/`C:`/`../`/`pkg..name` 等一律省略；App 模型二次校验；宿主与 App 测试覆盖。
- **P2/P3 交互收口**：仅密钥/凭据草稿冲突时覆盖按钮禁用并提示「密钥输入已清空，需要重新输入后才能覆盖」；「用我的草稿覆盖」仅普通草稿可执行，清空密钥须重输（不再静默无反馈）；冲突重载仅在仍有普通草稿时要求放弃确认（密钥已清空不重复确认）；行级徽标对专用页/电脑端/投影失败/非 live 同时显示「只读」，顶部徽标在任一行级投影失败/错误或列表部分失败时显示「部分不可用」；旧宿主/新宿主缺 `writable` 时保持 null，列表顶部/行级回落 `anyWrite`，详情按实际字段/能力判定；票据过期文案对齐「确认已过期，请重新确认」；详情显示 `pluginId`（宿主提供时，缺失不伪造）。
- **可访问性基础**：字段错误文本与状态横幅 `Semantics(liveRegion: true)`；错误/成功/冲突/未知结果通过 `SemanticsService.sendAnnouncement` 播报；422/本地校验错误后自动滚动并聚焦首个错误字段（`_fieldFocusNodes` + anchor）；字段容器提供标题、当前值/密钥状态、来源、只读/敏感语义标签；确认/放弃/冲突弹层标题 liveRegion，安全动作（取消/继续编辑/保留草稿）默认焦点；补充 320dp+2.0x 冲突/密钥弹层与 1.5x 用例、`PopScope` 系统返回测试。
- **审计条目标题/设备标识（接受项）**：App 支持可选 `deviceAlias`（安全字符白名单，缺失/非法省略）；展开详情新增「设备标识：」：有可信配对别名显示别名，否则诚实显示「移动端（电脑端未提供可信配对别名）」。宿主审计记录/查询 DTO 当前不携带命名空间本地化标题与可信配对设备别名（尚无配对身份子系统），行标题以 `ns` 回落；该差异记录为接受项，不伪造标题/设备别名。审计仍永不展示值/密钥/草稿/引用名。

### 6.41 #263 A1：DSH 设置中心只读投影与移动端信息架构

**范围**：A1 只读中心（账户/通用设置/模型/Agent 预设/远程连接 + Plugins 独立入口）；模型/Agent 预设安全写入（#264/#259）、权限默认/Creator、官方插件卡片安全字段写入、entry 级启停与第三方 schema 设置入口由后续切片 §6.45/§6.46 扩展（本节保留 A1 只读基线）；旧通用 schema 编辑器降级为「通用设置 → 高级」，保留既有 v2/T10 写与审计/修改记录、CAS/强确认语义。

**宿主新增只读端点**（均 `GET/HEAD`；显式 `x-mobile-token`，错误为 401/403/405/429；`cache-control: no-store`；限流每来源 120 次/分钟 + 全局 1200 次/分钟；POST 一律 405；不提供写能力、不写 release-meta、不改专用页 409 关闭现状）：

- `GET /m/api/dsh-settings/account?locale=zh|en`：读取 `deepseekAccount`（或旧名 `account`）`getState/getProfile/getBalance`；缺失服务 → 200 `{available:false,reason:"account-unavailable"}`；owner/forbidden → 403 `account-forbidden`；未登录 → `{available:true,signedIn:false,status:"signed-out"}`；已登录 → `profileStatus/profile`（仅 name/contact/合法 http(s) avatarUrl，去 query/fragment/userinfo）、`balanceStatus/balance`（wallets/bonusWallets 仅 CNY/USD + 十进制字符串）；资料与余额失败独立，不返回 token/links/links 字段；资料失败不显示 0 余额。
- `GET /m/api/dsh-settings/remote`：读取 `remoteConnection.status(null)`；缺失 → 200 `{available:false,reason:"remote-connection-unavailable"}`；owner/forbidden → 403 `remote-connection-forbidden`；成功仅返回 `url`（清洗 userinfo/query/fragment，仅 http/https）、`loopbackOnly`、`availability`（available/unreachable-host/untrusted-host/unavailable）、`loginUrlAllowed` 布尔；绝不返回 ticket/loginUrl/二维码/令牌/查询串；loopback 地址仅供 App 以「仅本机可用」文案表达，不显示地址。
- `GET /m/api/dsh-settings/general?locale=zh|en`：返回手机适用只读行（英文 locale 的 row title 与 On/Off 等 value 均本地化，不固定中文；中文权限名在英文模式回退为安全 ID/已知英文名） `rows:[{id,group,title,value,status,readOnly}]`：`default-permission`（`permissionPresets.defaultSettings().defaultPreset` + 名称）、`code-work-view`（`ui-settings.enabled` 布尔 → 已开启/已关闭）、`session-log-upload`（`session-log-deepseek.enabled` 布尔）、`dsh-version`（运行时版本）。不可读/缺服务 → `status:"desktop-only"`/`value:null`；不输出 namespace/字段路径/任意配置值。
- `GET /m/api/dsh-settings/plugin-cards`：固定官方卡片顺序 `subagent / web-search / agent-loop / shell / session-log`（#265 C1 追加 `action-cards` 于末尾；见 §6.46）；按 `settings` 对应命名空间是否存在决定 `state`（`read_only` / `desktop_only`；Web Search 为 `configured`/`unconfigured`/`unknown`）；Web Search 仅通过 `web-deepseek-api` 的 `searchApiKeyEnv/fetchApiKeyEnv` 调 `credentials.describe` 得到 `keyStatus: configured|unconfigured|unknown`，`describe` 失败/无 ref 保持 unknown，不伪造；不返回 namespace/ref/值/掩码/环境变量名；无 settings 时全部 `desktop_only`。
- `GET /m/api/dsh-settings/agent-presets`：`agentPresets.remoteExportList()`（或 `list()` + `defaultId`）→ `{available,defaultId,canRead,truncated,presets:[{id,name,description,isDefault,broken(boolean),builtin(boolean)}]}`；100 条上限始终保留默认项；`broken` 仅布尔、不返回诊断原文/路径；内置判定仅 `standard/chat/ptc/minimal/cordis`。`?id=<preset>` 只读安全组合摘要：见 §6.42（`compositionInventory` 白名单字段，绝不复制原始 YAML/condition/配置值/路径；UTF-8 32KiB 截断、broken/不可用关闭内容与复制；非法 id 400；not-found 404）；不提供写/设默认。
- 旧路由保持：`GET /llm-providers` 仍只读（无 `apiKeyRef`/settingsNs/settingsPath，baseURL 仅 origin，keyStatus 三态，keyWritable 恒 false；见 §6.42）、`POST /llm-providers` 与 `/probe` 仍 409 `dedicated-write-disabled`；旧 `/host-settings/v2` 写/审计/专用页目录校验保持；`/dsh-settings/plugin-cards` 只做显示级读取，不开放通用写/跨 namespace 写。
- 端点登记：`lib/transport/endpoint-registry.js` 已登记上述 5 个只读端点（`auth: required`）；旧 API 路由与 `test/endpoint-registration.test.mjs` 保持绿。

**移动端 IA（`DshSettingsCenterScreen`）**：

- App 设置 → 通用：原「电脑端设置」整卡替换为「DSH 设置中心」（副标题「账户、通用设置、模型、Agent 预设、远程连接与插件」）；设置页不再出现「默认权限预设 / 默认 Agent 预设 / 模型提供商 / 电脑端设置」旧入口（模型弹层通过 `openDshSettingsCenter(initialSection: models)` 进入中心模型分区；旧 `openProviders` 只作深链到中心，`ProvidersScreen` 不再作为 App 入口/第二套写路径）。
- 全屏中心 AppBar：「DSH 设置」+ 当前电脑/离线、返回、插件图标（tooltip「插件」）；顶部分区固定顺序 `account / general / models / agent-presets / remote`（5 个自定义横向滚动标签，48dp 命中、不换行/不截断、随字号增长、选中自动滚入、记住上次分区，默认 `models`；深链可指定 initialSection）；不启用左右滑动切页；首次进入分区才加载，已加载分区保留状态；页面不显示 namespace 列表/字段路径/通用字段树。
- 账户：只读资料/余额摘要（未登录/不可用/无权限/资料或余额独立失败/离线）；登录/退出/充值行为说明行 +「电脑端操作」药丸，不提供登录/充值按钮或链接；不显示 token；底部与 App 用量额度区分。
- 通用设置：按组显示手机适用行（会话偏好/数据管理/版本与更新；无适用行显示空态但仍保留扩展/高级）；所有行只读；「扩展」→ 插件页；「高级」→「通用设置编辑器」（既有 `HostSettingsV2Screen`，含审计/修改记录）与「修改记录」（既有 `HostSettingsAuditScreen`）；本机偏好仍在 App 设置。
- 模型：调用 `/llm-providers`（提供商/密钥状态/目录模型）与 `/catalog`（模型元信息）；排序 `deepseek-account` → `deepseek-official` → 其他；已连接行显示密钥已配置/未配置状态（DeepSeek 账号显示账号，不显示密钥）、模型数；未配置/休眠提供商折叠组；点开只读提供商详情（模型列表/上下文/图片/推理等级、清理后的 baseURL、重试策略/获取模型说明）；不显示 apiKeyRef/明文 key/长度/ref；无输入框/编辑/保存/添加按钮；空/旧宿主 404/离线/目录缺失有独立降级。
- Agent 预设：内置/自定义分组卡片、默认/异常药丸、说明；无「设为默认」/无写按钮；`canRead=true` 时「查看配置」进入只读组合 YAML 页（等宽、可横向滚动、可复制只读文本；`compositionAvailable=false`/404/503/截断分别提示）；空/不支持/离线错误独立。
- 远程连接：只读访问地址（公开地址经宿主清洗；仅回环显示「当前访问地址仅本机可用」不显示地址）、可用性状态；二维码登录/复制登录链接/审批配对/退出其他设备只作为「电脑端操作」说明行；不显示登录链接/二维码/令牌/查询串/设备列表；明确区分 App「连接」。
- Plugins：仍使用唯一 `PluginInventoryScreen`；AppBar 图标、通用设置「插件」行、现有 Drawer 三处同页。清单上方增加「官方插件配置」只读卡片组（子智能体/网页搜索与获取/Agent 循环/终端/会话日志；按宿主 `plugin-cards` 能力显示只读/密钥已配置/电脑端操作；不使用通用写，也不显示密钥/ref；失败仅显示只读不可用提示，不阻塞已安装清单/安装/更新/卸载/行情/市场/bundle 启停）；点卡片只读摘要弹层（无输入框/无保存）；既有安装/更新/卸载/行级启停/当前连接保护/重启提示/市场保持原样。
- 权限/降级：各页 403 不显示假重试（`当前连接无权查看`），404/405 旧宿主显示不支持文案（不伪装空数据），离线/5xx 显示重试；刷新失败保留旧数据并显示离线/过期横幅；所有页面不泄露 token/登录链接/密钥/ref/字段树。
- 真机边界：本轮无真机/真实宿主/真实键盘/TalkBack/系统字体；A1 仅 Widget/Node 测试覆盖 320dp/2.0x/深色逻辑无溢出与只读状态，真机截图与 S/K 项继续未验证。
  - 注：#264 A2 起已在既有模型/Agent 预设页面补充按证明的最小写入（见 §6.45）；#265 C1 起新增权限默认/Creator、官方卡片安全字段写入、entry 启停与第三方 schema 设置入口（见 §6.46）；账户/通用/远程只读语义保持。

### 6.42 #263 A1 代码复核修复（#263；reviewer-25 / backend-architect-19 / ui-designer-6）

- **Agent 预设组合安全投影**：`GET /dsh-settings/agent-presets?id=` 不再读取/复制 `readDocument().content` 原始 YAML；改用 `agentPresets.compositionInventory()` 的白名单字段（`entryId/moduleName/enabled/fiberState`）生成只读安全摘要。`condition` 表达式、原始 YAML、配置值、相对/绝对路径、`file:`/`http(s)`/`..` 模块名与内部地址一律不出现在响应；无法证明安全的模块/条目名替换为隐藏并返回 `redactedRows`。`compositionInventory` 缺失或预设 broken 时 `compositionAvailable:false`、无 `content`、`copyAllowed:false`；摘要按 UTF-8 字节（32 KiB）截断，截断时 `truncated:true`、`copyAllowed:false`、不产生半个 UTF-8 字符。`broken` 仅布尔；404 `agent-preset-not-found` 与旧宿主 404/405 区分。
- **预设列表 100 条上限**：默认项不因截断丢失（总保留默认项，其余取前 99 条；`truncated` 标明），`<100` 全量返回；默认来自 `isDefault`/`defaultId`。
- **模型 GET DTO 收口**：`GET /llm-providers` 不再返回 `settingsNs`/`settingsPath`/`apiKeyRef`；`baseURL` 仅保留合法 http(s) 的 origin（scheme+host+port，禁用 userinfo/query/fragment/任意 path；非法/非 http(s) 返回 null）；`keyWritable` 恒为 false/绝不从 `credentials.info.writable` 推导 true；密钥状态三态 `keyStatus: configured|unconfigured|unknown`（仅 `configured===true/false` 才确定，`describe` 失败/部分失败/字段缺失/无 ref → unknown）；`keyConfigured` 仅在确定时给出，unknown 时省略；`catalogModels` 仅含安全 `{id,name}`；`catalogModels` 空/缺失且目录无匹配时 App 模型数显示未知而非 0。
- **刷新与错误分类**：App 新增真实 `SocketException`/`ClientException`/`HttpException`、`TimeoutException`、`FormatException`、`ApiException(status 200/5xx/401/403/404/405)` 分类；离线/超时/服务端/权限/旧宿主/畸形分开。所有分区刷新遇 401/403（或旧宿主 404/405）清除旧数据并显示权限/重新扫码/不支持；仅离线/超时/5xx 保留旧快照并显示 `staleKind` 过期横幅。`404 agent-preset-not-found` 显示「预设不存在或已删除」且不重试。
- **账户/慢网/脱敏**：宿主 `getProfile`/`getBalance` 用 `Promise.allSettled` 并行（不串行 30s+30s），两项失败独立；App 账户请求超时 45s 覆盖并行最坏时延；`status:"unknown"` 显示「账户状态未知」与重试而非未登录（仅 `signed-out` 才未登录）；宿主对原始 contact 做邮箱/手机号脱敏，App 客户端再次脱敏，未知格式不展示原值；`profileStatus`/`balanceStatus` 独立失败。
- **模型/预设负载与缓存**：模型页 catalog 加载/刷新异步，不阻塞 provider 列表；catalog 失败保留旧 catalog 并标 `dsh-models-catalog-stale`，provider 列表仍可用；provider 刷新 401/403 清 provider+catalog（含 catalog 鉴权竞态），离线/5xx 保留旧数据并标 stale；模型数优先 provider 自带非空列表，否则目录匹配非空计数，否则未知；provider 列表首次/刷新不再被 catalog 等待拖住。Agent 预设组合/列表使用 `canRead = compositionInventory 可用`，不再依赖 `readDocument`。
- **Web Search 卡片三态**：`plugin-cards` web-search 返回 `state/keyStatus = configured|unconfigured|unknown`（不再用 default 表示未配置）；App 显示「密钥已配置/密钥未配置/密钥状态未知」，不再出现「使用默认」矛盾药丸；`desktop_only` 仍「电脑端操作」。
- **UI 复核**：首屏读取记住分区前不预加载 Models（默认分区待偏好读取完成/显式 initialSection），选中标签 `ensureVisible` 在恢复后滚入视口；标签 Semantics 采用容器 + `ExcludeSemantics` 避免重复播报、`inMutuallyExclusiveGroup`/selected；错误/空/状态横幅 liveRegion；未配置折叠行最小 48dp；所有页面列表底部 SafeArea、ListView `AlwaysScrollableScrollPhysics`（短列表可下拉）；模型/状态说明改用 ink2（不使用低对比 ink3）；通用→插件行不再标整页「只读」，改为「管理」并说明官方卡片只读、插件管理可用；Plugins 页面操作/结果/警告/错误/部分失败/保护/重启横幅排在官方卡片之前；官方卡片加载失败可重试且不清空已有卡片（旧卡片+stale 提示）；官方卡片标题/描述/状态与中心全部新增文案走 L10n（zh/en）。

### 6.43 #263 A1 第三轮复核修复（backend-architect-19 / ui-designer-6）

- **不可复制即不可选择**：组合摘要 `copyAllowed == false` 或 `truncated == true` 时，App 使用普通 `Text` 而非 `SelectableText`，避免通过系统选择菜单绕过复制禁用；`copyAllowed == true` 且未截断才可选中复制。测试断言截断页无 `SelectableText`。
- **账户权限与 null 映射**：`getProfile`/`getBalance` 的 rejected 错误或 fulfilled 结果包含 `owner-required|forbidden|unauthorized|permission-denied` 等权限语义时，整个 `/dsh-settings/account` 返回 **403 `account-forbidden`**（不降级为 200 `profileStatus:"failed"`，不返回已读出的另一部分快照）；`getProfile`/`getBalance` 返回 `null`（授权/登录变化）时重新调用 `getState()`：变为未登录 → 200 `signed-out/unknown`；仍为 `credential-stored` → 403 `account-forbidden` 丢弃本次快照；禁止沿用旧登录态。方法缺失用内部 sentinel，不当作 null。
- **组合权限错误**：`compositionInventory()`（及预设列表 `remoteExportList()/list()`）权限错误 → 403 `agent-presets-forbidden`；普通异常 → 503 `agent-preset-read-failed` / `agent-presets-unavailable`；旧宿主 404/405 仍为 unsupported；`agent-preset-not-found` 404 仍为预设不存在/删除。
- **Web Search 两凭据聚合**：任一凭据 `configured === true` → `configured`；两项均可判定且均为 false → `unconfigured`；任一查询失败、字段缺失、引用缺失或返回非布尔 → `unknown`（绝不把部分失败误报为未配置）；state 与 keyStatus 同步。
- **官方卡片刷新权限**：App `_officialCards` 刷新遇 401/403 清空并显示 `plugin-official-cards-forbidden` 权限态（不显示旧卡、不显示 stale/retry）；普通失败保留旧卡并标 `plugin-official-cards-stale` + 重试；初始普通失败显示 unavailable + 重试；`_officialCardsErrorKind` 区分 auth/forbidden/error。Web Search 弹层只保留一个密钥状态药丸（去重）。
- **通用设置英文行**：`/dsh-settings/general?locale=en` 返回英文 title/value（Default session permission / Show code work view / Upload session log with official model API / Current version / On / Off）；中文权限名回退安全 ID/已知英文名；英文 rows 断言无中文。
- **模型 baseURL 仅 origin**：`dshSettingsSafeBaseUrl` 与 App `_safeBaseUrl` 均只返回 `origin`（scheme+host+port），禁止 userinfo/query/fragment/任意 path；补充 path 哨兵测试。
- **FiberState 数值映射**：DSH 真实 `FiberState` 为 0–5；`dshSettingsFiberState` 白名单映射 `0 pending / 1 loading / 2 active / 3 failed / 4 disposed / 5 unloading`，字符串仅兼容已知值；其他数字/字符串不输出 `state`，不原样输出任意值。测试用真实数值 fixture（0/2/5/99）。
- **预设列表默认项不丢**：列表扫描不再截断前 1000 条；100 条上限始终保留默认项，`truncated` 标明；App 预设列表在 `truncated == true` 时显示 `dsh-agent-presets-truncated`「部分预设未显示，请到电脑端查看完整列表。」；测试用 1200 条、默认项位于 1100 验证。
- **测试/文档**：新增第三轮 host 测试（账户权限/null、组合权限/普通异常、英文通用、Web Search 三态组合、数值 FiberState、>1000 预设）；App 新增/更新（不可选择/复制、truncated 提示、英文非空通用行、401 清卡权限态、弹层去重、英文 320dp/2.0x、插件横幅顺序）；docs/03/05/07/02 同步。

### 6.44 #263 A1 第四轮小修（reviewer-25 P2/P3）

- **通用设置 App 传 locale**：`Api.dshSettingsGeneral({locale='zh'})` 生成 `/api/dsh-settings/general?locale=...`（与 account 一致）；`DshSettingsCenterDataSource.fetchGeneral({locale})` 与 `ApiDshSettingsCenterDataSource` 透传；`_GeneralSection._load` 传 `L10n.lang`。生产英文界面不再收到中文 rows；测试经真实 `Api` + `MockClient` HTTP 断言请求 URL 带 `locale=en` 且渲染英文行（非仅 fake source 预置英文）。
- **中心英文 320dp/2.0x/深色**：模型 provider 行 `_CenterRow` 尾部药丸改 `Flexible(loose)` + 右对齐，避免 2x 英文长状态/长名称横向溢出（不改变 configured/unknown 能力语义）；补 `L10n.lang='en'` + 320×640 + TextScaler 2.0 + 深色 + configured/unknown 药丸断言。
- **账户 401 刷新**：补中心页账户 401 刷新直接用例：清空旧资料/余额并显示「访问口令未通过验证，请重新扫码连接」，不显示 stale/假重试。
- **文档同步**：§6.13/§6.42/§6.43 的模型 `baseURL` 统一明确为「仅 origin（scheme+host+port），去 path/userinfo/query/fragment」。

### 6.45 #264 A2：模型列表编辑与 Agent 默认预设专用页安全写入（V1，协议 1）

**范围（最小闭环）**：本轮只开放两个动作（专用前缀 `${basePath}/api/dsh-settings/dedicated/v1`，默认 `/m/api`）：
① 模型列表 `editModels`（新增/删除/修改显示名；动作 payload `{changes:{models:[{id,name?}]}}`）；
② Agent 默认预设 `setAgentDefault`（payload `{choiceId}`，仅写 `agent-preset-registry.selectedDefault`）；③ 权限默认预设 `setPermissionDefault`（payload `{choiceId}`，仅写 `permission.defaultPreset`，与 Agent 默认分开目标/动作/审计）；④ 官方卡片逐字段 `setOfficialCardField`（payload `{value}`，仅 `HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY` 已登记标量字段，逐字段单 namespace 写入）。
**明确保持只读/电脑端操作**：`baseURL`、API Key/凭据写入（Web Search 凭据仅 T10 高级编辑器可信槽位）、添加/删除 provider、模型发现/`probe`、组合编辑、插件市场索引写、Shell/Session Log 无可证明字段、第三方自定义 React 页面。未新增导航框架；App 在既有模型/Agent 预设/Plugins/通用设置页按目标能力显示最小写入控件；#265 C1 扩展见 §6.46。旧 `POST /llm-providers`、`/llm-providers/probe`、`/defaults`、market `/indexes` POST 继续 409 `dedicated-write-disabled`，不触发出网/凭据/配置副作用；通用 `/host-settings/v2/{prepare,mutate,secret,credential}` 继续拒绝静态/动态专页 ns（`llm-*`、`agent-preset-registry`、`permission`、`plugin-market` 等）。

**目标证明表（服务端解析，客户端不传 ns/path/ref/任意值）**：

| 领域 | 可信包/来源/entry | 目录地址 | 可写路径 |
|---|---|---|---|
| 模型 | `@deepseek-ai/dsh-base` → `@deepseek-ai/dsh-llm-deepseek-api-key` / `llm-deepseek` | `provider=deepseek-official`，`settingsNs=llm-deepseek`，`settingsPath=[]` | `llm-deepseek.models` |
| 模型 | `@deepseek-ai/dsh-base` → `@deepseek-ai/dsh-llm-pi-ai` / `llm-pi-ai` | `settingsNs=llm-pi-ai`，`settingsPath=["providers",<provider>]`（provider 为安全 id） | `llm-pi-ai.providers.<provider>.models` |
| Agent 默认 | `@deepseek-ai/dsh-base` → `@deepseek-ai/dsh-agent-preset-registry` / `agent-preset-registry` | 固定 ns `agent-preset-registry` | `selectedDefault` |

证明条件：`configEditor.entries()` 唯一 `options.id===ns` 且 `options.name` 与表一致；`profileContext.startedBundles` 含来源 bundle；`configEditor.load()` 的 PatchIndex 证明该 entry 由来源 bundle patch 的 `insert` 行真实提供（缺 index/仅 metadata/来源不符 fail-closed）；`settings.describe({redactSecrets:true})` 唯一行、原生 revision 非负安全整数；模型须完整证明 `models` 为 array、`models.*` 为 object、`models.*.id` 与 `models.*.name` 均为普通非 hidden/非 secret/非 credential-ref/非未知角色/非业务对象键的 string，且当前列表非空、逐项 id 安全且唯一、name 若存在必须为非空安全 string（不依赖 `describe` 已剥离的 volatile 元数据，写前仍由宿主 `settings.mutate` 校验 volatile）；pi-ai provider 的 `models` 缺失/空数组/仅 `modelOverrides` 视为继承内置目录，只读 `models-inherited` 不签发目标。Agent 仅接受新 `agent-preset-registry` 代际：配置 entry 或 settings 行出现旧 `agent-presets` → `agent-preset-generation-ambiguous`；候选只接受 `agentPresets.remoteExportList()`（要求 `defaultId` 且恰有一个 `isDefault` 与该值一致，不回退 `list()`）；真实 `describe` 只投影 volatile 字段（存在 `selectedDefault`、不含非 volatile `default`）：`selectedDefault` 若存在必须为字符串且等于该服务有效默认（`agentPresets.defaultId`/`remoteExportList`，含 `default` 回退），未设置时以服务有效默认与实际唯一 `isDefault` 候选为准，不读取/不要求 `row.value.default`；不一致 → `default-effective-unproven`；重复/非法/当前默认不在候选或已损坏 → 只读。任一无证明：目标 `canWrite:false`、省略 `targetId`/`revision`、`actions:[]` 并给出稳定 `reason`（`provider-not-supported` / `write-identity-unproven` / `settings-unavailable` / `schema-unverified` / `models-inherited` / `models-unavailable` / `audit-unavailable` / `settings-not-writable` / `agent-preset-generation-ambiguous` / `default-effective-unproven` / `agent-presets-unavailable` / `default-preset-unavailable` 等）；`permissionDefault` 按 `permission` entry 证明 + 公开 `permissionPresets.defaultPreset` getter 与 `catalog().defaultPreset` 交叉一致、`catalog().defaultOptions` + `resolve` 候选 sandbox/approval 证明（stored `defaultPreset` 若存在须等于有效默认；不可证明/服务缺失/权限错误只读，不影响 Agent 目标）；`creator` 仅当候选含未损坏 `cordis` 且 `resolve/mount/agents.create` 能力齐备时 `available:true,presetId:"cordis"`，否则只读原因。

**只读发现端点**（`GET/HEAD`；显式 `x-mobile-token` → 401；只读限流复用中心桶 120/分钟/来源 + 1200/分钟全局；`cache-control: no-store`；其他方法 405）：

- `GET /m/api/dsh-settings/dedicated/v1/models` → 200 `{ok:true,protocol:1,epoch,policyVersion:1,targets:[Target]}`。`Target={providerId,name,canWrite,reason?,targetId?,revision?,actions:["editModels"]|[],values:{models:[{id,name?}]},limits:{maxModels:100,modelIdMaxLength:120,modelNameMaxLength:120},key:{state:"unknown",canSet:false,canUnset:false,reason:"credential-write-not-enabled"}}`。目录缺失/抛错/任一项畸形 → 503 `capability-unavailable`（不伪造空集合成功）。响应不含 baseURL/apiKeyEnv/ref/密钥/隐藏兄弟/未知属性/原始 schema。`targetId` 是短时随机不透明句柄（服务端内存映射，10 分钟过期、最多 2048 条，重启/过期失效），服务端绑定认证上下文（token 指纹）、profile、dedicated epoch、协议/策略版本、领域、真实 entry/package/source、目录身份、ns、路径、revision 与脱敏状态摘要；token 本身不编码 ns/path/包名，也不是 bearer 授权，每次写前服务端重新证明。
- `GET /m/api/dsh-settings/dedicated/v1/agent-presets` → 200 `{ok:true,protocol:1,epoch,policyVersion:1,agentDefault:Target,permissionDefault:Target,creator:{available,presetId?/reason?}}`；`Target={targetId?,revision?,canWrite,reason?,actions:[...]|[],values:{defaultId},choices:[{choiceId,label,disabled}],limits:{}}`。`agentDefault` 动作 `setAgentDefault`，`permissionDefault` 动作 `setPermissionDefault`（独立目标/动作/确认/审计）；权限服务只读原因 `permission-presets-unavailable|permission-presets-forbidden|default-effective-unproven|default-preset-unavailable` 仅使权限目标只读，不使整个 Agent 目标 403/只读（Agent 服务权限拒绝仍 403 `agent-presets-forbidden`）。

**提交端点**（`POST`；显式 token 401；复用共享写限流 `prepare`/`mutate` 各 20/分钟/来源 + 200/分钟全局 → 429；严格 `application/json` 415；体积上限 65536 → 413；其他方法 405；`no-store`）：

- `POST .../models/prepare` 或 `.../agent-presets/prepare`：请求严格 JSON `E={targetId,epoch,policyVersion,expectedRevision,requestId(UUID),action,payload}`，禁止未知键/重复键/`ns`/`path`/`ops`/`ref` 等客户端寻址字段；domain 与 action 必须匹配（models→`editModels`；agent-presets→`setAgentDefault` 或 `setPermissionDefault`，且须与目标 kind 一致，错配 409 `target-changed`；official-cards→`setOfficialCardField`）。模型 payload 只允许 `{changes:{models:[...]}}`，每项只允许 `id` 与可选 `name`；ID 1–120 位安全字符、唯一、1–100 个；显示名 1–120 字符。prepare 校验目标句柄/epoch/策略/身份/目录/版本/候选/值并计算差异，**不写宿主、不写审计、不消费请求票**；成功 `{ok:true,protocol:1,requestId,ticket,expiresAt,requiredConfirmation:"strong",confirmationRequired:true,riskReasons,diff,revision}`。`diff` 为脱敏前后摘要（模型 `{kind:"add|remove|edit",id,name?}`，Agent `{kind:"edit",field:"selectedDefault",before,after}`）。无差异 `422 validation`（`fieldErrors:[{field,code:"no-changes"}]`）；模型重排不支持 `order-unsupported`；Agent 损坏/不在候选 `disabled`/`not-in-enum`。
- `POST .../models/mutate` 或 `.../agent-presets/mutate`：同一 E + `ticket` + `confirmation`（必须 `"strong"`）。提交在共享 ns 锁内重新鉴权/读取目录/配置 entry+包+来源+PatchIndex/`settings.describe` 行与 revision/schema/模型列表或 Agent 候选与 effective default，重建目标句柄并与原 `targetId` 比较；任何漂移 → 409 `target-changed`/`revision-conflict`/`epoch-changed`/`schema-changed`。票 60 秒一次性，绑定认证上下文、domain、epoch、策略、targetId、expectedRevision、requestId、action、规范化 payload 摘要与版本；票篡改/缺失/跨域/弱确认 → 403 `confirmation-required`；过期 → 409 `ticket-expired`（删除票据，不写）。
  - 模型写仅生成定点 path ops：现有条目只改 `models.<i>.name`（或不改；清除显示名即 `unset models.<i>.name`，可能恢复继承/默认显示名（若继承/默认也没有则移除覆盖/留空），diff 记 `inherit:true,after:""`），删除按倒序 `unset models.<i>`，新增在末尾 `set models.<len>` 为 `{id,name?}`；**绝不整对象覆盖 models 或现有模型条目**，隐藏兄弟/未知属性（contextWindow/inputModalities/compat/自定义字段等）保留；同 ns 其它字段（baseURL/apiKeyEnv/retryPolicy 等）不动。禁止调整现有/新增模型顺序；`maxOps=256`，超出返回 422 `too-many-ops`。
  - Agent 写仅 `settings.mutate("agent-preset-registry",[{op:"set",path:["selectedDefault"],value:choiceId}],expectedRevision)`。
  - 写前必须成功持久化 `source:"mobileDedicated"` 的 pending 审计（失败则零宿主写）；成功后回读最新专页目标，成功响应 `{ok:true,protocol:1,requestId,result:"applied",revision?,view?}`（回读失败 `refreshRequired:true`）；审计终态落盘失败返回 `503 audit-unavailable` 且 `result:"applied",refreshRequired:true`（不伪报未执行）。宿主 CAS 冲突 → 409 `revision-conflict`（附 `latestRevision` 与最新脱敏 `view`，审计 `conflict`，保留请求摘要不重放）；宿主其他异常/断线 → `503 outcome-unknown`、`result:"unknown"`、审计 `unknown`（`host-error`），不自动重试、不据值相同推断成功；客户端回读专页目标核对。同一 requestId 重放只返回已记录摘要（`refreshRequired:true`）不第二次调用宿主；同 ID 不同意图 → 409 `request-reused`；写前拒绝（校验/票据/版本冲突等）释放 requestId，允许修正后同 ID 重试。
  - 审计：固定 `source:"mobileDedicated"`，仅 `ns`、策略静态路径模板（deepseek `models.*`/`models.*.name`；pi-ai 固定通配 `providers.*.models.*`/`providers.*.models.*.name`，不含真实 provider route；Agent `selectedDefault`）、动作、结果、稳定原因码、请求 ID、真实前后 revision、时间；不含模型 id/显示名、预设值、baseURL、ref、密钥、票据、原始异常或草稿。复用 `/host-settings/v2/audit` 查询，DTO 公开原因码含 `ticket-expired`/`target-changed`/`outcome-unknown`/`in-progress`。
  - 错误体：`{ok:false,protocol:1,error,requestId,fieldErrors?,latestRevision?,view?,result?,refreshRequired?}`；稳定码含 `malformed`/`validation`/`confirmation-required`/`ticket-expired`/`revision-conflict`/`target-changed`/`epoch-changed`/`schema-changed`/`request-reused`/`in-progress`/`capability-unavailable`/`audit-unavailable`/`outcome-unknown`/`rate-limited`。
  - 端点登记：`lib/transport/endpoint-registry.js` 登记 6 个端点（2 个 GET/HEAD + 4 个 POST），方法/鉴权与实现一致。

**App（既有只读页上最小写入）**：`Api` 增 4 个专用方法；`DshSettingsCenterScreen` 新增独立 `DshSettingsDedicatedSource` 能力接口（旧只读 fake/旧宿主不实现即自动降级只读）。模型详情页仅当服务端目标 `canWrite=true` 且 `actions` 含 `editModels` 时显示「编辑模型列表」按钮 → 底部弹层草稿（编辑显示名/删除/添加新模型，逐项客户端校验；现有 ID 不可改、不支持重排）；保存先 prepare，确认弹层展示服务端 diff 与强确认提示（清除显示名明确标注「恢复继承/默认」），再以同一 E + ticket + `confirmation:"strong"` 提交；成功关闭弹层、服务端已清 `/api/catalog` 15s 缓存并刷新列表。409 冲突保留草稿并应用最新 `view`（或重读专用目标），目标变只读则禁用保存；用户再次点击保存以新 targetId/revision/requestId 重基；票据过期/确认失效提示重新确认且不自动重试；未知结果（含 mutate 阶段 500/502/504 与 HTTP 200 畸形/非对象体）冻结保存、主动回读但绝不自动重发或推断成功，提供「刷新状态」后由用户重新决定；503 capability/audit 已知失败保留草稿可重试。Agent 预设页仅在 `agentDefault.canWrite=true` 且候选可选、未损坏、非当前默认时显示「设为默认」，确认后分开提交；冲突保留所选预设并可重试；未知冻结不重试；`permissionDefault` 仅当独立目标 `canWrite=true` 且动作 `setPermissionDefault` 时显示候选与单独「设为默认」按钮（独立确认/冲突/未知状态）；`creator.available=true,presetId="cordis"` 时显示「用 Creator 新建会话草稿」，仅打开新建会话弹层并预选 cordis，不自动创建/发送、不改默认；组合编辑无写入控件；官方卡片按字段目标显示修改按钮与逐项强确认/未知冻结；独立 entry 行按 `canToggle` 走 `/plugin-inventory/entry-toggle`；第三方插件设置入口打开既有编辑器并仅列非内置第三方命名空间（含 `autoGenerate:false`）。所有新增文案走 L10n；320dp/2.0x/深色下无溢出；旧宿主/旧源/404/403/只读原因继续显示 A1 只读说明且无编辑控件。

**未验证/边界**：真实运行中 DSH 宿主加载本插件后的真实 provider/预设端到端写入与 `settings.describe` 真实 schema/PatchIndex 形态（测试使用与 0.3.0-rc.4 安装源码一致的受控 fixture）；真实 LAN/TLS、真机截图/2.0x 系统字体/软键盘/TalkBack 未执行；凭据/API Key/baseURL/添加删除 provider/发现/市场索引写/第三方自定义 React 页面未交付；#265 C1 的权限默认/Creator/官方卡片安全字段/entry 启停/第三方 schema 入口见 §6.46；#266 C2a 的 baseURL 同源修改、reasoning/retry 定点编辑、目录/自定义 provider 安全添加与配置实例删除见 §6.47（API Key/凭据写入、模型发现/probe、跨源 baseURL 与任意代理仍未交付）。


#### 6.45.1 #264 A2 审查修复（P1 + 安全证明补强）

- **pi-ai 继承目录 P1**：仅当已配置 pi-ai provider 的显式 `models` 为非空数组且通过完整 schema/值证明时才签发 `targetId`/`revision`/`canWrite:true`。`models` 缺失、空数组或仅 `modelOverrides`（配置 profile 存在但 `models` 未显式列出）→ `canWrite:false`、无目标句柄/版本、`reason:"models-inherited"`、`values.models:[]`，不会用空列表覆盖内置目录；未配置 profile（目录声明但 profile 不存在）→ `models-unavailable`。DeepSeek `deepseek-official` 等非继承目录 provider 显式 `models` 为空也按 `models-unavailable` 只读。
- **模型 schema 完整子路径证明**：不再只检查 `models` 是 array；必须依次证明 `models` 为 array、`models.*` 为 object、`models.*.id` 与 `models.*.name` 均为普通、非隐藏、非 secret/credential-ref/未知角色的 string，且路径不含业务对象键；任一不满足 → `schema-unverified`、无句柄/版本、不投影该 provider 模型值（`values.models:[]`）。当前值中 `name` 非 string（数字/null/对象等）、空串/空白、控制字符/超长等一律不当作“不存在”，目标只读 `models-unavailable` 且不投影；仅正常显式列表可写。
- **Agent 代际与有效默认证明**：拒绝旧 `agent-presets` 与新 `agent-preset-registry` 双注册共存（配置 entry 或 settings 行任一出现旧命名空间即 `agent-preset-generation-ambiguous` 只读）；候选只接受 `agentPresets.remoteExportList()`（必须有 `defaultId` 且恰有一个 `isDefault` 与该值一致），不再回退普通 `list()`；真实 `describe` 只投影 volatile `selectedDefault`（不包含非 volatile `default`）：`selectedDefault` 若存在必须为字符串且等于 `remoteExportList()/defaultId` 的实际有效默认（否则 `default-effective-unproven` 只读）；未设置（如新装 profile `value:{}`）时以服务 `defaultId` 的实际有效默认（含 `default` 回退）与唯一 `isDefault` 候选为准，不从 `row.value.default` 读取 fallback。GET、prepare、锁内 mutate 均由同一构建/重验逻辑同步检查；锁内出现双注册或状态漂移返回 409 `target-changed` 零写。
- **App 未知结果分类**：mutate 阶段 HTTP 500/502/504 与 HTTP 200 畸形/非对象体按“结果未知”冻结保存、回读目标、不自动重试；503 `capability-unavailable`/`audit-unavailable`（无 `result:unknown|applied`）保留已知失败语义，草稿保留并允许用户重新确认/保存；`result:applied`（含审计终态失败）按已应用处理并提示/刷新。
- **保存后缓存**：专用 mutate 宿主写成功（含审计终态失败 `result:applied`）立即清 `/api/catalog` 15 秒缓存，App 刷新/重新读取目录即可见新模型显示名或新 Agent 默认值；失败/未知/冲突不误清。
- **重放协议**：专用 mutate 同 requestId 重放不再返回通用 `contractVersion:2`；2xx 返回 `{ok:true,protocol:1,requestId,result,revision?,refreshRequired:true}`，错误返回 `{ok:false,protocol:1,error,requestId,...,refreshRequired:true}`（冲突保留 `latestRevision/fieldErrors`）。
- **审计模板/上限**：pi-ai 审计字段模板固定为策略通配 `providers.*.models.*` 与 `providers.*.models.*.name`（不含真实 provider route）；`maxOps=256`（覆盖 100→100 替换的 200 个定点操作），超出返回 422 `{field:"models",code:"too-many-ops"}` 而不再误报 409 `target-changed`。
- **权限分类**：Agent 远程列表/服务异常按 code/name/message/status 识别 `owner-required|owner-only|forbidden|unauthorized|permission-denied|access-denied|not-authorized` 与 HTTP 401/403 → 403 `agent-presets-forbidden`，不降级 200 只读。
- **显示名 unset 语义**：清除显示名生成 `unset models.*.name`（可能恢复继承/默认显示名，否则移除覆盖/留空），prepare diff 带 `inherit:true` 且 `after:""`；App 确认行明确显示「清除显示名…→ 恢复继承/默认或留空」，提示文案一致；写后回读 view/刷新列表展示宿主实际继承结果。


### 6.46 #265 C1：权限默认、Creator、官方卡片安全字段、entry 启停与第三方 schema 设置

- **权限默认 `permission.defaultPreset`**：复用 `/dsh-settings/dedicated/v1/agent-presets` 端点但独立目标/动作/claims kind/票据/确认/审计；证明 `permission` entry（`@deepseek-ai/dsh-base` 的 `@deepseek-ai/dsh-permission-presets`，PatchIndex insert）、唯一 settings 行与 `defaultPreset` 普通 string schema；只使用公开 API：`permissionPresets.defaultPreset` getter 与 `catalog().defaultPreset` 交叉一致（不再依赖 TS-private `defaultSettings()`），`catalog().defaultOptions` 非空/去重/安全 choiceId（排除 `auto`/`custom`），每个候选 `permissionPresets.resolve(id)` 必须给出安全 `sandbox`/`approval` 语义并随 choices 公开；`stateDigest` 绑定 effective + 候选项 id/label/sandbox/approval/disabled（同名变权旧目标 409 `target-changed`）；`values={defaultId,effectiveDefaultId,storedDefaultId}` 区分生效/已存；`storedDefaultId` 与 Agent `agentDefault.values.storedDefaultId` 统一门禁：仅当身份/代际/普通非 hidden/secret/ref schema/服务非 forbidden/允许 ID 形状/与 effective 一致且可写全部证明后才返回，任一不满足返回 `null`（不依赖 describe `redactSecrets`），正向仍同时显示已存与生效；prepare `diff` 含 `beforeEffect/afterEffect`（旧→新沙箱/审批）。`row.value.defaultPreset` 未设置时以服务有效默认与实际候选为准；`permissionPresets` 缺失/getter 缺失或与 catalog 不一致/resolve 缺失或畸形/抛权限错误 → 仅权限目标只读（`permission-presets-unavailable`/`permission-presets-forbidden`/`default-effective-unproven`），**不使整个 GET 403**；Agent roster `forbidden` 时 `agentDefault` 只读 reason `agent-presets-forbidden`，权限目标仍独立可写。Agent 目标与权限目标互不签发/不接受对方动作（错配 409 `target-changed`）；成功/拒绝审计字段模板为 `defaultPreset`，不落值；写 `permission.defaultPreset`，不改 `agent-preset-registry.selectedDefault`。
- **Creator 能力**：`GET .../agent-presets` 的 `creator` 仅当新代 `remoteExportList` 候选存在未损坏 `cordis`、`agentPresets.resolve`/`mount` 可用且 `agents.create` 存在时返回 `{available:true,presetId:"cordis"}`，否则只读原因（`cordis-unavailable`/`new-session-unavailable`/`agent-presets-unavailable`）。GET 不创建会话；App 按钮仅打开既有新建会话弹层 `initialPreset:"cordis"`，由用户显式创建，不自动发送、不改默认。
- **官方卡片安全字段**：新增 `GET /m/api/dsh-settings/dedicated/v1/official-cards`（返回 `{ok,protocol:1,epoch,policyVersion,targets:[{cardId,fieldId,key,label,labelEn,kind,value,targetId?,revision?,canWrite,reason?,actions:["setOfficialCardField"]|[],limits}]}`）与 `POST .../official-cards/prepare|mutate`（严格 E，payload 仅 `{value}` 标量，domain `official-cards`）。字段白名单固定映射 `HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY` 已登记条目：`web-search-deepseek.model/maxTokens`（`web-search` 卡）、`subagent.maxDepth/maxActiveSubagents`、`agent-loop.maxParallelToolCalls`、`action-cards.enabled`；每个目标单字段单 namespace、独立 prepare/60s 一次性票/强确认/CAS/共享 ns 锁/锁内重验来源+entry+包名+started bundle+PatchIndex/版本/当前值；WAL 审计 `source:"mobileDedicated"`，静态路径模板（如 `model`/`maxTokens`/`maxDepth`/`enabled`），不落值/secret/URL。**只读目标值投影仅在可信策略+普通 schema+当前值均通过时返回 `value`，否则 `value:null`**（身份/包名/来源/schema/角色失败不得泄漏当前值）。值校验：数字安全整数并在字段范围（`maxTokens` 1–1,000,000；`maxDepth` 0–64；`maxActiveSubagents`/`maxParallelToolCalls` 1–64），模型 ID 安全形状且拒绝 URL scheme/`..` 路径段（≤120；不改既有模型列表规则），布尔严格 boolean；无 unset；无差异 422 no-changes、错型/越界/非法值 422、未知目标 409 `target-changed`。App 官方卡片编辑复用共享未知结果分类：mutate 阶段 503 `outcome-unknown`/`result:"unknown"`、500/502/504/HTTP200 畸形、Socket/Timeout/Http/ClientException 均冻结保存、禁用保存、主动回读目标且不自动重试；专用 GET 401/403 显式显示鉴权/无权限错误，不吞成不支持/普通只读。只读：缺可信 entry/来源不存在/包名不符/未启动 bundle → `write-identity-unproven`；缺行/歧义 → `settings-unavailable`；隐藏/非普通角色/类型不符 → `schema-unverified`；当前值非法 → `field-unavailable`；写能力/审计不可用 → `settings-not-writable`/`capability-unavailable`。Shell（bash-sandbox/pwsh-sandbox）与 Session Log 在 C1 时无已登记策略；自 C3 §6.49 起新增真实 schema/包/source/entry/PatchIndex 可证明的字段（不满足者仍只读）；Web Search 凭据不进入官方卡片白名单，仍只走既有高级编辑器 T10 `web-deepseek-api` 可信槽位（不开放任意 ref/明文）。`action-cards` 在 A1 官方卡片列表新增只读状态/开关目标（`/dsh-settings/plugin-cards` 顺序 append，不破坏既有条目）。
- **Plugins entry 级启停**：`GET /m/api/plugin-inventory` 与 `POST /m/api/plugin-inventory/entry-toggle` 共用同一授权条件（`entryControlEligibility`）：运行态 entry 唯一、非 bundle 行覆盖、manager `listPlugins` 唯一匹配、`patchId` 非空、无 `readOnlyReason`、`moduleName`/`enabled` 与运行态一致、非当前插件；否则只读/拒绝并给出稳定原因（`entry-managed-desktop`/`entry-toggle-unavailable`/`entry-identity-mismatch`/`entry-state-mismatch`/`entry-bundle-managed`/`entry-ambiguous`/host `readOnlyReason`）。POST 严格 JSON 仅允许 `{entryId,enabled,expectedEnabled?,confirm?}`（未知键 400 `unknown-field`；entryId 形状/长度/无 `..`；类型严格）；必须 `confirm:true`（缺确认 400 `confirmation-required`），`expectedEnabled` 与当前不一致 409 `entry-state-changed`，同态 409 `entry-state-unchanged`，同 entry 在途 409 `entry-toggle-in-progress`；锁外 fresh 重读拒绝漂移/歧义/bundle 覆盖，只调用 `pluginManager.setPluginEnabled`。`finishPluginOperation` 对 toggle/uninstall 明确区分 `application:"applied"`→succeeded、`"restart-required"`→succeeded+restartRequired、`"overridden"`→status `overridden`（不成功/无需重启）、`"failed"`/缺失→failed、`"cancelled"`→cancelled；未知枚举→failed+`unknown-application`+outcomeUnknown，绝不默认成功（bundle toggle 共用）。App entry 启停前显示确认并发送 `expectedEnabled`+`confirm:true`；`overridden` 显示「已保存但被更高优先级覆盖，未生效」而非成功/重启提示；独立配置条目在三 Tab 上方「独立配置条目」区渲染。
- **第三方插件 schema 设置入口**：`/host-settings/v2/namespaces` 与 describe view 新增 `builtin` 布尔（已知内置/专用页/桌面页或 `pluginId` 属 `@deepseek-ai/*` 为 true；其余为 false），不改变既有字段；App `HostSettingsV2Screen(thirdPartyOnly:true)` 仅列 `!builtin && !isDedicated && !isDesktopKnown && pluginId 非空且非 @deepseek-ai/*` 的命名空间（含 `autoGenerate:false`），从 Plugins 页「第三方插件设置（schema 字段）」与 设置中心→通用设置→高级→「第三方插件设置」进入。复用既有通用设置编辑器与 T8–T10 安全写/隐藏/业务对象/不可读只读/自定义页提示，不渲染第三方自定义 React 页面。
- **验证**：`test/host-settings-dedicated.test.mjs`（permission 正负例/Creator/官方卡片正负例/跨动作/审计/泄漏哨兵）、`test/plugin-install-update.test.mjs`（entry 启停正负例/旧宿主）、`test/dsh-settings-center.test.mjs`（action-cards 卡片顺序）；Flutter `issue264_settings_dedicated_test.dart`（权限默认 + Creator 草稿/只读）、`issue265_settings_plugin_writes_test.dart`（官方卡片编辑/确认/未知/只读、entry 启停、第三方入口）、`issue245_host_settings_v2_test.dart`（thirdPartyOnly 过滤/hint）、`issue263_dsh_settings_center_test.dart`（第三方插件设置入口）。


### 6.47 #266 C2a：模型 provider 配置补全（复核修复版：baseURL 同源 / 真实 schema reasoning+retry / 目录默认端点添加 / 配置实例删除）

仅复用现有 `/m/api/dsh-settings/dedicated/v1/models`（GET/prepare/mutate）与共享安全内核（信封/目标句柄/60s 一次性票/强确认/共享 ns 锁/锁内重验/expectedRevision CAS/409 草稿重基/unknown 回读不重试/审计 `source:"mobileDedicated"`），不新增路由/页面/导航。**C2a 明确不做**：API Key/凭据写入与 T10 槽位、模型发现/probe、任意新 baseURL/跨源地址/自定义 provider 添加、第三方自定义 React 页面；旧 `/llm-providers` POST/probe、`/defaults` 继续 409，通用 `/host-settings/v2` 旁路继续拒绝模型专页 ns。

- **GET 目标（动作解耦）**：`targets` 为已配置且可证明的目录/自定义（pi-ai settings 合成/目录 declared 实例）provider。`canWrite` 表示至少一个动作可写，客户端/服务端必须按 `actions` 逐动作判定：`editModels`（仅模型列表完整子路径证明+显式非空 models）、`editProvider`（仅配置字段 schema 证明）、`deleteProvider`（仅非目录内置/非 deepseek、未被引用）；`models` 证明失败**不阻止** `editProvider`/`deleteProvider`，只不签发 `editModels`，并在目标上给 `modelsReason`（`write-identity-unproven`/`schema-unverified`/`models-inherited`/`models-unavailable`/`capability-unavailable`）。`targetId`/`revision` 在任一动作可写时签发，绑定 kind/provider/rule/真实 entry+package+source/ns/profile+model 路径/revision/模型+配置+profile stateDigest；仅当无任何动作可写时 `canWrite:false` 并给 `reason`。`deleteReason` 为 `provider-builtin` 或 `provider-in-use`。`values.config` 仅在身份+普通 schema 证明且当前值校验通过后投影：`{sameOriginOnly:true, apiBaseOrigin:string|null, apiBaseEditable, apiBaseReason?, reasoning?:{value,choices}, reasoningReason?, retry?:{values,editable,invalid?,mode:{value,choices}}, retryReason?, nativeAuthMayApply:boolean}`；不泄漏 baseURL path/apiKeyEnv/ref/隐藏兄弟/未知属性/非法当前对象。`nativeAuthMayApply` 纳入目标摘要与 stateDigest（目录 nativeAuth 声明或内置规则默认端点保守提示），元数据变化使旧目标失效。
- **关闭 addCustomProvider（C2a 历史；C4a 见 §6.50 按服务端生成 id/ref 最小闭环开放）**：无法证明新自定义 route 不会继承隐式环境/账号/存储凭据，C2a **不开放**自定义 provider 添加：`addTargets` 仍包含 `kind:"custom"` 只读说明（`canWrite:false, reason:"custom-provider-disabled", actions:[], 无 targetId`），`addCustomProvider` 动作从协议白名单移除（客户端提交该动作/未知字段/任何 `apiKeyEnv`/`displayName` 均 400 malformed 零写）；不新增/不派生 route id，不写/不继承凭据引用。C2b 另做。
- **addCatalogProvider（仅目录受信默认端点，P1-1/P1-2）**：仅目录中匹配可信规则且未配置的 provider 出现在 `addTargets`（`kind:"catalog"`，`values.config:{defaultApiOrigin, nativeAuthMayApply}`）；目录元数据按真实 `LlmConfigurableProvider` 校验并白名单保留 `declared/defaultBaseURL/nativeAuth(env/oauth 是否声明)`（不接受/不返回环境变量名）。仅当目录声明 `defaultBaseURL`（或受信任静态规则自带官方默认端点，如 DeepSeek `https://api.deepseek.com/anthropic`；真实 DeepSeek 目录注册不传 defaultBaseURL）且静态 URL 校验通过时 `canWrite:true`，否则只读 `default-endpoint-unavailable`。`payload` 只允许 `{models}`（至少一个安全模型；**不接受客户端 `baseURL`/`apiKeyEnv`/displayName/任意字段**，出现即 400）；服务端写入**目录声明的默认端点的规范化 URL 精确值** + models（deepseek 定点 `baseURL`+`models`；pi-ai `providers.<provider>` 新实例），**不写 `apiKeyEnv`/credential-ref、不复制其它 provider 密钥**；保留兄弟配置与未知字段；若该 provider 自身声明 `nativeAuth`（env/oauth），明确在 diff/UI 标注 `nativeAuthMayApply:true`——宿主可能在其默认端点使用其原生认证，本协议不把任何显式地址或其它 provider 的密钥转过去。成功后刷新目标；旧模板 token 再 prepare 409 `target-changed`；新实例 `declared:true` 可进入删除流程，`declared:false/缺省` 仍视为目录内置不可删。diff 为 `add-provider`（`defaultEndpoint:true, credentialRefWritten:false, credentialsCopied:false, nativeAuthMayApply`），审计静态模板 `baseURL`/`models` 或 `providers.*`。
- **editProvider / baseURL（仅同源，P1-2）**：`payload:{changes:{baseURL?,reasoning?,retry?}}`（未知键 400）。`baseURL` 静态校验：HTTPS、拒绝 userinfo/query/fragment/`..`/`@`/`%`/`//`/反斜杠/路径凭据、IP 字面量、localhost/`.local`/`.internal`/`.lan`/`.home.arpa`/metadata/单标签主机及尾点；**不允许任何新域名/IP 作为新增目的地**——只允许相对当前已证明 baseURL 的同源修改（scheme+host+port 不变，最多 path 变），当前 baseURL 未证明/非法 → 422 `base-url-unproven`，异源 → 422 `destination-not-allowed`（强确认不替代目的地约束）；不修改/不转发已有 `apiKeyEnv`/隐式认证，仅 `set baseURL` 路径。**保存层不做 DNS 解析/重定向/实际连接探测，也不宣称已证明 DNS 解析结果**；安全边界是“静态 URL 约束 + 同源（沿用既有目的地）+ 目录/受信规则默认端点”，无出网请求。URL 主机尾点（trailing dot）直接拒绝，不做归一化放行。prepare diff 只显示旧 origin→新 URL，不回显旧路径；审计模板 `baseURL`，不落 URL/值/密钥。
- **reasoning/retry（真实 0.3.0-rc.4 schema，P1-3）**：按 schemastery 真实 `toJSON` 形态解析 `type:"union"` + `type:"const"` + object 分支（fixture `test/fixtures/dsh-030-rc4-provider-schema.json`，由 DSH 0.3.0-rc.4 schemastery 3.20.1 生成）。`reasoning` 仅当对应路径解析为全部 `const` 的 string 枚举、无 hidden/secret/非普通角色、值域属于规则（deepseek `reasoningEffort`：`off/low/high/max`；pi-ai 真实 `THINKING_LEVELS` 全集：`off/minimal/low/medium/high/xhigh/max`）且**当前值缺失或为合法字符串枚举**时可写；当前值存在但为对象/异常字符串/不在枚举 → 整个 reasoning 只读并给 `reasoning-current-invalid`（不投影非法当前值，提交 422 同码、不产出 diff）。普通 `string`/缺失 schema/隐藏/非普通角色 → `reasoning-unproven`。`retryPolicy` 解析 `union([normal(mode=const normal,maxRetries,backoff), always(mode=const always,backoff)])`：**不开放 mode 切换**（`retry.mode` 任何提交 422 `mode-change-unsupported`；当前切片仅投影 const mode 值/choices，只读）；`maxRetries` 仅当前 `mode === "normal"` 且 normal 分支 schema 证明为普通 number 时可写；`initialDelayMs/maxDelayMs`（1–60000）、`jitterRatio`（0–1）要求 union 全部分支同路径普通 number；**只有当前值缺失/已通过静态标量校验（有限整数/数值且在范围内）的字段才进入 `values/editable/diff`**：当前值为对象/数组/字符串/NaN/Infinity/超范围时该字段只读并记入 `retry.invalid`，提交 422 `retry-current-invalid` 且不产出 diff/不回显对象；当前 mode 缺失/非法/retryPolicy 非 plain object 同样只读 `retry-current-invalid`；schema 未证明（含嵌套 backoff 隐藏或非 union 分支）给 `retry-unproven`（always 分支的 maxRetries 为 `retry-unproven`）；逐键定点 `set retryPolicy.*`/`backoff.*`，保留隐藏兄弟/未知属性，不整对象覆盖；类型/范围 422；无变更 422 `no-changes`；假造普通 string/单 object 形态不再视为可写。审计模板 `reasoningEffort|reasoning`/`retryPolicy.*`，不落值。
- **deleteProvider（配置实例删除）**：`payload:{}`（其它键 400），只 `unset providers.<provider>`（pi-ai；deepseek 内置永不开放），保留兄弟/未知字段；**不调用 credentials 服务、不删除凭据/环境值**，diff `remove-provider` 含 `credentialsRetained:true`。拒绝条件（422 validation）：目录内置或 rule 内置（`provider-builtin`）、其它 settings 行值/对象键引用（`provider-in-use`）、默认 provider（`provider-default`）、默认不可证明（`default-provider-unproven`）。默认证明仅接受显式 `{known:true, provider:null|string}`：生产默认回调查询 `session.models`，仅当明确 `default === null` 才返回 no-default；字段缺失/形态异常/读取失败/旧字符串均不可证明并拒绝。依赖扫描 fail-closed：行集合非数组/provider id 非安全、深度>8、节点>4000、key/数组>200、递归异常均判“可能被引用”拒绝删除；prepare 与锁内 mutate 均重查默认与依赖（prepare 后默认变目标或新增引用 → mutate 422 零写）。
- **目标/审计边界**：跨 action/跨目标（含 add 目标用 editModels、provider 目标用 add/delete 以外的错配）409 `target-changed`；未知/不匹配动作（C2a 时 addCustomProvider 400；C4a 见 §6.50）400；CAS/票/重放/unknown 沿用共享内核；早期拒绝审计按 action+claims 规则生成静态模板（editProvider→`baseURL`/reasoning 字段/`retryPolicy`；delete→`providers.*` 或 `provider`；addCatalog→`providers.*`/`baseURL`+`models`；editModels→对应 `models` 路径），不再一律 `models:set`；不落 values/URL/密钥/异常。未验证边界：真实宿主端到端加载、真实 DNS/重定向行为（本切片明确不做/不承诺）、真机/LAN/TLS/截图。
- **App**：模型页仅当存在至少一个可写添加模板时显示「添加模型提供商」，否则隐藏按钮并显示无可用模板说明（不提供自定义添加入口）；添加弹层中自定义模板只读显示原因（无表单/无 targetId），目录模板显示默认端点与原生认证提示，**无 baseURL 输入**，仅提交 `{models}`；确认 diff 明确“默认端点/不写入不复制凭据引用/原生认证可能适用”。详情页按 `actions` 显示编辑配置/删除：编辑配置保留真实 schema 的 reasoning 多选/retry 已证明字段（mode 只读不提交；当前值非法字段只读并显示原因），409 冲突/刷新只保留**用户实际修改过（dirty）**的 baseURL/reasoning/retry 草稿，未修改的预填 reasoning/retry 采用最新 view 的基线值而不作为草稿提交；已修改但保留的 reasoning 若不在新 choices 内则本地拒绝提交并提示重选；mutate HTTP200 非 `result:"applied"` 一律按未确认/未知处理：不关闭弹层、冻结保存、回读目标、不自动重试；删除 prepare 409 回读最新目标并展示，mutate unknown 回读目标与列表、冻结按钮、提示当前状态且不自动重试；错误/只读原因中英文化，320dp/2.0x/深色覆盖添加/编辑/删除与确认弹层。
- **自动化证据**：`test/host-settings-dedicated.test.mjs` C2a 7 组（真实 schema GET/编辑/隐藏与分支/关闭 custom/目录默认端点（含 DeepSeek 真实目录无 defaultBaseURL 回退）+declared:true 适配器声明路由新增→刷新→删除/默认缺失异常与深层依赖/锁内漂移/非法当前值门禁（对象/异常字符串/NaN/超范围/嵌套隐藏）/跨 action 与审计模板）；Flutter `issue264_settings_dedicated_test.dart` C2a 10 项（配置编辑、目录添加、删除、冲突保留草稿、200 非 applied、删除 409/unknown 回读、409 仅 dirty 草稿/未编辑预填采用新基线、保留 reasoning 校验、无可用模板隐藏添加按钮、英文 320dp 添加/编辑/删除确认弹层），共 27 项通过。

### 6.48 #267 C2b：模型 API Key 只写替换/清除（及本轮自定义 provider 仍关闭）

本轮（C2b 历史）只做既有可信 provider 的模型 API Key（凭据）写入/清除；自定义 provider 添加**继续关闭**（无法在不新增可证明流程的情况下证明新 route 不继承隐式环境/账号/存储凭据并把新 key 只绑定新 ref；`addCustomProvider` 动作仍被解析层 400 拒绝，`addTargets` custom 只读 `custom-provider-disabled`），未降低 C2a 安全边界。不做模型发现/probe、通用设置宿主行、第三方自定义 React 页面、市场索引写；不恢复旧 `/llm-providers` POST/probe、`/defaults`，通用 `/host-settings/v2` 旁路继续拒绝专页 ns。

- **路由与两阶段**：新增 `POST /m/api/dsh-settings/dedicated/v1/models/credential`（无 GET；`x-mobile-token` 显式鉴权、共享写限流 `allowSecretWrite("credential")` 每来源 5 次/分钟、`cache-control:no-store`、严格 JSON/大小上限/重复键拒绝）。无票预检 body：`{targetId, epoch, policyVersion, expectedRevision, requestId, action:"setKey"|"unsetKey", payload:{}}`（**不得携带 ticket/confirmation/密钥值**，携带即 400）。预检返回 `{ok,protocol,requestId,ticket,expiresAt,requiredConfirmation:"strong",riskReasons,action,credential:{state:"configured"|"missing", effect:"replaced"|"managedRemoved"}}`。最终提交沿用同一 `targetId/epoch/policyVersion/expectedRevision/requestId/action` + `ticket` + `confirmation:"strong"`；仅 `setKey` 允许 `payload:{value}`（一次性字符串 ≤4096；**本地等价实现** DSH 0.3.0-rc.4 `normalizeApiKey` 规则：trim 外围空白后仅允许可见 ASCII `0x21–0x7E`，拒绝空/内部空白/控制/非 ASCII/超长，最终存储规范化后值；不静态 import 旧宿主不存在的 `normalizeApiKey` 导出；其余 payload 键 400）；`unsetKey` payload 必须 `{}`。客户端不能传 ns/path/ref/apiKeyEnv/key 名；ref 永远由服务端可信映射派生（DeepSeek 固定 `DEEPSEEK_API_KEY`；pi-ai `deriveKeyRef(provider) = provider 大写非字母数字转 "_" + "_API_KEY"`），未知顶层键/动作 400。**无票 preflight 的拒绝不写审计**（与 A2/T10 一致）；只有带票提交（mutate 意图/已进入提交）的拒绝才 `recordRefusal`/审计。
- **可信映射（只读或可写）**：仅目录来源（`fromDirectory:true` 且非 `declared:true`）且身份/entry/PatchIndex/目录证明、schema 路径 `apiKeyEnv` 为普通 `role:"credential-ref"` 的 provider 可评估：
  * 官方 DeepSeek：当前 `apiKeyEnv` 缺省（默认 `DEEPSEEK_API_KEY`）或精确等于 `DEEPSEEK_API_KEY` 时可写；其它自定义 ref → `key.canSet:false, reason:"credential-ref-custom"`，preflight 403 同码。
  * pi-ai 目录 provider：`apiKeyEnv` 缺失或等于派生 ref 可写；其它自定义 ref → `credential-ref-custom`；`declared:true`/合成/非目录路由 → `credential-provider-unverified`。
  * C2b 时自定义 provider 添加与任意 ref 写均未开放（C4a 见 §6.50：仅按服务端生成 id/ref 流程开放自定义添加，任意 ref 仍禁止）。
  * **受控内置共享（产品/安全策略调整）**：真实 dsh-base 默认 `web-search-deepseek` 也使用 `DEEPSEEK_API_KEY`；不再把官方 DeepSeek Key 因共享而恒只读。**全量 schema 扫描是主证据**（重复 ns/隐藏引用/非法值/未知容器/递归异常等 fail-closed）；T10 reader 仅对完整投影命名空间做交叉校验（`complete:false`/失败/专用页命名空间降级跳过，不单独 fatal——真实 `web-search-deepseek` 的 baseURL/apiVersion 等 policy-denied 字段会令 reader 不完整）；schema 无法证明的命名空间（扫描 null）才 fail-closed。当目标 ref 的全部消费者均命中服务端静态可信消费白名单且通过 entry/package/source/PatchIndex 证明（当前白名单：`web-search-deepseek/apiKeyEnv`、`web-deepseek-api/searchApiKeyEnv`、`web-deepseek-api/fetchApiKeyEnv`，仅 `DEEPSEEK_API_KEY`）时，允许 set/unset 共享 ref；GET `key`、预检与最终响应返回 `sharedBuiltinConsumers` 数量与 `sharedBuiltinKinds` 类别（不含 ref/值/密钥），`riskReasons` 含 `shared-builtin-credential`，App 明确警告“此密钥被 N 个内置功能共用…修改/清除影响全部”并强确认。**任一消费者未知/自定义/重复 ns/隐藏引用/非法 ref 值/未知容器/无法证明，或完整 reader 与 schema 不一致（同路径不同 ref、完整 reader-only 目标 ref），仍 fail-closed 拒绝**（`credential-shared-ref`/`credential-shared-unconfirmed`）；不全局放宽 T10（T10 `/host-settings/v2/credential` 仍要求唯一引用）；`unset` 仍仅受管 file。
- **pi-ai 缺失 `apiKeyEnv` 的绑定（配置与凭据独立）**：目标 `actions` 增加 `bindCredentialRef`（payload 必须 `{}`，客户端不能传 ref），经既有 models prepare→强确认→mutate 的 **配置 CAS**/目标证明/审计写入 `providers.<provider>.apiKeyEnv = 服务端派生 ref`；diff `{kind:"bind-credential-ref", provider, effect:"derived", ...(受控共享时 sharedBuiltinConsumers/Kinds)}` 不回显 ref；**prepare 与锁内 mutate 均先做派生 ref 共享/占用扫描**：未知/自定义/不完整占用 → 403 `credential-shared-ref`/`credential-shared-unconfirmed` 零配置写；受控内置共享可带 `shared-builtin-credential` 风险与 diff 警告；绑定占用风险绑定进票（`bindRiskDigest`），锁内占用变化 → 403 `confirmation-required` 或拒绝，不继续写 key。绑定失败/409/未知不继续写 key。绑定成功后 GET 重新投影 `key.canSet:true`，`setKey` 再作为独立凭据操作执行；绑定成功而密钥未写是明确的中间状态（App 提示“配置已保存，尚未写入 API Key”），不伪造跨服务原子。
- **GET 目标密钥视图（严格状态）**：目标新增 `key:{state:"configured"|"missing"|"unknown", canSet, canUnset, canBind?, reason?, unsetReason?, sharedBuiltinConsumers?, sharedBuiltinKinds?}`；`credentialWrite:{available,reason,optedIn,secureTransport,transport}` 为顶层能力元数据。`key` 由 `credentials.describe`（只读）、T10 安全传输门禁、合并共享扫描与受影响 `apiKeyEnv` 状态生成；不返回 ref/值/长度/掩码/前缀/摘要/环境变量名。`configured` 必须是布尔值，缺失/非布尔 → `state:"unknown"`、`canSet/canUnset:false`、`reason:"credential-state-unknown"`；来源只接受 `file/env/project-env/user-env`，其它/非字符串 → `credential-source-unknown` 且不写。`credential-ref-missing` 时 `canBind:true`、`canSet:false`。目标 `canWrite` 可为“仅密钥动作可用”；配置动作仍逐 `actions`。
- **T10 安全底座（复用）**：`credentialWriteCapability(settings,{transport})`：loopback/HTTPS 为安全；LAN 明文默认拒绝（403 `insecure-transport`），仅宿主既有 `allowInsecureSecretWrites:true` 显式 opt-in 时可写并在 `riskReasons`/GET 中暴露 `insecure-transport`/`optedIn`/`secureTransport:false`（App 显示风险横幅并再次确认）；`expectedRevision` 仅校验目标映射新鲜度/绑定摘要，**不是凭据 CAS**，官方 key 不调用 `settings.mutate`、不伪造配置 revision；`credentials.set`/`unset` 最多一次。写前锁内（既有 `withCredentialLock` + `resolveLockedDedicatedSet`，不新建锁）重验目标身份/目录/映射/期望 revision/bindingDigest、凭据 `describe`（`writable:true`、来源仅 `file/env/project-env/user-env`）、全量共享引用（**schema 扫描为主 + 完整 T10 reader 交叉校验**；reader 完整时不得忽略 schema 发现，reader 不完整/失败降级用 schema 不单独 fatal；重复 ns、隐藏引用、未知容器、非法值、reader/schema 冲突/完整 reader-only 目标 ref 均 fail-closed；受控内置共享须逐个消费者命中白名单并通过 entry/package/source/PatchIndex 证明，否则 `credential-shared-ref`/`credential-shared-unconfirmed`）；`unsetKey` 仅当 `configured:true && source==="file"`，环境/项目环境/user-env ambient 一律 403 `credential-not-managed`；`setKey` 覆盖 ambient 允许但标记 `riskReasons` 含 `credential-ambient-overridden`，响应 `overriddenAmbient:true`。一次性 60s 票（绑定 target/action/request/auth/epoch/policy/bindingDigest/refDigest + **riskDigest**：riskReasons、configured、来源类别 file/env/project-env/user-env/missing/unknown、共享数量/类别、传输风险；锁内重算风险/来源/共享/传输变化 → 旧票 403 `confirmation-required` 需重新确认；共享变为未知/不可证明直接拒绝）、`confirmation:"strong"`、单次使用；请求 UUID 入既有 `requests` 表防重，`setKey` 意图哈希含密钥值哈希（不存明文），同 requestId 不同值 409 `request-reused`，同值重放仅回摘要（`refreshRequired:true`）不二次写。写异常 → 审计 `unknown` + 503 `outcome-unknown` result unknown，不自动重试；写后 `describe` 回读严格解析：`configured` 非布尔/缺失、来源未知或 describe 异常 → `configured:null` + `refreshRequired:true`；仅来源为已知 `file/env/project-env/user-env` 且 unset 后仍 configured 且非 file 才 `fallbackRemaining:true`，未知来源绝不断言 ambient；返回 `configured`（bool|null）、`effect`、`refreshRequired`（回读失败/来源未知/映射变化/审计失败）与共享字段；`audit.finish` 失败仍按 applied + refreshRequired 返回。审计仅 `source:"mobileDedicated"` + 静态路径模板（`apiKeyEnv` / `providers.*.apiKeyEnv`）+ set/unset 元数据，绝不落 ref/密钥值/长度/掩码/摘要；密钥值不进入日志/审计/搜索/草稿持久化。
- **App**：模型提供商详情新增“API Key（凭据）”卡片：只显示已设置/未设置/未知与只读原因；密码框每次初始为空、`obscureText`、禁用选择复制/建议/自动填充，留空不写入/保存禁用；提交/取消/错误/未知后立即清空，值只存在本次内存请求；不显示/不回显/不保存/不搜索/不复制密钥或 ref。替换与清除为**独立强确认**（清除文案明确 ambient 不受影响、可能仍显示已配置/回落）；显示风险 opt-in 横幅与确认文案；`credential-ref-missing` 显示“绑定凭据引用（配置）”按钮并经独立配置确认；配置已绑定但密钥未写、密钥未知/非 applied 均明确提示并冻结/阻止自动重试；错误/只读原因中英文；320dp/2.0x/深色/英文覆盖 API Key 卡片、风险横幅与替换/清除确认弹层。目标/生效值/ref 不落本地存储或页面草稿。
- **测试与证据**：`test/host-settings-dedicated.test.mjs` C2b 11 组（DeepSeek 默认/缺省/自定义 ref/ambient/回落；pi-ai 派生/缺省绑定 CAS/自定义/非目录/declared；共享引用/扫描失败/凭据缺失异常/不可写/未知来源；目标漂移/票单次过期/确认/请求重放/未知；LAN 默认/显式 opt-in 风险/无泄漏；credential 路由方法鉴权非 JSON 重复键/旧路由与通用旁路/custom 仍关闭；**受控内置共享**真实 web-search-deepseek 行+警告/未知自定义拒绝、隐藏/重复/未知容器/非法值 fail-closed；绑定占用 prepare/锁内 mutate 扫描与风险票；风险/来源/共享/传输变化票失效与严格回读（malformed describe/写后 describe 异常/未知来源不判 ambient/映射漂移）/normalizeApiKey 字符负例；reader 跳过时 schema 仍发现共享；**真实 web-search-deepseek `Config.toJSON()` fixture + 默认值（reader 不完整）下 DeepSeek 可写带共享警告、pi-ai 可绑定/写**）；`test/host-compat-model-credentials.test.mjs` 旧宿主缺少 `normalizeApiKey` 导出时入口仍可加载且本地校验等价；Flutter `issue264_settings_dedicated_test.dart` C2b 7 项（密钥输入空/替换/清除/风险与只读、缺省绑定流与绑定未知、密钥未知/HTTP200 非 applied、英文 320dp 深色确认弹层、共享内置警告/refreshRequired/403 业务码/invalid-value 上下文、ambient 覆盖确认/action→effect 校验/绑定共享警告），合计 34 项通过。未验证：真实宿主凭据存储写入、真机/LAN/TLS、系统剪贴板/TalkBack/软键盘行为。

### 6.49 #268 C3：通用设置宿主行 + 官方卡片 Shell/Session Log 安全字段

在 C1 官方卡片协议 `GET/POST /dsh-settings/dedicated/v1/official-cards` 上扩展字段，不新增平行锁/路由；未知/未证明字段保持只读。

- **新增字段与真实 schema**：`shell:bash.timeoutMs` / `shell:bash.maxOutputBytes`（ns `bash-sandbox`）、`shell:pwsh.timeoutMs` / `shell:pwsh.maxOutputBytes`（ns `pwsh-sandbox`）、`session-log:enabled`（ns `session-log-deepseek`）、`general:code-work-view`（ns `ui-settings`）。真实 0.3.0-rc.4 包/schema：bash-sandbox/pwsh-sandbox 复用 `LocalBashExecutor.Config` / `PwshLocalExecutor.Config`（`z.number()` 默认值，运行期 `assertPositiveFinite` + 定时器上限），C3 数值范围 1..2147483647、有限 number（允许非整数，与真实 schema 一致）；`maxOutputBytes` 上限 2^31-1 为策略选择（runtime 仅要求正有限，后续可按需收紧），`timeoutMs` 超过电脑端 `maxTimeoutMs` 时运行期会 clamp，App 编辑/确认层明确提示该有效上限；Session Log `Config.enabled` 与 ui-settings `Config.enabled` 为严格 boolean（`Config.toJSON()` fixture `test/fixtures/dsh-030-rc4-c3-schemas.json`）。字段白名单之外（Shell 的 `cwd/maxTimeoutMs/graceMs/maxSpillBytes/pwshPath`、Session Log 其它字段、任意未登记字段）不创建目标、不可写；路径 schema 必须为普通 object/dict + 目标类型，hidden/secret/角色不符 → `schema-unverified`（`value:null`），当前值类型/范围不符 → `field-unavailable`；无差异 422 `no-changes`、错型/越界 422。
- **可信策略（仅官方卡片专用）**：新增 `DEDICATED_OFFICIAL_CARD_TRUSTED_WRITE_POLICY`（C1 既有策略 + `dsh-base/bash-sandbox`、`dsh-base/pwsh-sandbox`、`dsh-base/session-log-deepseek`、`dsh-web-app/ui-settings` 四条登记：真实 package/source/entryId/paths/actions）。仅 dedicated official-cards matcher 使用，**不并入全局 `HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY`**，不因本次修改新增通用 `/host-settings/v2` 写入这些字段；身份/包名/source/started bundle/PatchIndex 任一不满足 → `write-identity-unproven`（不投影当前值），缺行/歧义 → `settings-unavailable`；复用既有目标句柄/60s 一次票/强确认/CAS/共享 ns 锁/锁内重验/409/unknown 回读不重试/审计 `source:"mobileDedicated"` 静态路径（`timeoutMs`/`maxOutputBytes`/`enabled`，不落值）。
- **通用设置宿主行**：A1 `/dsh-settings/general` 仍是只读摘要（`readOnly:true`，不含 namespace/字段），继续显示 `code-work-view`（`ui-settings.enabled`）、`session-log-upload`（`session-log-deepseek.enabled`）、`default-permission`（权限预设状态）、`dsh-version`；写入复用官方卡片已证明目标（`general:code-work-view`、`session-log:enabled`），CAS/强确认/审计/409/unknown 同协议，无证明行只读并在 App 显示原因；`default-permission` 行仅显示并深链到中心 Agent 预设的「默认权限预设」位置（不新建写路径）；`dsh-version` 保持只读；手机本机偏好仍只在 App 设置。旧 `/defaults`、`/llm-providers` POST/probe、模型/预设通用旁路继续拒绝。
- **App**：官方卡片弹层按字段能力显示编辑/开关，存在可写字段时徽标显示「可修改」；Shell 数值字段/ Session Log 开关逐项确认（Shell 数值按目标 `limits.allowFloat` 用 double 解析，支持如 1234.5；整数类型字段仍只收整数；timeout 编辑与确认提示 maxTimeoutMs clamp）；通用设置页 `code-work-view`/`session-log-upload` 行在专用目标可写时显示「可修改」并打开开关编辑弹层（`SingleChildScrollView` + 固定底部 `Wrap` 按钮，320dp/英文/真实 modal 2.0x 无溢出、保存可见可点；保存差异确认/强确认/409 刷新最新版本后保留开关草稿/未知冻结开关与保存、保留当前草稿显示但不提交、不自动重试、不误报新值），只读时显示原因；专用 GET 失败不吞：401/403 显示权限/重新扫码提示与行原因，404/405 显示当前版本不支持，其它显示读取失败原因；`default-permission` 行「查看」记录待滚动意图，在 Agent 预设权限卡实际构建/异步数据加载完成后 post-frame `ensureVisible` 滚动到权限卡（320dp/2x 验证进入视口）；`dsh-version` 只读；英文/320dp/2.0x/深色覆盖。
- **测试**：Node `host-settings-dedicated` C3 用例（真实 C3 schema fixtures、正例写 timeout/maxOutput/开关、通用页反映、类型/范围/隐藏/缺 entry/错包/未启动 source/未知字段/无变更拒绝、旧路由/通用旁路非 200、审计元数据）；Flutter C3（官方卡片 Shell/Session 编辑/开关/确认/只读原因/英文 320dp 深色；通用行开关/确认/409 重试/未知冻结/只读原因/英文窄屏；default-permission 深链权限位置、dsh-version 只读）。未验证：真实宿主端到端、真机/LAN/TLS/软键盘/截图；自定义 provider/发现/市场索引/第三方 React 页面仍不做。

### 6.50 #269 C4a：自定义 provider 添加（服务端生成 route id / 凭据 ref）

在既有 `/m/api/dsh-settings/dedicated/v1/models`（GET/prepare/mutate）与 `/models/credential` 上扩展，不新增端点/锁/映射表；配置与 API Key 分开提交，不跨存储伪造原子。

- **服务端身份**：`addCustomProvider` 只接受 `{displayName, api, baseURL, models}`；服务端生成 `custom-<32 位小写 hex>`（128 位随机）并确定性派生 `DSH_CUSTOM_<32 位大写 hex>_API_KEY`，但绝不向客户端返回/接受 `id`/`ref`/`apiKeyEnv`/`apiKey`/`key`/`headers`/`compat`/`modelOverrides`/`retryPolicy`/`transport`/`ns`/`settingsPath` 等额外键（出现即 400 malformed 零写）。preview 只展示 provider id/diff，不返回 ref；票内绑定 `routeIdDigest`/`refDigest`，并在锁内用同一候选重验。
- **创建前证明**：服务端对候选 id/ref 校验目录/已配置 providers 键不重合、settings 全量 schema/reader 凭据引用占用为空、`credentials.describe(ref)` 必须 `configured===false` 且 `source===""`、`listRecords()` 无 `llm-pi-ai/<id>` 同名记录；凭据服务异常/缺失 `describe`/`listRecords`、占用不明、隐藏/重复/无法证明均 fail-closed；碰撞最多重生 8 次，仍不干净 503 `capability-unavailable`。进入 mutate 时在锁内重新检查 id/ref/record/环境占用，变化分别 409 `target-changed` / 403 `credential-shared-ref` / 403 `credential-ambient-present` 零写。
- **真实 schema 证明**：复用 pi-ai 可信 entry/package/source/PatchIndex；要求真实 schema 中 `providers.*` 普通对象含 `api` union const（且全部值属于静态协议白名单：`openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai`）、`displayName`/`baseURL` 普通 string、`models` 数组证明、`apiKeyEnv` credential-ref；缺 `api`/非 const/未知协议 → 模板只读 `custom-api-unproven`；其他字段/隐藏/容器失败 → `custom-schema-unproven`；凭据服务不可用 → `credential-service-unavailable`；身份/包/source 失败 → `write-identity-unproven`。`test/fixtures/dsh-040rc1-provider-schema.json` 为真实 0.4.0-rc.1 `Config.toJSON()`；0.3.0-rc.4 子集缺 `api`，自定义模板保持只读。
- **字段校验**：`displayName` trim 后 1–80 字符、拒绝控制字符；`api` 必须是 schema 允许集；`baseURL` 仅公网 HTTPS、仅默认端口 443（`port-not-allowed` 拒绝显式非默认端口）、拒 userinfo/query/fragment/空白/控制/反斜杠/原始`%`/`..`/`//`/单标签/localhost/`.local/.internal/.lan/.home.arpa`/metadata/IP 字面量/尾点，路径段 `[A-Za-z0-9._~-]`，总长 ≤512，存规范化 `url.href`；`models` 1–100 项、仅 `{id,name?}`、沿用模型 ID/重名/未知字段规则。**仅静态校验地址格式，不证明 DNS 解析结果、不验证/禁止后续 HTTP 重定向或实际出口；强确认与 App 必须展示完整目标与「密钥将发送到该地址」的残余风险。**
- **配置 CAS 与 diff/审计**：一次 `addCustomProvider` 只点写 `providers.<id>` 的精确 5 字段 `{api,baseURL,displayName,apiKeyEnv,models}`（`apiKeyEnv` 只绑定 ref 名，不是密钥写）；复用 60s 一次票/strong/共享 ns 锁/锁内重验/expectedRevision CAS/409/unknown 回读不重试。diff `{kind:"add-provider",provider,id,name,api,apiBase,apiBaseOrigin,models,credentialsCopied:false,credentialRefWritten:true,keyWrittenSeparately:true,staticDestinationOnly:true}`；`riskReasons:["provider-added","custom-provider","custom-destination-static-only","strong-confirmation"]`；审计静态路径 `providers.*` 与 `providers.*.apiKeyEnv`，不落 id/ref/URL/值。成功后尝试 fresh resolve：成功返回新 target `view`（`kind:"custom"`、不含 ref、不自动写 key），失败才 `refreshRequired:true` 并重新 GET。
- **API Key 独立（复用 C2b `/models/credential`）**：仅 `custom-<32hex>` 且当前 `providers.<id>.apiKeyEnv` 精确等于派生 ref、schema credential-ref 与身份证明通过时可写；真实 pi-ai 目录把已配置 custom route 列为 `declared:true, fromDirectory:true` 时仍按 row 合成允许（必须 exact id/派生 ref/apiKeyEnv/schema/身份/占用）；非 custom 的 `declared:true` 继续 `credential-provider-unverified`；ref 不匹配/缺失 → `credential-ref-custom`。写入仍只 `credentials.set/unset` 一次、不调用 `settings.mutate`；风险票、强确认、请求防重、受管 file 才可 unset、共享全量扫描均沿用。custom 特有：`credential-ambient-present` 拒绝覆盖/清除任何非 file 的 ambient 来源（`configured` 或 `source!==""` 且 `source!=="file"`），GET 只读且不显示覆盖按钮；`riskReasons` 增加 `custom-provider-credential`；`unset` 后若仍有 ambient 仍 `fallbackRemaining:true`。新增 provider 的 key 初始为 `missing`；配置成功但 key 未写/失败/未知是明确的部分成功，不自动补偿/重试。删除仅 `unset providers.<id>` 且 `credentialsRetained:true`，不删 key；新加 provider 使用新随机 id/ref，不复用旧凭据。
- **App**：模型页添加模板按能力显示自定义表单：提供商展示名、协议（来自真实 schema 交集）、公网 HTTPS 地址、初始模型、可选 API Key（密码框、留空不写、不显示/不保存/不回显）；无提供商 ID 输入、不提交客户端 id/ref/apiKeyEnv/key/headers。强确认展示完整目标 URL、静态校验不证明 DNS/重定向及密钥目的地风险、独立新 ref/尚未设置 key；配置 payload 严格仅 `displayName/api/baseURL/models`。若填写 key：配置 applied 后另行刷新目标、预检/独立强确认/提交（不放进配置 payload）；配置成功而 key 取消/403/未知/异常：明确「提供商已添加，API Key 未完成」部分成功并清空/不重试；配置未知冻结不进入 key 流程。删除确认提示「仅移除配置实例；不删除凭据；建议先在详情页清除 API Key」。若配置 applied 但响应无法识别新提供商 id（缺 provider），不静默成功/丢 key：明确部分成功「已添加但 API Key 未完成/请刷新核对」。App 不显示 ref/密钥；新错误码（`port-not-allowed`/`custom-api-unproven`/`custom-schema-unproven`/`credential-service-unavailable`/`credential-ambient-present` 等）中英文映射；320dp/2.0x/深色/英文覆盖。
- **测试**：Node `host-settings-dedicated` C4a 用例（真实 0.4/0.3 fixture、payload/URL/字段/private/DNS 静态负例、碰撞 8 次与 id/ref/record 重生、锁内占用漂移、配置 CAS/审计、key 独立/ambient/共享/删除保留、真实目录 declared:true custom key 回归、add 票负例/重放/过期/跨目标/跨 action、apiKeyEnv 改删、候选凭据服务异常 503、URL 规范化精确断言、custom editModels/editProvider/删除默认或引用拒绝、旧路由/通用旁路保持拒绝）；Flutter `issue264` C4a 用例（自定义表单/协议/无客户端 id/ref/可选 key 独立确认/部分成功/未知/英文 320dp 2x 深色）。未验证/不承诺：真实 DNS/解析/重定向/出口、真实 0.4.0 宿主/真机/LAN/TLS；模型发现/probe（#270 另做；本切片不新增/不投影 `discovery` 字段，手机获取模型仍只读/电脑端）、第三方自定义 React 页面、市场索引写、账户/远程登录配对未做。

### 6.51 #270 C4b：目录离线候选发现（catalog-inventory）

仅新增只读端点 + `GET /models` 元数据 + App 草稿选择器；不开放自定义/declared 联网发现、连接测试或自动保存。

- **端点**：`GET /m/api/dsh-settings/dedicated/v1/models/catalog-candidates?providerId=<id>`（GET/HEAD，无 body；显式 `x-mobile-token` 401、POST 405、只读限流 429、`cache-control:no-store`）。严格只接受唯一 `providerId` 查询参数；非法/缺失/额外参数 400 `malformed`/`invalid-provider-id`。通过 `readDedicatedModelDirectory()` 严格目录校验后，要求恰好一个条目且满足：`declared === false`、`matchDedicatedModelProvider` 命中可信规则、规则为 pi-ai 可信目录规则；否则 404 `catalog-provider-not-found`；目录缺失/畸形 503 `capability-unavailable`。不返回 namespace/settingsPath/baseURL/apiKeyEnv/ref。
- **离线调用证明**：仅调用宿主 `ctx.llm.discoverModels(entry.settingsNs, { provider: entry.provider }, signal)`；请求对象**只有** `{provider}`，不传 `baseURL/apiKey/api/headers`，不访问 `ctx.credentials`，不调用 `settings.mutate`/prepare/mutate，也不调用旧 probe/任何网络探测。宿主缺方法 → 200 `{ok:true,protocol:1,providerId,mode:"catalog-inventory",candidates:[],truncated:false,reason:"discovery-unavailable"}`；宿主抛错/返回非数组/超时（3s AbortController+Promise 上限，超时 abort signal）→ 200 空候选 + `reason:"catalog-unavailable"`，不回显宿主错误/URL/ns。
- **结果投影**：仅 `{id,name?}`；id 必须安全模型 ID（≤120；不放宽写入校验），name trim/去控制/≤120（空或非字符串则省略）；按 id 去重；最多 200 项；响应 UTF-8 ≤64KiB；超过任一上限置 `truncated:true` 并截断（前缀保留）。**目录中的非法候选逐项跳过而非整包失败**：真实目录 `~vendor/...`、`@cf/...` 等不合规 ID 或不合法项被丢弃并置 `truncated:true`，合法项仍返回且不泄露被跳过 ID；仅非数组/调用异常/超时整包 fail-closed；数组非空但全部项被跳过时返回空候选 + `truncated:true` + `reason:"catalog-unavailable"`（App 显示暂未取得并可手动重试），真正空数组仍为 `truncated:false` 且无 reason（目录暂无候选）。`mode` 固定 `"catalog-inventory"`。
- **GET /models 元数据增量**：`targets[]` 与 `addTargets[]` 提供 `kind:"catalog"|"custom"` 与 `discovery:{mode:"catalog-inventory"|"desktop-only"|"unavailable",reason?}`。已配置 target 的 `kind`：自定义模板/目录 `declared:true`（含 #269 custom route、电脑端声明路由及未匹配可信规则的 `declared:true` 条目）→ `custom`；其余 → `catalog`。`discovery`：`custom`/declared → `desktop-only, reason:"network-discovery-unproven"`；`catalog` 且可信 pi-ai 规则且宿主有 `llm.discoverModels` → `catalog-inventory`；其余 catalog（如非 pi-ai 内置规则）或宿主缺方法 → `unavailable`（`catalog-discovery-unsupported`）。不改变 canWrite/actions/targetId/revision/values，不泄露 baseURL path/ref。
- **App**：仅 `kind:"catalog"` 且 `discovery.mode:"catalog-inventory"` 的 provider 添加模板/模型列表编辑显示“从内置目录选择模型”按钮；弹层提供搜索、多选、全选、最多新增上限（模型总数 ≤100；手输模型占位会从可新增数扣除），候选仅加入本地草稿模型列表，永不自动保存；保存仍走既有 `addCatalogProvider`/`editModels` 的差异确认/强确认/CAS/审计。空/失败按原因提示：`reason:"catalog-unavailable"`/请求失败 → “暂未取得内置目录候选，可手动输入模型”并提供手动重试按钮（不自动重试）；真正空候选（无 reason）→ “内置目录暂无候选，可手动输入模型”；保留手输与既有模型。`kind:"custom"` 或 `desktop-only` 不显示获取按钮，只显示“自定义/声明提供商的联网获取模型需在电脑端操作；手机端只读，不发起探测”；unavailable 显示无法获取、可手动输入。无 “测试连接/探测” 入口。英文/320dp/2.0x/深色覆盖。
- **边界/旧入口**：不提供自定义/declared 联网发现、真实连接测试、任意 baseURL/apiKey 发现、自动拉取即保存；旧 `/llm-providers` POST、`/llm-providers/probe`、`/defaults` 继续 409；通用 `/host-settings/v2` 旁路继续拒绝；旧 GET `/llm-providers` 不新增候选字段。未验证：真实联网发现/自定义 route discovery（明确不做）、真实宿主 0.4.0/真机/LAN/TLS。
