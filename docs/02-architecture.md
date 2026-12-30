# 02 系统架构设计说明书 — dsh-mobile-remote

> 版本：v3.1.5 · 状态：已实现（v2.3 问询/审批弹窗桥、v2.4~v2.5 连接自愈、v2.6 安全加固+模型提供商互通、v2.9/v3.0 LAN 桥 + 图像链路、v3.1.5 用量与额度） · 配套：01-PRD.md、03-api.md、04-security.md、09-compatibility.md

## 1. 背景与范围
DSH 由 Cordis 组合出宿主（desktop 版 `dsh-plugin-desktop` 或 web 版 `dsh --profile web`），webserver 默认只绑定 `127.0.0.1`（**桌面版 0.1.1-rc.2 起强制回环**，DesktopsWebServer 对非回环 host 直接 throw）。本插件在宿主侧挂载 Cordis 插件：在 webServer 上注册 `/m` 前缀路由，并在 **LAN 桥**（`lanBridge`，默认 `0.0.0.0:3080`）自建监听把移动端请求流式转发到回环 webserver——移动端形态为**原生 Flutter App**（`dsh-mobile-app`），经 `/m/api` 与插件通信。插件不修改桌面 GUI 的任何现有 UI。
## 2. 技术选型结论与理由
### 2.1 移动端形态：独立轻量页（`/m`） vs 桌面 GUI 窄屏适配

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 桌面 GUI 窄屏适配（client 插件 + slot） | 复用现有 React 组件、自动获得全部功能 | 三栏 AppFrame 适配工作量大；HMR 依赖 `pnpm run dev:web` watcher；触控体验难做通 | 放弃 |
| **独立轻量页 `/m`（本方案）** | ~500 行原生 HTML/CSS/JS 覆盖全部需求；无构建；与桌面 UI 零耦合；可独立控制安全边界 | 功能需自己实现（消息流、通知、历史） | **采用** |

### 2.2 外出通路：蒲公英（虚拟组网） vs 隧道/反代 vs 裸公网
| 方案 | 认证/TLS | 成本 | 结论 |
|---|---|---|---|
| **蒲公英/虚拟组网（WireGuard 组网）** | 设备身份认证 + 端到端加密，零应用层代码 | 免费版 3 成员 | **采用**（实测通过；账号可用性属个体情况，其他组网如 ZeroTier/EasyTier 同理可接） |
| 隧道/中继类（frp/SakuraFrp，`trustedHosts`） | 需自建认证 + **必须 TLS**（自有域名须 ICP 备案） | 免费/收费 | 备选（有合规门槛） |
| cloudflared 隧道 | TLS 自动，但公网可达需自建认证 | 免费，需额外 token 机制 | 备选 |
| 裸公网暴露 0.0.0.0 | 无 TLS | 高危（agent 可执行 bash/pwsh ≥ RCE） | 明确禁止 |

### 2.3 前端技术：原生 JS vs 框架

单页无构建、无路由、无状态管理需求 → 原生 HTML/CSS/JS（ES2022），`EventSource` 接 SSE、`fetch` 接 JSON API、`Notification` 做提醒。避免引入 Node 侧构建链。
### 2.4 二维码生成：npm `qrcode` 包（Node 侧）

Node 侧直接生成 PNG data 输出到 `<img>`，前端零依赖；避免在前端内联 QR 编码算法（Reed-Solomon 实现量大）。
### 2.5 其余依赖

- `@deepseek-ai/schemastery`（Config schema，与 dsh 同款）
- `@deepseek-ai/dsh-llm`（`createUserMessage` 构造消息）
- 宿主机服务：`webServer`（路由）、`agents`（AgentRegistry，惰态 `ctx.get`）、`sessions`（SessionStore，惰态 `ctx.get`）
## 3. 架构分层

```mermaid
graph TB
    subgraph 手机端         M[DSH Remote App（Flutter）]
    end
    subgraph 电脑端 DSH 宿主进程
        subgraph Cordis 组合树             WS[webserver 服务（强制回环）<br/>node:http]
            PH[插件 /m 路由 + SSE]
            BR[插件 LAN 桥 0.0.0.0:3080<br/>流式转发 /m/api*]
            AG[agents 服务<br/>AgentRegistry]
            SS[sessions 服务<br/>SessionStore]
            AL[agent loop<br/>运行中的 agent]
        end
        PH -->|register 前缀路由 /m| WS
        BR -->|上游请求 Host 重写为回环| WS
        PH -->|ctx.get 惰性| AG
        PH -->|ctx.get 惰性| SS
        PH -->|ctx.on session/event| AL
        AG -->|followup/inbox/status| AL
    end
    M -->|HTTP/SSE（局域网/组网直连桥）| BR
```

- **插件层**（本插件）：路由注册、LAN 桥转发、JSON API、SSE 事件桥、认证、二维码、推送桥。
- **服务层**（dsh 现有）：`agents`（注入消息、查状态）、`sessions`（列会话、读事件历史）、`webServer`（传输）。
- **执行层**：agent loop 消费 inbox 消息，产出 `session/event` 事实流。
## 4. 模块划分

