# 05 测试用例设计文档 — dsh-mobile-remote

> 版本：v3.1.5（功能用例见 F-24~F-35；v3.1.1 用例见 F-23） · 配套：03-api.md、04-security.md
> 环境：Windows + DSH Desktop（desktop profile，内核 0.1.1-rc.2；web profile 亦适用） + Android（DSH Remote App）
> 前置：插件已安装并启用（LAN 桥监听 0.0.0.0:3080）；访问口令为安装时生成的随机串（下文 `<TOKEN>`）。
## 1. 测试范围与环境
- 功能：认证、发消息、事件回流、历史、会话、通知、新建会话、目录、默认配置、二维码。
- Git 移动端：仅有设计草案，当前版本未实现 `/m/api/git/*`；不要将 `docs/design/mobile-git.md` 中的目标验证视为已执行用例。
- 安全：口令校验、Host 校验、loopback 限制。
- 兼容：Android 深色/浅色主题。
- 自动化：`tools/live/e2e-check.mjs`（Node ≥ 20，`DSH_MOBILE_TOKEN` 环境变量）覆盖核心 API 链路。

## 2. 功能测试用例

### F-01 认证：未携带凭证访问 API

| 项目 | 内容 |
|---|---|
| 步骤 | 不带凭证请求 `GET /m/api/bootstrap` |
| 预期 | 401 `{"error":"auth-required"}` |

### F-02 认证：错误口令
| 项目 | 内容 |
|---|---|
| 步骤 | 携带错误 token 请求 `GET /m/api/bootstrap` |
| 预期 | 401 `{"error":"auth-required"}` |

### F-03 认证：正确口令
| 项目 | 内容 |
|---|---|
| 步骤 | 携带正确 token（`X-Mobile-Token` 头）请求 `GET /m/api/bootstrap` |
| 预期 | 200 `{"ok":true}` |

### F-04 bootstrap 状态
| 项目 | 内容 |
|---|---|
| 步骤 | 带 token 请求 `/m/api/bootstrap` |
| 预期 | 200；`auth.enabled=true`；`server.urls` 含局域网 IPv4 与 127.0.0.1；`agents` 含运行中会话；`sessions` 非空 |

### F-05 发消息（端到端，自动化覆盖）

| 项目 | 内容 |
|---|---|
| 步骤 | 连 SSE（带 token）→ `POST /m/api/send {sessionId, text}` |
| 预期 | send 200 `{ok, agentId, messageId}`；SSE 收到 `session/event` 帧（user/message → assistant/message） |
| 实测 | ✅ 端到端通过（App 发送 → 会话收到 → 回复回流） |

### F-06 发消息：空文本
| 项目 | 内容 |
|---|---|
| 步骤 | `POST /m/api/send {text:""}` |
| 预期 | 400 `{"error":"empty-text"}` |

### F-07 发消息：无运行中 agent

| 项目 | 内容 |
|---|---|
| 前置 | 电脑端无任何会话 |
| 步骤 | `POST /m/api/send`（不带 sessionId） |
| 预期 | 503 `{"error":"no-live-agent"}` |

### F-08 历史加载

| 项目 | 内容 |
|---|---|
| 步骤 | `GET /m/api/history?sessionId=<id>&after=0&limit=200` |
| 预期 | 200；事件按 seq 升序，摘要格式与 SSE 一致 |

### F-09 新建会话

| 项目 | 内容 |
|---|---|
| 步骤 | `POST /m/api/sessions {preset, cwd}` |
| 预期 | 200 `{sessionId}`；PC 端会话列表出现；cwd 在工作区子目录时自动归属该工作区 |

### F-10 通知与已读
| 项目 | 内容 |
|---|---|
| 步骤 | 任务完成 → `GET /m/api/notifications` → `POST /m/api/notifications/read` |
| 预期 | 通知出现且同会话同类型聚合为一条；标记已读后 unread 归零 |

### F-11 默认配置修改

| 项目 | 内容 |
|---|---|
| 步骤 | `POST /m/api/defaults {agentPreset:"code"}` |
| 预期 | 200；`GET /m/api/catalog` 的 defaults.agentPreset 变更为 code |

### F-12 二维码端点
| 项目 | 内容 |
|---|---|
| 步骤 | `GET /m/qr.png?text=<url>` |
| 预期 | 返回 `image/png` |

### F-13 桌面二维码数据（qr-config）
| 项目 | 内容 |
|---|---|
| 步骤 | loopback 请求 `GET /m/api/qr-config` |
| 预期 | 200 `{urls, token, path}`；非 loopback → 403 |

### F-14 目录浏览

| 项目 | 内容 |
|---|---|
| 步骤 | `GET /m/api/directories?path=` → 盘符；`path=F:\` → 子目录；`POST /m/api/directories {path,name}` |
| 预期 | 盘符/子目录列表正确；新建文件夹成功 |

### F-15 问询弹窗（端到端，v2.3）

| 项目 | 内容 |
|---|---|
| 前置 | 桌面端已重启（加载弹窗桥）；App 诊断 `respondBridge`/`frameBridge` ✅；PC 与手机同时打开同一会话 |
| 步骤 | 发指令触发 `ask_user_question`（带选项）→ 观察两端弹窗 → 手机选选项提交 |
| 预期 | ① 两端同时弹卡片；② 提交后 agent 收到答案（PC 端可见答案生效）、两端卡片同步消失 |
| 变体 A | 手机输入自定义答案提交（单选语义：选项与自定义二选一） |
| 变体 B | 手机点 ✕ → 卡片即时消失，agent 收到取消（`ASK_CANCELLED`） |
| 变体 C | PC 端先答 → 手机卡片同步消失；手机后答提示"可能电脑端已先回答" |
| 变体 D | 断网期间产生问询 → App 重连后补发弹窗（pendingFrames 回放） |

### F-16 权限审批弹窗（端到端，v2.3）

| 项目 | 内容 |
|---|---|
| 前置 | 会话权限预设 Workspace Write、审批策略「询问」 |
| 步骤 | 指令触发工作区外写文件 → 两端弹「权限请求」→ 手机点「允许一次」 |
| 预期 | ① 两端同时弹；② 允许后操作继续（文件写入成功）、卡片消失 |
| 变体 A | 点「拒绝」→ 操作被拒（agent 收到拒绝结果）、卡片消失 |
| 变体 B | 策略「从不询问」→ 不弹窗（内核直接按预设处理），无报错 |

### F-17 通知删除

| 项目 | 内容 |
|---|---|
| 步骤 | 通知页长按单删 / 垃圾桶批量多选 / 清空全部；随后让 agent 再完成一轮任务 |
| 预期 | ① 删除后列表与角标即时刷新（SSE `notifications/changed`）；② 新事件仍正常产生新通知（删除≠静音）；③ PC 端通知中心不受影响 |

### F-18 登录限流（v2.6，端到端）

| 项目 | 内容 |
|---|---|
| 前置 | `authToken` 已启用 |
| 步骤 | 连续错误口令请求 `/m/api/bootstrap`（错误 token） |
| 预期 | 阈值（10 次/60s）内 401；超限后 `429 { "error": "rate-limited" }` + `Retry-After` 头；窗口过后自动恢复；正确口令成功后计数重置 |
| 变体 A | `authToken` 未启用（留空）时无限流，按原语义返回 |
| 说明 | `tools/live/e2e-check.mjs` 末尾已含自动化断言（封锁后本机 IP 60s 内 429，故段位置于脚本最后） |

### F-19 链接 scheme 白名单（v2.6，App 单元测试）

| 项目 | 内容 |
|---|---|
| 步骤 | `flutter test test/md_link_test.dart` |
| 预期 | http/https 放行；`file:`/`intent:`/`tel:`/`javascript:`/`data:` 与解析失败/空串一律返回 null（渲染为纯文本不可点击） |

### F-20 思维链字段（reasoning，v3.1.0 候选，端到端）

| 项目 | 内容 |
|---|---|
| 前置 | 插件与 App 均为 v3.1.0 代码（assistant/message 摘要含 `reasoning`；App 渲染折叠块） |
| 步骤 | 连 SSE → 让 agent 回复一条带思考过程的消息（任何任务即可）→ 观察 assistant/message 摘要与 App 渲染 |
| 预期 | ① 摘要 `reasoning` = 全部 reasoning 类型 content 块文本拼接，≤20000 字符（超长截断并附「已截断」）；② 无 reasoning 块时**不发送**该字段；③ 流式与历史摘要均携带；④ App 在消息上方渲染可折叠「思维链」块（图标+字数+箭头），默认状态跟随设置「思维链默认展开」，单条消息独立切换，手动状态按消息持久化 |
| 变体 A | 思维链 >20000 字符：截断显示，无乱码/异常 |
| 变体 B | 旧版 App（≤v3.0.0）接收带 reasoning 摘要：忽略字段，按无折叠块的历史样式显示 |
| 实测 | ✅ 端到端通过（真机：折叠块渲染/切换/持久化；logcat 无异常） |

### F-21 会话标题字段（title，v3.1.0 候选，端到端）

| 项目 | 内容 |
|---|---|
| 步骤 | 带 token 请求 `/m/api/bootstrap` → 检查 agents/sessions 条目；App 回桌面点桌面宠物看「运行中的会话」面板 |
| 预期 | ① agents/sessions 条目含 `title`（`sessionTitleOf ?? shortSessionId` 兜底）；② 桌面宠物面板显示会话标题（超宽省略号截断），而非 session id 短码；③ 旧版插件（无 title）时 App 回退显示 id 短码 |
| 实测 | ✅ 端到端通过（真机：面板显示会话标题） |

### F-22 思维链折叠状态持久化（v3.1.0 候选，App 真机）

| 项目 | 内容 |
|---|---|
| 步骤 | 设置「思维链默认展开」任意态 → 手动折叠某条消息的思维链块 → ① 列表滚动离开再滚回 ② 退出会话重新进入 ③ 杀进程重启 |
| 预期 | 手动折叠/展开状态保持（按会话+消息 key 持久化在 `dsh_mr_reasoning_overrides`，每会话软上限 100 条）；未手动切换的消息跟随设置默认值 |
| 实测 | ✅ 真机全部通过（滚动/重进/重启） |

### F-23 WSL/类 Unix 路径选择（v3.1.1，issue #5，单测）

| 项目 | 内容 |
|---|---|
| 前置 | 插件 v3.1.1 + App v3.1.1+，服务端运行在 WSL/Linux |
| 步骤 | App 新建会话 → 工作目录 → 根视图 → 进入 `/home` 逐级进入真实目录 → 「选这里」→ 创建会话 |
| 预期 | ① 根视图（POSIX）显示「根目录」、根项 `/`；进入 `home` 后路径为 `/home`（**回归：旧版拼成 `/\home` 并报「读取失败」**）；② 目录可逐级浏览、可新建文件夹；③ 新建会话 cwd 为所选真实路径；④ 「已注册工作区」显示服务端原始路径（非 `\home\user` 归一形态），点选直接可用 |
| 变体 A | Windows 服务端回归：根视图盘符、`C:\` 逐级浏览、新建文件夹、cwd 与 v3.1.0 行为一致 |
| 变体 B | 旧版 App（≤v3.0.0）+ 新版插件：浏览路径为 `/\home` 形态，服务端归一化后仍可正常进入/选择（`//home` 在 POSIX 与 `/home` 等价） |
| 单测 | `flutter test test/dirpicker_logic_test.dart`（joinDirPath/dirSepOf）；`node tools/gates/wsl-path-check.mjs`（normalizeServerPath，8/8） |

### F-24 用量与额度投影：DeepSeek

| 项目 | 内容 |
|---|---|
| 前置 | 电脑端配置 `DEEPSEEK_API_KEY`，插件已重启 |
| 步骤 | 带 token 请求 `GET /m/api/account-usage`，打开 App 设置 → 账户 → 用量与额度 |
| 预期 | 200；`sources` 含 `deepseek` 的 CNY 金额；App 卡片显示金额；key 不出现在响应、日志或页面 |

### F-25 Codex Connect 当前活动账户

| 项目 | 内容 |
|---|---|
| 前置 | 安装并登录 `dsh-codex-connect`，保存至少一个 Codex 账户 |
| 步骤 | 请求 `/m/api/account-usage`，切换 dsh-codex-connect 活动账户后再次刷新 |
| 预期 | `sources` 含 `codex`；仅显示当前活动账户的 displayName/maskedEmail 与有效主/附加配额窗口、Credits/个人上限（若接口返回）；不返回 OAuth token；活动账户切换后下一次请求（含 60 秒缓存内）立即失效并按新账户重新查询（#113） |

### F-26 OpenCode Go 套餐窗口

| 项目 | 内容 |
|---|---|
| 前置 | DSH 凭据配置 `OPENCODE_GO_API_KEY`，且账号有 OpenCode Go 套餐 |
| 步骤 | 请求 `/m/api/account-usage`，检查 App 详情卡片 |
| 预期 | `sources` 含 `opencode-go`；rolling/weekly/monthly 的原始已用百分比转换为剩余百分比；`rate-limited` 窗口保留为 0% 并标记限流；percent=0 的占位重置时间不显示；其它有效重置时间按手机本地时间显示 |

### F-27 部分来源失败与空状态

| 项目 | 内容 |
|---|---|
| 步骤 | 让一个已配置来源返回 401/网络失败，另一个来源保持可用；再分别测试所有来源均未配置 |
| 预期 | 成功来源仍显示；失败来源从 `sources` 隐藏且 `failedCount` 增加，App 显示汇总提示；全部未配置时 `sources=[]`，App 保留入口并显示电脑端配置引导 |

### F-28 缓存、并发与手动刷新

| 项目 | 内容 |
|---|---|
| 步骤 | 快速连续进入设置和详情页；点击详情页顶部刷新；观察服务端上游请求与 App 显示 |
| 预期 | 普通进入请求复用 60 秒成功快照且并发请求共享一轮上游查询；本地 Codex/OpenCode 账号选择变化、登出或读取失败后下一次请求立即失效并重新查询（不沿用旧快照）；手动刷新请求 `?refresh=1` 并发查询全部来源；不产生本地持久化额度文件，不周期轮询上游 |

### F-29 桌面宠物面板三来源区块（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 前置 | 插件含 `/account-usage`，App 开启桌面宠物，DeepSeek / Codex / OpenCode Go 至少各一个来源可用 |
| 步骤 | 展开桌面宠物面板，等待用量与额度区块渲染 |
| 预期 | 出现「用量与额度」区块（含「详情 ▸」）；每来源一行：DeepSeek 出金额文字（CNY ¥），Codex / OpenCode Go 配额行每个进度条上方居中显示窗口短标签（Codex：5h / 每周；OpenCode Go：5h / 每周 / 每月），条只出细条与颜色、不出百分比数字；主 bucket 窗口按 5h → 周 → 月排列；金额行在低余额时变红；点击区块或「详情 ▸」打开 App 用量页；底部「去充值」保留 |

### F-30 桌面宠物展开时按需获取与节流

| 项目 | 内容 |
|---|---|
| 步骤 | 反复快速展开/收起桌面宠物面板；观察服务端 account-usage 调用次数 |
| 预期 | 每次展开最多触发一次查询；2 分钟节流窗内重复展开复用在途/缓存结果，不反复打上游；首次展开区块先显示「查询中…」再异步就地更新；App 被杀后展开面板仍能拉到数据 |

### F-31 桌面宠物面板降级与陈值（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 前置 | 场景 A：旧插件（无 `/account-usage`，404）；场景 B：全部来源未配置；场景 C：单次拉取失败 |
| 步骤 | 展开面板，分别观察 A / B / C |
| 预期 | A/B/C 下区块整体不出现、不显示任何报错，原有单行余额原位显示且点击仍=去充值（A 不退化现有功能）；C 曾成功过 → 区块保留旧值并以小灰字标注相对时间（超过 10 分钟才标注）；C 从未成功过 → 退回单行余额；不产生本地持久化额度文件 |

### F-32 桌面宠物面板隐私边界（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 步骤 | 展开面板，检查区块、宠物与操作说明弹窗 |
| 预期 | 区块不显示 Codex 账户身份（displayName/maskedEmail）；宠物自身不常驻金额；配额窗口与来源永不相加、不换算；附加 Codex bucket（服务端命名「名称 · 5h」）不出现在面板；设置 → 桌面宠物操作说明的面板内容已包含「用量与额度」|

### F-33 对话时间线能力与历史/实时一致（PR #24 时间线）

| 项目 | 内容 |
|---|---|
| 前置 | 插件返回 `capabilities.eventTimeline`；准备 user、assistant、tool/call、tool/result、unknown Visible event 与长参数/结果 |
| 步骤 | App 连接 SSE → 记录实时事件；断线后请求 `/history`；展开工具详情并检查未知事件卡的降级呈现 |
| 预期 | 事件顺序和 durable seq 一致；工具按 callId 合并且显示完整生命周期；allow-list 内的长详情按需加载；未知事件通用卡保留顺序但详情不可用；历史分页 `hasMore` 可补齐所有缺口 |
| 变体 A | 旧插件无 capability / 无详情端点 |
| 预期 | 保留旧摘要与聊天；详情显示“不可用”，不伪造数据 |
| 变体 B | 手机离线后展开详情 |
| 预期 | 已缓存摘要保留；详情显示不可用并可在恢复连接后重试 |
| 单测 | `node tools/gates/timeline-contract-check.mjs`（未知/内部事件过滤、详情 allow-list、`/event-detail` 鉴权与身份校验、bootstrap agentId→sessionId）；`flutter test test/timeline_test.dart`（reducer 合并规则：tool/call 替换 delta 参数、锚点/detail seq 收敛、可见性分类）|

### F-34 普通/调试模式与富内容

| 项目 | 内容 |
|---|---|
| 步骤 | 普通模式查看工具、注入事件、图片/Markdown/附件；切换调试模式逐条展开 |
| 预期 | 普通模式摘要且隐藏选定 runtime 注入与协议元数据（`session/title`、`model/selection`、`feedback/*` 等）；调试模式显示协议元数据、未知事件、原始工具 IO；图片/Markdown 可预览；**工具与 assistant 产出的文件不展示**（issue #1 需求变更，普通与调试模式都不出现；要看原始载荷走「查看原始事件」）；用户自己的附件只显示文件名/类型/大小、**不提供下载**；系统提示词、请求快照与压缩摘要永不显示 |
| 变体 | 并行同名工具、失败工具、已解决的审批、todo/Job 状态、压缩前事件、流式工具参数（delta → tool/call）|
| 预期 | 各自按 callId/事件 seq 保持独立；工具参数以 `tool/call` 的完整实参为准（不得出现 delta 与整串拼接）；审批走 durable `approval/asked`/`approval/decided` 可历史回放，问询只有瞬态帧（重进会话不保证回放）；明确失败卡片普通模式默认收起，调试模式默认展开并自动加载详情；用户手动展开/收起优先于自动规则，覆盖仅在当前会话页面有效 |
| 变体 | 带思维链的 assistant 消息；详情无正文增量 |
| 预期 | 正文提取口径与服务端摘要同源（`blocksToText`）：原始事件/详情正文**不得包含 `reasoning` 块文本**（思维链只在折叠块出现一次，不因加载详情而重复）；普通模式仅当 `detail.textChars` 大于当前可见正文长度（确有增量）时才显示加载入口，相等时不显示；调试模式入口文案为「查看原始事件」（不再叫「加载完整正文」）；单测 `flutter test test/timeline_test.dart` 覆盖 `timelineDetailText`（不从 `content` 拼接 reasoning）与 `timelineHasTextIncrement`；契约 `tools/gates/timeline-contract-check.mjs` 覆盖摘要/详情的正文口径与 `textChars` 一致性 |

