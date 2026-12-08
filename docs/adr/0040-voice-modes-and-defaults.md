# 0040 语音输入三方式、默认策略与失败归属

Status: accepted（2026-12-08）；#181/#190/#192/#194/#196 已实施，系统识别四态预检（#193）尚未合入。

日期：2026-12-08

关联：GitLab #181（需求与契约）、#190、#192、#193、#194、#195、#196；ADR 0017（能力探测而非版本门禁）。

## 背景

手机输入区需要把语音转成文字并插入草稿，由用户手动发送。真实需求与技术边界见 GitLab #181 评论 4237：

- 三种候选方式的数据路径、依赖与隐私边界完全不同，不能把它们当成同一个“语音服务”的三个实现；
- 系统识别由 Android `SpeechRecognizer` 及其识别服务处理，**可能联网**，且无法保证保留同一段音频；
- DeepSeek 云端 ASR 需要把音频送出设备，按音频时长计费；
- 电脑端本地 SenseVoice 依赖宿主启用实验性 Bundle 与本地模型，模型需要用户确认后准备。

实机（小米 14 / HyperOS 3.0.307.0 / Android 16）上，系统识别服务被指向 TTS（`com.google.android.tts`），调用即 `ERROR_INSUFFICIENT_PERMISSIONS(9)`，国行 ROM 常见没有可用的标准 `RecognitionService`。而 #192 已让云端 ASR 不依赖宿主 `speechToText`，因此 #194 把默认方式从系统识别改为云端，并保留系统识别与电脑端本地识别为可选。此前 #181 契约的默认方式是系统识别，变更记录见 `docs/history/181-voice-contract-20261201.md` §15（`docs/history/181-voice-contract-20261201.md:692-724`）。

## 决策

### 1. 固定三种识别方式，按数据路径区分边界

| 方式 | 实现路径 | 主要依赖 | 音频去向 |
|---|---|---|---|
| 手机系统识别 | Android `SpeechRecognizer` + 系统识别服务 | 手机系统服务、麦克风权限（#181 评论 4237；`dsh-mobile-app/lib/voice_input.dart:14-38`） | 由系统识别服务处理，**可能联网**；App 不能假定音频不出设备 |
| 电脑端本地识别 | 手机 → 局域网 `/m/api/voice/transcribe` → 宿主 `speechController` → SenseVoice（CPU） | 宿主启用 `@deepseek-ai/dsh-experimental-voice-input-bundle`，模型已准备（`lib/voice-capabilities.js:25-30`；#181 契约 §1.3） | 音频只到电脑端，在本地推理 |
| DeepSeek 云端 ASR | 手机 → 局域网 → 宿主用电脑端凭据调用 `https://api.deepseek.com/v1/tools/asr` | 电脑端已配置 `DEEPSEEK_API_KEY`；用户首次同意（`lib/voice-cloud-provider.js:24-33`；#181 契约 §5） | 音频离开设备到 DeepSeek，按音频时长计费 |

- 三种方式的稳定标识是 `system` / `host-local` / `deepseek-cloud`，云端 provider id 固定 `deepseek-cloud`；手机只存方式 key，不持有云端 Key（`dsh-mobile-app/lib/voice_input.dart:26-38`；#181 契约 §5.3）。
- 语音只改草稿：识别结果插入光标/选区，不自动发送、不碰 `/m/api/send`、不写会话事件或附件（#181 评论 4237；`dsh-mobile-app/lib/voice_input.dart:1-10`）。
- 音频与转写文本只存在于进程内存与草稿；不写文件、不进日志、不进会话事件（#181 契约 §6.1-§6.2；`lib/voice-diagnostics.js:1-11`）。

### 2. 默认方式 = DeepSeek 云端，一次性幂等迁移