### 4.1 服务端（`lib/index.js`）
| 模块 | 职责 |
|---|---|
| 路由注册 | `webServer.register`：前缀 `/m/api/*`、`/m/qr.png`；dispose 时全部注销 |
| JSON API | bootstrap / send / sessions / history / catalog / notifications / defaults …（见 03-api.md） |
| SSE 事件桥 | `ctx.on('session/event', ...)` → 摘要化 → 广播到移动端连接；心跳注释帧；连接数上限 |
| 认证 | 口令比对（常量时间，`X-Mobile-Token` 头）→ 401 语义 |
| 二维码 | `qrcode` 生成 PNG（桌面设置页扫码用） |
| 地址发现 | `os.networkInterfaces()` 枚举 IPv4（含虚拟组网段，过滤 VMware 等虚拟网卡），port 取自 `lanBridge.port`（桥监听成功时）否则 `ctx.webServer.port` |
| 电脑端设置标量写入（#231/#246） | `lib/settings/host-settings-write.js` + `lib/settings/host-settings-audit.js` + `lib/index.js`：`POST /host-settings/v2/{prepare,mutate}` 单 ns 标量 set/unset、expectedRevision/CAS 门禁（解包 Cordis 代理 + 已知 DSH SettingsForms 运行时完整指纹/宿主显式 attestation 可绑定实例；未知实现或打包变化只读；每请求至多一次 configEditor 快照）、60s 一次性票据（锁内重新取时、身份摘要随包/来源/路径/动作变化）、显式可信来源映射（startedBundles+PatchIndex 明确归属 bundle insert 提供 entry+package+path+action，无 index/空归属不扫描回退，未证明默认 strong；unset 强制 sensitive/strong）、敏感强化确认、409 冲突最新 revision 与脱敏 view 同源、请求去重/outcome-unknown、`<profileDir>/mobile-remote/settings-audit/v1.json` 元数据审计（仅 profileContext.dir；锁内重采样目录/文件身份并接受合法原子替换、目录固定 dev/ino；目录 fsync；pending 实例所有权与 close/dispose；500/90 天不淘汰 pending 且 pending 满时不保留终态；死 pid 锁创建失败自清理、linkSync 不覆盖恢复且不删他人锁；不含值）；prepare 拒绝不写审计；专用页/桌面页/密钥/隐藏/业务对象拒绝写；T8 原“不完整/复杂拒写”已由下一行 T9 目标子树级授权与结构化写收敛（写控件与能力位见 §6.35/§6.36） |
| 电脑端设置复杂字段结构化写入（#231/#247） | `lib/settings/host-settings-write.js` + `host-settings-v2.js`：写授权下沉到目标字段/安全子树（不因同 namespace 无关 blocked 字段全局封死），object/array 完整安全子树整体 `set`，嵌套模板保留 constraints/defaultValue、数组有效长度/present、写前 200 字段投影预算（422 too-many-fields）、数组成员不可独立写/仅静态 object 祖先链可独立 set/unset，额外键/隐藏/secret/业务对象/模板或实际投影成员不安全 fail-closed，容器仅 `set`、父容器与子字段重叠拒绝；复用单 ns CAS/票据/确认/去重/审计/快照门禁；App 递归编辑器支持列表/对象项增删改、能力位分离、真实旧值 diff、容器 source 聚合（user 层有效门禁；不凭证据不足猜 inherited）与递归筛选/搜索、complete=false 时仅安全字段可修改提示、安全字段清除入口按 allowedOps/可写状态显示、刷新/重载/重基清空密钥输入与内存草稿、本地校验/草稿/冲突/未知结果；真实自由 dict 本切片不启用（closed-world 策略不变，通用 dict 编辑器仅预留） |
| 电脑端设置密钥/凭据只写（#231/#248） | `lib/settings/host-settings-write.js` + `host-settings-v2.js` + `lib/index.js`：`POST /host-settings/v2/{secret,credential}` 单槽预检+强确认提交；`secretWrite`/`credentialWrite` 默认关闭，loopback/HTTPS 安全传输或显式 `allowInsecureSecretWrites` opt-in（失败 reasons/optedIn 暴露），LAN 明文默认拒绝且 App 强风险提示+二次确认；config secret 走同 CAS `settings.mutate` 用户层 replace/remove，空串非清除、configured=null 禁清、回落继承不猜测；credential-ref 仅显式可信映射表（web-deepseek-api search/fetch apiKeyEnv，含 source/packageName/entryId/allowedRefs；configEditor 唯一 entry+startedBundles+PatchIndex insert 身份证明，身份漂移/越界 ref 拒绝）由宿主从 value 有效层解析 ref（不回退 base/user），不得客户端传/查任意 ref；状态由 credentials.describe(ref) 经 HTTP describe 异步补全（真实 DSH secrets 侧车不含 credential-ref；补全前复用 credentialIdentityOk+allowedRefs 身份证明，漂移时不调用 credentials.describe）；config secret unset 以 `configEditor.configuration()` 的 `{entry,override}` 按唯一 Entry 关联用户层 override，仅做 own-property 路径存在性 witness（不得依赖不存在的 entry.row；不复制/缓存/输出值；配置缺失/异常/继承-only 时仅 set、不显示清除）；Config schema 正式声明 allowInsecureSecretWrites 布尔（默认 false，错误类型拒绝）；锁内核对最终映射 ref 与锁 key 一致；App 单槽位编辑锁定其它槽位、刷新/冲突/重握手清空密钥草稿、503 outcom-unknown/audit-applied 终态复用 T8/T9；credentials.describe 校验 configured/writable/managed file，env 可覆盖但不可删、未知来源/不完整投影或共享引用计数≠1 拒绝；config secret unset 需 configured=true+用户层覆盖证明；无 CAS 按 ref 串行、写前后重读映射/状态、映射变化只提示不补写、revision 不伪造；审计终态失败 applied+refreshRequired、异常仅一条 unknown 审计；秘密独立限流 5/min/来源 + 全局、body/体积限制、严格信封；写前审计 pending/终态沿用 T8，审计/响应/日志无值/ref/摘要/长度/掩码；重复 requestId 直接拒绝不保存秘密摘要；T11 未实现 |
| 电脑端设置审计查询与单一入口收口（#231/#249） | `lib/settings/host-settings-audit.js` 新增锁内 `query`（倒序 UUID 向量快照 64 份/5 分钟、HMAC 游标带进程随机 kid 前缀绑定调用方/profile/实例/过滤、旧进程/密钥轮换 410 cursor-expired、500 条/90 天、DTO 严格校验 UUID id/安全整数 revision/可信静态路径或 unknown/*、过期 410、非法 400）；500 活跃 pending 满额时 begin 拒绝新写且不关闭存储、已有 pending 可 finish；`lib/index.js` 新增 `GET/HEAD /host-settings/v2/audit`（显式 token/no-store/独立限流/503 不伪装空）与 `features.auditRead` 独立于写/传输；旧专用写/探测路由（`/llm-providers` POST、`/llm-providers/probe`、`/defaults`、market `/indexes` POST）关闭为 409 `dedicated-write-disabled` 并保留浏览，GET `/llm-providers` 不返回 apiKeyRef（保留 keyConfigured/keyWritable）；静态+动态专页 ns 在通用 prepare/mutate/secret/credential 排除（锁内目录复核含 T10 cred/secret 写锁内重新解析，目录失败/畸形 503/readOnly 不回退）；App 新增 `HostSettingsAuditScreen` 与列表「修改记录」入口（六态+旧 failed、未知 result 保守显示未知、分页/空/错误/刷新/新旧请求 generation 防竞态/410 与 400 invalid-cursor 自动重拉；dynamicRead=false 但 auditRead=true 旧页仍可达；仅 applied 报成功）；模型提供商/默认预设/市场索引旧写入口在 App 关闭并提示电脑端/升级；**专用页新版 CAS 提交协议未交付，写入口保持关闭**；T12 真机验收未做 |
| 电脑端设置 T12 验收收口（#231/#250） | `host-settings-v2.js` 新增 namespace `writable`/`pluginId`（`configEditor` 唯一 entry 归属，仅展示；缺失省略）与 view `pluginId`；`host-settings-v2_screen.dart`：入口副标题对齐、列表/行级能力徽标（anyWrite+字段可写）、保存条固定 SafeArea 底部随键盘上移+放弃/离开确认、diff 确认目标电脑/生效说明/敏感按钮文案、409 逐字段对照+密钥清空提示+动作顺序（重新加载/保留草稿/用我的草稿覆盖）+重载放弃确认、未知结果自动重读重建基线/一致但未确认提示/不显示已保存/密钥清空；dict/union 只读边界与来源筛选口径在 docs/03 §6.39、07、05 §6.9 固化；T11 审计与专页只读保留，#259 CAS 未实现；真机截图/K01-K09 未验证项在 #250 记录 |
| 电脑端设置 T12 复核修复（#250） | `host-settings-v2.js` pluginId 收紧 npm 包名白名单；`host_settings_v2_screen.dart`：风险码/applies 本地化映射（非 live 只读禁写）、409 无 view 先重读/失败 reload-failed、密钥冲突内部统一清输入且仅密钥覆盖禁用提示、generation/refresh owner 防自动重读/刷新/编辑竞态、保存/自动重读禁刷新与保存中返回提示、歧义徽标回落与顶部部分不可用、票据过期文案、Semantics liveRegion/播报/错误聚焦/弹层焦点、审计设备标识可选 deviceAlias（缺失诚实提示，标题/别名为接受项，不伪造），见 docs/03 §6.40 |
| DSH 设置中心 A1（#261/#263） | 新增 `lib/index.js` 只读投影端点 `/dsh-settings/{account,remote,general,plugin-cards,agent-presets}`（显式 token/限流/no-store，复用 `deepseekAccount`/`remoteConnection`/`agentPresets`/`settings`/`credentials`/`permissionPresets`，缺能力/403/404 降级，无写路径）；App 新增 `dsh_settings_center_screen.dart` 全屏 5 分区壳（默认模型、记住分区、48dp 横向标签）与只读账户/通用/模型/Agent 预设/远程页面；`PluginInventoryScreen` 增官方插件只读卡片组；App 设置旧「电脑端设置」卡替换为「DSH 设置中心」，旧默认权限/Agent/模型三入口与模型弹层收口到中心；通用 schema 编辑器降级到中心「通用设置 → 高级」并保留审计/修改记录；`ProvidersScreen` 仅内部/深链；端点注册表与测试/文档同步；模型/预设安全写与官方卡片写留待 #264/#259 |
| DSH 设置中心 A1 复核修复（#263） | `lib/index.js`：agent-presets 组合改 `compositionInventory` 白名单安全摘要（无原始 YAML/condition/路径/值；UTF-8 32KiB 截断、broken/不可用关闭内容与复制、默认项保留不丢）、`/llm-providers` GET 收口（无 settingsNs/settingsPath/apiKeyRef、baseURL 清洗、keyStatus 三态、keyWritable 恒 false）、账户 profile/balance `Promise.allSettled` 并行+contact 脱敏、plugin-cards web-search unconfigured/unknown；`dsh_settings_center_screen.dart`：真实异常分类、401/403 清快照、5xx/离线保留+stale、模型 catalog 异步非阻塞/保留旧目录、账户 unknown、首屏恢复不预加载 Models/标签自动滚入、liveRegion/48dp/SafeArea/AlwaysScrollable/ink2 对比度/全 L10n；`plugin_inventory_screen.dart`：官方卡片三态、失败重试保留卡片、横幅置前、英文 L10n、横向溢出修复 |
| DSH 设置中心 A1 第三轮修复（#263） | host：账户 profile/balance 权限拒绝→403 与 null 后重确认/丢弃旧快照；组合/预设列表权限→403、普通→503；Web Search 两凭据任一 true→configured/全 false→unconfigured/任一失败或缺引用→unknown；general?locale=en 本地化 title/value；模型 baseURL 仅 origin；FiberState 0–5 白名单映射；预设列表取消前 1000 扫描限制并保留默认项。App：组合 copyAllowed=false/truncated 用 Text 禁止选择复制；预设 truncated 提示；官方卡片刷新 401/403 清空权限态、普通失败保留 stale+重试、弹层密钥药丸去重；详情 baseURL 仅 origin；英文通用行/320dp 2.0x/横幅顺序测试 |
| DSH 设置中心 A1 第四轮小修（#263） | `Api.dshSettingsGeneral(locale)` + data source/section 透传 `L10n.lang`，生产英文通用 rows 本地化；`_CenterRow` 尾部药丸 Flexible 防 2x 英文模型行溢出；新增真实 Api+MockClient locale 断言、英文 320dp/2.0x/深色 configured/unknown 模型行断言、账户 401 刷新清快照断言；docs/03 §6.44、05 §6.15、baseURL origin 口径同步 |
| 模型列表与 Agent 默认预设专用页安全写入（#264 A2） | 新增 `lib/settings/host-settings-dedicated.js`（可信 provider/Agent 入口证明表、严格信封/模型列表校验、定点 path ops 差异、短时随机不透明目标句柄（服务端内存映射，10 分钟/2048 上限）、模型显示名规范化）；`lib/settings/host-settings-write.js` 在同一 ns 锁/票据表/请求防重表/审计与 CAS 门禁内新增 `prepareDedicated/mutateDedicated/readDedicatedModels/readDedicatedAgentPresets`（领域仅 `editModels` 与 `setAgentDefault`；prepare 不写；锁内重验目录/entry 包来源 PatchIndex/describe 行/schema/revision/候选；强确认一次性 60s 票；409 保留草稿/重基，unknown 不重试；审计 source=mobileDedicated 仅静态字段模板与元数据）；`lib/index.js` 新增 `/dsh-settings/dedicated/v1/{models,agent-presets}{,/prepare,/mutate}`（显式 token/共享限流/严格 JSON/no-store/端点登记）；`lib/settings/host-settings-audit.js` 增公开原因码；App `api.dart`/`dsh_settings_center_screen.dart` 在既有模型详情与 Agent 预设页按目标能力补最小写入弹层/确认/409 草稿重基/票过期/未知冻结回读，仍不新增页面/导航；baseURL/API Key/添加删除 provider/发现/permission.defaultPreset/Creator/插件卡片/entry 启停保持只读或电脑端；旧无 CAS 路由与通用旁路继续拒绝；真实宿主/真机未验证 |