> 边界说明：问询（`question/requested`）在核心里只有瞬态远程帧、没有 durable 事件，因此**不保证**历史回放；审批有 durable 事件，重进会话仍可见。

### F-35 断线多页 catch-up 与滚动锚点

| 项目 | 内容 |
|---|---|
| 步骤 | 生成超过 100 条未读 Visible event，断开 SSE，恢复连接并向上翻历史 |
| 预期 | catch-up 持续读取 `hasMore` 直到 durable cursor 收敛；重复帧不重复渲染；加载更早事件不改变当前 viewport 锚点 |


### F-36 会话列表：图标状态动效（待实现）

| 项目 | 内容 |
|---|---|
| 前置 | 至少三个会话：一个正在运行、一个正在等待用户审批或作答、一个空闲 |
| 步骤 | 在会话列表页观察图标；让运行中的会话结束，再让另一个开始运行；触发一个审批请求 |
| 预期 | `running` 会话的图标四周显示方形虚线并循环旋转；等待用户处理的会话显示**静态虚线加警示色**（不旋转）；`idle` 无标记；状态切换后动效随之启停；会话列表页与首页「最近会话」表现一致 |
| 变体 | 会话 `idle` 但有 `running` 后台任务 |
| 预期 | 视为运行中，显示旋转动效 |
| 变体 | 系统开启「减弱动态效果」 |
| 预期 | 旋转降级为静态虚线，仍可区分运行中与等待处理（颜色） |
| 单测 | `flutter test`：运行判定（`agentStatus=running` 或有 running 任务）、等待判定（`questionForSession`/`approvalForSession`）、减弱动效分支 |

### F-37 会话列表隐藏子代理会话（待实现）

| 项目 | 内容 |
|---|---|
| 前置 | 插件返回 `origin` 字段；存在一个由父会话派生的子代理会话，以及一个用户主动 fork 的会话 |
| 步骤 | 打开会话列表确认子代理会话不可见；进入父会话 →「会话工具」→「子代理」，点击该子代理会话并返回 |
| 预期 | 子代理会话不出现在活跃与已归档列表，但能从父会话的「会话工具」进入；fork 出的会话**正常显示**；「活跃 N / 已归档 N」计数与可见条数一致；首页「最近会话」同样隐藏 |
| 变体 A | 旧插件不返回 `origin` 字段 |
| 预期 | 不过滤（宁可多显示不可错误隐藏），不弹错误、不阻塞列表 |
| 变体 B | 父会话已归档或休眠，或子代理会话又派生出子代理会话 |
| 预期 | 从相应父会话的「会话工具」仍可列出并进入其子代理会话；不能仅因父 agent 不活跃而报不存在 |

### F-38 会话列表按最新消息时间排序（待实现）

| 项目 | 内容 |
|---|---|
| 前置 | 插件返回 `lastMessageAt`；准备 A、B 两个都有消息时间的会话 |
| 步骤 | 在 A 中发消息 → 返回列表观察顺序；再打开 B（不发消息）→ 返回列表观察顺序；最后收到 B 的新回复 |
| 预期 | A 因新消息排到最前；**新版 App 只打开 B 不改变顺序**；B 的新回复晚于 A 的消息时 B 才排到最前；列表显示的时间与排序一致 |
| 变体 A | 旧插件不返回 `lastMessageAt`，或新版插件对无消息会话返回 `null` |
| 预期 | 回退 `lastActivity`、再回退 `createdAt` 排序，不显示降级提示；兼容旧 App 的 `touch` 与内部事件仍可能令回退排序中的会话上浮，属于已接受的例外 |
| 变体 B | 两个会话 `lastMessageAt` 相同 |
| 预期 | 顺序稳定不抖动（以 `id` 为次级键） |
| 单测 | `flutter test`：排序键回退链、双方有消息时间时打开不改序、旧 App 更新缺失消息时间会话活跃时间的兼容例外、等值稳定性 |

### F-39 桌面宠物：动作 / 互动 / 贴边

| 项目 | 内容 |
|---|---|
| 前置 | App 已授权悬浮窗，设置开启桌面宠物；准备一条可触发完成/失败/审批的任务 |
| 步骤 | 观察空闲；发消息看思考/处理；触发审批看等待；完成/失败看 pulse；点头部/身体/尾巴、双击、拖拽、长按；静置 5 秒；改大小/减少动效/贴边开关 |
| 预期 | 动作随状态切换（思考/搜索/命令/等待/完成/出错）；完成/失败 pulse 后回到最新状态；互动有台词与 1.2 秒冷却；拖拽播放悬空、松手落地并吸附最近边缘；长按打开旧面板；贴边 5 秒后只露 45% 并降低透明度/模糊，点露出部分滑出；完成/等待/出错自动探头；旧面板保留运行中会话/通知/用量/余额/打开 App/去充值；减少动效固定姿势；三档大小即时生效；App 被杀后宠物仍工作 |
| 变体 | Android 8 以下无 animated WebP 解码 → 静态首帧，互动与状态文字仍工作 |
| 单测 | `./gradlew :app:testDebugUnitTest --tests "com.dsh.remote.PetAnimationModelTest" --tests "com.dsh.remote.PetStateReducerTest"`（状态机、pulse、互动冷却、拖拽保护、空闲微动作、SSE 状态收敛） |

### F-37 外观：四套皮肤 × 明暗（v3.2.2 build 27）

| 项目 | 内容 |
|---|---|
| 前置 | 已连接；进入 `设置 → 外观` |
| 步骤 | 依次切「默认 / 深潜夜航 / 海盐汽水 / 鲸落星海」，每次回首页看主视觉；再在 `设置 → 显示 → 深色模式`（跟随系统 / 深色 / 浅色）各看一遍 |
| 预期 | ① 默认皮肤：首页仍是原 DSH logo + 「今天打算设计什么？」欢迎语，与原版逐项一致；② 深潜夜航：墨绿黑底、右上声呐环、冷光气泡、底部潮汐波、角色在右侧、主按钮薄荷绿 + 深色字；③ 海盐汽水：奶油底、可乐蓝主按钮、淡气泡与光束；④ 鲸落星海：靛蓝底、右上月亮 + 星尘星座、金色主按钮（字为深色）；⑤ 每套 × 明暗共 8 组合下文字/卡片/按钮都可读（无白底白字、无黑底黑字）；⑥ 发送按钮在薄荷/金色底上为深色图标 |
| 变体 | 系统「移除动画」开启 → 首页背景与角色静止，皮肤配色仍生效 |
| 单测 | `test/skin_home_test.dart`（三套皮肤首页渲染且不溢出 + 默认皮肤保持旧首页）、`test/skin_settings_test.dart`（外观卡在手机宽度不溢出、浅色模式下可切换皮肤） |

### F-38 外观：8 款 App 图标（v3.2.2 build 27）

| 项目 | 内容 |
|---|---|
| 前置 | Android 真机，已安装 build 27；进入 `设置 → 外观 → App 图标` |
| 步骤 | 依次点选 深海头像 → 贝壳徽章 → 月夜潮线 → 奶油贴纸 → 鲸邮票 → 霓虹灯牌 → 鲸尾剪影 → DSH 原图标；每次回桌面看图标；最后杀进程重启 App |
| 预期 | ① 每次切换后桌面图标随之变化（个别启动器需回桌面刷新一次，设置页已有小字提示）；② 桌面上**始终只有一个** DSH Remote 图标（`activity-alias` 同一时刻只启用一个）；③ 重启后保持上次选择；④ 选「DSH 原图标」时与原 `ic_launcher` 外观一致（仅重编码差异）；⑤ 非 Android 平台显示「当前平台不支持切换桌面图标」 |
| 已知限制 | Android 13 主题图标（monochrome 层）与 `roundIcon` 未提供，圆形图标机型会退化为方形 |

### F-39 外观：图标入口迁移提示与宠物前台联动（v3.2.2 build 27）

| 项目 | 内容 |
|---|---|
| 前置 | 从 build 25 或更早版本覆盖安装 build 27；桌面上保留旧快捷方式 |
| 步骤 | ① 首次启动看是否弹「桌面图标入口已更新」；② 点桌面旧快捷方式；③ 从抽屉打开 App，观察桌面宠物；④ 按 Home 回桌面再切回 App；⑤ 在 `设置 → 桌面宠物` 关闭「App 在前台时收起」后重复③④ |
| 预期 | ① 首次启动弹一次说明，点「知道了」后不再出现（`dsh_mr_icon_migration_tip`）；② 旧快捷方式可能提示未安装——符合预期，删掉从抽屉重拖即可；③ `onStart` 后桌面宠物**收起**，状态气泡与迷你面板一并收起，首页 hero 角色单独可见，宠物不再盖住「＋ 新建会话」；④ `onStop` 后宠物恢复，回到贴边完全露出再走 5 秒缩进，纵向位置不被重置；⑤ 关闭该开关后第③步宠物保持显示 |

### F-42 App 内提醒策略（issue #96 第 1 条，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | Android 通知权限已开、渠道未静音；插件 ≥3.4.0 |
| 步骤 | ① 设置 → 通知 → App 内提醒，确认默认是「跟随系统通知」；② 回到会话列表，让另一会话产生一条审批/完成提醒；③ 在系统设置里关掉本 App 的通知权限，再触发一次；④ 把策略改成「总是弹出」，重复②；⑤ 改成「从不」，重复②和③；⑥ 正看着某会话时触发该会话的提醒 |
| 预期 | ① 显示「跟随系统通知」；② 只收到系统通知，**不**再叠 App 内顶部横幅（同一件事不再提醒两遍）；③ 横幅兜底出现（系统通知不可用）；④ 系统通知与横幅**同时**出现（用户显式选择，允许重复）；⑤ 两种情况下都不弹横幅，通知中心仍记录；⑥ 任何策略下都不弹（正在看该会话用页内卡片） |

### F-43 预览页下载与文件信息页（issue #97 Phase 1，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | 手机与插件 ≥3.5.0；准备一个文本文件、一个图片、一个二进制文件（如 `.apk` 或 `.zip`）、一个 GB18030 文本 |
| 步骤 | ① 会话里点轮末文件 → 预览页，看右上角是否有下载按钮；② 点下载，走系统保存，回桌面确认文件能打开；③ 在「会话文件」浏览里点文本文件预览，同样点右上角下载；④ 依次预览图片、二进制、GB18030 文本；⑤ 回聊天页「+」菜单，确认「下载文件」仍在且能断点续传；⑥ 预览一个 8 MiB 以上的大文件；⑦ 在弱网/断网下点预览页下载 |
| 预期 | ① 预览页唯一入口：右上角「下载」（Tooltip），不再需要先去「+」菜单判断；② 保存成功有 toast，Android 10+ 落到系统下载位置，失败明确报错不静默；③ 文件浏览预览页也有同一按钮；④ 图片正常显示；二进制/GB18030 显示**文件信息卡**（类型、大小、修改时间、前 64 字节 hexdump、下载按钮），不再只有一句「无法预览」；⑤「+」菜单下载保留，作为第二条路（大文件断点续传）；⑥ 只取前缀（≤256 KiB）不整块读入内存，信息卡只复制前 64 字节；⑦ 失败给出错误与重试，不假装成功 |
| 回归 | 文本/图片正常预览、`sf-preview` / `sf-preview-back` / `sf-history` / `turn-file-preview` 等既有键与导航语义不变；`flutter test` 全绿 |

### F-44 文件预览 Markdown 本地图片（issue #276 A，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | 手机与插件 ≥3.5.0；准备含相对图片的 `docs/README.md`（如 `![图](img.png)`）与 `docs/img.png`；另准备一个指向 `../outside.png` 的 Markdown 与工作区外图片（legacy，另配同目录第二张图片）；准备一个 #233 关联检出根内的同结构 Markdown 图片与含长文本/底部图片的 Markdown（用于真实滚动重建） |
| 步骤 | ① 会话文件浏览 → 进入 `README.md` 预览（Markdown 模式），观察图片；② 切到「源码」再切回「预览」，确认图片仍可加载；③ 在 `turn_file_preview` 打开轮末 Markdown（展示路径为 `docs/README.md`），重复①；④ 从「工具卡绝对路径」打开 Markdown（`absolutePath` 模式）；⑤ legacy 下预览 `../outside.png` 引用：首次自动弹授权 → 取消 → 点「授权读取」→ 选「仅此次」；配合长 Markdown 把图片滚离视口再滚回，确认不自动重弹；⑥ 选择「本会话允许此目录」后滚到同目录第二张图片；另测已有 consent 失效后滚到同目录图片并手动重新授权；⑦ 在关联检出根内重复①；⑧ 图片请求未返回时退出预览、再点开另一个 Markdown 文件；⑨ 页面打开期间换连接（epoch 递增）后重新打开 Markdown 预览；⑩ 320dp、2.0x、英文、深色下重复①；⑪ 使用 `http(s)` 图片、绝对路径/盘符、NUL/`?`/`#`、根模式下跳出根的 `..` 引用 |
| 预期 | ① 相对图片按文档目录解析并经 `/workspace-image`（legacy）或 `/session-image`（根协议 `rootId`+根内相对路径，仅 session_files 根模式）加载；未知路径/图片不存在/非图/超限显示 alt + 可读原因；② 预览/源码切换后不重复请求同一图片；③ 轮末坐标模式同样加载，但非 cwd 内 basename/`~/…` 展示可能 404 或落到 cwd 同名图片（已记录限制）；④ `absolutePath` 无 session/root 坐标时不发起图片请求，显示「当前页面无法加载本地图片」；⑤ 首次 `consent-required` 自动弹窗；取消后不自动重弹，真实滚动重建（图片 State 重建并重跑加载）仍不重弹；点「授权读取」才重新弹授权，授权后带 `consentId` 重试并显示图片；⑥ `session-directory` 后同目录后续图片复用 consent 不重复弹窗；已有 consent 失效时移除授权、自动路径不弹窗，手动重新授权后成功；⑦ 根模式不携带 `consentId`，`..` 归一化在根内、跳出根被拒绝；⑧ 退出预览/切换文件后旧预览迟到的 `consent-required` 不弹窗、不影响当前预览；⑨ 换 epoch 后新预览正常加载，旧代在途响应不复用不显示；⑩ 无溢出；⑪ 危险引用不发起请求，`http(s)` 不自动加载；8 MiB 上限由宿主与客户端双重校验 |
| 自动化 | `dsh-mobile-app/test/preview_markdown_images_test.dart`（路径解析/拒绝、内部 `%2F/%5C` 一次解码、legacy/根请求、8 MiB、非图/HTTP、在途代次失效与换连接后新请求、dispose）；`issue276_preview_screens_test.dart`（两页 Markdown 图片、根协议、consent-required 取消后真实滚动重建不重弹、consent-invalid 首次与已有 consent 失效、session-directory 同目录复用、absolutePath 不加载、退出/切换迟到响应、换 epoch 新预览、英文/320dp/2.0x/深色）；既有 `md_image_test`、`chat_markdown_image_test`、`issue98_image_consent_ui_test`、`issue157_*`、`turn_file_preview_test`、`git_file_viewer_test` 回归 |
| 未验证/边界 | 真机与真实宿主端到端、真实 LAN/TLS 与本地 0.4.0 宿主验收未在本切片自动化中执行；轮末非 cwd 文件脱敏 `display`（basename/`~/…`）可能解析到 cwd 同名图片或 404，`/turn-file` 无根坐标、本批不扩端点，保持 documented 限制；不含 PDF 预览、上游内联图片文件浏览/`previewMedia`；Windows/macOS 原生句柄（#278 C）见 §6.25，真实 Windows/macOS/koffi 未验证；真实截图/软键盘/TalkBack 未验证 |

### F-45 轮末文件 PDF 页面预览（issue #277 B，Android，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | Android 手机与插件 ≥3.5.0；准备多页 PDF（≤8 MiB）、超过 8 MiB 的 PDF、损坏/加密 PDF、一个绝对路径打开的 PDF 与会话文件浏览中的 PDF |
| 步骤 | ① 会话轮末文件打开多页 PDF，等待首屏；② 点下一页到末页，再点上一页；③ 双指缩放页面；④ 打开 >8 MiB PDF；⑤ 打开损坏/加密 PDF 或断网/通道异常时重复①；⑥ 在 `turn_file_preview` 的「绝对路径」入口打开 PDF；⑦ 在「会话文件」浏览器点 PDF；⑧ 英文/320dp/2.0x/深色下重复①②；⑨ 连续快速翻页或返回上一页后重开 |
| 预期 | ① 显示 `1 / N`，页面按长边 1600 的隔离进程渲染 PNG 展示，下载按钮仍在；② 翻页更新页码与图像，首页「上一页」、末页「下一页」禁用；③ 缩放不改变页数与下载；④ 不调用 PDF 渲染通道，回退文件信息卡并提示超过 8 MiB，可下载；⑤ 失败/超时/通道异常回退文件信息卡（含「PDF preview unavailable」提示）并保留下载；⑥ absolutePath PDF 不调用隔离通道，保持信息卡+下载；⑦ 文件浏览器 PDF 仍为信息卡+下载，不内联渲染；⑧ 页面、页码与下载入口无溢出；⑨ 迟到/旧页响应被丢弃（Dart 请求代次与页面销毁守卫），不覆盖当前页、不抛异常 |
| 自动化 | `dsh-mobile-app/test/issue277_pdf_preview_test.dart`：`PdfPreview` 首屏/翻页/末页/边界按钮、null/异常/缺字段/非法页数/非图/空图/超输出上限、空字节/超 8MiB 源字节、15s 超时、销毁后迟到响应；`turn_file_preview` 轮末坐标 PDF、通道失败 fallback、>8MiB fallback、absolutePath 不加载、英文/320dp/2.0x/深色。既有 `turn_file_preview_test`、`md_image_test`、`issue157_*`、`issue233_*`、`preview_file_download_test` 回归。Android：`./gradlew :app:assembleDebug` 编译通过；合并 Manifest 核对 `PdfPageService` `exported=false`/`isolatedProcess=true`/`process=":pdf"`、无新增权限；日志与合并 Manifest 留证 |
| 未验证/边界（真机/模拟器不可用） | `PdfRenderer` 真实解析/加密/损坏/大页/慢页、隔离服务绑定与进程死亡、12s/15s 超时在真机上的表现、旋转/后台恢复/页面销毁、孤立进程崩溃不拖垮主进程、系统安装/内存/长时间翻页 fd 泄漏均未验证；容器无可用模拟器时未跑 instrumentation。仅验证 Kotlin/Android 编译、合并 Manifest 与 Dart mock channel/Widget 层；不声称真机通过 |

