# 用量多账号只读投影与活动账号语义

状态：已接受（2026-12-16，#230 / GitHub #113；2026-12-17 #234 修正设置命名空间与 label 脱敏说明；#235 对齐 `dsh-opencode-go 0.7.3` 停用账号与活动账号口径）；补充 [ADR 0007](0007-mobile-usage-allowance-sources.md) 的「手机仅跟随当前活动账户」边界。

## 背景

ADR 0007 的安全边界不变：手机端只读投影、凭据只在电脑端、来源独立失败且配额窗口不相加、进程内 60 秒缓存、不持久化。但 `dsh-codex-connect` 与 `dsh-opencode-go` 都支持多账号后，「只跟随当前活动账户」使手机无法查看其它账号的额度。约束：`dsh-codex-connect`（0.2.0-alpha.21）公开 API 只提供活动账号额度；`dsh-opencode-go` 提供账号列表、按账号读取额度能力与启用/停用账号（多账号适配已按 0.7.3 契约对齐）。

## 决策

1. **只读多账号**：`GET /m/api/account-usage` 单接口整体快照，来源保留原顶层字段作为活动账号摘要（兼容旧 App），并增加可选 `accounts[]`（稳定不透明 id、脱敏 label、可选 maskedEmail、active（每来源至多一个）、available、可选 disabled 停用标记与稳定 failure 码、成功账号的配额字段）。手机端只切换查看中的用量账号，不提供切换活动账号/默认账号的写操作。
2. **活动账号口径**：Codex 取插件 `accounts()` 的 active；OpenCode Go 取 profile 插件条目 id `opencode-go` 设置行（缺失时兼容回退旧迁移 id `llm-opencode-go`，不合并）。其 `accountsOf = accounts ?? []`，保留设置顺序、不移动、不合成 legacy 账号；宽容接受旧 `plan`/无关旧字段与合法历史 `legacy:<自身ref>` 条目（仅该条目允许空名）。活动账号镜像插件 0.7.3 `previewRefOf`：`r = apiKeyEnv || "OPENCODE_API_KEY"`、`a = accounts.find(apiKeyEnv === r) ?? accounts[0]`、`E = accounts.filter(enabled !== false)`、`p = E.find(apiKeyEnv === a.apiKeyEnv) ?? E[0]`，仅 `p` 标 active；停用账号（`enabled:false`）永不 active；`E` 为空（全部停用）时无 active、不回退首项；活动判定不依赖额度成功。停用账号列入 `accounts[]`（停用标记 + `available:false` + 无 failure/配额），不查询其额度；全部停用时仍返回来源、无 active、无顶层配额、不回退旧链、不计 failedCount。每来源 active 至多一个；不考虑会话级账号。
3. **失败与缓存**：账号级失败隔离在该账号项（不隐藏来源、不计来源级 `failedCount`、不触发来源级 partial 横幅），活动账号失败时来源仍保留；停用账号不算失败（不计 `failedCount`、不触发 partial）；快照（含账号级失败与停用）按 60 秒缓存，`refresh=1` 强刷全部启用账号并重读设置；来源级失败保持旧语义（计入 failedCount、不返回来源、不缓存）。`accounts` 缺失/null/空数组、旧插件、单账号与 DeepSeek 保持原 legacy 行为。
4. **Codex 适配层**：仅活动账号有额度；其它账号由 `accounts()` 列出但标 `unsupported-multi-account`，不调用 activate；待 `dsh-codex-connect` 提供按账号只读额度接口后补齐，不改变本契约。
5. **安全**：响应/日志不返回 token、密钥、凭据引用名/`apiKeyEnv`、完整邮箱、原始异常或路径；凭据只在电脑端解析；OpenCode Go 固定官方 usage URL（不接受可配置 baseURL 作为用量地址）、安全投影账号标签（显示名内完整邮箱就地遮罩，如 `ah••@qq.com`）；多账号查询并发 ≤4、单账号超时 15 秒、整体预算 60 秒，App 请求超时 90 秒。
6. **UI**：按 GitLab #230 note 4818 审核通过的设计稿与 #235 轻量规格；手机端只读、不持久化选择、刷新保持选中并在账号消失时回退（活动 → 首个无失败 → 首个）、活动标记与「查看中」分离、查看非活动账号显示点名活动账号的只读提示。停用账号以中性「已停用 / Disabled」徽标与固定中性说明呈现、可选中但不可为活动账号；单一停用账号无选择器（身份行）；全部停用时卡片保留、无「当前」、无只读提示、无来源级失败/partial。

## 后果与边界

- 旧 App 忽略 `accounts[]`，只显示活动账号摘要；活动账号失败时顶层无配额字段，旧 App 显示空配额卡片（已知降级）；不认识 `disabled`/`available:false` 的旧版可能把停用账号显示为普通不可用账号，全部停用时显示空配额卡（已知降级，不伪造 failure）。
- Codex 非活动账号在插件提供接口前不可查看额度；OpenCode Go 多账号由本机凭据/设置驱动，不使用手机端凭据。
- 真实多账号宿主与真机验收未由自动化覆盖；其它皮肤/大字号以 token 与受控 Widget 测试覆盖（设计稿见 #230 note 4818；#235 轻量规格见 #235 对齐/设计 note）。旧缓存到期前可能展示上次结果，`refresh=1` 才重读设置并仅查询启用账号。
- 实现与契约详见 `docs/03-api.md` §6.16、`docs/02-architecture.md`；测试见 `test/account-usage-multi-account.test.mjs`、`dsh-mobile-app/test/issue230_usage_multi_account_test.dart`、`dsh-mobile-app/test/issue235_usage_disabled_test.dart`。