| 模型 provider 配置补全 C2a（#266，复核修复） | 复用专用内核：`editProvider` 仅同源编辑已证明 baseURL（静态 HTTPS/公网/拒凭据-查询-片段-路径穿越-内网-回环-元数据-IP-尾点；跨源 422 零写，不改密钥引用；不做/不承诺 DNS 或重定向验证）、按真实 DSH 0.3.0-rc.4 schemastery `union/const/object` 形态证明的 reasoning const 枚举（pi-ai 7 值含 max）与 retry（不开放 mode 切换；maxRetries 仅当前 normal 分支；backoff 全分支一致；伪造 string/单 object 只读），非法当前值（对象/异常字符串/NaN/超范围/嵌套隐藏）不进 editable/diff 且 422 明确原因，定点写保留隐藏兄弟/未知属性；`addCustomProvider` 关闭只读（`custom-provider-disabled`，协议移除动作）；`addTargets` 仅目录未配置模板，只接受目录声明的 `defaultBaseURL` 或受信规则官方默认端点（DeepSeek 真实目录无 defaultBaseURL 时回退 `https://api.deepseek.com/anthropic`；不接受客户端 baseURL/apiKeyEnv/displayName；保留 `declared/defaultBaseURL/nativeAuth` 白名单元数据并提示 nativeAuth 可能在默认端点适用，`nativeAuthMayApply` 纳入目标摘要/stateDigest；写入不含 apiKeyEnv、不复制密钥）；`deleteProvider` 仅 unset 配置实例、保留凭据/兄弟，内置/其它 settings 引用/默认 provider 或默认不可证明（仅显式 `{known:true,provider:null\|id}`，生产仅 session.models `default===null` 为 no-default）拒绝，依赖扫描深度/节点/异常 fail-closed，prepare 与锁内 mutate 均重验；动作能力解耦（models 失败不阻止 editProvider/delete，actions 逐动作 + targetId 至少在任一动作可用时签发）；早期拒绝审计按 action 模板；App 添加仅目录默认端点/只读原因且无可用模板隐藏按钮、409 仅保留实际修改过的 reasoning/retry 草稿（未修改预填采用新基线、保留推理须仍在新 choices）、HTTP200 非 applied 视为未知冻结、删除 409/unknown 回读展示；API Key/凭据写入、发现/probe、跨源/新域名 baseURL、自定义 React 页与 C2b 未做 |
| 模型 API Key 只写替换/清除 C2b（#267） | 新增 `POST /dsh-settings/dedicated/v1/models/credential`（无票预检 payload 必须空；带 60s 单次票 + strong + 仅 setKey 附一次 `{value}`；客户端不能传 ns/path/ref）；仅官方 DeepSeek 默认/缺省 `DEEPSEEK_API_KEY` 与目录 pi-ai provider `apiKeyEnv` 缺省或等于服务端派生 ref 可评估；pi-ai 缺省先经既有配置 CAS 动作 `bindCredentialRef`（服务端派生 ref、不回显、独立确认、失败不写 key），key 写入独立不调用 settings.mutate/CAS；自定义 ref/非目录/declared:true 只读；复用 T10 `credentialWriteCapability`（LAN 明文默认拒绝，仅既有显式 opt-in 可写并风险确认）、`credentials.describe/set/unset`、受管 file 才可 unset、env/project-env/user-env ambient 不可 unset（set 可覆盖并标记 `overriddenAmbient`）、全量凭据共享合并发现（schema + reader 两路；重复 ns/隐藏引用/未知容器/投影不完整/不一致 fail-closed）；**受控内置共享**（真实 web-search-deepseek/web-deepseek-api 消费 DEEPSEEK_API_KEY 且消费者 entry/package/PatchIndex 证明通过时允许 set/unset，GET/预检/响应返回 sharedBuiltinConsumers/Kinds 与 `shared-builtin-credential` 风险、App 警告；未知/自定义共享拒绝，不全局放宽 T10）；`bindCredentialRef` prepare 与锁内 mutate 先做占用扫描且绑定票绑定占用风险；60s 票/强确认/请求 UUID 防重（值哈希）/既有 `withCredentialLock` 不新建锁；票绑定 RISK（riskReasons/configured/来源类别/共享/传输），锁内风险/来源变化 403 confirmation-required；configured 必须布尔、来源仅 file/env/project-env/user-env 枚举（否则 unknown/不写）；写后严格回读 configured/effect/fallbackRemaining/refreshRequired（未知来源不判 ambient）；本地等价 normalizeApiKey 字符规则（不静态 import 新导出，兼容旧宿主）；reader 仅完整投影交叉校验、不完整降级 schema 主扫描（schema 不可证明才 fail-closed）；无票预检拒绝不写审计；App ambient 覆盖解释与 action→effect 校验；异常 unknown 不重试、审计仅 `mobileDedicated` 元数据；GET 目标新增 `key` 与顶层 `credentialWrite` 状态/风险元数据（无 ref/值/长度/掩码/摘要）；App 新增 API Key 卡片（空输入、只写、独立清除确认、风险横幅、绑定流程、部分成功/未知冻结/回读）；**自定义 provider 添加仍关闭**，发现/probe、通用设置宿主行、第三方 React 页面、市场索引写未做 |
| 通用设置宿主行 + Shell/Session Log 安全字段 C3（#268） | 复用 `official-cards` 协议扩展字段：Shell `bash-sandbox`/`pwsh-sandbox` 的 `timeoutMs`/`maxOutputBytes`（真实 bash-local/pwsh-local static Config schema+运行期 positive/timer 范围，1..2147483647 finite number）、`session-log-deepseek.enabled`、`ui-settings.enabled`（general `code-work-view`）；新条目仅进 `DEDICATED_OFFICIAL_CARD_TRUSTED_WRITE_POLICY`（C1 既有 + 真实 package/source/entryId），不并入全局 `HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY`，通用 `/host-settings/v2` 旁路不新开；身份/包/source/started bundle/PatchIndex/schema/隐藏/类型/范围/无变更负例、CAS/票/强确认/锁内重验/审计/unknown 复用既有内核；`/dsh-settings/general` 保持 A1 只读摘要并反映新值，App 通用行通过 `general:code-work-view`/`session-log:enabled` 已证明目标开关编辑，`default-permission` 深链 Agent 预设权限位置、`dsh-version` 只读；官方卡片弹层 Shell 数值（allowFloat 时 double，timeout 提示 maxTimeoutMs clamp）/Session Log 开关编辑与只读原因、英文/320dp/2.0x/深色；通用开关弹层真实 modal 2.0x 无溢出、保存可见；default-permission 待滚动意图在权限卡构建后 post-frame ensureVisible；专用 GET 401/403/404/405/其它错误区分提示不吞；旧 `/defaults`、`/llm-providers` POST/probe 与旁路继续拒绝；发现/自定义 provider/市场索引/第三方 React 页面未做 |
| 自定义 provider 添加 C4a（#269） | 复用 models/prepare|mutate 动作 addCustomProvider 与 models/credential：客户端仅 displayName/api/baseURL/models（额外键 400）；服务端生成 custom-<32hex> 与 DSH_CUSTOM_<HEX>_API_KEY，128 位随机、最多 8 次重生；目录/settings 全量 schema+reader/credentials.describe/listRecords 无占用证明；0.4 真实 schema api union const∩协议白名单，0.3 缺 api 只读 custom-api-unproven；baseURL 公网 HTTPS 443/拒 userinfo-query-fragment-IP-内网-元数据-原始%-..-//-尾点，仅静态校验不证明 DNS/重定向并强确认披露；配置 CAS/票/锁内重验/审计 providers.*+apiKeyEnv；key 独立 C2b 流程，custom 精确派生 ref、ambient 拒绝 credential-ambient-present、共享拒绝、custom-provider-credential 风险、只写一次不调 settings.mutate；删除保留 key/不复用 id/ref；App 自定义表单/可选 key/部分成功/未知冻结/英文 320dp 2x 深色；复核修复：真实目录 declared:true custom 允许 key（exact id/派生 ref/schema/占用）、非 custom declared:true 仍拒；add 成功回读新 target view（失败才 refreshRequired）；App 缺 provider id 部分成功提示、删除建议先清 key；票/重放/过期/篡改/URL 规范化/apiKeyEnv 改删/凭据服务异常/编辑删除测试；不新增 discovery 字段；不含模型发现/probe、第三方 React、市场/账户远程 |
| 目录离线候选发现 C4b（#270） | 新增只读 `GET /dsh-settings/dedicated/v1/models/catalog-candidates?providerId=`（GET/HEAD、显式 token、限流、no-store）：严格 providerId；仅目录 `declared:false` 且可信 pi-ai 规则调用 `llm.discoverModels(settingsNs,{provider},signal)`（请求仅 provider，无 baseURL/apiKey/api/headers）、3s Abort 上限、无 fetch/凭据/配置写、无旧 probe；只投影 `{id,name?}` 去重、≤200、UTF-8 ≤64KiB、truncated；非法/不合规候选逐项跳过并置 truncated（不放宽写入 SAFE_MODEL_ID），全非法 → 空 + truncated + reason catalog-unavailable（真正空数组无 reason）；缺宿主方法 → 200 空 discovery-unavailable，抛错/非数组/超时 → 200 空 catalog-unavailable（无原始错误）；目录缺失/畸形 503；GET /models targets/addTargets 增 `kind` 与 `discovery`（catalog-inventory/desktop-only/unavailable；未匹配规则的 declared:true 仍 kind custom+desktop-only），不改写能力/不泄 ref/path；App catalog 显示“从内置目录选择”，弹层搜索/多选/全选/上限（扣手输占位）只入本地草稿，保存仍走 addCatalogProvider/editModels 强确认/CAS/审计；custom/declared 仅电脑端说明无按钮/不联网；按 reason 区分“暂未取得可重试”与“暂无候选”，失败/空保留手输不自动重试；英文/320dp/2x/深色；不含自定义/declared 联网发现、连接测试、自动保存、第三方 React/市场/账户远程 |
| 模型列表与 Agent 默认预设专用写审查修复（#264 A2） | pi-ai 继承目录（models 缺失/空/仅 modelOverrides）只读 `models-inherited` 不签发目标；模型 schema 完整证明 `models.*` 元素 object + `id/name` 普通非隐藏/非密钥 string，不合规/非字符串 name 只读且不投影；Agent 拒绝旧 `agent-presets` 与新 registry 双注册、只接受同代 `remoteExportList+defaultId`（单一 isDefault 匹配）；真实 describe 仅投影 volatile `selectedDefault`：存在时必须为字符串且等于服务有效默认，未设置时以服务 defaultId 有效默认（含 default 回退）为准（不读取 row.value.default），GET/prepare/锁内 mutate 同查；专用 mutate 重放改 protocol:1 专用摘要；pi-ai 审计通配模板 `providers.*.models.*(.name)` 不含真实 route；`maxOps=256`/too-many-ops 422；写成功（含 audit 终态失败）清 `/api/catalog` 15s 缓存；Agent 权限分类扩为 owner-only/forbidden/unauthorized/permission-denied/access-denied/not-authorized/401/403→403；App mutate 500/502/504/HTTP200 畸形按未知冻结回读、503 capability/audit 保持已知失败；显示名 unset 明确恢复继承/默认 diff/提示；测试/文档同步 |
| 权限默认/Creator/官方卡片/entry 启停/第三方 schema（#265 C1） | 权限默认 `permission.defaultPreset` 独立目标/动作 `setPermissionDefault`/审计模板 `defaultPreset`，仅公开 `defaultPreset` getter + `catalog().defaultPreset` 交叉 + `resolve` 候选 sandbox/approval/stateDigest 证明（values 区分 effective/stored，diff 含旧→新效果，权限卡独立于 Agent roster 可用性），与 Agent `selectedDefault` 互斥错配；Creator 仅 `cordis` 可用且 `resolve/mount/agents.create` 齐备时返回能力，App 仅开新会话草稿（打开前复核）；官方卡片新增 dedicated `official-cards` GET/prepare/mutate，复用 `HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY` 四组已登记标量字段（web-search model/maxTokens、subagent maxDepth/maxActiveSubagents、agent-loop maxParallelToolCalls、action-cards enabled），单字段单 ns 逐项 `setOfficialCardField`、强确认/CAS/共享锁/可信身份/审计，只读目标值仅在身份+schema+当前值证明后投影否则 null，模型 ID 拒绝 URL/`..`；Shell/Session Log 无证明只读，Web Search 凭据仅高级 T10；App 官方卡片未知分类含 503 outcome-unknown/网络异常并回读不重试，专用 GET 401/403 显式鉴权错误；pluginManager `listPlugins/setPluginEnabled` 适配独立 entry 启停，GET/POST 共用唯一/非 bundle/状态/身份/当前保护，POST 严格确认+expectedEnabled+在途拒绝，`application` applied/restart-required/overridden/failed/cancelled/未知枚举明确区分（overridden 不成功不重启，未知不默认成功，bundle toggle 同修），独立条目在三 Tab 上方展示；host-settings-v2 暴露 `builtin`，Plugins/设置中心「第三方插件设置」复用通用编辑器 `thirdPartyOnly` 仅列非内置第三方 schema（含 autoGenerate:false），隐藏/业务对象/自定义 React 页保持只读/电脑端 |