### F-46 DSH 0.4 工作区路径派生与 App 工作区选择（#280，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | DSH 0.4.x 宿主（Workspace 无 `path`，路径由 `environments.mainDirectory(defaultEnvironmentId)` 提供）与配套 App；准备至少 2 个已注册工作区及归属会话（含不同 `sessionIds`）；另备旧 0.3/旧 fixture 宿主或测试替身 |
| 步骤 | ① 0.4 宿主打开 App 抽屉与「会话」筛选条，观察各工作区标题/路径/选中对勾；② 选择第二个工作区，检查会话列表与首页最近会话过滤；③ 打开新建会话，观察默认工作目录并创建；④ 打开新建会话→工作目录选择器的「已注册工作区」分区，分别点击缺/空 path 与有效 path 条目；⑤ 在会话文件浏览上传、Markdown 本地图片（含工作区外 consent）及 Git 只读页验证工作区归属；⑥ 模拟某工作区 `mainDirectory` 失败/缺失后刷新工作区；⑦ 在旧宿主/旧形状上重复①③；⑧ 320dp/2.0x/深色/英文下重复①③④ |
| 预期 | ① 0.4 每个可解析工作区显示派生路径，只有当前选中项（或「全部」）显示对勾，不再全部打勾；② 会话过滤按 `sessionIds` 优先正确，未选中项不误显示；③ 新建会话默认目录跳过缺/空 path 并取首个有效工作区派生路径；④ 工作目录选择器中缺/空 path 条目仅显示标题、点击无反应/不崩溃/不回调空 path，有效 path 才回调并关闭；⑤ 上传/文件 legacy 绝对路径/图片及 consent/Git 授权仍以派生 roots 做 realpath/containment，越界仍 403；⑥ 无法解析 path 的条目仍显示标题但不可选中、无对勾、不崩溃，「全部」可用且其它会话/状态不被清空；⑦ 旧形状 `path` 正常返回并保持旧行为；⑧ 320dp/2.0x/深色/英文下抽屉/筛选条/目录选择器/新建会话面板不溢出 |
| 自动化 | Node `test/workspace-path-040.test.mjs`（helper 旧 path 优先/0.4 派生/异常 fail-closed/roots 去重；`/api/workspaces`、`POST /api/sessions` 默认 cwd 与显式 cwd attach、无 session upload、`/files` legacy roots、`/workspace-image` 与 consent roots 允许/越界 403、Git service/bundled provider roots 授权/失败 403）；Flutter `test/workspace_path_040_test.dart`（store 空 path 不保存/缺 path 按 sessionIds 归属/refresh 回退「全部」；抽屉缺/空 path 不可选中且不误标对勾；会话筛选 chip 不全部高亮/有效 path 正确过滤；目录选择器缺/空 path 不可选且不回调、有效 path 才回调；新建会话默认目录跳过缺/空 path；抽屉/筛选条/目录选择器/新建会话在 320dp/2.0x/深色/英文无溢出）；既有 `workspace-image`、`files-path-safety`、`issue50-cwd-workspace`、`git-read-service`、`git-read-bundled-provider`、`issue163_*`、`issue201_new_session_picker_test`、`session_list_*`、`issue233_session_files_roots_controller_test`、`session_files_controller_test` 回归 |
| 未验证/边界 | 未在真实 DSH 0.4 宿主与真机上做工作区列表/新建会话/上传/图片/Git 端到端；未做真机截图/软键盘/TalkBack；工作区路径缺失/异常仅以 helper/路由/Flutter 测试覆盖（条目标题保留、path 为空、不选中）；授权边界未放宽，真实 0.4 宿主环境异常形态另需实测 |

### F-47 回复 Markdown 空行不产生大段空白（#282，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | 准备含多段/列表/表格/代码块与末尾 `\n\n` 的 Markdown 回复（可由模型输出或测试夹具构造）；另准备代码块内含空行的回复、仅空行的文本、以及连续多个空行的回复 |
| 步骤 | ① 对话页查看以 `\n\n` 结尾的回复正文与下方 token 用量行；② 查看段落间有 1 个及多个连续空行的回复；③ 查看列表前后、表格前后带空行的回复；④ 查看代码块内部含空行的回复；⑤ 查看单换行（段内换行）与行内加粗/代码样式；⑥ 对比末尾无空行与有 `\n`/`\n\n` 的同一回复 |
| 预期 | ① 末尾/中间空行只作为块边界，不显示为字面空行或额外高度；末尾 `\n`/`\n\n` 的渲染高度与无尾部空行一致；② 连续空行折叠，段落仍各自保留统一底部间距（bottom 8）；③ 空行结束列表/表格并保持块间正常间距，不产生空段落；④ 代码块内空行原样保留；⑤ 单换行仍在同段内换行，行内标记正常解析；⑥ 仅空行文本不产生任何块；无崩溃/溢出 |
| 自动化 | `dsh-mobile-app/test/md_blank_lines_test.dart`：末尾 `\n`/`\n\n`/多连续空行与无尾部空行高度一致、仅空行无 blocks、首尾空白折叠、段落间空行拆分与 bottom 8 padding/连续空行折叠、列表与表格前后空行不拆散/不产生空段落、代码块内空行保留且外部空行不增高度、单换行/行内样式与正常段落间距；既有 `md_fence_*`、`md_image_*`、`md_link_*`、`md_table_*`、`chat_markdown_image_test`、`preview_markdown_images_test`、`issue276_preview_screens_test`、`turn_inline_file_link_test`、`chat_screen_test` 回归 |
| 未验证/边界 | 真机截图/视觉像素与实际模型输出端到端未验证（以 Widget 高度/块结构与既有 Markdown 回归自动化覆盖）；不改变服务端 `blocksToText` 原始文本，不影响代码块内空白与行内 Markdown 语义 |

### F-41 任务完成/失败系统通知（issue #96 第 3 条，v3.4）

| 项目 | 内容 |
|---|---|
| 前置 | Android 通知权限已开、渠道未静音；宿主插件 3.4.0 |
| 步骤 | ① 在会话 A 发一条要跑一两分钟的任务，然后退到会话列表（App 前台其它页）；② 等任务真正结束（agent idle，不再有排队动作）；③ 再发一条会失败的任务（如给不存在的路径建目录），重复②；④ 盯着会话 A 的聊天页等同一任务结束；⑤ 连开两轮任务都正常结束；⑥ 从系统通知点进会话 A；⑦ 断网重连（触发 `attention/snapshot`）；⑧ 关闭系统通知权限后重复① |
| 预期 | ① 收到「任务完成」系统通知，正文含插件给的轮次/耗时与会话标题；② **不会**同时弹 App 内横幅（同一条判据只走系统通知）；③ 收到「任务失败」通知，正文含失败原因；④ 正看着该会话 → 不弹系统通知；⑤ 同一会话的第二条结果**原地替换**第一条（通知栏只有一条，不堆叠）；⑥ 通知被撤销，会话未读清零；⑦ 重连不会把已经出现的完成/失败通知误撤销；⑧ 无权限时回退为 App 内横幅（前台其它页），后台则不打扰 |

## 3. 安全测试用例

### S-01 Host 校验

| 项目 | 内容 |
|---|---|
| 步骤 | 请求带 `Host: evil.example.com` 访问 `/m/api/bootstrap`（带有效 token） |
| 预期 | 403 `{"error":"host-not-allowed"}` |

### S-02 qr-config loopback 限制

| 项目 | 内容 |
|---|---|
| 步骤 | 非 loopback 来源请求 `GET /m/api/qr-config` |
| 预期 | 403 `{"error":"loopback-only"}` |

### S-03 口令关闭模式

| 项目 | 内容 |
|---|---|
| 前置 | patch 将 `authToken` 置空并重启 |
| 步骤 | 无凭证访问 `/m/api/bootstrap` |
| 预期 | 200（无认证） |

### S-04 监听范围

| 项目 | 内容 |
|---|---|
| 步骤 | `netstat`/`Get-NetTCPConnection` 查看 3080 监听地址 |
| 预期 | `0.0.0.0:3080`（LAN 桥启用，局域网/虚拟组网可访问）；确认公网端口未开放 |

## 4. 回归执行建议

- 每次修改插件源码后：`cd C:\Users\<用户>\.dsh\profiles\desktop && corepack pnpm install`（同步 file: 副本）→ 重启 DSH Desktop → 跑 `tools/live/e2e-check.mjs` 与 `node tools/gates/account-usage-check.mjs` → 手机 App 冒烟（连接/发消息/通知/新建会话/图片发送/用量与额度）。
- 修改 App 后：`flutter analyze` → `flutter test`（新增 `test/usage_model_test.dart`；另含 `test/api_logic_test.dart`：多地址合并/轮换、回环与链路本地排除，5 用例；`test/md_link_test.dart`：链接 scheme 白名单；外观相关 `test/skin_home_test.dart` / `test/skin_settings_test.dart`）→ `flutter build apk --release` → 覆盖安装。
- 修改原生桌面宠物后：`cd dsh-mobile-app/android && ./gradlew :app:testDebugUnitTest --tests "com.dsh.remote.PetAnimationModelTest" --tests "com.dsh.remote.PetStateReducerTest" --tests "com.dsh.remote.UsagePanelModelTest"`（动画状态机 / SSE 状态收敛 / 面板模型）→ 真机冒烟（F-29~F-32 面板区块；F-36 动作、互动、贴边与大小；F-37~F-39 皮肤、图标与前台联动）。
- 修改原生侧（Kotlin/manifest/资源）后至少跑一次 `./gradlew :app:compileDebugKotlin`，确认 alias/资源引用无编译期断裂（图标与前台联动改动即属此类）。

## 5. 电脑端设置只读发现（GitLab #231 / #245 Slice 1）

| 项目 | 内容 |
|---|---|
| 宿主契约 | `node --test test/host-settings-v2.test.mjs`：capabilities 握手与旧宿主/无 settings 降级（`dynamicRead=false` + 稳定原因）；`namespaces` 动态发现第三方命名空间（含 `autoGenerate:false`）、排序、游标绑定 epoch/篡改拒绝、重复描述符 fail-closed、`overrideCount/deltaCount/fieldCount` 与 describe 同源一致且 `deltaCount` 为来源口径；`describe` 字段类型/约束/enum/嵌套 object/array、来源证据判定（base 路径存在即 inherited、不按值相等猜 default、非法层 hasUserOverride=null）、fieldId 同快照稳定、结构不完整 `complete:false`、根 `meta.hidden` → `hidden-root` 空字段且不用动态标题、union 分支 hidden/secret/credential-ref/策略拒绝降级、object 层形状 shape-mismatch |
| 策略与脱敏负例 | 显式 policyVersion=6 closed-world：ASCII 键归一化后显式敏感 denylist 覆盖旧 DENY_KEY_NAMES 全部 + apikey/accesstoken/refreshtoken/sessiontoken/bearertoken/apitoken/apikeyenv/clientsecret/privatekey/httpheaders/trustedhosts/memberaccountids/autoReviewDisclosureAcknowledged 等单复数、大小写、分隔符与无分隔符小写拼接（矩阵断言 readable:false、无值且 raw 无哨兵）；非 ASCII/全角/组合字符不剥成别名（titleπ/ｔｉｔｌｅ 不匹配 allowlist、不泄漏原名/值/键）；maxTokens 例外仅 number/integer 节点（字符串同名仍 policy-denied）；未列入安全 allowlist 的静态键拒绝（unclassifiedKey）；自由 dict 默认拒绝不暴露 PRIVATE_VAR/普通账号名 alice/值/键；role=secret+hidden 先走 hidden 占位（无状态/原始描述/引用名）；父对象不下发原值防旁路；secret/credential-ref 只给 configured（值/默认/继承/来源/schema 默认旁路全不出现）；默认值清洗失败与**继承值清洗失败独立测试**、缺失/非法层同步标 incomplete；绝对/相对路径、URL、连接串、凭据/引用名值逐字段擦除；标题/描述/枚举标签/根标题统一清洗并拒绝引用名/URL/路径 |
| 传输与兼容 | 只 GET/HEAD，显式 `x-mobile-token`（Cookie-only 401）、POST 等 405、HEAD 无 body、`cache-control: no-store`；旧 `/m/api/host-settings` 白名单只读响应与 405 保持不变；旧宿主 v2 capabilities 200 `dynamicRead=false`、v2 列表 503 |
| App 模型/Widget | `flutter test --no-pub test/issue245_host_settings_v2_test.dart`：模型先判 hidden/业务对象/不可读再进 secret 分支（清 description/configured、保留标志、readable:false）、丢弃 secret/hidden 值、搜索不搜值；列表展示非白名单第三方命名空间与 `autoGenerate:false`、只读徽标、目标电脑、已知自定义页「电脑端操作」与通用提示、搜索/筛选（含「有覆盖/继承」来源口径标签）/空态/加载/错误重试/离线过期横幅；入口/旧宿主只承诺仅查看与后续版本、不承诺可修改；详情字段/来源/默认/secret 状态/复杂递归、策略拒绝占位、结构不完整局部字段提示、无写控件；详情 404 `namespace-gone` 显示设置已不可用/返回列表（不误报升级）；宿主 `anyWrite=true` 时本切片仍只读；旧宿主 `dynamicRead=false` 或 404 回退旧只读页（含仅失败命名空间时错误卡不被隐藏）；401/500/网络不伪装旧宿主；320dp + 2.0x + 深色无溢出。旧查看器回归：`issue106_host_settings_view_test.dart` / `issue106_host_settings_model_test.dart` |
| 未验证 | 真机/真实运行中 DSH 宿主下的第三方插件命名空间实测与截图、TalkBack/键盘/真机网络中断；需真机授权后补验（本切片测试以真实 schema 形状夹具与本地模拟路由覆盖） |


## 6. 电脑端设置标量写入（GitLab #246 / #231 Slice 2）

| 项目 | 内容 |
|---|---|
| 宿主写入 | `node --test test/host-settings-write.test.mjs`：CAS+writable+审计齐备才开 `scalarWrite`（缺任一 fail-closed、无 expectedRevision 的 mutate 不认可、同名无 CAS 实现不认可）；`prepare` 不含值/不写配置/不写审计、票据绑定上下文/revision/有序字段动作；`mutate` 单次调用 `settings.mutate(ns,ops,expectedRevision)`、写前 pending 审计、成功回读脱敏 view、unset 回落继承、静态 object 下嵌套标量叶、错误整批零写、宿主 CAS/预检冲突返回最新 revision+脱敏 view、票据消费/篡改/错确认/去重重放/request-reused/in-progress、epoch/schema/unknown-field/策略拒绝/专用页/桌面页/目标或子树含密钥/隐藏/业务对象/未知形状拒绝（T9 起无关 sibling 不完整不连坐；数组内成员不可独立写）、宿主异常 outcome-unknown 不自动重试、回读失败 applied+refreshRequired |
| 策略与信任 | 已知内置命名空间未证明包归属（configEditor 无 `@deepseek-ai/dsh-*`）→ `packageUnverified`/sensitive/strong；可信包正常字段 review；未知第三方默认 sensitive/strong；敏感类别（search→networkProxy 等）强化确认；专用页/桌面页/模型页从通用写排除 |
| 审计 | `<profileDir>/mobile-remote/settings-audit/v1.json` 目录 0700/文件 0600；保留 500 条/90 天、启动遗留 pending→unknown(process-restart)、损坏文件关闭写、锁/原子替换、额外 value/draft 不落盘；写前 pending 已持久化、终态失败保留 pending 且响应 `result:"applied"`/关闭后续写、审计不可用时 `scalarWrite:false` 且 mutate 不调用宿主；全部成功/冲突/校验/未知路径审计不含值/密钥/草稿 |
| 传输与鉴权 | POST only（GET 405）、显式 x-mobile-token（Cookie-only 401）、非 JSON 415、>65536B/超 ops 413、20 次/分钟 per 来源 429+Retry-After、跨站与既有 Host/Origin/口令桶复用 |
| App Widget/模型 | `flutter test --no-pub test/issue246_host_settings_write_test.dart`：T8 阶段只 writable 标量叶显示控件（只读/密钥/非标量/专用页无控件；T9 结构化容器按 structuredWrite+字段 writable 递归编辑见下方 T9 行）；冷启动 scalarWrite/structuredWrite=false 无保存栏；草稿→prepare 不含值→diff 确认→强确认勾选→mutate 带值与票据→清草稿刷新；review 确认/取消保留草稿；恢复继承 unset；本地校验拦截不发 prepare；422 fieldErrors 显示并保留草稿不自动重试；409 弹层保留草稿/重新加载（按路径映射新 fieldId/revision）/显式覆盖（重新 prepare+确认）；离线禁写；mutate 网络异常结果未知不自动重试、禁重复提交、刷新恢复；审计异常已生效清草稿/提示/关闭后续写；T7 只读与旧查看器回归（`issue245_host_settings_v2_test.dart`、`issue106_*`） |
| 未验证 | 真机/真实 DSH 宿主（含真实第三方插件 settings namespace）端到端写入与审计文件实际落盘、TalkBack/软键盘/真机断网切换、并发跨进程审计锁压测；需真机/宿主授权后补验 |


### 6.1 审查修复回归（#246 复审）

| 项目 | 内容 |
|---|---|
| P0 Cordis 代理 | `test/host-settings-write.test.mjs`：真实 `@deepseek-ai/cordis` `Context`+`Service` 的 `ctx.get("settings")` 代理（方法 `toString()` 为 `[native code]`）解包后严格 CAS 验证通过，capabilities `scalarWrite=true`，prepare→mutate→回读成功；真实已安装 DSH `SettingsForms` 原型离线核验通过 |
| B1 CAS 证明 | 仅同名/参数个数/关键字/注释/伪造写方法（实际不比较 revision）的 fake 一律 `mutate-cas-unverified` 只读；无宽松正则放行 |
| P1 写读同源 | `checkScalarContent` 共享：`sk-…`/40+ 令牌/`Server=db;Password=…`/URL/路径/环境变量引用/控制符 → 422 `invalid-value` 整批零写且审计 `validation-failed`；合法 `  hello world  ` trim 后成功、`complete:true`、可继续第二次写入 |
| B2 身份/动作 | 仅显式 source+package+entry+path+action 且来源在 startedBundles 才 normal；同名前缀/错误包/错误路径/unset 不走可信映射；包/entry 身份变化旧票据 403 需重新 prepare；unset 强制 strong + `unsetOverride`；动态专用页集合锁内复核 403 |
| 票据/协议 | 锁内排队超 60s 的票据在消费时过期被拒（不调用宿主写）；requestId 非 UUID 400；Content-Type 缺失/非规范 `application/json`→415（prepare 不写审计，mutate 写 rejected 占位 ns=unknown）；prepare malformed/415/413/409 全路径零审计；冲突 latestRevision 与最新 view.revision 同源 |
| B3 审计 | 另一活跃实例 pending 不被新实例改 unknown；pending 不受 500/90 天留存淘汰；文件被删除/身份变化 fail-closed 不重建；目录 fsync 失败关闭写；死 pid 残留锁原子核验清理；每日/手动 cleanup 清理 90 天；锁释放校验 token/dev/ino |
| App | `test/issue246_host_settings_write_test.dart`：409 epoch-changed / schema-changed 重新拉 capabilities 更新 epoch/policyVersion 后重基草稿、重新 prepare/确认成功；audit/capability blocked 普通 describe 刷新不清除，刷新重新握手仍 blocked 保持、握手 scalarWrite=true 才解除并恢复控件 |


### 6.2 第二轮审查回归（#246 reviewer-7 / backend-architect-6）