- 新安装、缺失或未知偏好都回落到云端：`VoicePreference.defaultKey = 'deepseek-cloud'`、`defaultMethod = VoiceMethod.deepSeekCloud`（`dsh-mobile-app/lib/voice_input.dart:808-825`；#194 note 4377）。
- 老用户已保存的偏好**一次性重置为云端**，用独立迁移 key `voice_method_default_cloud_migrated_v1`；迁移只在 `main()` 的 `runApp` 前执行一次（`dsh-mobile-app/lib/main.dart:59`；`dsh-mobile-app/lib/voice_prefs.dart:24-28`、`:66-96`）。
- 迁移顺序是**先写入方式、校验写入结果、成功后才落 flag**；值写失败不落 flag，下次启动重试；flag 已存在则 no-op，用户迁移之后的手动选择不会再被覆盖（`dsh-mobile-app/lib/prefs_migration.dart:55-65`；`dsh-mobile-app/lib/voice_prefs.dart:86-96`；写入失败缺陷见 #208）。
- Key 未配置时，云端**停用并给出配置指引**，不回退系统识别；首次云端使用仍必须经过“发送对象 + 按音频时长计费”的同意流程（#194 note 4377；`dsh-mobile-app/lib/voice_flow.dart:400-408`；`dsh-mobile-app/lib/voice_settings.dart:231-240`）。
- 默认值变更不改变“不自动切换”的语义；默认只是用户未表达选择时的初始值（#194 需求 6；见决策 3）。

### 3. 任何失败都不自动切换识别方式

- 识别失败、方式不可用、宿主未连接、Key 未配置都只影响当前方式：保留用户选择，如实显示原因；重试仍用同一方式，换方式必须由用户显式操作（#181 评论 4237“不自动切换”；`dsh-mobile-app/lib/voice_input.dart:5-7`；`dsh-mobile-app/lib/voice_flow.dart:6`、`:306`）。
- UI 可以提供“改用云端 / 改用电脑端”的**错误恢复按钮**；点击后才持久化切换，不允许面板显示一种方式、设置页显示另一种（#190 note 4321；#193 决策 3）。
- 宿主侧同样不回退：`transcribe` 只走请求指定的 provider，不包装 fallback；云端失败不会改走本地或系统（#181 契约 §5.6；`lib/voice-adapter.js:71-77` 的显式 providerId 校验）。
- 可用性是展示信息，不是自动改选依据：记住的是用户选择，不是“当前可用方式”（#181 契约 §7.3；`dsh-mobile-app/lib/voice_input.dart:399-430`）。

### 4. 云端与宿主语音服务解耦；电脑端本地依赖 Bundle 并细分状态

- 云端 provider **无条件构造**：没有 `speechToText` 时由 adapter 直连 `provider.transcribe()`；有服务时再注册进宿主注册表（`lib/index.js:10153-10179`、`:10205-10227`；#192 note 4368）。
- `GET /m/api/voice/catalog` 在 `speechToText` 缺失时返回 `ok:true` 的可用子集，包含云端与显式 `available:false` 的 host-local 占位；绝不隐藏云端、也绝不伪造 host-local 可用（`lib/voice-capabilities.js:300-330`；#192）。
- 电脑端本地识别依赖实验性 voice-input-bundle 与 SenseVoice 模型；bundle 状态只读 profile 的 `package.json`，失败关闭为 `speech-service-missing`，不写 profile、不加载 bundle（`lib/voice-bundle-state.js:1-30`；`lib/voice-capabilities.js:58-98`）。
- 用户可见状态细分：未启用（`voice-input-bundle-disabled`）、已启用待重启（`voice-input-bundle-pending-restart`）、服务缺失（`speech-service-missing`）、未准备/就绪；文案分别可操作（`lib/voice-capabilities.js:34-46`；`dsh-mobile-app/lib/voice_settings.dart:60-95`；#196）。
- 默认云端不等于隐藏其它方式：三种方式都在设置页可见，不可用项可见但禁用并说明原因（#190 note 4300；#194 需求 5）。

### 5. 系统识别四态预检与三级错误归因（#193，尚未合入 develop）

以下决策于 2026-12-08 与用户逐项确认（#193 正文）：