| 电脑端设置只读发现（#231/#245） | `lib/settings/host-settings-v2.js` + `lib/index.js`：`/host-settings/v2/{capabilities,namespaces,describe}` 动态发现所有 volatile 命名空间（含 `autoGenerate:false`），能力握手/分页游标/字段投影/脱敏（secret 只给配置状态、hidden/业务对象/未知形状占位、路径 URL 凭据逐字段擦除）；旧 `/host-settings` 固定白名单只读端点保持兼容；T7 只读基础，写入扩展见上一行 |
| 会话文件浏览·关联检出（#233） | `lib/session/session-file-roots.js` + `lib/index.js`：从会话 cwd 用宿主可信 Git 发现主检出/链接工作树（含仓库外），根 id 不透明、每次读取重验；`/file-roots`、`/session-directories`、`/session-files`、`/session-image` 只读端点；目录/文件/图片读取走句柄绑定路径守卫（逐段 lstat 拒符号链接、`/proc/self/fd` 身份复核、同 fd 读取）；旧 `/directories`、`/files`、`/workspace-image` 不接 rootId |
| 工作区图片原生句柄校验（#278 C+D） | 新增 `lib/image-handle.js`：可选依赖 `koffi` 在 win32/darwin 分支延迟加载（Linux 不加载），导出 `nativeImageHandles`/`buildNativeImageHandles`/`createWindowsImageHandles`/`createMacImageHandles`；Windows `CreateFileW`（仅本地盘、`FILE_FLAG_OPEN_REPARSE_POINT`，拒 UNC/设备/ADS/尾点空格/`\\?\` 别名）+ `GetFileType`+`GetFileInformationByHandle`（属性 0x410 拒）+ `GetFinalPathNameByHandleW`+`ReadFile`，macOS `O_NOFOLLOW|O_NONBLOCK`+`fcntl(F_GETPATH)`，失败路径关闭句柄。`lib/index.js` `openVerifiedWorkspaceImage` 非 Linux 接入 native 句柄、Linux 保留 `O_NOFOLLOW`+procfs；`/workspace-image` 与 consent 的 realpath 统一 `realpathSync.native`；consent 删除路径 `stat/readFileSync` 重开，改用同一 verifier（只消费 `verified.bytes`、记录 `verified.actualPath`、`dirname(realDir) === realDir` 跨平台根判断），`lstat` 仅保留末级 symlink 415 预检；缺绑定/平台不支持/验证失败 501 `image-verification-unavailable` fail-closed 不回退路径读取。`/session-image`、`/session-files`、`session-file-roots` 保持 Linux-only；`package.json` optionalDependencies 保留 carrier alias 并加精确 `koffi:3.5.1`，lock 同步 root/平台可选包，prepare-release/npm-drill 回归断言配对保留 koffi。真实 Windows/macOS/koffi 安装未验证 |
| 工作区路径统一解析（#280） | 新增 `lib/workspace/workspace-path.js`：`workspacePathOf(registry,w)` 优先旧字段 `w.path`（非空字符串；兼容 0.3/旧 fixture），否则 `registry.environments.mainDirectory(w.defaultEnvironmentId)`（DSH 0.4）；缺字段/异常/非字符串/空串返回空串 fail-closed；`workspaceRootsOf` 去重非空并跳过异常条目；`workspaceListOf` 投影 `{id,path,title,sessionIds}`（0.4 派生 path，缺失不伪造，非对象跳过）。`lib/index.js` 替换 `/api/workspaces`、`POST /api/sessions` 默认 cwd 与 resolve/create 后的 cwd 规范化/attach、无 session `POST /files/upload` 默认目录、`/workspace-image`、consent、`/files` legacy 绝对路径的工作区 roots；`lib/git/git-read-service.js` 与 `git-read-bundled-provider.js` 使用同一 roots；仅统计长度的 `workspaceRegistry.list().length` 保留。授权边界不变（仍走 realpath/containment、consent 与 fail-closed），不新增/伪造授权根。真实 DSH 0.4 工作区端到端与真机未验证 |