| 项目 | 内容 |
|---|---|
| P2-1 专用页 fail-closed | llm 缺失/抛错/非数组 → prepare 503 且零审计、mutate 503 rejected 占位；prepare 后锁内目录解析抛错 → 503 不写；锁内新增专用 ns → 403 policy-denied；目录不可用不再回落空数组 |
| P2-2 审计 inode | 移除跨实例 inode 缓存不变量；A/B 同 profile 交替 record/begin/finish 经原子替换全部成功；目录 dev/ino 变化/文件权限变化/文件消失仍 fail-closed |
| P2-3 实例生命周期 | 审计 `close()` 从 ACTIVE_AUDIT_INSTANCES 移除并接入 `lib/index.js` dispose；同 pid 旧 store close 后新 store init 将旧 pending 标 unknown(process-restart)（测试）；活跃实例 pending 仍不被误改 |
| B2 entry 来源 | 仅 `startedBundles` 含来源不足；必须 `configEditor.load()` 证明该 bundle 层 patch insert 提供同 id+包 entry；`@deepseek-ai/dsh-web-app → action-cards/enabled` 显式映射 normal/review set 成功集成测试；无 insert 证明/仅前缀/缺来源默认 strong |
| B3 锁与目录 | 锁释放校验 token/dev/ino；死 pid 锁原子恢复；rename 竞态发现移走新锁时恢复且不删除他人锁；目录身份固定 dev/ino；目录 fsync 失败关闭写；外来活锁超时不删除；均含测试 |
| B1/P3-2 指纹/attestation | 删除源码正则授权；`verifySettingsCasMethodShape` 仅接受已知 DSH SettingsForms 运行时完整源码指纹（真实安装包夹具 `test/fixtures/dsh-settings-forms-runtime.json`）；真实 Cordis Service/ctx.get 代理解包握手 scalarWrite=true；打包空白变化/关键字伪造 fail-closed 只读；runtime attestation `dsh-settings-cas-v1` 正向 prepare→mutate→审计 applied 集成测试 |
| P2-4 补齐断言 | 控制符 `\u0000`/换行拒绝、trim 后 512 合法与 513 too-long 边界；文件/dir 身份、目录 fsync、锁所有权/竞态测试与文档对齐 |


### 6.3 第三轮审查回归（#246 reviewer-8 / backend-architect-7）

| 项目 | 内容 |
|---|---|
| P1 性能快照 | 10 字段 `describe`（慢 load 150ms 模拟真实 profile 规模）每请求 `editor.load()`/`editor.entries()` 各仅 1 次且耗时 <1s（断言 1 次加载）；prepare/mutate 锁内与回读共用 1 次快照；第二次请求重新采样（无跨请求缓存）；blocked/明显不可写字段跳过身份解析 |
| P2 锁恢复 TOCTOU | stale 恢复用 `linkSync(stale, lock)` 不覆盖；竞态测试在恢复窗口内以新 inode 创建新锁 B2 → EEXIST，保留隔离文件 B1，B2 内容与 dev/ino 不变；锁创建写入/fsync 失败清理自己刚建的锁；释放校验所有权测试（期间替换锁为新 inode/token 不删除）；目录 dev/ino 固定 |
| B2 来源证明 | `PatchIndex` 缺失/`index.entry` 为空或非 embedded insert 均 false 不回退扫描；`metadata.insert`、非语义 insert、同名覆盖/归属层不符负例均默认 strong；bundle insert 正向 action-cards normal/review 测试保持 |
| B3 生命周期 | `slice(-0)` 修复：500 pending 满时再加终态记录总数仍 500 全为 pending、终态不保留；`close()`/插件 `dispose()` 接线测试：dispose 后新实例 init 将旧 pending 标 `unknown(process-restart)` |
| B1/P3 Cordis 完整链路 | 真实已安装 DSH SettingsForms 完整方法源码夹具 + 真实 Cordis Service/ctx.get 代理 + 最小可控 Class 覆盖 `prepare→mutate→审计 applied`（不只 prepare）；attestation 绑定实例测试：`{contract,service}` 热替换服务后能力重新验证失败只读；打包空白变化 fail-closed；固定字符串 attestation 残余宿主信任边界写入 docs/03 与风险 |
| 文档/契约差异 | llm 抛错/非数组补 mutate 503 断言（与 prepare 同）并保留零宿主写断言；docs/03 §6.35、02-architecture、05-test-cases 与测试一致 |


### 6.4 复杂字段结构化编辑（#247 / #231 Slice 3）

| 项目 | 内容 |
|---|---|
| 宿主结构化写 | `test/host-settings-write.test.mjs`：object 完整键 set、array 列表增删完整 set、对象数组逐项递归校验与 set、嵌套数组模板递归校验、标量叶 T8 回归；缺键/额外键/越界/错误类型/超限/与读擦除同源不安全字符串/嵌套类型错 → 422 整批零写并审计 validation-failed；容器 unset → 403；父容器+子字段同批 → 400 malformed |
| 第二轮 T9 阻断修复 | 真实插件形状（WorkBuddy webSearch / Better Sidebar explorerExclude 风格）+ 含 blocked/secret siblings 的 complete=false namespace 仍可结构化保存且不泄漏；数组内成员（含对象数组/标量成员/含秘密兄弟）不可独立 set/unset → 403；嵌套数组/对象模板保留 constraints 校验 too-short/too-long 422 零写；有效数组长度 `length` + `present` 只投影 value 有效层（base/user 更长层已删除项不写回/不泄漏）并保留 user 覆盖 source；写前 200 节点投影预算：50/40 项四字段对象 422 `too-many-fields` 零写不污染配置、39 项（197 节点）保存成功且 describe 正常；policyVersion=6、structuredWrite 与能力同步 |
| 子树安全 fail-closed | hidden/secret 子字段使父 object/对象数组不可整体写，额外键对象标 `extra-keys`/不完整且不泄漏额外键/隐藏值/密钥；prepare 403 零审计零宿主写；业务对象/unsupported/动态自由 dict 保持只读（T7 回归） |
| 校验/性能/审计 | 结构化写入复用每请求一次 `configEditor` 快照（10 字段/结构化 describe 仅 1 次 load）、ticket/确认/CAS/409/unknown 结果/审计 pending/终态；容器路径模板入审计不含值/键名 |
| App 递归编辑 | `dsh-mobile-app/test/issue246_host_settings_write_test.dart`：数组添加/删除/编辑完整列表一次 set（确认弹层断言真实旧值 `[a, b]`→`[b, c]`）；对象数组递归编辑+添加默认项；本地 maxItems 校验错误且不发 prepare、修正后可保存；object 子字段递归标量编辑；只读数组无写控件；320dp+2.0x+深色结构化编辑器无溢出；有效数组长度 present=false 旧成员不纳入初值/不写回；容器筛选 fixture 显式父 source=unknown/hasUserOverride=false，仅子字段 user 覆盖才经递归聚合命中容器；嵌套路径 tags.0 搜索命中容器；结构化/标量能力位分离（structuredWrite=false 不显示容器编辑，scalarWrite=false 仍可结构化但标量只读）；新增项模板默认值/约束初始化与越界本地拦截修正后保存；T8 标量/冲突/未知结果/能力重握手回归。**dict**：本切片真实自由 dict 不可达（T7 closed-world allowedDynamicDictPaths 为空）；已移除 App dict 正向“已交付”测试/文档宣称，通用 dict 控件仅预留。 |
| 第三轮 T9 复审修复 | 实际数组成员安全：模板安全但实际成员脱敏字符串/非法枚举/嵌套对象不可读 → 父数组只读 403 零写不泄漏；预算按整批最终态（A+5/B-5 与 B-5/A+5 两顺序均 200 成功，目标最终 198 节点）；容器 source 仅 base 路径或 child inherited 才标 inherited（value-only object/array 为 unknown/false 不猜）；child user 覆盖 → user；含隐藏/密钥/业务对象父容器 403；数组 50 项限制按有效长度（base 51 项不 limit-exceeded）；App complete=false + 安全可写字段提示“仅安全字段可修改”、不显示“当前不可写”且控件/保存栏可用；容器筛选 fixture 父 source unknown/hasUserOverride=false，子字段 user 命中；静态 policy features structuredWrite 与结构化能力同步；移除未使用 viewComplete |
| 第四轮 T9 判定修复 | 容器 source 恢复 userState 有效门禁：user 缺失或非法（array）时 object/array 父容器均 source unknown/hasUserOverride null，子标量 unknown，不猜 inherited；namespaces overrideCount/deltaCount 均为 0（不把空有效数组父容器计入 delta）；有效 user 层下 base 路径/child inherited 才 inherited、child user 才 user；App 筛选 fixture `_tagsField` 显式传 source unknown/hasUserOverride false，子字段 user 命中；隐藏/密钥/业务对象父容器拒绝用例注释与实际 schema 一致；capabilities 旧“T7 恒 false”标题更新为写能力按门禁动态判定（默认不可用） |
| 回归与独立证据 | Node settings 4 文件（含 T9 正负例/预算/有效长度）通过；App settings 4 文件通过；六门 `worktree.sh verify` 全绿（独立报告）；`worktree-selftest.sh` 301/0 顺序执行通过；`actionlint` 通过 |

### 6.5 密钥 / 凭据引用只写（#248 / #231 Slice 4）

| 项目 | 内容 |
|---|---|
| T10 capabilities/传输 | `test/host-settings-write.test.mjs`：LAN 明文（非 loopback socket）默认 `secretWrite/credentialWrite=false`、`reasons=insecure-transport`、顶层 `{enabled:false,optedIn:false,secureTransport:false,transport:"insecure"}`；runtime `allowInsecureSecretWrites:true` opt-in 后 true 且 `optedIn:true/secureTransport:false/insecure-opt-in`；loopback 直连默认 secretWrite true；TLS socket `secureTransport:true/https`；字段 writable/allowedOps 同步；credentials 缺失只关 credentialWrite (`credentials-unavailable`) |
| config secret | 强确认预检（不含值/不写审计）→ `confirmation:"review"` 被拒绝且不毒化票据/requestId → `strong` 提交经 CAS `settings.mutate` 写用户层并回读 configured/effect/replaced、revision；空串/空白/含 NUL/超长 422 `validation` 零写；`configured:null` 禁止 unset 403；受管 unset `overrideRemoved` 回落继承；通用 `/prepare` 对 role=secret 403 policy-denied；重复 requestId 第二次 409 `request-reused` 零二次写；响应/审计/错误不含秘钥/旧密钥、审计仅动作/路径模板/结果 |
| credential-ref | 显式映射 `web-deepseek-api/searchApiKeyEnv|fetchApiKeyEnv`；set 只走宿主内部 ref → `credentials.set`（环境变量来源可覆盖并标记 `overriddenAmbient`）、unset 仅受管 `file`（`managedRemoved`）；env 来源 unset 403 `credential-not-managed`；未知来源 403；共享 ref（两个字段同 ref）403 `credential-shared-ref`；未登记 namespace/字段只读 `credential-policy-denied` 且不能写任意 env；客户端额外 `ref` 字段 400 malformed；无 CAS 不调用 settings.mutate、revision 不变；映射在写后变化返回 `mappingChanged:true,refreshRequired:true` 且只写一次不向新目标补写；操作异常/超时 503 outcome-unknown 审计 unknown 不重试；审计/响应/错误不含 ref/值/掩码 |
| 路由/限流/体积/鉴权 | `/secret`、`/credential` 仅 POST（GET 405）、错误 token 401、非 JSON 415、非法 JSON 400、超 65536 413；每来源 5 次/分钟第 6 次 429 + `retry-after:60`；独立于通用 prepare/mutate 限流桶；预检/提交均显式 token/no-store |
| App 密钥/凭据控件 | `dsh-mobile-app/test/issue246_host_settings_write_test.dart` 新增 T10：能力模型 `secretWrite/credentialWrite` optedIn/secureTransport 解析；LAN opt-in 横幅与确认弹层二次确认、密码框 obscureText/禁选择、留空/空白不写、预检不含值、强确认勾选后提交且不回显值/成功后输入清空；能力关闭不显示密码/清除控件；清除独立确认弹层说明回落、需强勾选、unset 提交；credential 清除后 `fallbackRemaining`/configured 仍 true 提示；接口拒绝字段错误、输入清空、无值泄漏；320dp+2.0x+深色 opt-in 横幅/控件无溢出 |
| 回归/证据 | 定向 Node settings 4 文件（含 T10 4 用例）通过；定向 App settings 4 文件通过；T7/T8/T9 回归保持通过；六门 verify 全绿 + selftest 301/0 + actionlint |

### 6.6 T10 复审修复（#248）

| 项目 | 内容 |
|---|---|
| 真实宿主/状态 | credential-ref 真实 DSH 0.3.0-rc.4 形状（secrets 侧车不含 credential-ref）；HTTP describe 异步 enrichCredentialView 从 credentials.describe(ref) 回填 configured；set 后 configured=true、unset 后 describe configured=false；直接 reader 投影保持 null（T7 测试同步）；App configured=null 显示“未知”且按 allowedOps 仍显示清除入口 |
| 身份/范围/base 回退 | credential 策略 entry 要求 source+packageName+entryId+allowedRefs；错误包名/缺 configEditor/缺 startedBundles/metadata-only 非 embedded insert → `credential-identity-unproven` 只读 + 403 零 credentials 写；允许范围外 ref → `credential-ref-out-of-scope` 403；base-only ref 不回退猜测 → `credential-ref-unresolved` 403 |
| 共享引用完整证明 | 目标/其他 namespace 投影 complete=false（hidden）、非法/重复目录项、投影失败 → 403 `credential-shared-unconfirmed`；完整扫描后同 ref 计数≠1 → `credential-shared-ref`；零 credentials 写；既有共享 ref 双字段拒绝保持 |
| secret 清除证明 | unset 需 `configured===true` + 用户层 own-property 覆盖证明（内部 userOverride）；继承-only（base 有 apiKey、user 空）→ 403 `override-unproven` 零 mutate/零审计；configured=null → `configured-unknown` |
| 并发幂等/审计 | 两票据同 requestId 并发提交 secret 与 credential：锁内同步 claim 仅一方 200/一次写、另一方 409 request-reused；credential 写异常只记 1 条 unknown 审计；credential 已生效但审计终态锁失败 → 503 audit-unavailable + result:applied + refreshRequired:true，保留 pending、不伪报未执行；映射/凭据回读失败返回 refreshRequired |
| 预检/限流/畸形 | 无 ticket 预检携带 value → 400 malformed 且响应/审计无值；预检与执行共用每来源 5/min+全局限制（第 6 次 429）；无 ticket 畸形/415/413/非法 JSON/无 ticket 字段错误不写审计；带 ticket/confirmation 解析畸形按 rejected；App 刷新/重载清空密钥输入与 `_secretDrafts`，刷新后点保存不发请求/不写旧值 |
| 回归/证据 | Node settings 4 文件通过（T10 负例/并发热/审计测试新增）；App settings 4 文件通过（issue246 T10 8 用例）；T7/T8/T9 回归通过；六门 verify/selftest/actionlint 记录于 task-10 交付证据 |

### 6.7 T10 第二轮复审修复（#248）

| 项目 | 内容 |
|---|---|
| 真实脱敏 secret witness | 真实 DSH 0.3.0-rc.4 形状：entries() 仅返回含 options 的 Loader Entry（无 row）；configuration() 返回 `{entry,inherited,override,inserted}`；describe 的 value/base/user 均无 apiKey、仅 secrets 侧车 set:true；override 有 apiKey own-property → witness 证明 allowedOps set/unset、unset 成功、configured=false、响应/审计无 secret；override 为空（继承-only）或 configuration 缺失/抛错 → allowedOps 仅 set、unset 403 override-unproven、set 仍可用；App 不显示清除。 |
| credential 状态身份/回填 | `enrichCredentialView` 复用 credentialIdentityOk + allowedRefs；身份漂移/缺 configEditor/metadata-only 时 configured:null 且 credentials.describe 调用数为 0；真实形状 secrets 空仍由 credentials.describe 提供 configured，set 后 true、unset 后 describe false。 |
| Config/传输 | `Config` 正式声明 `allowInsecureSecretWrites: z.boolean().default(false)`；Config 解析实例默认 false；LAN 明文默认拒绝；解析 true 显式开启；非布尔 `"yes"` 被 Config schema 抛错拒绝；LAN opt-in 风险横幅/确认仍通过。 |
| App 503 终态/单槽位/冲突 | audit-unavailable+applied → 清输入、提示已生效、刷新 describe、关闭写；outcome-unknown（结构化 503）→ outcomeUnknown banner、禁止重复提交；多密钥槽位：输入第一槽后第二槽禁用+提示，保存成功后解锁；revision-conflict 重载/epoch-changed 重新握手后密钥草稿清空、不重放旧值；刷新清空测试保持。 |
| 回读/映射交错/畸形审计 | credential describe 抛错 → 200 applied + configured:null + refreshRequired；describe 缺 configured → applied + configured:null + refreshRequired；配置映射回读失败 → applied + refreshRequired；锁内最终 ref 与锁 key 不一致（prepare 与 execute+ticket 的 set/unset 路径）→ 409 schema-changed + fieldErrors:[{code:"credential-mapping-changed"}]，零 set/零 unset 调用；带 ticket/confirmation 解析后畸形 → rejected 审计（无 ticket 畸形不写审计）；文档错误码统一 policy-denied + fieldErrors 细分。 |
| 证据 | Node settings 4 文件通过（新增真实脱敏 witness、Config schema、回读失败、锁映射漂移交错、带票据畸形审计、身份漂移 describe 零调用）；App settings 4 文件通过（issue246 T10 11 用例）；T7/T8/T9 回归通过；六门 verify/selftest/actionlint 见 task-10 交付证据。 |

### 6.8 T11 审计查询与单一编辑入口安全收口（#249）