- 判定四态：`recognizer-ok`（设置包在 `queryIntentServices(RecognitionService)` 列表中）、`recognizer-misconfigured`（设置包非空但不在列表，不硬编码包名）、`recognizer-unset`（设置为空但列表非空，沿用取第一个的回退）、`no-recognizer`（注册列表为空）。
- 计算时机：App 启动时算一次并进程内缓存；设置页系统项旁与语音面板失败卡各提供“重新检测”手动入口，不在每次录音前重算。
- UI：系统识别不可用时选项**可见但禁用**，不自动切换其它方式；`no-recognizer` 与 `recognizer-misconfigured` 文案分开；提供“打开系统语音设置”，`resolveActivity` 失败时退化为文字指引。
- 错误归因三级：① App 缺 `RECORD_AUDIO` → “App 缺麦克风权限”；② App 有权限 + 预检异常 → “系统识别服务配置异常”（不是权限问题）；③ App 有权限 + 预检正常 + 仍 `code 9` → “识别服务拒绝了录音权限（可能是服务自身权限）”。
- 诊断只进 App 本地能力/诊断通道，不新增宿主 `/m/api/voice/diagnostics` v2 字段；不纳入语言包预检。
- **未验证**：截至 2026-12-08，#193 仍为 open，develop 尚无 `recognizer-ok/misconfigured/unset/no-recognizer` 实现；现有系统可用性仍由 `SpeechRecognizer.isRecognitionAvailable()` 导出的 `recognizerServiceAvailable` 判定（`dsh-mobile-app/android/app/src/main/kotlin/com/dsh/remote/VoiceBridge.kt:211`；`dsh-mobile-app/lib/voice_input.dart:222-241`；`dsh-mobile-app/lib/voice_settings.dart:129`）。四态、刷新按钮与三级归因均未进入 develop，未做单测/真机验收，**不得宣称已可用**。

### 6. 诊断：numeric code + 环境摘要 + 复制 + 宿主日志，不含音频/文本/令牌

- 失败卡片显示稳定原因码、Android 原始 numeric code（如 `ERROR_INSUFFICIENT_PERMISSIONS(9)`）与环境摘要：识别器可用性、识别服务包名、language tag、设备 locale、SDK（`dsh-mobile-app/lib/widgets/voice_input.dart:130-205`；#190 note 4372）。
- 提供“复制诊断信息”，文本只含白名单字段，明确不含音频、转写文本、令牌、用户名与路径（`dsh-mobile-app/lib/widgets/voice_input.dart:202-225`）。
- App 仅在系统方式失败时、按能力位为真时把摘要 best-effort 交给宿主日志；旧宿主、未连接、限流都不影响用户流程（`dsh-mobile-app/lib/voice_flow.dart:985-1030`）。
- 宿主端点对请求体做固定白名单校验：只接受 `schema/method/reason/errorCode/diagnostics{recognitionAvailable,recognizerService,languageTag,deviceLocale,sdkInt}/occurredAt`；未知键、类型不符、超长/非法字符整条拒绝；输出一行稳定 `key=value` 并限流（`lib/voice-diagnostics.js:1-48`、`:80-125`；`lib/index.js:11311-11325`）。
- 禁止把音频字节、base64、转写文本、Key、provider 原始错误 message、URL 查询串写入日志或错误响应（#181 契约 §6.2；`lib/voice-diagnostics.js:3-10`）。

### 7. 实验性 OEM 引擎验证后移除，不做长期承诺