### 4.2 客户端（`dsh-mobile-app` Flutter + `lib/client.js` 桌面模块）
| 模块 | 职责 |
|---|---|
| App 状态层（`store.dart`） | bootstrap 缓存、当前会话、SSE 重连（指数退避）、事件去重（messageId/seq） |
| App 电脑端设置写入 | 标量/结构化/密钥/凭据按能力位分项授权 + 递归 object/array 结构化编辑、列表增删/新增项默认值、diff 确认显示真实旧容器值、敏感强化确认、密钥/凭据独立只写端点（密码框每次为空/留空不写/清除独立确认/每次清空/不回显/不兜底持久化、LAN opt-in 强风险提示+二次确认）、409 冲突（保留草稿/重新加载/显式覆盖）、epoch/schema 冲突重新握手 capabilities 更新 epoch/policyVersion 后重基并重新 prepare/确认、422 字段错误、离线/未知结果禁写、审计异常已生效提示、刷新先重新握手且普通 describe 不清 blocked、容器筛选/嵌套搜索聚合；隐藏/业务对象/未知形状保持只读 |
| App 电脑端设置（`screens/host_settings_v2_screen.dart` + `host_settings_v2.dart`） | 设置 → 通用 → 电脑端设置：v2 能力握手 → 命名空间列表 → 详情；搜索/筛选（来源口径）、加载/错误/离线过期、旧宿主回退旧只读页；已知自定义页「电脑端操作」标注、未知通用提示；仅宿主标为 writable 的标量叶提供编辑，其余只读 |
| App 消息流（`chat_screen.dart`） | user/assistant 气泡、流式合并（节流）、Markdown 渲染、活动条（思考/工具过程，v2.6）、轮次分隔 |
| App 通知页 | turn/end 分类通知（完成/失败/需回答）、已读持久化、未读角标 |
| App 会话/新建 | 会话列表、新建会话（模式 + 目录跨盘浏览） |
| App 工作区防御（#280） | `store.dart`：`workspacePath` 不保存空串，空路径不匹配工作区/不参与过滤；缺/空 `path` 条目仍按 `sessionIds` 归属并显示标题，但不选中；`refreshWorkspaces` 仅保留仍存在的非空 path 选中项，否则回退「全部」且不清会话/其它状态。`main.dart` 抽屉工作区项对缺/空 path 显示标题但禁用点击、不显示对勾；`sessions_screen` 筛选 chip 空 path 不高亮不误选，活跃/已归档筛选行可横向滚动避免大字号溢出；`sheets.dart` 新建会话默认目录跳过缺/空 path 回退首个有效路径，目录选择器注册工作区行缺/空 path 仅显示标题、禁用点击且不回调 `onPicked`。旧宿主缺 path 不崩，「全部」可用 |
| App 设置 | 用量与额度（DeepSeek / Codex / OpenCode Go）、充值/DeepSeek 金额预警、默认预设、深色模式、诊断、重新配置 |
| App 会话文件浏览（#233） | `session_file_roots.dart` 根 DTO/展示名/选择结果转换；`session_files_controller.dart` 双读链（旧单根 cwd 协议 / 新 `{rootId, relativePath}` 根坐标协议）与根切换/回退/迟到响应丢弃；`screens/session_files_screen.dart` 多根切换字段+内联列表、只读提示、失效回退错误条；下载记录 v2 按 `{hostId,sessionId,rootId,relativePath}` 隔离断点；图片缓存按 rootId 隔离 |
| App 文件预览本地 Markdown 图片（#276 A） | `preview_markdown_images.dart`：复用 `WorkspaceImageCache` 与 `md.dart` 的 loader/action；按文档目录解析相对图；legacy `/workspace-image`（#98 consent 授权交互）与 #233 根 `/session-image`（`rootId` + 根内归一化相对路径，拒绝跳出根）；路径拒绝绝对/盘符/NUL/`?`/`#` 等，客户端二次 8 MiB 上限、连接代次/销毁使迟到请求失效；`git_file_viewer` 透传 `imageLoader`/`imageUserAction`，仅 Markdown 文本预览分支注入；`turn_file_preview` 的 `absolutePath` 模式不加载；不迁移上游内联图片文件浏览/PDF；#278 C 仅增强 legacy `/workspace-image` 宿主句柄校验，不改 App 协议 |
| App 轮末文件 PDF 预览（#277 B） | Android `PdfPageService.kt`：manifest `exported=false`/`isolatedProcess=true`/`process=":pdf"`，隔离进程内 `PdfRenderer` 渲染单页 PNG（长边 1600）；主进程只经打开即 unlink 的匿名临时 fd 交换输入/输出，不传路径/PDF 字节给服务；输入 1..8 MiB、输出 1..12 MiB、绑定/渲染 12s 超时、失败返回空、无新权限/依赖；`MainActivity` `pdfPage` 请求绑定/超时/解绑/引擎销毁取消清理；`media_preview.dart` 的 `PdfPreview`/`isPdf`（15s 超时、首屏/翻页/缩放/fallback）仅接入 `turn_file_preview` 轮末坐标 PDF 分支（前缀 ≤8 MiB+1，超限/失败回退信息卡+下载）；`absolutePath` 与 `session_files` 文件浏览器 PDF 不加载（保留信息卡+下载）；不改 `session_files_controller`/`previewMedia` 内联图片；真机/模拟器行为未验证 |

| 桌面客户端模块（`client.js`） | dsh 设置页「连接移动端设备」：拉取 `/m/api/qr-config` 展示二维码 |

## 5. 核心时序

### 5.1 发消息全链路

```mermaid
sequenceDiagram
    participant M as 手机 /m
    participant P as mobile-remote 插件
    participant A as agents 服务
    participant L as agent loop
    participant E as session/event 事件流
    M->>P: POST /api/send {text}
    P->>P: 认证校验（口令启用时）
    P->>A: agents.get(sessionId) / roots()[0]
    alt 无运行中 agent
        P-->>M: 503 {error:'no-live-agent'}
    else
        P->>P: createUserMessage({content:[text], source:{kind:'user'}})
        P->>A: agent.followup(message)
        A->>L: 唤醒驱动器（如空闲）
        L-->>E: turn/start, assistant/chunk..., turn/end
        E-->>P: ctx.on('session/event')
        P-->>M: SSE 帧（摘要）
        M->>M: 渲染消息流 + 通知判断
    end
```

### 5.2 事件摘要规则（服务端，防止移动端流量膨胀）
| 事件类型 | 下发给移动端的载荷 |
|---|---|
| `user/message` | 全部 text blocks（≤2000 字符），图片/文件仅下发引用元数据 |
| `assistant/message` | 全部 text blocks（≤20000 字符），reasoning 折叠计数，图片/文件仅下发引用元数据 |
| `assistant/chunk` | 仅 text delta（≤4000 字符缓冲合并） |
| `tool/result` | 工具名 + 成功/失败 + 截断内容（≤2000 字符）+ 文件/图片引用元数据 |
| `turn/start` / `turn/end` | 类型 + 轮次数 / 结束原因 |
| 其他 | 保留 type/seq；无损详情按需读取（`ignorable` 不改变可见性，敏感/内部事件除外） |
| 协议元数据（`session/title`、`model/selection`、`feedback/*` 等） | 仍下发并保留 seq/详情指针，但普通模式折叠、调试模式可展开 |
| 内部/重建/快照（`request/*`、`step/*`、`system/message`、`assistant/attempt`、`compaction/*`） | 历史、实时与详情端点均不返回 |