| 项目 | 内容 |
|---|---|
| 审计存储查询 | `test/host-settings-audit-query.test.mjs`：倒序分页、ns/requestId AND 过滤、同毫秒追加顺序、新增写不插队、finish 原位更新、已清理跳过；DTO 逐项重建白名单（不淘汰旧 failed；值/密钥/ref/摘要/长度/掩码/异常/IP/owner/票据/未知 reason 全部不出现）；游标绑定调用方/过滤（400）、过期/淘汰/实例重建（410 cursor-expired）、留存 500/90 天、旧 pending 内部保留但不展示、close 后 503 |
| 审计 HTTP 路由 | `test/host-settings-write.test.mjs`：显式 token 401、POST 405、HEAD 200 无 body、no-store、limit/ns/requestId/未知/重复/坏游标 400；auditRead 独立于写能力与 LAN 传输；写能力关闭仍 auditRead=true；profile/审计不可用 auditRead=false + GET 503 不伪装空列表；预置六态+旧 failed 分页、错筛选游标 400、独立限流第 21 次 429；配置/审计文件外无值泄漏 |
| 单一入口收口 | Node：旧 `POST /llm-providers`、`/llm-providers/probe`、`/defaults` 409 dedicated-write-disabled 且零 credentials/settings.mutate/discover；market GET writable=false+reason 且 POST 409 零 setIndexes（`test/plugin-inventory-market.test.mjs` 旧写入测试改为关闭断言，搜索保留）；静态 6 专页 + 动态目录 ns 通用 prepare/secret 403、writable=false；目录抛错不模糊回退，通用 prepare/mutate 503 零写；`test/host-compat-021` peer 测试改用只读 `session-config` 模型切换并验证旧 defaults 关闭 |
| App 修改记录 | `dsh-mobile-app/test/issue249_host_settings_audit_test.dart`：模型六态+旧 failed 解析/标签、未知字段/额外值忽略、非法响应 fail-closed；列表 auditRead=true 显示入口并可进入、false 隐藏；加载/空/503 失败重试/刷新；分页去重、加载更多、410 cursor-expired 自动从头刷新替换、展开来源/请求 ID/结果码/unknown 提示、仅 applied 显示已应用；320dp+2.0x+深色无溢出；生产 `PluginMarketActions.fromApi` 不注入 saveIndexes |
| App 现有回归 | `issue245_host_settings_v2_test.dart`：列表 anyWrite=true 显示可修改（旧固定只读断言更新），字段不可写详情仍只读无控件；`issue175_plugin_market_test.dart`：只读/新协议未启用时不显示管理索引/保存/添加/删除入口（旧写测试保留 fake actions 覆盖底层编辑器，生产接线关闭）；T8/T9/T10 设置测试回归 |
| 回归/证据 | Node settings 4 文件 + audit query + endpoint registry + affected compat/market；App settings 4 文件 + audit + market；六门 verify、selftest、actionlint 记录于 task-11 交付证据。**未交付**：专用页新版 CAS 提交协议与 T12 真机验收 |

### 6.9 T11 复审修复（#249）

| 项目 | 内容 |
|---|---|
| 游标 kid/重启 | 游标带进程随机 kid 前缀 + HMAC；独立 Node 子进程生成游标、新进程查询返回 410 `cursor-expired`（不 400）；同进程实例重建/淘汰/5 分钟过期 410；错调用方/错筛选/当前 kid 坏签名 400。App 加载更多遇 410 或 400 `invalid-cursor` 自动从首页刷新替换。 |
| llm-providers/目录 | GET `/llm-providers` 不返回 `apiKeyRef`（行与 raw 无引用名哨兵，保留 keyConfigured/keyWritable）；`listConfigurableProviders` 目录含畸形项/目录异常 fail-closed：GET `/llm-providers` 503、`/catalog` 503；capabilities 写能力 false + `reasons=dedicated-directory-unavailable`，namespaces/describe readOnlyReason=dedicated-directory-unavailable 且字段不可写，prepare/mutate/secret 503 零写；`normalizeDedicatedResult` 不再静默过滤非法项。 |
| T10 锁内动态目录 | credential execute 路由读空目录、锁内重解析新增目标 namespace → 403 零 credentials 写；锁内目录抛错 → 503 capability-unavailable 零写；config secret 锁内新增专页 ns → 403 零 settings.mutate；断言 `listConfigurableProviders` 锁内被再次调用。 |
| 审计容量/DTO | 500 活跃 pending 后第 501 个 begin 抛 capacity 拒绝新写且存储仍 available；已有 pending 可 finish，释放后允许新写。DTO：非 UUID id 跳过、非安全整数 revision 省略、非可信静态路径/动态账号段折叠 `unknown`，`title`/`providers.*.displayName`/`*`/`unknown` 保留。 |
| App 审计 | 未知 result 枚举解析并显示「未知」不整页失败；`auditRead=true, dynamicRead=false` 旧只读页仍显示修改记录入口并可进入；刷新挂起时过期加载更多响应被 generation 忽略；400 invalid-cursor 自动刷新替换。 |
| 文档 | docs/03 §6.11/§6.13/§6.38 与总览表标注旧 defaults/llm-providers POST/probe/market indexes 已关闭 409 并指向 §6.38；auditRead 动态；docs/04 市场章节标注关闭；docs/02、05、07 同步。 |

### 6.10 T12 验收收口（#250 / #231）

| 项目 | 内容 |
|---|---|
| G1/G2 入口与徽标 | `issue106_host_settings_view_test` 入口副标题「查看或修改这台电脑的 DSH 设置」；`issue245_host_settings_v2_test` 列表/行级徽标按 anyWrite+可写性（可修改/只读/部分不可用/专用/电脑端）；`issue249_host_settings_audit_test` 新增 T12 G2 列表/行级/插件归属（宿主缺归属不伪造、anyWrite=false 不宣称可修改）；Node `host-settings-write` 新增 T12 列表投影断言（namespace writable/pluginId、describe pluginId、专用项不可写）；`host-settings-v2` reader 字段新增。 |
| G3 保存条/放弃/离开 | `issue246_host_settings_write_test` 新增 T12 G3 320dp+2.0x+深色+220dp viewInsets：保存条不在 Scrollable 内、位于 SafeArea、底边≤键盘上方；`N 项未保存` + 放弃 + 保存；T12 G3/G5 放弃对话：保存条放弃/返回均确认，继续编辑保留草稿，放弃修改清空并恢复当前值；`_runPrepare` 等 T8/T9/T10 回归。 |
| G4 diff 确认 | T12 G4 Widget：标题「确认修改 N 项设置」、目标电脑/DSH、生效说明「保存后立即生效（以电脑端为准）」、敏感必选文案「我已了解风险，仍要修改」、主按钮「确认修改敏感设置」/普通「确认保存」。 |
| G5 409 冲突 | T12 G5 Widget：标题「电脑端设置已更新」、逐字段卡片「电脑端当前：old-title / 我的草稿：my-conflict-draft」、密钥清空提示、动作顺序重新加载→保留草稿→用我的草稿覆盖、无「显式覆盖」、重载放弃确认取消回弹层、确认清空草稿并加载新视图；既有 T8 409 keep/reload/overwrite 断言更新（reload 先确认、丢弃草稿；overwrite 保留普通草稿）；T10 secret 冲突回归。 |
| G6 未知结果 | T12 G6 Widget：网络异常→自动 describe 重建基线（describeCalls≥2）、草稿与当前值一致时显示「当前值与你的草稿一致，但无法确认本次保存成功」、无已保存/未保存提示/放弃按钮、禁写、不自动重试；差异时保留普通草稿并显示未知；T10 密钥未知自动重读+清输入+无已生效提示（issue246 既有 T10 断言补充 describeCalls/无 write-notice）；既有未知结果手动刷新回归。 |
| G8/G9/T11 口径 | G8：自由 dict 不可达/只读、无安全 variants union 只读、const union 枚举（T9 测试保持，不宣称 dict 可写）；G9：筛选「全部/已覆盖/有覆盖继承」来源口径（`issue106`/`issue246` 既有筛选测试保持）；T11 审计/专页只读/旧宿主降级测试保持（issue249/issue245/issue106/Host Node）。 |
| 视觉/真机证据边界 | Widget 通过仅证明逻辑/布局无溢出与文案/弹层结构，不替代 S01–S21 真机截图、K01–K09 真机观察、真实 DSH 宿主/LAN/TLS/插件环境；#250 note 必须逐项列出未验证原因与风险，禁止把模拟/Widget 记为真机通过。本轮环境无真机/真实宿主/真实键盘/TalkBack/LAN 条件，未验证项均在 #250 记录。 |

### 6.11 T12 代码复核修复测试补充（#250，ui-designer-3 + reviewer-20）

| 复核项 | 新增/更新证据 |
|---|---|
| 风险码/applies 本地化 | issue246 新增 P1 测试：diff/敏感确认风险码中文映射、未知码通用文案、原始码不出现；非 live `reloadPlugin`/`restartHost`/`reconnect`/`unknown` 遍历只读提示/无编辑控件/无保存条/无内部码、仅电脑端+只读；issue245 模型测试映射函数；issue249 列表非 live 行「仅电脑端」+「只读」。 |
| 409 无 view 先重读 | issue246 新增 Completer 延迟：重读完成前冲突弹层不存在；完成后「电脑端当前」为最新值而非旧值；重读失败显示 reload-failed、不弹冲突、不标旧值/保留草稿。既有 T8/T10/T12 G5 更新（重读次数、reload 复用预读、密钥重载无需重复确认、当前值取最新）。 |
| 冲突密钥分支/覆盖禁用 | issue246 新增仅密钥冲突：`conflict-field-0` 显示当前已设置 vs 草稿替换密钥（输入已清空），覆盖按钮禁用并提示重输；重载不重复放弃确认、不重放密钥。 |
| 竞态/刷新禁写/保存中返回 | issue246 新增自动重读 Completer：期间刷新按钮 onPressed=null，完成后恢复；手动刷新延迟期间新编辑使旧刷新响应被丢弃、草稿保留；保存中系统返回弹 SnackBar「保存尚未结束」，有草稿系统返回弹放弃确认，取消保留草稿。 |
| pluginId 白名单/详情显示 | `host-settings-write.test.mjs` 新增非法包名遍历（file:/C:/../多斜杠/.. /冒号/大写）省略；App 模型白名单测试；issue246 详情显示插件归属、缺失不伪造。 |
| 可访问性/响应式/PopScope | issue246 新增 422 错误 liveRegion 祖先、横幅文本 liveRegion、错误字段自动聚焦、字段 Semantics 含当前值/来源、弹层焦点进入；320dp+2.0x+深色冲突/密钥确认弹层与 1.5x 确认无溢出；`handlePopRoute` 系统返回放弃确认/保存中提示；确认过期文案测试。 |
| G2 徽标回落/审计设备 | issue249 新增缺 writable 回落 anyWrite（顶部+行级）与 anyWrite=false 只读；行级投影失败/非 live/专用只读及顶部部分不可用；审计 deviceAlias 显示/缺失诚实占位；issue245 模型 nullable writable/deviceAlias 白名单。 |
| 真机边界 | 仍无真机/真实宿主/真实键盘/TalkBack/系统字体环境；S01–S21 与 K01–K09 继续如实未验证，无落盘真机截图，不伪造通过。 |

### 6.12 #263 A1 DSH 设置中心（只读壳/只读页/旧入口收口/高级降级）

| 项目 | 证据 |
|---|---|
| 宿主只读投影 | `test/dsh-settings-center.test.mjs`：5 端点未鉴权 401 / POST 405 / no-store；账户（未登录/缺服务/资料余额独立失败/owner 403/脱敏不泄漏 token/links）；远程（公开 URL 清洗 userinfo/query/hash、loopback、不支持/owner 403、不泄漏登录链接/ticket）；通用（默认权限/代码工作视图/Session Log/DSH 版本、不可读 desktop-only、不泄漏 namespace/字段）；官方插件卡片（固定顺序、密钥仅状态、无 ref/值/settings、失败 unknown、无 settings desktop_only）；Agent 预设（内置/自定义/default/broken 布尔、组合 YAML、not-found/非法 id/缺能力）；只读限流 429+retry-after。`test/endpoint-registration.test.mjs` 登记表保持绿。 |
| 中心壳/导航 | `dsh-mobile-app/test/issue263_dsh_settings_center_test.dart`：5 标签横向滚动/默认模型/记住上次分区；AppBar 插件与通用「插件」行同一 fake Plugins 页；App 设置只保留 DSH 设置中心，旧「电脑端设置/默认权限预设/默认 Agent 预设/模型提供商」不出现；`issue155_settings_tabs_test` 更新（默认配置卡移除后的对话 Tab 顺序）；`issue106_host_settings_view_test` 更新（入口 → 中心；旧 v2 编辑器不再由 App 设置直达）；`issue189_composer_drawer_test` 模型弹层调用点回归。 |
| 只读页面状态 | issue263：模型排序/key 状态/折叠未配置/详情模型与高级只读/空/404 旧宿主/离线/目录缺失/无 apiKeyRef/明文/baseURL query；Agent 内置自定义/默认/异常/查看配置/空/不支持/离线/组合失败/无设为默认；账户未登录/已登录/独立失败/不可用/403/无登录按钮；通用行/空/错误/无 namespace；远程地址/loopback/不支持/电脑端操作行。 |
| 高级/审计与 Plugins 回归 | issue263：通用 → 通用设置编辑器（HostSettingsV2Screen）、修改记录（HostSettingsAuditScreen）；Plugins 官方卡片：`issue145_plugin_inventory_test` 新增只读摘要/顺序/密钥状态/弹层/失败降级/320dp+2.0x+深色；既有 issue145/146/147/153/174/175 插件清单/安装/更新/卸载/启停/保护/市场回归（issue146 320/1.5x 用例适配卡片置顶后滚动）。 |
| 响应式/真机边界 | issue263 320dp+2.0x+深色 5 分区切换无溢出；无真机/真实宿主/真实键盘/TalkBack/系统字体，A1 真机截图/D01–D12 与 S/K 项未验证，不伪造通过；模型/预设写（#264/#259）与官方卡片写/entry 启停未实现（后续）。 |

### 6.13 #263 A1 复核修复回归

| 复核项 | 测试证据 |
|---|---|
| 组合 YAML/截断/预设列表 | `test/dsh-settings-center.test.mjs`：哨兵 condition/rawYaml/非法模块路径/内部地址不出现在安全摘要；broken 无内容；compositionInventory 缺失不 fallback 原始 YAML；UTF-8 字节截断 ≤32KiB 无替代字符；120 条列表 100 条上限保留默认项、`truncated`；<100 全量。 |
| 模型 DTO/密钥三态/账户并行 | 同文件：`llm-providers` 无 settingsNs/settingsPath/apiKeyRef、baseURL 去 query/userinfo、keyWritable 恒 false、configured/unconfigured/unknown 三态与部分失败；账户 profile/balance 并行启动（deferred 验证）、状态 unknown、邮箱/手机号脱敏；`host-settings-write` T11 断言更新为 keyWritable=false/无内部路径。 |
| Web Search 卡片 | 同文件：configured/unconfigured/unknown 三态（unconfigured 不返回「使用默认」），credential describe 抛错为 unknown；`issue145_plugin_inventory_test` 复核测试：未配置/未知药丸、失败重试不清空已有卡片、英文标题/描述/状态。 |
| App 刷新/错误/响应式 | `issue263_dsh_settings_center_test.dart`：401/403 清旧账户快照并显示权限；5xx 保留旧快照并 stale；SocketException/ClientException/TimeoutException/FormatException/ApiException(200/500/403/404) 分类；模型 catalog 独立失败/旧 catalog stale/403 清 provider/模型数 unknown；组合截断禁复制/异常/404；记住分区不预加载 Models + 320dp/2.0x 选中标签滚入；英文 L10n 空/旧宿主/离线；ink2 对比度、48dp 折叠行、AlwaysScrollableScrollPhysics、liveRegion 断言。 |
| 真机边界 | 无真机/真实宿主/真实键盘/TalkBack/系统字体；D01–D12/S/K 真机项仍未验证，无截图，不伪造通过。 |

### 6.14 #263 A1 第三轮复核回归

| 复核项 | 证据 |
|---|---|
| 组合不可复制/不可选择 | `issue263_dsh_settings_center_test`：截断时 `SelectableText` 不存在、内容为普通 `Text`、复制按钮禁用；正常时保留 `SelectableText`。 |
| 账户权限/null | `test/dsh-settings-center.test.mjs`：profile/balance owner-required/forbidden → 403 且不返回另一部分快照；profile null + 重新 getState → signed-out；balance null 且仍 credential-stored → 403 丢弃旧资料；`getState` owner 403 既有。 |
| 组合权限/普通异常 | 同文件：`compositionInventory` owner-required → 403 `agent-presets-forbidden`；普通异常 → 503 `agent-preset-read-failed`；404/405 旧宿主与 not-found 既有。 |
| Web Search 两凭据聚合 | 同文件：configured+throw → configured；false+throw → unknown；缺引用 → unknown；both false → unconfigured；既有 configured/unconfigured/unknown 卡片测试。 |
| 通用英文行 | 同文件 `?locale=en`：title/value 英文、中文权限名回退 ID、全部 rows 无中文；`issue263` 英文非空 rows 断言。 |
| baseURL only origin | 同文件模型 DTO 测试：`https://user:pass@api.one.example/secret-path-SENTINEL?...` → `https://api.one.example`，path/query/userinfo 哨兵均不出现；`issue263` 详情不显示 path。 |
| FiberState 数值 | 同文件：2→active、0→pending、5→unloading，99 不输出 state/unknown；字符串兼容既有 fixture。 |
| 预设 >1000 | 同文件：1200 条、默认在第 1100 条 → 100 条含默认项、`truncated:true`；`issue263` `truncated:true` 显示「部分预设未显示…」。 |
| 插件刷新权限/英文/顺序 | `issue145_plugin_inventory_test`：401 刷新清空卡片并显示 forbidden 权限态（无 stale/retry）；弹层密钥药丸唯一；英文 320dp/2.0x 无溢出无中文；插件错误横幅 y 坐标在官方卡片之前；既有三态/重试不清卡/英文 390 断言。 |
| 真机边界 | 无真机/真实宿主/真实键盘/TalkBack/系统字体；D01–D12/S/K 真机项仍未验证，无截图，不伪造通过。 |

### 6.15 #263 A1 第四轮小修回归

| 复核项 | 证据 |
|---|---|
| 通用设置真实 locale | `issue263_dsh_settings_center_test.dart`：真实 `Api` + `MockClient` + `ApiDshSettingsCenterDataSource`，请求断言 `/api/dsh-settings/general?locale=en`，渲染英文 `Show code work view`/`On`/`Current version`，无中文旧行；host `dsh-settings-center.test.mjs` 已有 `?locale=en` rows 无中文用例。 |
| 英文 320dp/2.0x/深色模型行 | 同文件：`L10n.lang='en'` + 320×640 + 2.0x + 深色，provider 含 configured/unknown，断言 `API key configured`/`API key status unknown`、无中文、无溢出（`_CenterRow` trailing Flexible）；滚动到行后断言。 |
| 账户 401 刷新 | 同文件：401 刷新清空旧资料并显示重新扫码态，无 stale/假重试；既有 403 清除/5xx 保留用例保持。 |
| 真机边界 | 无真机/真实宿主/真实键盘/TalkBack/系统字体；D01–D12/S/K 真机项仍未验证，无截图，不伪造通过。 |

### 6.16 #264 A2 模型列表编辑与 Agent 默认预设专用页安全写入

