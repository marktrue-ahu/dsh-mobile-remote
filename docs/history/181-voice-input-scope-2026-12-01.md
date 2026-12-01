# #181 语音输入：隔离实现范围与未验证项（2026-12-01）

> 本文件只记录本次 feature 分支实际落盘内容与**明确未验证**的能力，不代表真机/真实宿主已验收。

## 需求基线

GitLab #181、评论 4237（`ahedu/dsh-mobile-remote`）：语音转文字、录音结束后统一插入当前光标/选区、保留其余草稿、用户手动发送；三种方式（系统 / DSH 电脑端本地 SenseVoice / DeepSeek 云端 ASR）；失败不自动切换、不后台上传、凭据复用电脑端且手机不持有；本地模型准备需用户确认；系统识别同段音频重试依赖真实设备验证。

## 已落盘（可隔离测试）

- `dsh-mobile-app/lib/voice_input.dart`：纯 Dart 领域层。
  - `VoiceMethod` 三方式 + `VoiceSystemCapability`（手机侧）与 `VoiceCapabilities`（宿主只读投影）分离：宿主缺失**不影响**系统方式（默认）；系统能力未传/平台不支持时 fail-closed。
  - `VoiceSession` 状态机：idle → recording → recognizing → idle/awaitingDecision；后台/来电中断进入等待决定，不自动识别；失败按配置保留段落供重试/丢弃；识别中/保留段落禁止切换方式。
  - `CanonicalWav.build/validate`：规范 16kHz 单声道 PCM16 WAV（对齐 DSH `validateWave`）；含时长/字节上限。
  - `applyTranscriptToDraft`：按光标/选区插入文字，保留其余草稿，**不发送**。
  - `VoiceController`：注入 `VoiceRecognizer`，失败重试仍用同一方式、不可用时不上送、非法 WAV 不进识别器；音频仅内存保留，成功后清理；异常详情不落日志/事件。
- `lib/voice-capabilities.js`：宿主侧只读投影 + 转写请求校验。
  - `buildVoiceCapabilities`：只读 `speechToText.snapshot()`；缺服务/快照失败 → `supported:false`；不 prepare、不下载、不转写、不写 profile。
  - provider 自由字符串（id/name/language/preparation）经敏感形态过滤 + 枚举白名单，防止 token/路径/URL/base64 外泄。
  - `validateTranscriptionRequest`：规范 base64 + 16kHz 单声道 PCM16 WAV + 显式 provider（必须在投影内，无回退/自动切换）；`projectTranscript` 只产出文字与时长。
- `lib/index.js`：把 `speechCapabilityOf(ctx)` 以 `capabilities.speech` 注入 `/bootstrap` 与 SSE hello（同判据、fail-closed）；不新增写端点、不接凭据、不发消息。
- `dsh-mobile-app/lib/api.dart`：`applyCapabilities` 读取 `speech` 投影，连接切换/reset 时清空，避免跨宿主残留 `true`。
- 自动化测试：`dsh-mobile-app/test/voice_input_test.dart`（30 例，含能力分离、失败重试、后台不上传、非法 WAV、草稿光标）、`test/voice-capabilities.test.mjs`（17 例，含投影脱敏、fail-closed、WAV 与请求校验）、`dsh-mobile-app/test/api_logic_test.dart`（新增 speech 能力 reset 用例）。

## 明确未验证 / 未实现（不得宣称已支持）

- **未接入真实录音链路**：本分支没有 Android `SpeechRecognizer`、麦克风权限申请、录音服务或平台通道实现；`VoiceRecognizer` 目前只有测试用假实现。真机权限、录音启停、音频缓冲回调均未验证。
- **系统识别同段音频重试**：评论 4237 指出 `RecognitionListener.onAudioBuffer` 不保证发生；是否能在失败后保留同一段音频重试需按 Android 版本/识别服务/真机验证。本实现只把系统方式标为 `unverified`，不静默降级、不宣称已支持。
- **DSH 电脑端本地识别（SenseVoice）**：只读投影依赖宿主实际挂载 `speechToText`/`speechController`；当前运行宿主未启用该能力，prepare 在真实宿主未验证，模型/资源下载与费用/占用提示未执行。本分支**不下载模型、不 prepare、不付费调用**。
- **DeepSeek 云端 ASR**：手机不接收/保存明文 Key，凭据映射与计费提示未验证；本分支不调用云端、不发起付费请求。
- **UI 入口**：本分支未把语音按钮接入会话输入框、未展示方式选择/权限引导/上限提示/后台恢复卡片；因此不得据此宣称用户可用。
- **真实宿主/真机链路**：未访问运行中的宿主做识别调用、未构建安装 APK、未在真机验收权限/后台/来电中断/跨会话隔离。
- **跨会话插入防护**：领域层保证「识别文字只插入调用方传入的草稿」且“发送是显式动作”，但没有接入会话输入页，真实跨会话隔离仍需 UI 接线后验收。

## 验证范围（本次）

- 隔离单测：`flutter test --no-pub test/voice_input_test.dart`（30/30）、`test/api_logic_test.dart`（包含新增 speech 能力用例，全绿）。
- 纯函数 Node：`node --test test/voice-capabilities.test.mjs`（17/17）、`node --test test/endpoint-registration.test.mjs`（15/15）。
- 全量门禁与交付证据以 `tools/worktree.sh verify/deliver` 报告为准；真机与真实宿主不在自动门禁内。