## 6. 状态机
```mermaid
stateDiagram-v2
    [*] --> idle: 会话就绪
    idle --> running: followup 唤醒
    running --> running: 连续轮次/子代理
    running --> idle: turn/end (kind≠aborted)
    running --> idle: turn/end (aborted)
    idle --> [*]: agent dispose
```

- 移动页顶部状态点直接来自最近的 `turn/start`/`turn/end` 事件推断；`bootstrap`/`agents` 接口提供权威值。
- "完成通知"触发条件：`running → idle` 且页面文档处于 hidden 状态。
## 7. 关键设计决策（ADR 简表）

| # | 决策 | 理由 |
|---|---|---|
| D1 | **桌面版：LAN 桥转发（回环 webserver 不动）；web 版：profile patch 绑定 0.0.0.0** | 桌面版 0.1.1-rc.2 强制 webserver 回环（patch 覆盖 host 会 throw），只能在插件内自建监听转发；web 版无此限制，patch 覆盖须写全必填字段（见 06 §4） |
| D2 | 口令认证默认关闭 | 信任网络层（自家 WiFi + 虚拟组网）；口令是可选加固而非默认摩擦 |
| D3 | SSE 而非轮询 | 现有 `/plugins/events` 同款模式；事件延迟 <500ms 需求 |
| D4 | 移动页不发起新会话 | 会话创建/模型配置语义复杂（preset、模型选择），v1 只续接 |
| D5 | 摘要作为默认展示，完整 Visible event 通过详情按需读取 | 保持移动端列表流量与渲染成本可控，同时允许调试模式审阅主会话工具链；未知事件保留类型/顺序，不静默丢弃（取代旧的“摘要而非全量”表述） |

## 8. 非功能架构
- **连接管理**：SSE 连接 Set，上限 16；dispose 时 `res.destroy()` 全部连接。
- **心跳**：每 25s 发送 `: ping` 注释帧，防中间代理断连。
- **事件广播失败隔离**：单个连接写入抛错 → 只断开该连接，不影响其他订阅者。
- **无状态**：插件无自有持久化；重启 dsh 后插件随组合树重新挂载，SSE 连接由客户端重连恢复。
## 9. 风险与应对
| 风险 | 影响 | 应对 |
|---|---|---|
| 0.0.0.0 暴露给陌生网络 | 他人可驱动 agent | 04-security.md：口令加固 + 使用场景约束（仅可信 WiFi/虚拟组网） |
| 浏览器通知被系统拦截 | 收不到完成提醒 | 页面内横幅降级 + 用户手册说明系统设置 |
| dsh 服务名变动（agents/sessions 接口演进） | 插件失效 | 惰态 `ctx.get` + 明确错误文案；依赖固定 rc.6 版本 |
| SSE 在移动网络下断连 | 消息流中断 | 指数退避重连 + 重连后历史增量补齐 |

---

# 第二部分：移动端产品版架构（v2.1，配套 00-开发总纲）
## 10. 总体形态
```mermaid
graph LR
    subgraph 手机
        A1[DSH Remote App<br/>Flutter 原生]
    end
    subgraph 电脑 dsh 进程
        P[dsh-mobile-remote 插件]
        D[dsh 内核：agents/sessions/llm/settings]
        G[dsh 设置页客户端模块<br/>连接移动端设备]
    end
    A1 -->|HTTP/SSE| P
    G -->|loopback| P
    P -->|ctx 服务| D
    P -.Phase 2 推送桥.-> N[推送服务 Bark/Server酱] -.-> A1
```

- **单一 API 面**：App 共用 `/m/api/*`；API 先行，两端后写（总纲 §5）
- **App = 原生实现**：Flutter 全部界面（Phase 3 完成，v2.1 起唯一移动端形态）
- **网页版已移除**：v2.1 起不再提供 `/m` 页面（`page.html` 删除），减少运行资源；桌面设置页由客户端模块提供

## 11. 新增服务与模块（插件侧）

| 模块 | 职责 | 依赖 |
|---|---|---|
| `catalog` | 模型/推理/权限/预设枚举聚合（读 PC 端真实目录） | `ctx.llm`、permission-presets、agent-presets manifest |
| `session-config` | 当前会话模型/推理/权限读写（写走 PC 端同一事件路径） | `agents`、permission 服务 |
| `session-create` | 按 preset 新建会话并覆写配置 | `agents.create`、presets |
| `notifications` | 事件流聚合（completed/needs-answer/failed） 已读状态（文件持久化 `~/.dsh/mobile-remote/read-notifs.json`） | `ctx.on session/event` |
| `mobile-actions` | 动作注册表服务 `ctx.mobileActions` + 清单/执行端点 | 注册表（Cordis 语义） |
| `respond` | 问询/审批应答（v2.3）：经 `apiProxy.respond` 回写，与 PC 端 GUI 同一 pending 通道 | `apiProxy`（`ctx.inject`） |

## 12. 关键实现要点

- **通知聚合**：`turn/end` 的 reason.kind 分类（completed/failed/blocked=needs-answer）；聚合为内存记录 + 已读集合文件持久化（不再用 settings 域——无 fiber 的 HTTP 回调里调 settings 会崩进程）
- **权限写入**：`POST /api/session-config` 的权限项复用 PC 端 `/permission <preset>` 的写入路径（permission/preset 事件 + sandbox/approval 旋钮），确保桌面 GUI 与移动端看到同一事实
- **模型切换**：经 `ctx.agents` 的 per-session LLM target 设置（`installAgentLlmTarget` 语义），与 GUI 模型选择器一致
- **动作执行**：handler 在电脑端运行，长任务结果经会话事件回流（不阻塞 HTTP 响应）
- **休眠会话读取/配置降级（#20）**：`/history`、`/send`、`/session-config` 对 seeded 前缀缺陷先遍历 `cause` 链（`classifyTurnOutlineReadError(err).seeded`），即使被包装进 `SESSION_QUERY_CORRUPT_SESSION` 也走当前 surface/配置事件回退，并显式标记降级；非 seeded corrupt 仍 `500 session-corrupt`，`SESSION_QUERY_SESSION_NOT_FOUND` 优先 404。

## 12b. 问询/审批弹窗桥（v2.3，与 PC 端同一 pending）

```mermaid
sequenceDiagram
    participant K as dsh 内核（apiProxy）
    participant P as 插件（ctx.inject apiProxy）
    participant M as 手机 App
    participant U as 用户

    K-->>P: mux 帧 question/requested / approval/requested（含 rpcId）
    P->>P: pendingFrames 缓存（App 重连时补发）
    P-->>M: SSE `mobile/frame`
    M->>M: 聊天页弹出卡片（问询/审批）
    U->>M: 选选项/输入/允许一次/拒绝/✕
    M->>P: POST /m/api/respond {kind, rpcId, ...}
    P->>K: apiProxy.respond（内核校验 matchesQuestions 等）
    K-->>P: question/resolved / approval/resolved
    P-->>M: SSE `mobile/frame`（收起卡片，两端同步消失）
```

- **获取服务必须用 `ctx.inject(["apiProxy"])`**：原因**不是**上下文隔离——同 realm 下 `ctx.get` 能读到兄弟插件注册的服务，官方指引也明确「可选服务用 `ctx.get(name)`，`ctx.<name>` 只留给已声明的注入」。真实原因是**激活时间点**：旧代 `ApiProxyService` 的依赖链比本插件的 `webServer` 更深，插件装配时它往往尚未 ACTIVE，严格 `ctx.get` 读到 `undefined`。因此同步探测用 `ctx.get`（包 try/catch），而要真正调用或订阅的能力一律走 `ctx.inject`——它是响应式依赖，服务迟到或卸载后重载都会自动重跑。（历史记录见 CHANGELOG v2.4.0 条目。）
- 只转发 question/approval/session-queue 瞬态帧；`session/event` 仍走 `ctx.on` 桥避免重复。
- **私有协议风险**：`events.mux` / `respond` 消息格式无稳定版本承诺；缺失时干净降级（`/m/api/respond` 返回 503、诊断 `respondBridge=false`），详见 docs/09-compatibility.md。
- 断线补发：App 重连 SSE 时插件回放 `pendingFrames`；从「需要你回答」通知进入会话即见挂起弹窗。
- 另一端先答：内核 pending 表先到先得，后答方收到 `not-pending`，App 收起卡片并提示"可能电脑端已先回答"。
## 13. 推送桥（Phase 2 架构）
```mermaid
sequenceDiagram
    participant P as 插件
    participant D as dsh 内核
    participant N as 推送服务
    participant M as 手机

    D-->>P: session/event（turn/end / 提问 / 失败）
    P->>P: 匹配推送配置（类型/会话/静默期）
    P->>N: HTTPS POST（标题+摘要+深链）
    N-->>M: 系统通知
    M->>M: 点击 → 深链打开 App/网页对应会话
```