| 项目 | 证据 |
|---|---|
| 宿主目标证明/只读降级 | `test/host-settings-dedicated.test.mjs`：GET 显式 token 401 / POST 405 / no-store；deepseek-official 与 pi-ai 目标可写且无 baseURL/apiKeyEnv/ref/哨兵/隐藏兄弟泄漏；未知 provider `provider-not-supported`、模型形状非法 `models-unavailable`、包名不符 `write-identity-unproven`、目录畸形/缺失 503、审计不可用/设置不可写 `audit-unavailable`/`settings-not-writable`、Agent 缺服务/损坏默认只读；均无 `targetId`/`revision` 与 `key.canSet/canUnset=false`。 |
| 模型列表写闭环/隐藏兄弟 | 同文件：prepare 不调用 mutate/不写审计；弱确认 403 零写；强确认 mutate 按路径 ops 改显示名、删除、末尾追加；断言未整对象覆盖 models、未知字段（contextWindow/inputModalities/compat/unknownSibling/customFlag）与 baseURL/apiKeyEnv/retryPolicy 保留；pi-ai 路径限定 `providers.<route>.models`、其它 provider 字段与同 provider 其它字段不动；无差异/重复/超长/未知键/重排/客户端 ns/path/ref/ops 拒绝。 |
| Agent 默认预设 | 同文件：仅 `agent-preset-registry.selectedDefault` 写、强确认 CAS；候选仅安全 id、broken disabled、当前默认/未知选项/同值拒绝；#265 C1 起 `permissionDefault`/`creator` 由 §6.18 独立目标/能力扩展（A2 基线只读占位）；Agent 权限拒绝返回只读 `agent-presets-forbidden` 不阻塞权限目标；冲突候选漂移锁内 `target-changed` 零写；审计 source=mobileDedicated 且不记预设值。 |
| 票据/并发/CAS/未知/审计 | 同文件：跨目标/篡改 targetId/epoch/policy/revision/票据篡改/弱确认/票过期/已消费票换 requestId/同 ID 重放/同 ID 不同意图均零额外写；目录抛错/删除、身份包漂移、revision 漂移、同 revision 并发仅一成功、宿主 CAS 冲突 409+latest view；unknown 503 不重试、回读原状态、同 requestId 仅回放；审计条数/字段模板/不含值或 ID/名/哨兵、公开原因码。 |
| 旧路由/通用旁路回归 | 同文件：`/llm-providers` POST、`/llm-providers/probe`、`/defaults` 仍 409 `dedicated-write-disabled` 且零 discover/凭据/settings 写；`/host-settings/v2/prepare` 对 `llm-deepseek`/`llm-pi-ai`/`agent-preset-registry` 仍非 200；专用 credential/discover 子路径不存在且零出站；`test/host-settings-write.test.mjs`/`host-settings-v2.test.mjs`/`host-settings-center` 既有全量保持通过。 |
| App 写流程/冲突/未知/只读 | `dsh-mobile-app/test/issue264_settings_dedicated_test.dart`：模型编辑弹层改/删/加、请求体字段与 UUID/一次 prepare 一次强确认 mutate/刷新；取消与本地重复/空 ID 校验零请求；409 保留草稿并应用最新 view/revision 后新 ID 新票重试；票过期保留草稿、重新保存重新 prepare/确认；unknown 冻结保存、回读目标、不自动重试、刷新状态返回列表；Agent 仅合法非当前候选显示设为默认、确认后刷新默认、冲突保留所选并可重试、unknown 同样冻结/回读/不重试、损坏只读；旧源/404/不可写保持 A1 只读无编辑控件。 |
| 响应式/英文/真机边界 | 同文件：`L10n.lang='en'` + 320×640 + TextScaler 2.0 + 深色下模型弹层/确认框与 Agent 确认无溢出、无中文；`issue263_dsh_settings_center_test.dart` 全套 A1 回归保持通过。无真机/真实宿主/真实键盘/TalkBack/系统字体与落盘截图；真实 DSH 宿主端到端及 `settings.describe` 真实 schema/PatchIndex 形态未执行（以受控 fixture/Widget 测试覆盖）。 |


### 6.17 #264 A2 审查修复回归

| 复核项 | 证据 |
|---|---|
| pi-ai 继承目录 P1 | `test/host-settings-dedicated.test.mjs`：已配置 provider `models:[]`、缺 models、仅 `modelOverrides` → `canWrite:false`/`reason:models-inherited`/无 targetId/revision/actions、`values.models:[]`；显式非空 models 仍可写；伪造 targetId prepare 409 零写。 |
| 模型 schema 子路径 | 同文件：`models.*`/`models.*.id`/`models.*.name` 的 hidden/secret/credential-ref/未知角色/非 string/非 object 变体 → `schema-unverified`、不投影、无句柄；当前值 name 为数字/null/对象/空串/空白 → `models-unavailable` 且不投影；正常 schema 仍可写。 |
| Agent 代际/有效默认/权限 | 同文件：fixture 采用真实 describe 形态（仅 volatile `selectedDefault`、无 `default`）；新装 `value:{}` + 服务默认 standard → canWrite:true 的 GET→prepare→mutate 回归；`value:{selectedDefault:"custom-review"}` 与服务有效默认 standard 不一致 → `default-effective-unproven` 只读零写；旧 `agent-presets` entry 或 settings 行与 registry 共存 → `agent-preset-generation-ambiguous` 只读；仅 list 回退 → `agent-presets-unavailable`；prepare 后锁内新增旧 entry → mutate 409 `target-changed` 零写；owner-only/owner-required/ForbiddenError/unauthorized/permission-denied/access-denied/access/denied/permission/denied/嵌套 cause/401/403 均 403 `agent-presets-forbidden` 不降级 200 只读。 |
| 重放/审计/上限/缓存 | 同文件：成功/409/503 unknown 重放 `protocol:1`、无 `contractVersion`、`refreshRequired:true` 且不重复写；pi-ai 落盘与查询 DTO 审计字段为 `providers.*.models.*(.name)` 且不含真实 route；100→100 替换 200 ops 成功（`maxOps=256`）；真实 `/catalog` GET 15s 缓存路径断言模型改名与 Agent 默认修改后无需 `refresh=1` 即读到新值；在途旧 `/catalog` 读（模型改名前的旧名）经清缓存 generation 不得回填，下一次无 refresh 读取得到新名。 |
| App 未知分类/清除显示名 | `dsh-mobile-app/test/issue264_settings_dedicated_test.dart`：mutate 500/502/504/HTTP200 畸形体 → 冻结回读不自动重试；503 capability → 已知失败、保留草稿可重试；清除显示名确认 diff/提示明确恢复继承/默认且提交 payload 不含 name；既有 10 项 + 英文 320dp/2.0x/深色与 issue263 回归保持通过。 |
| 文档/注释 | 用户手册模型/Agent 段落与文件头/分区注释更新为“按证明可写/只读”；docs/03 §6.45.1、§6.41 注、docs/05 §6.17、docs/02 同步；未改 docs/adr/CONTEXT/docs/agents/docs/design/历史/版本/CHANGELOG。 |

### 6.18 #265 C1 权限默认/Creator/官方卡片安全字段/entry 启停/第三方 schema 入口

| 范围 | 自动化证据 |
|---|---|
| 权限默认 `permission.defaultPreset` | `test/host-settings-dedicated.test.mjs`：独立 `setPermissionDefault` 目标/动作与 Agent 默认 targetId 不同；`value:{}` + 公开 `defaultPreset` getter/catalog 有效默认 `workspace-write` 可写，choices 含 sandbox/approval、`values` 区分 effective/stored，prepare diff 含 beforeEffect/afterEffect；GET→prepare→mutate 只写 `permission.defaultPreset`、不写 `agent-preset-registry`、审计 `source=mobileDedicated`/字段 `defaultPreset` 不含值；跨动作 targetId 互用 409 `target-changed` 零写；同名变权（resolved sandbox/approval 变化）旧目标 409 `target-changed` 零写；`storedDefaultId` 投影门禁：Agent/权限在身份不可信、代际歧义、hidden/非普通 role schema、服务 forbidden 下均返回 `null` 且原始响应不出现合法形状敏感哨兵（正向仍显示 stored/effective）；显式 stored `defaultPreset` 与服务有效默认不一致 `default-effective-unproven` 只读零写；stored 非字符串、隐藏 schema、缺 permission entry、缺 getter/resolve、getter 与 catalog 不一致、空/重复/缺候选、权限错误 `permission-presets-forbidden` 仅权限目标只读；Agent roster 权限拒绝时 GET 200（agentDefault 只读 `agent-presets-forbidden`）且权限目标仍独立可写。 |
| Creator 能力 | 同文件：候选有未损坏 `cordis` + `resolve/mount` + `agents.create` → `creator.available=true,presetId="cordis"` 且 GET 不创建会话；缺 `mount` → `new-session-unavailable`；`cordis` 损坏 → `cordis-unavailable`。Flutter `test/issue264_settings_dedicated_test.dart`：按钮仅在有证明时显示，打开/提交前复核，点击仅打开新建会话弹层（不自动创建/发送、不改默认）；权限卡脱离 Agent roster 独立渲染（roster unavailable/离线错误时权限仍可操作）；dedicated GET 401/403 显式鉴权/无权限提示不吞为不支持；英文/320dp/2.0x/深色权限语义标签与按钮无溢出（共 16 项通过）。 |
| 官方插件卡片安全字段（C1；C3 扩展见 §6.21） | Node 同文件：`GET .../official-cards` C1 初始 6 个白名单字段目标（web-search model/maxTokens、subagent maxDepth/maxActiveSubagents、agent-loop maxParallelToolCalls、action-cards enabled），不泄漏内部 ns/baseURL/secret/ref；逐字段 prepare（强确认/差异）→ mutate（独立 ns/路径/值），保留隐藏兄弟与 secret；弱确认 403、错型/越界/同值/坏目标 422/409 零写；模型 ID 拒绝 URL/`..` 路径段 422；缺 entry/包名不符/对应 source bundle 未启动 → `write-identity-unproven` 只读且 `value:null`、敏感当前值哨兵不出现在响应；缺行 `settings-unavailable`，隐藏/错类型 schema `schema-unverified` 且 `value:null`、哨兵不泄漏，坏当前值 `field-unavailable`，不可写 `settings-not-writable`；写后审计静态路径模板/无 secret/URL/值。Flutter `test/issue265_settings_plugin_writes_test.dart`：卡片内逐字段修改、确认差异/强确认、版本/目标更新后回显、本地越界不发 prepare；mutate 500、503 `outcome-unknown`/`result:unknown` 与 ClientException 网络异常均冻结、禁用保存、回读目标（GET 次数增加）、不自动重试，刷新按钮关闭弹层重载；只读字段显示原因、Shell 无目标只读摘要；官方目标 403 显式无权限提示不吞成只读摘要。 |
| Plugins entry 级启停 | Node `test/plugin-install-update.test.mjs`：GET/POST 共用授权（独立 entry、moduleName/enabled/patchId 与运行态一致、非当前/受保护/歧义/bundle 覆盖），GET 各只读原因（management-required/entry-identity-mismatch/entry-state-mismatch/entry-toggle-unavailable）；POST 严格未知键 400、缺 confirm 400、非法 expectedEnabled/entryId/enabled 400、expectedEnabled 漂移 409 entry-state-changed、同态 409 entry-state-unchanged、同 entry 在途 409 entry-toggle-in-progress、bundle 覆盖 409 entry-bundle-managed、manager 重复行 409 entry-ambiguous、运行态漂移/身份不符/受保护/当前拒绝零调用；正常停用调 `setPluginEnabled` 透传 restartRequired；宿主 `application:overridden` → status overridden 非 succeeded/restartRequired=false，未知枚举 → failed + unknown-application + outcomeUnknown，bundle toggle 同样验证；旧宿主只读 + 409 `plugin-manager-unavailable`。Flutter 同新测试：独立配置条目在三 Tab 上方可见，详情开关先确认并发送 expectedEnabled+confirm，成功后展示停用结果；`overridden` 显示“已保存但被更高优先级覆盖，未生效”，不显示已停用/重启提示。 |
| 第三方插件 schema 入口 | Server `host-settings-v2` namespace/item/view 新增 `builtin`（既有 98 项 v2/write 测试通过）；Flutter `test/issue245_host_settings_v2_test.dart`：`thirdPartyOnly:true` 标题/提示、`autoGenerate:false` 第三方命名空间保留、内置/专用/桌面页排除、不渲染 React 页；`test/issue265_settings_plugin_writes_test.dart` 与 `test/issue263_dsh_settings_center_test.dart`：Plugins 按钮与设置中心高级入口均可打开 `HostSettingsV2Screen`。 |
| 回归/文档 | 定向 Node 套件（dedicated 24、dsh-settings-center、plugin-inventory、plugin-install-update、host-settings-v2/write、endpoint-registration）；Flutter issue264 14/issue263 17/issue245 18/issue265 2 + 既有插件用例；docs/03 §6.45/6.46、docs/07、docs/02 同步；未改 docs/adr/CONTEXT/docs/agents/docs/design/历史/版本/CHANGELOG。 |


### 6.19 #266 C2a 模型 provider 配置补全（复核修复版）

| 范围 | 自动化证据 |
|---|---|
| 真实 schema 投影/动作解耦/当前值门禁 | `test/host-settings-dedicated.test.mjs`（fixture `test/fixtures/dsh-030-rc4-provider-schema.json`，真实 `union/const/object` 分支；pi-ai `THINKING_LEVELS` 7 值含 `max`）：GET 投影 `apiBaseOrigin/reasoning choices/retry values+editable+invalid+mode/nativeAuthMayApply`；models schema 失败/继承时 `canWrite` 仍可因 editProvider/delete 为 true，但不含 `editModels`、不投影 models、给 `modelsReason`；只读身份/schema 失败无 targetId。非法当前值门禁：reasoning 对象/异常字符串、retry maxRetries 对象/字符串/999/NaN、backoff 对象、retryPolicy 非法字符串、嵌套 backoff 隐藏均不进 editable/diff、raw 不回显隐藏对象/异常值、提交 422 `reasoning-current-invalid`/`retry-current-invalid`/`retry-unproven` 且无 diff。 |
| editProvider / baseURL 同源 | 同文件：真实 const 枚举 reasoning 成功、`retry.mode` 切换 422 `mode-change-unsupported`，normal 分支 maxRetries + backoff 定点写保留未知兄弟，审计静态模板；真实 pi-ai schema 的 opencode-go 同源 path 变更保留 apiKeyEnv/隐藏兄弟/兄弟 provider，prepare 不回显旧 path；异源 `https://evil.example` 与 http/userinfo/query/fragment/IP/localhost/尾点/metadata/`..`/`@` 全部 422 零写，密钥引用不变；当前 baseURL 非法/未证明不产出 diff；旧伪造普通 string schema 的 reasoning/retry 明确 `*-unproven`。 |
| 真实 retry 分支 | 同文件：真实 schema 隐藏 reasoningEffort/retry.maxRetries → 不投影且提交 reasoning-unproven/retry.maxRetries retry-unproven；当前 always 分支不开放 maxRetries（retry-unproven），backoff 可写，mode 只读不可切换；CAS 冲突 409+latest view；editProvider unknown 503 result unknown 审计 unknown 且同 requestId 重放不二次写。 |
| 目录默认端点添加 / custom 关闭（C2a 历史；C4a 见 §6.22） | 同文件：`kind:"custom"` 恒只读 `custom-provider-disabled` 无 targetId；`addCustomProvider` 动作 400 malformed 零写；目录模板保留 `declared/defaultBaseURL/nativeAuth` 白名单字段；catalog 只接受 `{models}`，任意 `baseURL`/apiKeyEnv 400；仅 `defaultBaseURL` 或受信规则官方默认端点安全可证明时开放，无效/均缺失只读 `default-endpoint-unavailable`；**DeepSeek 真实目录注册不传 defaultBaseURL 时回退受信规则 `https://api.deepseek.com/anthropic` 并可添加**（nativeAuth 提示保留）；写入精确默认端点+models、无 apiKeyEnv、保留兄弟；diff `defaultEndpoint/credentialRefWritten:false/nativeAuthMayApply`；声明 nativeAuth 的 ambient key provider 仅默认端点可添加，跨源编辑 422 零写且不写 apiKeyEnv；真实目录 `declared:true`（适配器声明自定义路由）模板新增→刷新→删除闭环，`declared:false/缺省` 刷新后仍内置不可删；`nativeAuthMayApply` 纳入目标摘要/stateDigest。 |
| deleteProvider / 默认/依赖 | 同文件：删除仅 unset 配置实例、兄弟/隐藏字段保留、不调用 credentials 服务（describe/set/unset 探针零调用）、diff `credentialsRetained:true`、审计 providers.* unset；内置 `provider-builtin`；默认显式目标 `provider-default`；默认返回 undefined/null/{known:false}/旧字符串/抛错均 `default-provider-unproven` 零写，仅显式 `{known:true,provider:null|other}` 可删；深层嵌套>8 层引用与 key 引用均 fail-closed `provider-in-use`；prepare 后默认变目标或新增依赖，mutate 锁内重验 422 零写。 |
| 协议/审计模板 | 同文件：跨 action 409 target-changed（add 模板 editModels）、关闭动作 400；旧 `/llm-providers` POST/probe、`/defaults` 409 dedicated-write-disabled；通用 v2 非 200；editProvider 早期 epoch 拒绝审计模板为 `baseURL`/`reasoningEffort`/`retryPolicy`（不是 models:set）；delete 早期拒绝模板 `providers.*:unset`；目录模板 prepare 后外部创建同 profile → mutate 409 target-changed 零写。 |
| Flutter App | `dsh-mobile-app/test/issue264_settings_dedicated_test.dart`（27 项）：编辑配置同源 baseURL+retry 确认/请求体无 ns/path/ref；添加弹层 custom 只读原因、目录默认端点+原生认证提示、无 baseURL 输入、payload 仅 models；无任何可写模板时隐藏添加按钮并显示说明；删除确认含凭据保留提示与空 deleteProvider；**409 只保留用户实际修改过的 baseURL/reasoning/retry，未修改的预填 reasoning/retry 更新为最新 view 基线且不作为草稿提交**；已修改 reasoning 不在新 choices 内时保留草稿但本地拒绝提交并提示重选；HTTP200 非 applied 不关闭、冻结保存、回读、不自动重试；删除 prepare 409 回读新目标并展示、mutate unknown 回读并展示冻结不自动重试；英文/320dp/2.0x/深色覆盖添加/编辑/删除与确认弹层无溢出。 |
| 未交付/边界 | 自定义 provider 新增、API Key/凭据写入与 T10、模型发现/probe、跨源 baseURL/任意新域名/代理、DNS 解析/重定向验证、第三方自定义 React 页面均未做/不承诺；URL 主机尾点直接拒绝；真实宿主端到端、真机、LAN/TLS、软键盘/TalkBack/截图未验证。 |

### 6.20 #267 C2b 模型 API Key 只写替换/清除