- #195 的背景是系统默认识别被指向 Google TTS（`com.google.android.tts`）、且其识别后端在网络不可达；因此尝试显式指定本机的小米语音引擎（`com.xiaomi.mibrain.speech/...AsrService`），用 `ComponentName` 绑定。实机验证结果：组件可绑定、服务进程被拉起，但识别仍返回 `ERROR_INSUFFICIENT_PERMISSIONS(9)`；logcat 显示服务自身 `SpeechLoginTools.tryToLogin` 因 `getDeviceId` 抛 `SecurityException`，依赖小米内部签名/账号特权（#195 note 4383）。
- HyperOS 隐藏“识别服务选择”入口，且 shell 无 `WRITE_SECURE_SETTINGS` 权限，无法用 adb 改系统默认（#195 背景；note 4383）。
- 用户裁决：**移除**“小米语音引擎（实验）”选项，该实现分支不合并；若将来厂商开放或换成其它可绑定引擎，可按原实现重新评估（#195 note 4383；#181 note 4398）。
- 结论：系统方式只依赖标准 `RecognitionService`，不为任何 OEM 引擎做可用性承诺。

## Consequences

### 收益

- 新用户只需在电脑端配置 Key 即可使用云端语音输入，默认方式在国行 ROM 上可用；系统识别与本地识别仍可显式选择。
- “不自动切换”让用户始终知道音频被送到哪里，避免“以为在用云端、实际走了系统识别”的隐私误解。
- 三种方式的能力、依赖、错误码与诊断字段都是稳定词汇，App 与宿主可独立演进；旧宿主缺能力位时 fail-closed，不伪造可用。
- 诊断包含 numeric code 与环境摘要，用户复制或宿主日志即可复现失败环境；白名单从结构上排除了音频/文本/令牌。

### 代价与约束

- 隐私边界随方式而变：系统识别可能把音频交给联网的识别服务；电脑端本地的音频只到电脑；云端音频必须离开设备并事先取得用户同意。三者不能共用一句“音频不出设备”之类的笼统承诺（#181 评论 4237；#181 契约 §5.4、§6.1）。
- 云端默认意味着**音频会离开设备**并产生费用；重试会再次计费，取消不承诺退费；文案只能陈述官方计费口径，不得自造换算（#181 契约 §5.4-§5.5；#194 需求“成本提示不得省略”）。
- 系统识别可能联网且失败后无法保留同一段音频（Android `onBufferReceived` 不保证回调），只能重新录音；文案必须写实（#181 契约 §3.9、R1）。
- 一次性迁移会把所有老用户的选择重置为云端；迁移必须“写值→校验→落 flag”，否则会出现“标记完成但值没写”的永久错配（#208；`prefs_migration.dart:55-65`）。
- 电脑端本地识别依赖实验性 Bundle 与模型；bundle 未启用/待重启/模型未准备是三种不同操作，不能合并成一句“不可用”（#196）。
- 旧宿主没有 `voiceDiagnostics`/`speech` 能力位时 App 不上报诊断，云端/本地方式按能力缺失 fail-closed 为不可用；`speechToText` 缺失时 host-local 只能显式不可用（#190、#192；`dsh-mobile-app/lib/voice_input.dart:399-430`）。
- 诊断白名单故意收窄：语言包缺失、网络不可达只能靠运行时错误码提示，不能预先验证（#193 决策 3）。

### 未验证 / 待办

- **系统识别四态预检与三级归因（#193）未合入 develop，未验证**（见决策 5）。
- **电脑端本地 SenseVoice 的真实 prepare/下载/转写未验证**：契约明确“真实宿主 + 真实模型未跑过”，#196 只验证了状态细分（`docs/history/181-voice-contract-20261201.md:611-615`、`:628-637`；#181 note 4398）。
- 系统识别成功路径在目标实机未验证：小米 14 上识别服务指向 TTS/Google 后端不可达，只验证了失败诊断与归因（#190 note 4372；#181 note 4398）。
- 云端真实付费调用已实机验收（#192 note 4368；#194 note 4396），但**计费金额以官方账单为准**，本仓库未对账；取消是否退费未验证（#181 契约 §5.5）。
- 同段音频失败重试仅系统方式不可用；领域层把系统方式标为 `unverified`，不冒充可用（`dsh-mobile-app/lib/voice_input.dart:236-241`）。
- OEM 引擎（#195）已验证对第三方不可用并移除，无待办；若厂商未来开放，另开 issue 重评。