- 配置：`settings` 域（推送服务 URL、密钥、事件类型开关、静默时段）
- 深链：点击系统通知 → 打开 App 通知中心/对应会话（当前实现：通知中心条目跳转；App 自定义 scheme 深链未做）
- 去重/节流：同会话同类型 60s 内合并
## 14. App 架构（Phase 3 要点）
- Flutter 单工程；状态管理 ChangeNotifier（`store.dart` 的 `AppStore`）；SSE 用 `http` 包流式解析
- 页面：首页（欢迎 + 最近会话） 会话 / 对话 / 通知 / 设置（对照原型 v7）
- 本地存储：连接配置（地址/口令）、UI 偏好（工具显示、主题、工作区选择）
- 连接自愈（v2.4.1~v2.5.1）：bootstrap `server.urls` 收集全部地址（局域网 + 蒲公英/虚拟组网，排除 169.254/16 链路本地与 VMware 虚拟网卡）；SSE 心跳看门狗（45s 无心跳强制重建）+ 超时即轮换（黑洞地址约 10s 故障切换）；下拉刷新「探测 → 自愈 → 拉数据」；SSE 周期断连经实测系手机息屏 Doze（屏亮自动重连+唤醒重同步，非缺陷）
- 连接档案与切换事务（#152 / #99 / #275）：`ConnectionManager` 以串行事务队列 + generation 保证切换原子性；`stageSwitch`/`_stageProfile` 只读探测传入档案（不临时替换共享 `profiles`），提交锁内校验 `stage.generation === generation+1` 且档案仍存在（CAS；过期/被删探测 `stale-switch` 拒绝）。首连（无 active）走 `addProfile(switchNow:true)` 复合事务，探测/提交失败回滚档案/token/descriptor/active/generation 并清 marker（重启无残留）；已有 active 的编辑/重连失败保留旧档案、Api、token、缓存身份。旧 `dsh_mr_base`/`dsh_mr_urls` 迁移先用 `Api.forProbe(...,'').baseUrl` 去路径归一/去重（≤8），`path` 取显式 `dsh_mr_path` 否则旧 base 路径（默认 `/m`），避免 `/m/m`；`addProfile` 事务 marker/启动修复/并发 gate、`commitActiveBase` CAS 与失败回滚保持；`addProfile(switchNow:true)` 在切换已持久化 active/generation 后、commit marker 写入前崩溃时，重启修复先识别已提交并保留档案/token/descriptor、只清 marker；commit marker 写失败时档案层与 switch 层（descriptor/Keystore active/Api/ProfileNamespace）一并回滚。
- App 自动更新（issue #236/#272）：判定分层在 `update_core.dart`——`verdictFor` 保持 core/build 比较与 `remoteOlder` 防降级；`verdictForContentHash` 仅在本机与远端 core+build 相等、配对插件版本为预发布（`release.plugin.version` 含 `-`）、远端 `release.app.sha256` 合法时比较本机已安装 APK SHA-256（Android `MainActivity` 的 `dsh/update.installedApkSha256` 从 `applicationInfo.sourceDir` 流式计算；Dart `NativeUpdate` 暴露，非 Android/失败返回 null 保守 `upToDate`；`AppStore` 支持测试注入 provider 与时钟）。不同 → 同版本 `updateAvailable`（候选带远端 sha，不伪造 manifest 版本/build），相同/读不到/非法/stable → `upToDate`，`remoteOlder` 优先不降级。下载仍按 sha 缓存并校验 size/sha256/签名后拉起系统安装器。**门禁去事务化（#272）**：`appUpdateGate` 只依据固定发布 `currentRelease`、已加载 `plugin.contentSha256` 与 `currentReleaseHealth`（旧宿主无 health 时内容匹配即允许；health 实例身份非空时必须与当前连接实例一致），不再读取 `pluginUpdate`/journal/transaction；门禁与 `installAppUpdate` 共用同一固定发布解析（候选内嵌 release 优先，否则 `currentRelease`）；`installAppUpdate` 在下载前与拉起安装器前 refresh 并重跑门禁，失败/拒绝文案走 `L10n` 中英。移除 `pluginUpdateJournal`/resume：安装未完成/取消不跨重启记录，由下一次自动检查按同一固定候选重新提示（同版本内容更新仍由本机 APK SHA-256 判定）；不新增仅 App 的待安装 journal。自动静默检查接线：启动在 `RootScreen` 等待 `refreshAll()`（bootstrap）成功后、回前台在 `store.resume()` 确认 `connected` 后调用 `AppStore.autoCheckAppUpdate`（未配置/已销毁/检查中/并发/10 秒内去重，失败静默）；其调用 `Updater.autoCheckSilent`，仅 `updateAvailable` 写 `updateCandidate` 驱动首页横幅，已到目标版本时清过期候选，不递归 bootstrap/刷新、不改变手动检查与门禁判定；同版本内容更新仅预发布通道生效，stable 不受影响。**宿主插件自更新已移除（#272）；当前连接插件手机升级恢复（#279）**：本插件 4 条 `/plugin-update*` 兼容路由鉴权后返回 410 `plugin-update-removed`（读 body 前即返回；畸形 body 仍 410；不写锁/调用宿主），`bootstrap`/`diagnostics` 的 `pluginUpdate` 固定为 `{state:"disabled",reason:"plugin-update-removed",canSelfUpdate:false}`，`updateTarget` 恒 `null`，`currentReleaseHealth` 只含 `{runningContentSha256,instanceId,state}`；插件本体更新入口仍是电脑端 DSH「插件」页。自 #279 起，`update:"registry"` 的当前连接插件在清单恢复 `canUpdate:true`，`POST /plugin-inventory/update` 不再对 current 返回 409（与其它 registry 升级共用 profile mutation 锁，settle 后释放）；`install {name}` 的 current 409、`inspect` 对 current `already-installed` 拒绝的 409、`install {spec}` 额外对 `accepted + name === 当前包名` 的 409 保护保留（git/tarball/旧宿主无法解析的残余风险见 docs/09 §2.8），其它插件仍走 DSH 原生插件管理。App 对 current 使用独立等待状态机（`screens/current_plugin_upgrade.dart`，不经过旧 `_runAction`/`_watchOperation`）：强确认「先卸载/断线/每 10 秒检测/重连核对版本」→ 基线 `GET /api/bootstrap`（8s 超时、不吸收 Store）→ 同时发起 POST 与定时器 → 每 10 秒探测（单次 8s、单飞、总上限 5 分钟）；仅运行版本 trim 后精确等于目标算成功；旧实例持续在线或单次探测失败不提前判失败，只有 `instanceId` 变化或运行版本变化且非目标才判版本不符；无 HMR 时仅在旧实例仍在线时 best-effort 查询 POST 返回的 `opId`，`succeeded+restartRequired` 进入 `needsRestart`（不自动重启，可经 `host.restartSupported` 走既有显式确认），继续每 10 秒探测直到成功/版本不符/5 分钟仍保持 `needsRestart`；POST 4xx/5xx 立即失败、网络异常/无 opId 继续等待；401/403 认证失效、host 切换或显式连接切换停止等待（同宿主候选地址轮换继续）；超时或普通停止等待只报未确认（停止不调用宿主 cancel；点击停止先二次确认且默认焦点继续等待；`needsRestart` 时按钮显示「稍后」，停止仅停表并保留 needsRestart 与重启入口，不覆盖成取消/失败）；基线探测期间切后台会记录暂停并延迟启动 POST/定时器直到回前台；基线 hostId 非空而探测 hostId 缺失按无结论继续；旧宿主 `pid` 不当作 `instanceId` 重载证据；不新增宿主端点/锁/持久化，App 不持久化 pending，页面销毁/切后台暂停定时器、回前台立即探测并按墙钟结算；后台期间 POST/op 回调不写结果、不结束等待，回前台先处理待定 POST 再探测；等待中禁用 current 检查/升级/启停/卸载与 AppBar 扫描/刷新/下拉刷新；成功/失败/需重启/超时后刷新清单与 Store 并作废 current 扫描缓存（结果卡可见时刷新失败在卡内提示、不叠加列表通用错误条）。对齐提示与门禁失败文案统一指向电脑端 DSH 插件页 `dsh-mobile-remote`（含模型提供商/消息索引/图片安全校验等旧「升级电脑端」提示）；旧宿主 `canUpdate:false` 或无 current 探针时保持兼容只读提示。`updateDir`/`updateProfileDir`/`pluginUpdateStateFile` 只读旧锁核对保留。
- 通知：App 内通知中心实时角标（SSE 推送）；后台系统级提醒依赖 Phase 2 推送桥（App 不保活长连接）
- 用量与额度：设置页进入时调用 `/m/api/account-usage`；服务端并发查询 DeepSeek、dsh-codex-connect Codex 账户（当前活动账户有额度，其余账号仅列出占位；宿主级代理配置错误保持来源级失败）、OpenCode Go（对齐 dsh-opencode-go 0.7.3 账号契约：多账号按设置顺序只读查看全部账号；停用账号 `disabled:true/available:false/active:false` 不查询、不占凭据与预算，全停用仍返回来源且无 active/顶层配额、不计 failedCount；活动账号镜像 previewRefOf（命中非首项/未命中回退首账号/命中停用回退首个启用/全停用无 active），不合成 legacy 账号；读取 profile 插件条目 id `opencode-go` 设置行，缺失时兼容回退 `llm-opencode-go`；账号显示名内完整邮箱脱敏后返回；单账号 15s、并发 ≤4、整体预算 60s，到预算按账号级 timeout 收口），并只返回本轮成功来源（账号级失败保留来源、不计来源级失败）。额度查询为只读投影，凭据停留在电脑端；App 端仅运行期缓存/复用初始快照与页面内账号查看选择（不持久化、不切换宿主活动账号），`accountUsage` 客户端默认超时 90s（大于服务端预算），配额窗口不聚合。服务端缓存按本地账号选择 SHA-256 指纹失效（#113）：每次请求读取 Codex/OpenCode 本地账号摘要（不含 OAuth/密钥原文），选择变化清快照、强刷防连点与在途查询，旧代在途不回填，Codex 读取异常/非数组返回 null、OpenCode 设置不可读进入错误态摘要，均使旧快照失效（fail-closed）。