| 范围 | 自动化证据 |
|---|---|
| DeepSeek 官方 key | `test/host-settings-dedicated.test.mjs`（C2b）：默认/缺省 apiKeyEnv 可写；自定义 ref 只读 `credential-ref-custom` 且 403；GET/preflight/commit/审计均不回显 ref/密钥；只写 `credentials.set/unset` 各一次、不调用 settings.mutate（无配置 CAS）；预检不含密钥值、取消/强确认、独立清除确认；env ambient 不可 unset（仅 file）、set 覆盖 ambient 返回 `overriddenAmbient` 与风险 `credential-ambient-overridden`；清除 file 后回落 env 时 `fallbackRemaining:true` 且回读 configured=true/canUnset=false。 |
| pi-ai 目录 provider | 同文件：派生 `deriveKeyRef`（大写非字母数字转 `_` + `_API_KEY`）已有 ref 时 set/unset 只写凭据；`apiKeyEnv` 缺省时 key 只读 `credential-ref-missing` 且 preflight 422 不写 key；`bindCredentialRef`（payload 空）经既有配置 CAS/强确认写派生 ref（回显无 ref，失败/409 不继续写 key），绑定后 GET `key.canSet:true` 再单独写 key；自定义 ref/非目录合成/declared:true 目录路由只读 (`credential-ref-custom`/`credential-provider-unverified`)。 |
| 共享引用/凭据来源 | 同文件：web-deepseek-api 等其它行共享 ref → GET/preflight `credential-shared-ref` 零写；credential-ref 值被改为对象/扫描不可证明 → `credential-shared-unconfirmed` fail-closed 且 raw 不回显对象；无 credentials 服务/describe 异常/不可写（writable:false）/未知来源（`vault`）分别只读并 403/503 零写。 |
| 目标/票/请求/未知 | 同文件：预检后 revision 变更 → 409 revision-conflict；apiKeyEnv 变更 → 409 target-changed；均零写且无密钥回显；预检携带 value 400；review/错误票 403 confirmation-required；票单次使用，过期 409 ticket-expired；同 requestId 不同值 409 request-reused、同值重放回摘要不二次写；写入抛错 503 outcome-unknown/result unknown，审计 unknown，重放不二次调用 credentials.set。 |
| 安全传输/能力 | 同文件：LAN 明文默认 GET `credentialWrite {available:false,reason:"insecure-transport",optedIn:false,secureTransport:false}` 且 preflight 403；仅 `runtime.allowInsecureSecretWrites:true` 显式 opt-in 后可用，`riskReasons` 含 `insecure-transport`，App 显示风险横幅/确认；响应及审计无密钥/ref/掩码/摘要。 |
| 传输边界/不做的范围 | 同文件：credential 路由 GET 405、错误 token 401、非 JSON 415、重复 JSON 键 400；`/llm-providers` POST、`/llm-providers/probe` POST、`/defaults` POST 仍 409；通用 `/host-settings/v2/prepare` 非 200、`/host-settings/v2/credential` 不接受模型专页 ns；`addTargets` custom 只读且 `addCustomProvider` 仍 400（C4a 前历史；C4a 见 §6.22）；旧路由/旁路无写。 |
| Flutter App | `dsh-mobile-app/test/issue264_settings_dedicated_test.dart` C2b 7 项（合计 34 项通过）：输入初始为空/留空禁用保存、预检无值、取消/确认后清空、替换/独立清除确认与状态回读；LAN opt-in 风险横幅与确认文案、只读原因不显示输入/写按钮；缺省 apiKeyEnv 绑定按钮→配置 CAS（无凭据写）→出现输入→再写 key，绑定未知冻结/不写 key；密钥写入未知/HTTP200 非 applied 清空输入、冻结、不自动重试且不误报成功；英文/320dp/2.0x/深色 API Key 卡片/风险横幅/替换与清除确认弹层无溢出；**共享内置警告/确认、refreshRequired 不显示已设置、403 业务码优先于无权限兜底、invalid-value 仅密钥上下文**、ambient 覆盖确认说明、action→effect 不符按未确认冻结、bind `sharedBuiltinConsumers/Kinds` 警告。 |
| 复核修复：受控共享/占用/风险票/严格回读/无审计预检/规范化 | 同文件：真实 `web-search-deepseek` 行 + 可信 configEditor 证明时官方 DeepSeek `key.canSet:true` 且 `sharedBuiltinConsumers:1 / sharedBuiltinKinds:["web-search-deepseek"]`、预检/最终 `riskReasons` 含 `shared-builtin-credential`、set/unset 共享成功且审计/响应无 ref/密钥；无信任证明/自定义消费者/隐藏引用/重复 ns/未知容器/非法 ref 值 → `credential-shared-ref` 或 `credential-shared-unconfirmed` fail-closed，无票预检拒绝审计 0 条；reader 跳过（dedicated ns）时 schema 仍发现受控共享；绑定占用 prepare 403 零配置写/无审计，prepare 后新增占用锁内 mutate 403 审计拒绝零写；票绑定风险/来源/共享/传输（missing→env、无共享→共享、loopback→opt-in LAN）变化 → 403 `confirmation-required` 零写；malformed describe GET unknown/`credential-state-unknown`、预检 503 无审计；写后 describe 抛错/未知来源 → configured null、refreshRequired、不断言 fallback；映射漂移 refreshRequired；normalizeApiKey 外围空白 trim、内部空白/控制/非 ASCII/超长 422 invalid-value 零写无回显。 |
| 最终复核：真实 web-search 投影不完整/旧宿主/App 语义 | `test/host-settings-dedicated.test.mjs`：使用真实 DSH 0.3.0-rc.4 `web-search-deepseek` `Config.toJSON()` fixture 与真实默认值（含 baseURL/apiVersion，reader `complete:false`）及真实 configEditor 行：官方 DeepSeek 可写且 `sharedBuiltinConsumers:1/sharedBuiltinKinds:["web-search-deepseek"]`、风险含 `shared-builtin-credential`，pi-ai `opencode-go` 可绑定并写；非 dedicated reader 不完整不单独 fatal（schema 已加固扫描），reader 仅完整命名空间交叉校验；schema 无法证明、重复 ns、隐藏/非法/未知容器仍拒绝。`test/host-compat-model-credentials.test.mjs`：模拟旧宿主 `dsh-credentials` 缺 `normalizeApiKey` 导出，`lib/index.js` 可加载且本地 `normalizeModelApiKey` 等价（trim/可见 ASCII/长度）。App C2b：ambient 覆盖确认说明、成功响应 action→effect 不匹配按未确认未知冻结刷新不重试、绑定 diff 共享警告断言、refreshRequired 不显示已设置成功、403 业务码优先、invalid-value 仅密钥上下文。 |
| 未交付/边界（C2b 历史） | 自定义 provider 添加当时仍关闭（C4a 见 §6.22）；模型发现/probe、通用设置宿主行写、第三方自定义 React 页面、市场索引写未做；真实宿主凭据存储/真机/LAN/TLS/剪贴板/TalkBack/软键盘未验证；不推送/不建 PR。 |

### 6.21 #268 C3 通用设置宿主行 + 官方卡片 Shell/Session Log

| 范围 | 自动化证据 |
|---|---|
| 官方卡片真实 schema/策略 | `test/host-settings-dedicated.test.mjs` C3 用例（fixture `test/fixtures/dsh-030-rc4-c3-schemas.json`，真实 bash-local/pwsh-local static Config、session-log/ui-settings Config.toJSON）：12 个字段中 Shell 四项、Session Log enabled、general code-work-view 按身份/包/source/started bundle/PatchIndex/schema 证明可写；写 bash/pwsh timeout/maxOutput、session-log enabled、general code-work-view 后 settings 与 `/dsh-settings/general` 行值反映；通用页 readOnly:true 摘要保持。 |
| 类型/范围/只读/负例 | 同文件：Shell `timeoutMs`/`maxOutputBytes` 字符串/0/负数/超 2147483647/1e12 越界拒绝；Session Log/general 非布尔拒绝；无变更 422；隐藏 schema → schema-unverified 且 value:null；缺 entry/错包/未启动 source → write-identity-unproven；未登记 Shell 字段（maxTimeoutMs/graceMs/cwd）无目标；错误 payload/未知目标/跨字段拒绝；旧 `/defaults`、`/llm-providers` POST/probe、通用 v2 prepare 模型/Shell 字段保持非 200，零写。 |
| Flutter 官方卡片 | `dsh-mobile-app/test/issue265_settings_plugin_writes_test.dart` C3 用例：Shell timeout 数值编辑（60000→90000）确认/请求 targetId/payload、Session Log 开关 false 确认、只读 pwsh 字段原因、Editable 徽标；英文/320dp/2.0x/深色无溢出；既有未知/403/entry 启停回归通过。 |
| Flutter 通用设置 | `dsh-mobile-app/test/issue264_settings_dedicated_test.dart` C3 用例：code-work-view/session-log-upload 行打开开关弹层→保存→强确认→提交 `setOfficialCardField`→通用页回读；只读原因不显示编辑；409 刷新最新值/revision 保留开关草稿后重试成功；unknown 冻结开关/保存、不自动重试、不显示新值；default-permission 深链 Agent 预设权限位置；dsh-version 只读；英文/320dp/2.0x/深色只读原因无溢出。 |
| 复核修复：弹层窄屏/深链滚动/鉴权错误/小数/上限提示 | `issue264`：通用开关弹层在真实 modal 路由 2.0x（platformDispatcher）+ 英文/320dp/深色下无溢出、保存按钮视口内可点、确认文案；default-permission 异步加载完成后 post-frame 滚动权限卡进入 320dp/2x 视口；专用 GET 401/403/404/405/500 分别显示权限/重新扫码/不支持/读取失败原因且行只读不吞错。`issue265`：Shell `maxOutputBytes` 提交 1234.5（allowFloat，App double 解析）、timeout 编辑/确认提示 maxTimeoutMs clamp；Node C3 验证 allowFloat/整数拒小数、同一审计记录内 ns/path 匹配。 |
| 未交付/边界 | 模型发现/probe、自定义 provider 添加、第三方自定义 React 页面、市场索引写、任意未登记字段、旧 `/defaults`/`/llm-providers` 写/探测、通用旁路专页均未开放；真实宿主端到端/真机/LAN/TLS/软键盘/截图未验证。 |

### 6.22 #269 C4a 自定义 provider 添加（服务端生成 id/ref；不含模型发现/第三方 React）

| 范围 | 自动化证据 |
|---|---|
| 真实 schema/身份/模板 | `test/fixtures/dsh-040rc1-provider-schema.json`（DSH 0.4.0-rc.1 `dsh-llm-pi-ai` Config.toJSON，含 `api` union const 4 协议）；`host-settings-dedicated.test.mjs` C4a：0.4 schema 模板可写、协议取 schema∩白名单；0.3 缺 api → `custom-api-unproven`；api 非法 const/hidden/非 const → `custom-api-unproven`；displayName hidden/缺 models → `custom-schema-unproven`；凭据服务缺 `listRecords` → `credential-service-unavailable`；无客户端 id/ref/key 字段。 |
| 字段/URL/私网静态负例 | 同文件：额外键 provider/id/apiKeyEnv/ref/apiKey/headers/compat/retryPolicy/transport/ns 等 400 malformed；displayName 空/控制/超长/缺失；api 缺失/类型/未知；baseURL http/userinfo/query/fragment/IP/169.254/metadata/localhost/尾点/`..`/原始`%`/`//`/`:8443` 逐项 422；models 空/101/重复/非法 id/未知字段；零写、响应不含 ref。 |
| 生成/碰撞/锁内漂移 | 同文件：目录/配置 id 占用时 8 次重生仍不干净 → 503 capability-unavailable；首次 id 占用后重生成功；ref 被环境/记录占用或同名 `llm-pi-ai/<id>` record → 重生；prepare 后锁内 records/id/ref 被占用 → 403 credential-shared-ref / 409 target-changed 零写；配置写异常 → 503 unknown + 审计 unknown 且不写 key。 |
| 配置/凭据分离与删除 | 同文件：add diff 含 provider/api/apiBase/staticDestinationOnly 等、`credentialRefWritten:true` 但无 ref/key；profile 精确 5 字段（api/baseURL/displayName/apiKeyEnv 派生 ref/models），保留兄弟；审计 `providers.*` + `providers.*.apiKeyEnv`；GET 目标 `kind:"custom"`、key missing；key 预检/提交含 `custom-provider-credential` 风险、只 credentials.set/unset 不 settings.mutate；ambient env → GET 只读 + 403 credential-ambient-present 无覆盖；共享 ref → GET/预检只读拒绝；删除 `credentialsRetained:true` 不删 key、新加不复用 id/ref。 |
| Flutter | `issue264_settings_dedicated_test.dart` C4a：自定义表单（displayName/api/baseURL/models/可选 API Key）无 Provider ID；配置 payload 仅 4 键、不含 key/ref/apiKeyEnv；强确认显示完整 URL/静态-only/DNS/重定向警告；填写 key 后独立预检+强确认+提交；留空不调 credential；key 403 ambient 部分成功、key unknown 冻结不重试、配置 unknown 不进入 key 流程且清空；英文/320dp/2.0x/深色无溢出；既有 C2a/C2b/C3 回归。 |
| 复核修复（P1/P2/P3/P4） | `host-settings-dedicated.test.mjs`：真实目录 `declared:true` custom route GET key.canSet:true + preflight/commit + ambient/共享拒绝；add 成功回读新 target view（失败才 refreshRequired）；真实目录 declared custom 删除、默认/引用拒绝、editModels、同源改址/跨源拒绝；add 专属票弱确认/过期/同 requestId 重放/异 payload/跨目标/跨 action/篡改 payload 零写；apiKeyEnv 改/删 key 只读 credential-ref-custom + 旧目标 409 target-changed；候选 credentials.describe/listRecords 异常/畸形 503 credential-service-unavailable 零写；URL 规范化精确 200+https://api.example.com/v1。`issue264`：可选 key 配置 applied 但响应缺 provider id → 部分成功提示不写 key/不静默成功；删除确认含「建议先在详情页清除 API Key」。 |
| 未交付/边界 | 不扩展模型发现/probe、第三方自定义 React 页面、市场索引写、账户/远程登录配对、旧 `/defaults`/`/llm-providers` 写/探测；不证明 DNS/重定向/实际出口；不承诺真实 0.4.0 宿主/真机/LAN/TLS 验收；不推/不建 PR。 |

### 6.23 #270 C4b 目录离线候选发现（catalog-inventory）

| 范围 | 自动化证据 |
|---|---|
| 离线正例/鉴权/零副作用 | `test/host-settings-dedicated.test.mjs` C4b：GET/HEAD 显式 token（无 token 401、POST 405）、no-store、连续读取触发 429 rate-limited/retry-after（不写/不额外发现）；仅调用一次 `discoverModels("llm-pi-ai",{provider},signal)`，请求键仅 `provider`，无 baseURL/apiKey/api/headers；结果仅 id/name 去重（丢弃 contextWindow 等）；`globalThis.fetch` 零调用、credentials describe/calls 零调用、settings.mutate 零调用、审计零记录；旧 `/llm-providers` POST、`/llm-providers/probe`、`/defaults` 409、通用旁路非 200、旧 GET 列表不含候选。 |
| 负例/目录/结果形态/超时/上限 | 同文件：非法/缺失/超长/空格/斜杠 providerId、额外 baseURL/apiKey 参数 400 且不发现；declared:true custom、非 pi-ai 规则 deepseek、未知 provider 404 不调用；目录抛错 → 503 capability-unavailable；宿主缺 `discoverModels` → 200 空 + discovery-unavailable；抛错/非数组 → 200 空 + catalog-unavailable 且不回显原始错误；真实混合形态（`~anthropic/...`、`@cf/...`、null、合法 id、重复 id、非法 name 类型）→ 跳过非法项、合法项保留、truncated:true、不泄露被跳过 ID；全非法（Cloudflare/`~` 形态）→ 空候选 + truncated:true + reason catalog-unavailable；真正空数组 → 空候选 + truncated:false 无 reason；205 项 → 200 项 + truncated；中文长名使响应超 64KiB → 截断后 UTF-8 ≤65536 且 truncated；宿主挂起 → ~3s 超时返回空 + catalog-unavailable、signal 被 abort。 |
| GET /models 元数据 | 同文件：catalog 可信 pi-ai 已配置/添加模板 → `kind:catalog` + `discovery.mode:catalog-inventory`；custom/declared/未匹配可信规则的 declared:true → kind custom + desktop-only reason network-discovery-unproven；非 pi-ai catalog → unavailable；宿主缺 discoverModels → catalog unavailable、custom 仍 desktop-only；元数据不改 actions/targetId/revision，不泄漏 secret-path/apiKeyEnv。 |
| Flutter | `dsh-mobile-app/test/issue264_settings_dedicated_test.dart` C4b：英文/320dp/2x/深色添加模板自定义/目录切换——custom 仅电脑端说明无获取按钮；目录模板打开候选弹层，搜索过滤、全选、确认仅加入草稿（prepare/mutate 为空）、保存 payload 仅 models 并强确认；已配置目录 provider 编辑候选仅加入草稿、旧模型排除、保存仍 editModels 强确认/CAS；custom/declared 编辑弹层无按钮、显示只读/电脑端说明且候选端点不再调用；失败/空候选显示稳定提示、保留手输、不自动重试；200 空候选带 reason catalog-unavailable 显示“暂未取得”+手动重试，真正空候选显示“暂无候选”；手输模型占用 100 上限时候选可新增数为 99（已选 0/99）。 |
| 未交付/边界 | 不开放自定义/declared 联网发现或连接测试；不自动保存；不扩展第三方 React/市场索引/账户远程；真实宿主 0.4.0/真机/LAN/TLS/软键盘未验证。 |

### 6.23 #272 删除插件自更新，插件更新统一使用 DSH 本体更新