## 15. 会话文件浏览·关联检出（GitLab #233）

**问题**：会话文件浏览此前只以「会话 cwd」为浏览根；同一仓库的其它工作树（常位于仓库外，如 `dsh-mobile-remote-worktrees/*`）无法只读浏览。需求要求在不改变会话 cwd/Git 导航/写操作的前提下，提供**文件浏览根切换**：会话目录 + 主检出 + 全部已登记链接工作树。完整 API 契约见 `docs/03-api.md` §6.33。

**服务端分层**
- `lib/session/session-file-roots.js`（新增 helper，纯 Node + `node:child_process`/`node:fs`）：
  - 根发现：以 canonical 会话 cwd 运行受控 Git（固定参数、`shell:false`、清理覆盖环境、禁 pager/可选锁/fsmonitor、不绕过 safe.directory；单条 2s/1MiB、总预算 6s、并发 ≤4、可取消；同会话同轮在途发现合并，不缓存已完成结果）；严格解析 `worktree list --porcelain -z`；逐候选做真实目录/可读可遍历/重查 `show-toplevel`/common-dir/`.git` 回指校验；产出 `cwd` 根 + 主根 + 链接根（含 detached/locked，跳过 prunable/缺失/不可读）。根 id = base64url(SHA256(规范元组))，不含分支/序号，是选择器不是授权令牌。
  - 根内安全浏览：`validateBrowseRelativePath`（单次解码后拒残余编码、绝对/盘符/反斜杠/冒号/空段/`.`/`..`/`.git` 别名）；`openBoundDirectory` / `listBrowseDirectory` / `openBrowseFile` / `readOpenedFileBytes`（逐段 lstat + `O_NOFOLLOW|O_DIRECTORY` 打开子目录，核对 fstat 身份与 `/proc/self/fd/N` 实际路径；目录列举经已验证目录 fd 枚举、子项 nofollow、回包前复验身份/路径；文件读取绑定同一打开 fd 流式输出；图片从同一 fd 有界读取）。
  - 平台门控：仅 Linux + procfs + `O_NOFOLLOW`/`O_DIRECTORY` 宣告 `files.checkoutRoots=1` 并开放端点；其它平台 fail-closed（`503 file-roots-unavailable`）。#278 C 的 Windows/macOS 原生句柄只作用于 legacy `/workspace-image`，不改本节 `/session-image`/checkout roots 的 Linux-only 门禁。
- `lib/index.js` 接入：
  - `FILES_CAPABILITIES` 经 `filesCapabilityObject` 附带 `checkoutRoots: 1`（bootstrap 与 SSE hello 共用）。
  - `resolveSessionFileContext` 复用既有会话解析（live/dormant/corrupt/read-failed/workspace-not-found）并 canonicalize cwd；`resolveBrowseRoot` 每次读取重解会话与根成员资格（`cwd` 只重验 cwd；其它根只核验「目标 + 当前」）。
  - 四个只读端点：`GET /file-roots`、`GET /session-directories`、`GET/HEAD /session-files`（复用 `serveFileBytes` 的 Range/If-Range/ETag/206/416/HEAD/下载头语义）、`GET/HEAD /session-image`（复用 `/workspace-image` 的类型/尺寸/像素/大小/ETag 语义，不接受 consentId）。
  - 旧 `/directories`（含 POST）、`/files`、`/workspace-image`（含 consent）不扩权：带 `rootId` 明拒；新契约绝不回落旧端点/无绝对路径兜底。

**App 分层**
- `api.dart`：解析 `files.checkoutRoots === 1`；新增 `fileRoots`/`sessionDirectories`/`sessionImage`；`downloadFilePrefix/ToFile` 新增 `rootId`（与绝对路径兼容参数互斥），带 `rootId` 时只构造 `/api/session-files` 请求。
- `session_file_roots.dart`：`FileRoot` 严格解析、同名同分支/游离顺序号、`SessionFilePickTarget`（cwd→绝对路径交宿主归一化；main/linked→检出相对路径）、`BrowseTarget`（legacy 绝对 / root 坐标）。
- `session_files_controller.dart`：双读链；新读链把「会话 cwd 展示/旧 cwd 断点恢复」与「`{rootId, relativePath}` 根坐标」分离；状态机覆盖默认当前根、切换回顶层、刷新保持 token/相对目录、预览刷新绑定原根、迟到响应忽略（请求代号 + session/root/path 比对 + 能力位重置）、非 cwd 根失效回退 cwd 顶层并提示一次（清预览/目录，不重放原文件）、网络/5xx 保留选择可重试；`dispose` 清空内存状态，不写 store/偏好/会话 cwd。
- `screens/session_files_screen.dart`：多根时显示全宽切换字段 + 内联面板（限高约屏高 50% 内部滚动），单根/旧宿主保持 `sf-root` 现有根栏；字段/列表/面包屑只使用 DTO 展示名与分支/游离态，不显示绝对路径；只读提示、回退错误条（`重试` 重拉根列表并重载会话目录）；系统返回先收面板；320px/1.5×/2.0×/深色/英文无溢出，大字号徽标换行；选择模式返回统一映射后的检出相对路径（cwd 根保留绝对路径转换），无法映射禁确认并提示。
- 下载：`ResumableDownloads` v2 记录以 `{hostId,sessionId,rootId,relativePath}` 派生存储键并写入元数据；`SessionFileDownloadController` 新增 `startRoot`，暂停/重试/Range/If-Range 冻结同一坐标元组，切根不重定向在途任务；不同根同路径断点完全隔离、ETag 不跨根复用（If-Range 不匹配回 200 重置）；旧 v1 无根断点仅在旧 cwd 包含规则下以 `legacyResumePath` 升级恢复且请求仍走 `/api/session-files`，不推断为外部根。
- 图片预览：`SessionImagePreviewScreen` 在根坐标下走 `sessionImage`，缓存键加入 rootId；读取遇 `file-root-unavailable` 通知父页回退会话目录顶层并提示。

**兼容/降级与边界**
- 旧 App（无能力位）→ 继续旧协议；新 App 连旧宿主 → 不发新端点、保持旧单根行为；新 App 在新宿主 → 只用 `/api/session-*`，`rootId=cwd` 也走新端点（旧路由带 rootId 被拒）。
- 不依赖 workspaceRegistry 登记关联检出（允许仓库外链接工作树，但根必须来自会话 cwd 同仓库的 Git 元数据并经校验）；不把本次隔离宣称为整个宿主沙箱（旧目录选择器仍允许主机绝对路径，属既有契约，不在 #233 改动）。
- 信任边界：只信任宿主维护的 Git 管理数据；不声称抗拥有宿主任意写权限者。根 id 不是秘密/令牌；权限由每次读取的会话重解析 + 成员资格重验 + 根内路径守卫共同约束。
- 与 #235（用量/停用账号）完全独立：不触碰 `lib/account/account-usage.js`、`screens/usage_screen.dart`、`models.dart` 等。