| 范围 | 自动化证据 |
|---|---|
| 宿主 410 兼容与鉴权 | `test/app-alignment-routes.test.mjs`：`/plugin-update/check`（GET/POST，含 checkId）、`prepare`、`log`、`POST /plugin-update` 合法方法均 `410 plugin-update-removed`；未认证 401、非法方法 405；畸形/非 JSON body 仍 410（不进入 400 解析）；410 不创建事务/锁文件；通过打桩 `globalThis.fetch` 断言 bootstrap + diagnostics 各无出网/更新检查。`test/endpoint-registration.test.mjs`：四条路由仍登记且全部 `auth:"required"`，方法不变。 |
| bootstrap/diagnostics 标记与 health | `test/app-alignment-routes.test.mjs`：`bootstrap.pluginUpdate` 与 `diagnostics.checks.pluginUpdate` 均为 `{state:"disabled",reason:"plugin-update-removed",canSelfUpdate:false}`，`updateTarget:null`、`checks.updateTarget:"none"`。`test/app-carrier-routes.test.mjs`：旧失败事务文件不影响 `currentReleaseHealth`（confirmed），响应无 `transaction`；bootstrap 四字段/投影不变；App 固定发布/当前发布/匿名下载用例保留。 |
| 当前插件保护与升级（#272 → #279） | `test/plugin-install-update.test.mjs`：清单 current registry `management.canUpdate:true`、current Git 仍 `false`；`POST /plugin-inventory/update` 对 current 允许并取 mutation 锁、调用 `manager.updateBundle`（校验 name/version/requestId），进行中再请求 409 busy、settle 后锁释放且后续 mutation 可进入；success/failed/restart-required 各路径 settle 后锁均释放；旧 opId 在新 harness 查询 404；未认证仍 401；`install {name}` 对 current 仍 409 且零锁。`test/plugin-inventory-any-spec.test.mjs`：`inspect` 仅对真实宿主 `already-installed` 拒绝的当前插件 409（零 `installBundle`/零锁）；`install {spec}` 对该 `already-installed` 拒绝与 mock `accepted + name=当前包名` 均 409 且零 `installBundle`/零 mutation lock；`install {name}` 当前插件 409 零 `installBundle`/零锁；git/旧宿主无法解析包名时不臆造拦截，非当前插件 already-installed 保持原语义（残余风险见 docs/09 §2.8）。`test/plugin-inventory.test.mjs`：current 标记与清单语义，旧断言消息更新为“当前连接插件非 registry 来源仍不可手机升级”。App 当前插件检查/升级/兼容与全部 #279 用例见 §6.26。 |
| 共享锁与旧事务核对 | `test/plugin-mutation-concurrency.test.mjs`：保留两手机安装/升级/卸载互斥、重启遗留锁（无事务证据 fail-closed；旧事务终态才释放，非终态仍 fail-closed）、409 稳定与幽灵记录、本进程遗留锁回收。`test/plugin-mutation-lock.test.mjs`：原子准入、身份、恢复步骤与终态结算；自更新控制器专用用例已删除。 |
| Web 插件页 | `test/qr-client-payload.test.mjs`：保留连接二维码/下载卡/`buildSectionModel`；断言 `lib/client.js` 无 `/plugin-update`、无 `电脑端插件更新`、无 `pluginUpdatePane`，且自更新导出已不存在。 |
| App 门禁/安装/APK 更新 | `test/update_gate_recheck_test.dart`：release 缺失/候选不匹配 → `plugin-release-unconfirmed`；内容不符 → `plugin-content-mismatch`；health confirmed/旧宿主缺失允许，waiting/failed/运行内容不符/实例不符（含客户端实例为空但 host 实例非空）→ `plugin-health-unconfirmed`；忽略旧宿主 `pluginUpdate` 的 update-available；下载前 refresh 失败或内容变化时拒绝 installer；候选无内嵌 release 时门禁与安装共用 `currentRelease` 解析；门禁/缺少固定发布文案英文走 L10n；旧宿主无 health 仍可安装。`test/store_update_http_test.dart`：自动检查候选/10 秒节流、刷新后门禁复核安装、401 复核提示、已到目标版本清过期候选、旧宿主 `/update/manifest` 兜底。`test/issue236_update_hash_test.dart`：同版本内容哈希判定、安装前 hash 读取边界、自动检查与 RootScreen 触发接线保留。`test/update_source_wiring_test.dart` / `update_auth_error_test.dart` / `update_download_http_test.dart`：固定发布地址、旧宿主清单、认证失败分类与下载/安装前复核回归。 |
| 对齐/门禁文案与窄屏 | `test/issue272_alignment_copy_test.dart`：首页 pluginOutdated 横幅中/英 320dp + 2.0x + 深色不截断（`maxLines:null`、无 ellipsis）且无溢出；设置页版本尾注英文指向电脑端 DSH 插件页；旧「电脑上更新插件并重启」文案消失。`test/issue146_plugin_install_update_test.dart`：旧宿主/无探针当前插件兼容只读提示英文/320dp/2.0x/深色无 RenderFlex 溢出，并断言旧宿主详情不显示“升级会先卸载”影响提示、官方插件卡片不可用分支可见且在 2.0x/深色无溢出。`test/issue175_plugin_spec_install_test.dart`：当前插件手动安装/预校验 409 映射为「当前连接插件不支持手动安装；如需升级请回插件详情使用检查更新」（中英），不显示去详情升级。 |
| 重启能力保留 | `test/host-restart.test.mjs`：`detectRestartForm` 平台/systemd/环境/命令行/选项值边界；`isDshWebCommandLine`/`respawnCommandOf`；`buildRestartScript` systemd/前台 respawn/unsupported；`runRestart` 注入 spawn、unref 与失败分类。`test/plugin-mutation-lock.test.mjs` 旧版监督器 scope 遗留锁仍按进程身份查询/释放。 |
| 文档与兼容 | `docs/03-api.md` §3.1/§6.25/§6.26/§6.28/§6.28.1，`docs/09-compatibility.md` §2.8 新旧矩阵与 install spec 残余，`docs/02-architecture.md` §14，`docs/07-user-manual.md` 插件本体更新说明（配对载体落位未真机验证）。 |
| 未验证/边界 | 真实 DSH 0.4 桌面「插件」页 `updateBundle`、carrier 可选依赖随 DSH 更新落位、真实宿主/App 旧组合端到端、Android 真机升级配对与旧 App 历史 journal 超时行为未实测；旧 App 兼容残余与 install spec 无法解析包名风险记录于 `docs/09` §2.8。 |

### 6.24 #275 上游回合四项修复（用量缓存 scope / inherited-prefix cause / 迁移归一 / 首连回滚）

| 范围 | 自动化证据 |
|---|---|
| #113 用量缓存账号 scope | `test/account-usage-multi-account.test.mjs`：Codex 账号切换/登出、OpenCode 账号停用使 60 秒快照/2 秒强刷防连点立即失效并重查；旧账号慢 in-flight 不回填新快照/不清空新请求；账号切换后 2 秒内强刷仍重查（lastForcedAt 已重置）；旧账号 A 先返回而新账号 B 仍在飞时，第三个 get 复用 B in-flight（A 的 finally 不清空 B）；Codex `accounts()` 抛错/非数组返回 null、OpenCode 设置不可读进入错误态摘要，缓存均 fail-closed 不返回旧快照；既有 TTL / 并发共享 / 来源级失败不缓存 / 账号级失败仍缓存回归通过。`accountUsageScope` 仅输出 64 位 SHA-256 摘要，不保存 OAuth/密钥原文。 |
| #20 inherited-prefix cause 链 | `test/dormant-session-read.test.mjs`：`/history` 与 `/send` 在顶层 seeded 与「`SESSION_QUERY_CORRUPT_SESSION` 包裹 seeded cause」两种错误下均走降级/配置事件恢复（surface/historyMode、model/agent preset 保持）；非 seeded 包裹 corrupt 仍 `500 session-corrupt` 且不调用 `readSurface`；`SESSION_QUERY_SESSION_NOT_FOUND` 即使带 seeded cause 仍优先 404；`test/dormant-subagent-model.test.mjs` 休眠配置/缓存回归通过。 |
| #99 迁移归一 | `dsh-mobile-app/test/connection_profile_test.dart`：旧 `dsh_mr_base` 含 `/m/`、`dsh_mr_urls` 含 `/m/`、`/mobile-remote/` 等路径时迁移后 `baseUrls` 去路径归一/去重、`path=/m`、`api.baseUrl/api.path` 正确，`stageSwitch` probe 实际请求仅 `https://a.example.com/m/api/bootstrap`（无 `/m/m`）；自定义旧路径 `/remote/` 且无 `dsh_mr_path` 时 `path=/remote`；空/不完整旧值保持 `empty`/`legacy-incomplete` 且旧字段保留。 |
| #99 首连回滚/过期探测 | 同文件：首连 `connectManual` probe 失败无档案/无 active/无 token 残留、重启仍干净且无 add txn marker；已有 active 的 `connectManual`/`editProfile` 探测失败保留旧档案/旧 token/Api/scope/generation，探测期间共享 `profiles` 不被临时替换；`stageSwitch`/`editProfile` 迟到探测在期间已有切换提交后以 `stale-switch` 拒绝，不覆盖新 active/token；`issue163_add_profile_transaction_test.dart` 新增崩溃窗口：switchNow 切换提交后、commit marker 未写前崩溃 → 重启修复识别已提交，保留档案/token/descriptor 并清 marker（再次 load 幂等）；commit marker 写失败 → 档案/token/marker、descriptor、Keystore active、Api token/baseUrl/path、ProfileNamespace scope 全部回滚，重启无残留且随后重试首连成功；既有 addProfile marker/回滚/并发与 `issue16_connection_race_test.dart`、`issue208_migration_write_result_test.dart` 回归通过。 |
| 文档与边界 | `docs/02-architecture.md` §12/§14、`docs/03-api.md` §3.5/§6.16、`docs/07-user-manual.md`、`docs/09-compatibility.md` §2.9 已同步；仅移植这 4 项，不含 #97/#60 等其它上游功能；未新增依赖。真实宿主账号切换 + 计时缓存端到端、真实 App 旧 prefs 真机迁移、真机网络探测失败/并发切换未在设备上实测。 |

### 6.25 #278 C+D Windows/macOS 原生句柄校验 + 配对保留可选 koffi

| 范围 | 自动化证据 |
|---|---|
| 原生句柄适配器（Linux 容器 fake koffi） | `test/image-handle.test.mjs`：Windows 路径拒绝矩阵（相对/UNC/`\\?\`/`\\.\`/ADS/设备名/尾点/尾空格/NUL）零 `CreateFileW`；`CreateFileW` flags（`GENERIC_READ`/`SHARE_READ`/`OPEN_EXISTING`/`OPEN_REPARSE_POINT`）与 `\\?\` 前缀、`GetFileType` 非磁盘、属性 `0x410`/信息失败均 EACCES 且 `CloseHandle`、大小 high/low（offset 32/36）计算、无效句柄不关闭；`GetFinalPathNameByHandleW` 去 `\\?\` 与 UNC/额外冒号/空/超界拒绝；`ReadFile` 字节数与失败；macOS `O_NOFOLLOW|O_NONBLOCK` flags、`fcntl(F_GETPATH)` 参数/解码、缺 `O_NOFOLLOW` 返回 null、fcntl 失败/空/无 NUL/非法 UTF-8 抛错；`buildNativeImageHandles` Linux 不加载 koffi、加载失败返回 null、darwin 按注入 fs 构造；`nativeImageHandles()` Linux 返回 null 且不 require 真实 koffi。 |
| verifier 原生分支与 fail-closed | `test/workspace-image.test.mjs`：#278 native 单参数 `openSync`、`pathOf` 校验、读满字节与 `closeSync`；native 缺失（`pathOf` 缺失或 `nativeHandles` 返回 null）501 且不 open；越界/扩展名/`consent once` 不一致/`session-directory` 目录不符/未知 scope → 403 且 close；open `EACCES`/`ELOOP`/`EPERM` → 403 无句柄，`ENOENT` → 404；非文件/空/超 8 MiB → 404/413；`pathOf` 失败 → 501；读失败/读空 → 404；部分读累加正确；所有成功/失败路径断言 `closeSync` 调用无泄漏。 |
| consent TOCTOU 与单 verifier | `test/workspace-image.test.mjs`：源码断言 consent 路由块不再出现 `statSync(realTarget)`/`readFileSync(realTarget)`，使用 `consent:{scope:"once",realPath:realTarget}` 调用 `openVerifiedWorkspaceImage`，记录 `realPath: verified.actualPath`、根判断 `dirname(realDir) === realDir`；Linux 现有真实临时文件 consent 用例（once/session-directory/过期/伪造/根拒绝/末级 symlink 415 预检）全部保留通过；原有 Linux 501 / 换链竞态 / FIFO / 超限 / 读空用例保留通过。 |
| `/session-image` 与 checkout roots 仍 Linux-only | `test/file-roots-routes.test.mjs`：临时将 `process.platform` 置为 `win32` 后 `checkoutRootsSupported()` 为 false、能力位不宣告、`/session-image` 返回 `503 file-roots-unavailable`；既有 Linux `/session-image` 图像读取/ETag/304/HEAD/类型限制用例与平台 fail-closed 用例保持通过；`lib/session/session-file-roots.js` 未改。 |
| D：lock/发布链保留可选依赖 | `test/prepare-release.test.mjs`：fixture `optionalDependencies` 同时含旧 carrier alias 与 `koffi:"3.5.1"`，`prepareRelease` 后 carrier alias 更新为 `npm:<name>@<version>-app` 且 `koffi` 原样保留；`npm-version-already-published` 失败原子性不丢 `koffi`；仓库 `package.json` optionalDependencies 含 carrier alias 与 `koffi:3.5.1`，`package-lock.json` 根 optionalDependencies 含 carrier 键与 `koffi:3.5.1`，且 lock carrier alias 与 **lock 自身 root version** 一致（`npm:<name>@<lock root version>-app`）；**不比较 live package.json 与 lock 的 version/alias**（`prepare-release.mjs` 只写 package.json/pubspec/CHANGELOG、不重写 lock，下次发版后两者允许不一致）。lock 含 `node_modules/koffi`（optional + hasInstallScript）与 `@koromix/koffi-{win32-x64,darwin-arm64,linux-x64}`。`test/npm-drill-projection.test.mjs`：`parsePnpmLockCarrierAlias` 对 optionalDependencies 同时含 `koffi: 3.5.1` 与 carrier alias 的 lock 片段仍通过；未搬 `lib/official-npm.js`/`tools/prepare-npm.mjs`，未改发布链合并逻辑。 |
| 文档与未验证 | `docs/02-architecture.md`、`docs/03-api.md` §6.19.12/§6.33、`docs/04-security.md`、`docs/07-user-manual.md`、`docs/09-compatibility.md`（含 §2.x #278 说明）已同步。**未验证**：真实 Windows `CreateFileW`/`GetFileInformationByHandle`/`GetFinalPathNameByHandleW`/`ReadFile` 与 Koffi 3.5.1 绑定、Windows 大小写/8.3/UNC/设备/ADS/junction/共享错误码；真实 macOS `fcntl(F_GETPATH)` 可变参数与 `O_NOFOLLOW`/UTF-8/APFS 路径、真实 `realpathSync.native` 与 native 路径完全一致；真实 `koffi` 可选依赖安装/平台包/安装脚本；真实 DSH 宿主进程端到端与真机 App。Linux 容器仅以 fake koffi/fake fs 验证，不得宣称 Windows/macOS 平台通过。 |

### 6.26 #279 恢复当前连接插件手机升级（断线重连 + 运行版本核对）

| 范围 | 自动化证据 |
|---|---|
| 宿主允许面与保留保护 | 定向 Node 实测：`test/plugin-install-update.test.mjs` 15 条、`plugin-inventory-any-spec.test.mjs` 26 条、`plugin-mutation-concurrency.test.mjs` 11 条、`plugin-mutation-lock.test.mjs` 10 条、`endpoint-registration.test.mjs` 15 条（5 文件共 77 条）；另 `plugin-inventory.test.mjs` 14 条、`plugin-update.test.mjs` 1 条均通过。覆盖：清单 current registry `management.canUpdate:true`；`POST /plugin-inventory/update` 对 current 取 profile mutation 锁并调用 `manager.updateBundle`（校验 name/version/requestId），返回 200；更新进行中第二个 mutation 409 busy；success/failed/restart-required settle 后锁释放，后续 mutation 可进入；旧 opId 在新 harness 查询 404；未认证 401；`install {name}` 对 current 409；`inspect` 仅对真实宿主 `already-installed` 拒绝的 current 409；`install {spec}` 对 `already-installed` 与 `accepted+name=当前包名` 均 409；均零 `installBundle`/零锁。未新增宿主端点/锁/持久化。 |
| App 入口与强确认 | `dsh-mobile-app/test/issue279_current_plugin_upgrade_test.dart`：确认框含先卸载/断线/每 10 秒/版本核对 vX 与“不要重复点击或操作其他插件”，默认焦点「取消」，取消零请求零定时器；320×640/2.0x/深色/英文确认框可滚动且不溢出；基线探测失败/畸形/8s 超时均不发 POST；基线版本==目标不发 POST、不记成功、刷新并使扫描失效；旧宿主 409 文案指向电脑端 DSH 插件页；旧宿主/无探针 current 只读兼容且旧宿主详情不显示“升级会先卸载”影响提示（`issue146`、`issue153` 更新后通过）；`Api.pluginRuntimeProbe` MockClient 单测覆盖 200 解析/401/403/500/超时/非 JSON/缺字段/仅 pid，且不吸收 Store 状态。 |
| 定时、单飞与版本判定 | 同文件：POST 未返回时 10s 探针仍启动；9s 不探测、10s 首次探测；默认探针 8s 超时（第 10 秒发出、18 秒无结论继续等待、20 秒再探测）；控制器单飞（在飞时 tick 跳过不排队）；5 分钟总限最终探测后 timeout；旧实例单次探测失败后恢复继续等待；新实例非目标/版本变化非目标 → 版本不符（显示实际/目标，不称回滚）；trim 后精确相等成功，大小写与 build metadata 不等不成功；401 认证失效、hostId 不同/显式连接切换停止等待，同宿主 baseUrl 轮换继续并成功；基线 `hostId` 非空而 200 缺 `hostId` 按无结论继续等待、不误判成功/不符；旧宿主 `pid` 变化但版本不变不算重载证据、继续等待到目标。 |
| POST 分类与无 HMR/op 提示 | 同文件：POST 4xx 立即失败停表；网络异常（无 status）继续等待；POST 200 无 opId/operation 显示成功也不判成功且不查 `/op`；op `succeeded+restartRequired` → needsRestart（非成功），停止 op 查询但继续 10s 探测，到目标成功；到 5 分钟仍保持 needsRestart；op `failed` → operationFailed（含错误码/当前版本，不称回滚）；404 永久忽略；`succeeded&&!restartRequired` 忽略且不重复查询；`running` 下次旧实例探测再查；`restartSupported` 时显示重启按钮并走既有显式确认，绝不自动重启，重启后继续核对成功；不支持时显示手动重启提示；**审查修复（P2）**：needsRestart 后按钮为「稍后」，点击二次确认后仅停表，结果仍为 needsRestart、文案与重启入口保留、不误报成功/失败/取消，且重启按钮仍可走显式确认；**后台守卫**：后台期间 POST 4xx 与 op 提示结果不写结果/不结束等待，回前台按待定 POST 收口或重新探测并按旧实例重查 op。 |
| 超时/停止/生命周期/并发 | 同文件：旧实例到 5 分钟 timeout，清单版本==目标仅追加“可能已安装需重启”提示，仍为 timeout；停止等待先二次确认（默认焦点「继续等待」、说明只停本页检测），取消不停止，确认后只停本机、不调用宿主 cancel、无后续探测并有“升级可能仍在电脑端进行”提示；页面销毁取消定时器并忽略迟到 POST；基线探测期间切后台完成后不启动 POST/定时器、回前台才开始；等待中切后台暂停周期探测、回前台立即探测；后台墙钟计入 5 分钟，超限回前台先做最终探测再 timeout；成功后刷新并作废 current 扫描缓存；刷新失败不改写成功结果且结果卡可见时抑制列表通用错误条、在卡内显示刷新失败；等待中禁用 AppBar 扫描/刷新、下拉刷新与 current 详情检查/升级/卸载，不二次 POST；current 详情/扫描回灌按钮统一「升级并重连」。 |
| 响应式与深色/英文 | 同文件：320dp/2.0x/深色/英文 + 长预发布/构建元数据版本下，确认框、等待卡、版本不符、needsRestart（稍后保留）、停止等待、超时卡片均无 RenderFlex 溢出与异常；320×640/2.0x/深色/英文确认框可滚动、停止等待卡片无溢出；liveRegion 单节点标签含标题+阶段且不含每秒计时；`issue279` 实测 49 条覆盖确认/等待/版本不符/needsRestart/稍后/停止/超时/基线失败与超时/基线后台化/连接切换/生命周期/pid/Api 探针/语义等。 |
| 回归与未验证 | 定向 Node：5 文件 77 条 + `plugin-inventory` 14 条 + `plugin-update` 1 条均通过；定向 Flutter：`issue279` 49 条 + 既有相关 `issue145/146/147/153_plugin_update_scan/153_plugin_management/174/175/265/272` 117 条 = 166 条通过（定向口径，不等于全量；全量以 `worktree.sh verify` 当次报告为准）；`flutter analyze --no-pub` 无 error/warning。**未验证**：真实 DSH 0.4.0-rc.1 的 current HMR 卸载/重装/回滚、旧插件异步闭包是否可靠释放锁、真实断线时长与地址轮换、非 HMR `restart-required`、慢 pnpm 超 5 分钟、Android 真机切后台/返回/杀进程/弱网瞬断/另一设备并发 mutation、新宿主与旧版 App 组合；现有测试仅证明 fake manager/Widget/MockClient 契约语义。 |
