# #181 语音输入三方式技术契约（2026-12-01）

> **状态：契约（待实施）**。本文是实现依据与评审对照表，**不是**验收证据；未实施项一律标「待完成」。
> **基线**：`feature/voice-input` @ `b01f84e`（develop `cc5d136` + 上一会话领域层提交）。
> **权威需求**：GitLab `ahedu/dsh-mobile-remote` #181 正文 + 评论 4237（luxiao，2026-11-28）。
> **用户裁决**（经 lead 转达，2026-12-01）：本轮三种方式（系统 / DSH 电脑端本地 SenseVoice / DeepSeek 云端 ASR）全做；**真机验收整体延后**。
> **外部事实核验时间**：2026-12-01。DSH 侧依据本机已安装 `@deepseek-ai/dsh@0.2.2-rc.5` 及其四个 `*-speech-to-text*` 包（同为 0.2.2-rc.5，均为**实验性**）；DeepSeek 与 Android 侧依据当日官方文档（链接见 §1.4/§1.5）。实施时须复核上游文档，官方口径优先于本文摘录。
> **禁改路径提醒**：功能分支 PR 不得新增/修改 `AGENTS.md`、`AGENT-RULES.md`、`CONTEXT.md`、`docs/adr/`、`docs/agents/`、`docs/design/`（`tools/worktree.sh` 的 `FORBIDDEN_PATHS`）。因此本轮**不写 ADR**；若需固化为决策，合入 develop 后由集成执行者写 `docs/adr/`，本文 §11 的待裁决项即为素材。

---

## 0. 一页结论

| 能力 | 数据路径 | 本轮落地范围 | 验证等级（本轮结束时最高只能到） |
|---|---|---|---|
| 手机系统识别 | 音频**不出手机**（由系统识别服务处理，可能联网） | Android `SpeechRecognizer` + 权限 + 状态机 + 诚实提示 | **单测 + 静态**；真机 **unverified** |
| DSH 电脑端本地（SenseVoice） | 手机 → 局域网 `/m/api/voice/transcribe` → 宿主 `speechController` → 本地 CPU | 端点 + adapter + prepare/取消 + 轮询 + UI | **单测（含假宿主）+ 静态**；真实宿主/模型 **未验证** |
| DeepSeek 云端 ASR | 手机 → 局域网 → 宿主用**电脑端凭据**调 `api.deepseek.com` | 宿主新增 provider + 端点 + 首用告知 | **单测（假 fetch）+ 静态**；真实调用（**付费**）未验证 |
| 录音与插入 | 录音 → 规范 WAV → 识别 → 插入光标/选区 → 用户手动发送 | 领域层已有（补 generation 守卫与可用性语义） | 单测可覆盖；真机录音 **unverified** |

三条硬不变量（全轮次不允许破）：

1. **不自动发送**：语音只改草稿，发送仍是用户点现有发送按钮（`/m/api/send` 语义不变）。
2. **不自动切换识别方式**：任何失败/不可用都只用当前方式，或由用户显式改选。
3. **手机永不持有 Key**：云端走宿主凭据，手机侧无任何 Key 字段、无 Key 落盘、无 Key 入日志。

---

## 1. 事实基线（先取证，再设计）

### 1.1 该分支已有的东西（可直接依赖）

- `dsh-mobile-app/lib/voice_input.dart`（624 行，纯 Dart、无 Flutter 依赖，30 例单测）：
  - `VoiceMethod` 三方式 + `storageKey`（`system`/`host-local`/`deepseek-cloud`）+ `hostProviderId`（`null`/`sensevoice-local`/`deepseek`；云端 id 见 §8.4 调整为 `deepseek-cloud`）；
  - `VoiceSystemCapability`（手机侧）与 `VoiceCapabilities`（宿主只读投影）**分离**：宿主缺失不影响系统方式；
  - `VoiceSession` 状态机（idle/recording/recognizing/awaitingDecision；`retainFailedClip`）、`VoiceReason`；
  - `CanonicalWav.build/validate`（16 kHz / 单声道 / PCM16 / 32000 byteRate / 长度一致）；
  - `applyTranscriptToDraft`（光标/选区替换，保留其余草稿）；
  - `VoiceController`（注入 `VoiceRecognizer`；失败重试仍用同一方式；音频只留内存）；
  - `VoicePreference`（只存方式 key）。
- `lib/voice-capabilities.js`（236 行，17 例单测）：`buildVoiceCapabilities`（只读 `snapshot()`、fail-closed）、自由字符串脱敏 + 枚举白名单、`validateTranscriptionRequest`（规范 base64 + 规范 WAV + 显式 provider）、`projectTranscript`。
- `lib/index.js`：`speechCapabilityOf(ctx)` 已注入 `/bootstrap` 与 SSE `hello` 的 `capabilities.speech`（同判据、fail-closed）；`dsh-mobile-app/lib/api.dart` 的 `applyCapabilities/resetCapabilities` 已读该位。
- 端点登记门禁 `test/endpoint-registration.test.mjs`：`lib/index.js` 的每个正向分派必须在 `lib/endpoint-registry.js` 登记（`capability` 键必须真的在 bootstrap 的 `capabilities` 块里声明，否则红），方法与源码分派一致。

### 1.2 明确未接（本轮必须做完的部分）

Android 录音/权限/`SpeechRecognizer`、输入框 UI、宿主转写端点、云端凭据桥接。`VoiceRecognizer` 目前只有测试假实现。

### 1.3 宿主语音服务的真实契约（DSH 0.2.2-rc.5，已读实现）

| 项 | 事实 | 出处 |
|---|---|---|
| 服务 | `ctx.speechToText`（`SpeechToText`），另有 `ctx.speechController`（Typert Remote 控制器，`inject:["speechToText","typert"]`） | `dsh-experimental-speech-to-text`、`dsh-experimental-api-speech-to-text` |
| Roster/状态 | `snapshot() → {providers: SpeechProviderView[], selection:{providerId,language}}`；`follow(signal)` 同形状（准备状态订阅） | 同上 |
| Provider 信息 | `{id, name, location:'host-local'|'cloud', languages[], setupEstimate?:{recommendedDiskBytes,expectedMemoryBytes,minimumMinutes,maximumMinutes}, downloadSources?:string[]}` | 同上 |
| 准备状态 | `preparation: {phase:'unprepared'|'ready'|'standby'|'cancelled'|'downloading'|'checking'|'loading'|'waking'|'cancelling'|'failed', step?:'check'|'model'|'vad'|'verify'|'load', completedBytes?, totalBytes?, steps?, message?, download?}` | 同上 |
| 控制器方法 | `catalog()`（= `snapshot()` + `{maxAudioBytes,maxDurationSeconds}`）、`prepare(providerId,{downloadSource?})`、`cancelPreparation(providerId)`、`configure(patch)`、`transcribe({audioBase64,providerId?,language?}, signal)` | 同上 |
| 默认上限 | `maxAudioBytes: 4 MiB`、`maxDurationSeconds: 120`（`SpeechController.Config` 默认值，宿主可覆盖） | `dsh-experimental-api-speech-to-text/lib/index.js` |
| 音频校验 | `transcribe` 先校验 **canonical base64** + `validateWave`（16 kHz / 单声道 / PCM16 / 头与长度一致），再 `resolve()` | 同上 |
| 路由语义 | `resolve()` 用 `providerId ?? 默认`，并按**该 provider 的 `languages`** 校验语言；显式 provider 缺失/语言不支持 → 抛错 | `dsh-experimental-speech-to-text/lib/index.js` |
| 无回退 | `transcribe()` 只走 `resolve()` 定下的 provider；注册被撤回则拒绝 | 同上 |
| 准备归属 | 准备是 **Host 拥有**的：`follow()` 观察者断开**不取消**准备；取消必须显式 `cancelPreparation` | `README`「Maintainer details」 |
| 本地 provider | `sensevoice-local`（SenseVoiceSmall ONNX + Silero VAD，CPU，单 worker 串行推理，有界队列）；`languages: ["auto","zh","en","yue","ja","ko"]`；INT8 ≈ 239 MB / FP32 ≈ 938 MB（含运行时与 VAD，安装提示是估算） | `dsh-experimental-speech-to-text-sensevoice` |
| 云端 provider | **不存在**。Bundle README：「云端识别需要显式增加 Provider 与凭据配置」 | `dsh-experimental-voice-input-bundle` |
| 语言默认 | `SpeechToText.Config.language` 默认 `"auto"`（volatile，`configure()` 可改） | `dsh-experimental-speech-to-text/lib/index.js` |

**由此得到的两个设计约束**：① 手机侧的「宿主本地」和「云端」两条路都必须落在**同一个 provider roster** 上（否则 `voice_input.dart` 的 `availabilityFor` 无法判定，且会出现第二套能力真相）；② 云端必须由我们**注册一个 provider**，因为 DSH 没有云端 provider。

### 1.4 DeepSeek 官方 ASR 契约（`https://api-docs.deepseek.com/zh-cn/guides/asr/`，2026-12-01 抓取）

| 项 | 事实 |
|---|---|
| 端点 | `POST https://api.deepseek.com/v1/tools/asr`；`multipart/form-data` 的 `file` 字段；**一次整段、非流式** |
| 格式 | 16 位 PCM WAV 或 Ogg Opus（按内容判断）；WAV 支持 8000/16000/22050/24000/32000/44100/48000 Hz；单/双声道（双声道只识别左声道） |
| 上限 | 8 MiB；上传须在 **10 分钟**内完成；**最长 120 秒** |
| 语种 | 无语言参数，自动识别；列出 zh/yue/en/ja/ko/de/fr/es/pt/it/ru/ar/hi/id/vi/th/tr/ms/fil/pl/hu |
| 响应 | `{request_id, text, duration_ms}` |
| 错误 | 400（不是 16bit PCM WAV/Ogg Opus 或缺 `file`）、408（上传超 10 分钟）、413（>8 MiB）、429（并发超限）、503（繁忙）、504（识别超时） |
| 计费 | 按音频时长、精确到秒、不足 1 秒按 1 秒；刊例 **0.78 元/小时**，限时 0.39 元/小时；**按使用时官方文档为准** |
| 限速 | 每账号最多 50 并发 |

### 1.5 Android 官方语义（决定可行性，`developer.android.com`，2026-12-01 抓取）

| 事实 | 结论 |
|---|---|
| `SpeechRecognizer` 类文档：「The implementation of this API is likely to **stream audio to remote servers**」「must have `Manifest.permission.RECORD_AUDIO`」「不在主线程之外调用」「必须 `destroy()`」「不适合作连续识别」 | 系统方式**可能联网**（须提示）；需要录音权限；生命周期必须严格收尾 |
| `RecognitionListener.onBufferReceived(byte[])`：「**There is no guarantee that this method will be called**」；buffer 是**大端 16-bit 单声道**，**采样率由实现决定** | 不能把「系统识别已捕获音频」当作可依赖的保留机制；即便回调发生，**未知采样率**也无法合规构造 16 kHz 规范 WAV |
| `RecognizerIntent.EXTRA_AUDIO_SOURCE`（**API 33+**）：「Optional `ParcelFileDescriptor`…If this extra is not set **or the recognizer does not support this feature, the recognizer will open the mic**」 | 「录完再交给系统识别器」这条路**依赖服务实现**且无法事先探测；不支持时行为会退化为**突然开麦**。本轮不做 |
| `EXTRA_AUDIO_INJECT_SOURCE`（API 31，**33 已废弃**） | 同上，不再考虑 |
| `SpeechRecognizer.isOnDeviceRecognitionAvailable` / `createOnDeviceSpeechRecognizer`（**API 31+**） | 只作能力信息展示（「本机可离线识别」），**不强制离线**：系统方式默认允许联网 |
| `createSpeechRecognizer` 文档：targeting API 30+ 时，与识别服务交互**必须**在 manifest 声明 `<queries><intent><action android:name="android.speech.RecognitionService"/></intent></queries>` | 必须加，否则可能在部分机型上探不到识别服务 |
| 错误码：`ERROR_CLIENT`/`ERROR_INSUFFICIENT_PERMISSIONS`/`ERROR_AUDIO`/`ERROR_NETWORK`/`ERROR_NETWORK_TIMEOUT`/`ERROR_NO_MATCH`/`ERROR_RECOGNIZER_BUSY`/`ERROR_SERVER`/`ERROR_SERVER_DISCONNECTED`/`ERROR_SPEECH_TIMEOUT`/`ERROR_TOO_MANY_REQUESTS` | 逐条映射到稳定 reason（§3.5） |

### 1.6 该 App 的现状（决定接线方式）

- `AndroidManifest.xml`：**没有** `RECORD_AUDIO`，`<queries>` 里只有 `PROCESS_TEXT`；已有多套 `dsh/*` `MethodChannel`（`dsh/floating`/`dsh/files`/`dsh/credentials`/`dsh/keepalive`/`dsh/update`/`dsh/app_icon`），在 `MainActivity.configureFlutterEngine` 注册；**没有** `onRequestPermissionsResult` 覆写（通知权限是 fire-and-forget）。
- 依赖里**没有**录音/权限插件（`pubspec.yaml`：http/crypto/convert/shared_preferences/mobile_scanner/url_launcher/path_provider/package_info_plus/image_picker/flutter_local_notifications）→ 录音必须走自有原生通道，或新增依赖（本契约选**自有通道**，见 §3.3 理由）。
- `pubspec.yaml` 版本 `3.3.1+68`；`build.gradle.kts` 用 `flutter.minSdkVersion`/`targetSdkVersion`（以实际 Flutter 为准，均 `< 31` 的可能性存在 → **API 33 专属行为必须运行时判断**）。
- 输入区在 `dsh-mobile-app/lib/screens/chat_screen.dart`：composer 卡片 `_composerKey`，第一层 `TextField(controller:_inputCtrl)`，第二层行式布局 `[⊕ 菜单][模型/权限/排队 pills][上下文圆环][发送]`；草稿按会话存 `store.saveDraft(sessionId, text)` / `draftOf` / `clearDraft`，切会话时 `_inputCtrl.text = store.draftOf(sid)`。
- 网络层 `dsh-mobile-app/lib/api.dart`：`getJson/postJson`（`_decode` 要求 **HTTP 200**，否则抛 `ApiException(message, code: body.error, status, body)`）；所有 `/m/api/*` 走**全局鉴权门**（`x-mobile-token` 或 cookie，失败 401；非 GET/HEAD 还有跨站拦截与失败限流）。宿主侧 `readJson(req,res,limit)`、`requireGet/requirePost`、`sendJson`、`error(res,status,code,detail)` 是既有工具。

---

## 2. 模块边界与依赖方向

| 模块 | 归属 | 职责 | 明确不做 |
|---|---|---|---|
| `VoiceSession`/`VoiceController`/`CanonicalWav`/`applyTranscriptToDraft`（`voice_input.dart`） | App 领域层（已有） | 状态机、规格化音频、光标插入、失败保留语义 | 不碰网络、不碰平台通道、不写日志、不发送 |
| `voice_native.dart`（新） | App 平台缝 | `VoiceRecorder`/`SystemSpeech` 抽象 + MethodChannel/EventChannel 实现 + 假实现 | 不决定业务状态、不构造 WAV |
| `voice_host_recognizer.dart`（新） | App 传输层 | `implements VoiceRecognizer`：把 `(method, wav)` → `/m/api/voice/transcribe`；错误码 → `VoiceReason` | 不解析自由文本错误、不重试、不切换方式 |
| `chat_screen.dart` + 语音 UI 片段（改） | App 表现层 | 按钮/选择/告知/插入/跨会话守卫 | 不直接发 HTTP、不持有音频 |
| `lib/voice-adapter.js`（新） | 宿主 adapter | 4 个 `/m/api/voice/*` 的业务实现：调用 `speechController`、DTO 投影、错误码映射、并发闸门 | 不写 profile、不发消息、不写会话事件、不落盘 |
| `lib/voice-capabilities.js`（改：导出复用 + 新增 `buildVoiceCatalog`） | 宿主投影 | 白名单投影 + 脱敏（唯一真相） | 不 prepare、不下载、不转写 |
| `lib/voice-cloud-provider.js`（新） | 宿主 provider | DeepSeek 云端 `SpeechProvider` 工厂 + 条件注册 | 不读手机任何凭据；不把 Key 放进错误/日志 |
| `lib/index.js`（改） | 组合根 | 4 条端点分派 + provider 注册调用 | 不新增发送路径 |
| `lib/endpoint-registry.js`（改） | 门禁表 | 登记 4 条端点 | —— |

依赖方向：`chat_screen → voice_input（领域）`、`chat_screen → voice_host_recognizer → api`、`voice_host_recognizer → voice_input（类型）`、`voice_native → voice_input（只读类型）`。**领域层不反向依赖**任何传输/平台模块（保持现有 30 例单测的可测性）。

---

## 3. Android 侧契约

### 3.1 权限流程

1. `RECORD_AUDIO` 是**三种方式共用**的唯一运行时权限（系统方式同样需要，见 §1.5）。
2. 时机：**用户首次点麦克风时**申请，不在启动时申请（不打扰、不违背最小权限）。
3. 三态：`granted` / `denied`（可再次申请）/ `permanentlyDenied`（系统不再弹窗，用 `shouldShowRequestPermissionRationale==false` 且已有拒绝记录判定）。
4. 拒绝后：**文字输入完全不受影响**；麦克风按钮保留但点击只给提示（`VoiceReason.permissionDenied`），并给「去系统设置」入口（原生方法 `openAppSettings`，`Settings.ACTION_APPLICATION_DETAILS_SETTINGS` + `package:` URI）。
5. 权限被拒**不得**被当成「系统方式不可用」以外的任何含义：宿主方式同样需要录音权限。

### 3.2 Manifest 变更（`android/app/src/main/AndroidManifest.xml`）

```xml
<uses-permission android:name="android.permission.RECORD_AUDIO"/>
<!-- 并入现有 <queries> 块（API 30+ 与识别服务交互所必需） -->
<queries>
  <intent><action android:name="android.speech.RecognitionService"/></intent>
  <intent><action android:name="android.intent.action.PROCESS_TEXT"/><data android:mimeType="text/plain"/></intent>
</queries>
```

**不新增**前台服务、不申请 `FOREGROUND_SERVICE_MICROPHONE`：本轮录音只在 App 前台存在（切后台即停，§3.6），从而绕开 Android 14 的麦克风前台服务类型与商店审核口径；这是刻意的范围裁剪，不是遗漏。

### 3.3 原生通道契约（`dsh/voice` + `dsh/voice_events`）

- 命令：`MethodChannel('dsh/voice')`；事件：`EventChannel('dsh/voice_events')`（单订阅）。理由：录音/识别是持续事件流（电平、部分结果、中断、自动停止），用 `EventChannel` 避免与现有 `MethodChannel.setMethodCallHandler`（`dsh/floating` 已在 `main.dart` 占用）互相覆盖；命令仍走 `MethodChannel`，与仓库现有 `dsh/*` 风格一致。
- 新建 `android/app/src/main/kotlin/com/dsh/remote/VoiceBridge.kt`，在 `MainActivity.configureFlutterEngine` 内构造并注册；`MainActivity` 增加 `onRequestPermissionsResult` 覆写并转发给 `VoiceBridge`（现有代码没有该覆写，必须新增）。

**命令（Dart → 原生）**

| 方法 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `capability` | — | `{platformAvailable:bool, recognizerServiceAvailable:bool, onDeviceAvailable:bool, sdkInt:int}` | 填 `VoiceSystemCapability`；`isRecognitionAvailable`/`isOnDeviceRecognitionAvailable` 只在主线程调用 |
| `requestPermission` | — | `'granted'|'denied'|'permanentlyDenied'` | 首次或再次申请 |
| `openAppSettings` | — | `bool` | 设置页入口 |
| `startRecording` | `{sampleRate:16000, channels:1, maxSeconds:int}` | `{started:true}` / 抛 `voice-recorder-busy`/`voice-permission` | 见 §3.4 |
| `stopRecording` | — | `{pcm16le:Uint8List, sampleRate:16000, channels:1, frames:int, durationMs:int}` | 只在 `recording` 有效 |
| `abortRecording` | — | `true` | 丢弃，不返回字节 |
| `startSystemRecognition` | `{languageTag?:string, maxSeconds:int}` | `{started:true}` / 抛稳定码 | 见 §3.5 |
| `stopSystemRecognition` | — | `true` | `stopListening()` |
| `cancelSystemRecognition` | — | `true` | `cancel()` + `destroy()` |

**事件（原生 → Dart，`dsh/voice_events`）**

```text
{type:'level', rms:double}                       // 仅录音期，UI 波形用；不入日志
{type:'interrupted', cause:'audio-focus'}        // 来电/其它 App 抢焦点
{type:'autoStopped', reason:'maxDuration'}       // 触顶自动结束
{type:'partial', text:string}                    // 系统识别部分结果（仅 UI 预览，默认不展示）
{type:'final', text:string}                      // 系统识别最终结果
{type:'error', code:'system|network|no-match|busy|timeout|permission|audio'}
```

### 3.4 录音（宿主本地 / 云端两种方式共用）

- `AudioRecord`，`AudioSource.VOICE_RECOGNITION`（降噪/AGC 语义对识别更友好），`16000 Hz`、`CHANNEL_IN_MONO`、`ENCODING_PCM_16BIT`；buffer `2 * minBufferSize`。
- 采集在单线程 `Executor` 上循环 `read()`，累积到内存 `ByteArrayOutputStream`；**内存上限**：`startRecording` 传 `maxSeconds`，原生侧按 `16000*2*maxSeconds` 字节硬截断，触顶即 `autoStopped` 并停止采集（与 Dart 侧计时器双保险）。
- 结束时 `stop()` + `release()`；任何异常 → `interrupted(recorder-error)` 语义等价（复用 `error` 事件）并释放。
- **绝不写文件**：不落临时 WAV、不写 App 目录、不进 MediaStore（隐私契约 §6）。
- `AudioManager.requestAudioFocus(AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)` + `OnAudioFocusChangeListener`；`LOSS`/`LOSS_TRANSIENT` → 停止采集并发 `interrupted(audio-focus)`；结束/放弃时 `abandonAudioFocusRequest`。
- 同一时刻只允许一个采集会话：重入返回 `voice-recorder-busy`（不排队、不混音）。

### 3.5 系统识别（`SpeechRecognizer`）

- **必须**在 `startListening` 之前 `setRecognitionListener`；**必须**在 `createSpeechRecognizer` 后设置监听再发命令（官方明确）。
- `RecognizerIntent`：`ACTION_RECOGNIZE_SPEECH`、`EXTRA_LANGUAGE_MODEL=LANGUAGE_MODEL_FREE_FORM`、`EXTRA_PARTIAL_RESULTS=true`、`EXTRA_MAX_RESULTS=1`、`EXTRA_PREFER_OFFLINE=false`（**允许联网**，UI 必须提示「语音由系统识别服务处理，可能联网」）、可选 `EXTRA_LANGUAGE=languageTag`（取 App 当前语言，缺省不传交由系统）。
- 生命周期：`destroy()` 在每个终态路径（`onResults`/`onError`/用户取消/切后台/宿主销毁）**有且仅有一次**；`SpeechRecognizer` 实例一次会话一个（失败重试=重新录音，不复用同一段，见 §3.10）。
- 错误映射（稳定码，绝不透传系统原文）：

| `onError` | `VoiceReason` | 用户可见结论 |
|---|---|---|
| `ERROR_INSUFFICIENT_PERMISSIONS` | `permissionDenied` | 需授权麦克风 |
| `ERROR_NO_MATCH` / `ERROR_SPEECH_TIMEOUT` | `recognitionFailed` | 没听清/没检测到语音 |
| `ERROR_NETWORK` / `ERROR_NETWORK_TIMEOUT` / `ERROR_SERVER` / `ERROR_SERVER_DISCONNECTED` | `recognitionFailed`（细节=网络） | 系统识别服务网络异常 |
| `ERROR_RECOGNIZER_BUSY` / `ERROR_TOO_MANY_REQUESTS` | `busy`（新增） | 识别服务忙，稍后重试 |
| `ERROR_AUDIO` / `ERROR_CLIENT` | `audioInvalid` | 录音链路异常 |
| 其它整数 | `recognitionFailed` | 通用失败 |

### 3.6 中断：后台 / 来电 / 服务异常

| 触发 | 检测点 | 行为 | 不允许 |
|---|---|---|---|
| 切后台 / 息屏 | Dart `WidgetsBindingObserver.didChangeAppLifecycleState ∈ {inactive, paused, hidden}` | 停录（`abortRecording`/`cancelSystemRecognition`）→ `VoiceSession.interrupt()` → `awaitingDecision`；回前台由用户选「识别已录内容」或「丢弃」 | 不后台上传、不在后台继续采集、不自动识别 |
| 来电/其它 App 抢音频焦点 | 原生 `OnAudioFocusChangeListener` | 同上（`interrupted(audio-focus)`） | 不静默继续录音 |
| 采集异常 | 原生 `read()` 返回负值 | 同上（错误码 `audioInvalid`） | 不把半截音频当完整段落静默送识别 |
| App 被系统结束 | 无（进程死亡） | 重开即 `idle`，无残留音频 | 不做音频恢复、不写盘续命 |

### 3.7 PCM → WAV（单一真相：Dart）

- 原生**只返回裸 PCM16LE 单声道 16 kHz**；WAV 头由 `CanonicalWav.build(pcm16le, maxBytes: catalog.maxAudioBytes)` 在 Dart 侧构造。
- 理由：规范格式已在领域层实现并单测（头字段/长度一致性/奇数字节/时长）；让 Kotlin 再造一遍头等于两套真相，且宿主校验按 DSH `validateWave`，两边必须逐字节一致。
- `build` 抛错（奇数长度/超字节上限）→ `VoiceReason.audioInvalid`/`audioTooLong`，**不送网络**。
- 字节数换算：`16 kHz * 2 B * 秒`；120 秒 = 3,840,000 B（< 4 MiB 宿主默认上限），base64 后 ≈ 5.12 MB（< 8 MiB 端点体限）。

### 3.8 录音上限（录音前必须显示）

- 上限来源：宿主 `catalog.maxDurationSeconds`（缺省 120）与 `catalog.maxAudioBytes`（缺省 4 MiB）；云端方式再取 `min(宿主, 120 s / 8 MiB)`。
- 系统方式不依赖宿主 → 本地上限 120 s（并在 UI 注明「系统识别可能因静音/超时提前结束」）。
- 展示时机：方式选择面板与录音中的计时环都显示「最长 N 秒」。
- 触顶：**自动结束并识别已录内容**（不是丢弃）。云端方式在用户已同意首用告知后，自动识别视为已授权调用（持续云端标识可见）。

### 3.9 失败同段重试的可行性口径（评论 4237 的核心风险）

| 方式 | 同一段音频保留 | 能否重试同一段 | 依据 |
|---|---|---|---|
| 宿主本地（SenseVoice） | 能（App 内存持有 WAV） | **能**：同一 `providerId` 重新 `transcribe` | 音频由我们自己采集，WAV 可复用 |
| DeepSeek 云端 | 能（同上） | **能**，但**每次重试都会再次计费** | DeepSeek 按音频时长计费；同一段重复提交=重复扣费 |
| 系统识别 | **不能保证** | **本轮：不能** | `onBufferReceived` 无保证调用 + 采样率未知（§1.5）；`EXTRA_AUDIO_SOURCE` 仅 API 33+、服务可选支持、不支持时会**开麦**；两条都不满足「可依赖」标准 |

**因此系统方式的失败处理必须换成诚实口径**（不得静默降级，也不得假装支持）：

- 系统方式 `retainFailedClip = false`，失败/中断后 UI 提供「**重新录音**」与「**改用电脑端识别**」，**不提供**「重试这一段」。
- 文案示例（中文）：「系统识别无法保留这段音频（Android 限制），失败后只能重新录音；你也可以改用电脑端识别。」
- `VoiceMethod.system` 的可用性**永远只能是 `unverified`**（即使权限/服务齐备），直到真机矩阵验证通过（§10.3）。

### 3.10 明确不做（本轮）

后台录音、锁屏录音、通话中录音、双路采集（`AudioRecord` + `SpeechRecognizer` 并存——Android 并发麦克风不可依赖）、`EXTRA_AUDIO_SOURCE` 回放、系统方式的流式结果上屏（`partial` 只用于本地 UI，默认不显示）。

---

## 4. 宿主本地识别的 mobile adapter 契约

### 4.1 端点总表（`/m/api` 前缀，全部走既有全局鉴权门）

| 方法 / 路径 | 请求体 | 成功（200） | 主要错误 | 幂等 |
|---|---|---|---|---|
| `GET /m/api/voice/catalog` | — | 见 §4.2（v3.3.2 #192 起无语音服务也返回可用子集，不再 503） | 503 `speech-service-missing`（仅无静态 provider 时） | 是 |
| `POST /m/api/voice/prepare` | `{providerId}` | `{ok:true, provider:{...}}`（调用后立即回读该 provider 状态） | 400 `unknown-provider` / `provider-not-preparable` / 503 | 是（join-or-start） |
| `POST /m/api/voice/prepare/cancel` | `{providerId}` | `{ok:true, provider:{...}}`（已 settle） | 400 `unknown-provider` / 504 `cancel-timeout` | 是 |
| `POST /m/api/voice/transcribe` | `{providerId, language?, audioBase64}` | `{ok:true, text, audioSeconds, inferenceSeconds}` | 400 `invalid-audio` / `audio-too-long` / `unknown-provider` / 409 `busy` / `provider-unprepared` / 413 `audio-too-large` / 502 `credentials-missing`/`credentials-invalid`/`transcription-failed` / 503 `upstream-busy` / 504 `upstream-timeout` / 503 `speech-service-missing` | 否（一次=一次调用） |

**不提供**：`configure`（不在手机端写宿主 profile）、`send`、任何附件/会话事件端点、`downloadSource` 选择（§4.7）。

### 4.2 `GET /m/api/voice/catalog` DTO（权威、异步、每次现取）

```json
{
  "ok": true,
  "supported": true,
  "maxAudioBytes": 4194304,
  "maxDurationSeconds": 120,
  "audioFormat": {"container":"wav","codec":"pcm16","sampleRate":16000,"channels":1,"bitsPerSample":16},
  "providers": [
    {
      "id": "sensevoice-local",
      "name": "SenseVoiceSmall (INT8)",
      "location": "host-local",
      "languages": ["auto","zh","en","yue","ja","ko"],
      "preparation": "ready",
      "preparationProgress": {"completedBytes": 0, "totalBytes": 0},
      "setupEstimate": {"diskBytes": 250000000, "memoryBytes": 400000000, "minutesMin": 1, "minutesMax": 10},
      "configured": true
    },
    {
      "id": "deepseek-cloud",
      "name": "DeepSeek ASR (cloud)",
      "location": "cloud",
      "languages": ["auto","zh","en","yue","ja","ko"],
      "preparation": "",
      "configured": false
    }
  ]
}
```

字段纪律：

- **白名单投影**：只允许上表字段；`id`/`name`/`languages` 继续走 `voice-capabilities.js` 的 `safeLabel` + 敏感形态过滤（防 token/路径/URL/base64 外泄）；未知字段一律丢弃。
- `preparation` 保持**扁平字符串** `phase[:step]`（与既有 `VoiceProviderInfo.fromJson` 兼容）；非白名单 phase → `unknown`。**判可用性只能取 `:` 之前的 phase**（`ready:load` 仍是 ready），不得整串比较。
- `preparationProgress` 只在 `downloading` 时出现，且只含非负数字（无 URL、无源、无错误原文）。
- `setupEstimate` 只放**数字**（`diskBytes`/`memoryBytes`/`minutesMin`/`minutesMax`），全部 `Number.isFinite && > 0` 才放，否则整块省略（UI 用兜底文案）。
- `configured`：**只有云端 provider 有意义**；由宿主用 `credentials.resolve(credentialRef('DEEPSEEK_API_KEY'))`（或 `process.env.DEEPSEEK_API_KEY`，与 `/balance` 同源）**只探存在性**得出布尔值，**绝不返回 Key**。本地 provider 恒 `true`。
- **为何不进 bootstrap/hello**：`speechCapabilityOf(ctx)` 是**同步**函数，而凭据解析是**异步**。能力位继续只做「宿主是否有语音服务 + roster 形状」的粗判（fail-closed），权威细节只在 catalog（异步）。这条约束是为了不让 `/bootstrap` 变慢或变得不稳定，必须遵守。

#### 4.2.1 GitLab #192：云端 ASR 与 `speechToText` 解耦

**理由**：`deepseek-cloud` 走 DeepSeek HTTP ASR，只依赖电脑端解析的 Key 与宿主录音上限，**不需要宿主本地语音栈**。把它绑在 `speechToText` 上既非安全需要，也让「填了 Key 就能用云端」不成立：没有该服务的宿主会整体 503，Key 的存在性检查根本不会执行，App 把所有电脑端方式误判为不可用并周期性重试刷 WARN。

**改法（契约不变部分）**：
1. 云端 provider **无条件构造**；有 `speechToText` 时仍按原逻辑 `register()` 进宿主注册表（行为与 #181 一致），没有服务时由 adapter **直连**调用 `provider.transcribe()`（只对 `location:"cloud"` 生效；host-local 缺 controller 仍 fail-closed）。
2. catalog 在无 `speechToText`/`speechController` 时返回 `200 ok:true` 的可用子集：云端 provider + host-local 占位（`available:false`、`reason:"speech-service-missing"`、不带 `configured`）。**不得**伪造 host-local 可用，也**不得**因此隐藏云端。
3. `available`/`reason` 为纯增量字段，只出现在显式不可用的 provider 上；其余 provider 形状与语义完全不变。
4. 安全边界不变：Key 仍只在电脑端解析、只进上游 `Authorization` 头；不写日志/响应；云端仍需用户同意后才发起。

**App 侧配套**：catalog 失败退避（窗口内复用失败态，不周期性重试；进入设置/面板或手动刷新才 force），同一失败只在状态变化时记一条 WARN；`available:false` 不再被降级成「需准备」。详见 `docs/03-api.md` §6.31。

### 4.3 `POST /m/api/voice/transcribe` 细节

```text
请求：{"providerId":"sensevoice-local","language":"zh","audioBase64":"<规范 16k 单声道 PCM16 WAV 的 canonical base64>"}
成功：{"ok":true,"text":"上海今天天气怎么样？","audioSeconds":3.2,"inferenceSeconds":0.42}
```

- 校验顺序（**全部在调用 provider 之前**）：`providerId` 非空且**必须**在本次 roster 中（不传=400，绝不使用默认 provider）→ body 体积 ≤ `voiceBodyLimit(maxAudioBytes)` → base64 canonical（`audio.toString('base64') === encoded`）→ `validateCanonicalWave`（16 kHz/单声道/PCM16/头与长度一致/时长 ≤ `maxDurationSeconds`）。
- 端点体限：`voiceBodyLimit(n) = min(16 MiB, max(8 MiB, ceil(n*4/3) + 8192))`，实现为纯函数并单测；超限先按 `content-length` 预检回 413（照 `rest === "/send"` 的既有写法），再交给 `readJson(req,res,limit)` 兜底。
- 实际调用：`speechController.transcribe({audioBase64, providerId, language?}, signal)`，`signal = AbortSignal.any([客户端断开信号, 宿主中止信号])`；监听 `req.on('close')`→abort（**只**用于释放宿主资源；手机侧取消不依赖它，见 §7.2）。
- `language`：**本轮 App 一律不传**（由宿主 `language` 默认 `auto` 决定）。理由：`resolve()` 会用该值对所选 provider 的 `languages` 做严格校验，手机端猜一个语言可能直接换来「语言不支持」失败；`languages` 字段只用于展示与浏览器端选择。端点仍接受可选 `language`（长度 ≤ 32、必须被该 provider 接受），便于将来显式指定。
- 结果：`projectTranscript()` 只产出 `text`（≤ 20000 字符）/`audioSeconds`/`inferenceSeconds`。
- **并发闸门**：全进程 in-flight 上限 2，超出回 409 `busy`（不做自有队列：provider 自己有有界队列，重复排队只会放大内存与延迟）。
- 超时：端点不设人造超时（provider 自己有时间界）；手机侧按方式设超时（§4.6）。

### 4.4 错误码表（唯一词汇，`voice-capabilities.js` 的 `VOICE_REASONS` 扩展）

| 码 | HTTP | 触发 | App `VoiceReason` |
|---|---|---|---|
| `speech-service-missing` | 503 | 无 `speechController`（宿主未启用实验语音 Bundle）；**catalog 例外**：无服务时返回可用子集，仅 host-local 以 `reason:speech-service-missing` 标记（#192） | `methodUnavailable` |
| `snapshot-unavailable` / `projection-failed` | 503 | 读 roster 失败 | `methodUnavailable` |
| `unknown-provider` | 400 | providerId 不在 roster | `methodUnavailable` |
| `provider-not-preparable` | 400 | `prepare` 目标无 preparation | `methodUnavailable` |
| `invalid-audio` | 400 | base64/WAV 不合规 | `audioInvalid` |
| `audio-too-long` | 400 | 时长超 `maxDurationSeconds` | `audioTooLong` |
| `audio-too-large` | 413 | 体积超限 | `audioTooLong` |
| `provider-unprepared` | 409 | provider 报未 ready/standby 就转写 | `providerUnprepared`（新增） |
| `busy` | 409 | 并发超限 | `busy`（新增） |
| `credentials-missing` / `credentials-invalid` | 502 | 云端无 Key / 上游 401、403 | `credentialsMissing`（新增） |
| `transcription-failed` | 502 | provider 抛错（含其它未分类） | `recognitionFailed` |
| `upstream-busy` | 503 | 上游 429/503 | `recognitionFailed` |
| `upstream-timeout` | 504 | 上游 408/504/网络超时 | `recognitionFailed` |
| `cancel-timeout` | 504 | 取消准备超时（>>典型耗时） | `none`（只提示，不改状态） |

**`detail` 纪律**：`detail` 只能是固定短常量；**禁止**把 provider/上游的原始 message、URL、路径、状态码文本塞进 `detail`（`api.dart` 的 `ApiException.message` 就取自 `detail`，且 `postJson` 会把异常 `toString()` 写进 AppLog）。上游诊断信息只允许宿主侧 `logger.warn` 一行脱敏摘要（不含音频、转写、Key、URL 查询串）。

### 4.5 上限与生命周期

| 项 | 契约 |
|---|---|
| 录音上限 | 宿主 `catalog` 为准；缺省 4 MiB / 120 s；手机录音前展示 |
| 准备（下载/加载） | **Host 拥有**：`prepare()` 是 join-or-start；HTTP 断开不取消；只有 `prepare/cancel` 显式取消；手机轮询停止 ≠ 取消 |
| worker 空闲回收 | 由 provider 自己的 `idleTimeoutMs` 决定；模型缓存保留，不重复下载 |
| provider 注册寿命 | `speechToText.register()` 的 disposer 在插件卸载时调用（`ctx.effect`），注册内已接受的请求随注册取消 |
| 转写取消 | 端点自带 abort（§4.3）；`transcribe` 不写任何持久状态 |
| 宿主重启 | 内存中准备状态丢失，磁盘已校验缓存保留；手机重新 `catalog` 即可 |

### 4.6 准备流程（用户确认 + 轮询）

```text
手机：读 catalog → host-local 的 preparation phase（`:` 前）∉ {ready, standby}
  → 面板显示「需先准备模型」+ 宿主给的 setupEstimate 数字（磁盘/内存/预计时长）
  → 用户点「准备」后 **才** POST /voice/prepare
  → 每 1 s GET /voice/catalog（最长 30 min，退避到 2 s/5 s，终态即停）
  → ready/standby → 允许录音；failed → 显示固定文案 + 「重试准备」「取消」
  → 用户「取消准备」→ POST /voice/prepare/cancel
```

- 未准备**不允许开始录音**（DSH 明确「转写不会触发准备下载」，先录必失败）。
- 不静默下载：没有用户点「准备」就绝不调用 `prepare`。`/bootstrap` 与 `catalog` 都没有副作用。
- 文案不得硬编码 239 MB：优先用 `setupEstimate`；无估算时用「模型需要下载并在电脑端占用磁盘与内存（大小以电脑端提示为准）」。

### 4.7 刻意不做

- 不暴露 `downloadSource`（来源 URL 属敏感形态，投影与 UI 都不该出现；宿主默认策略=探活+回退，够用）。
- 不做 SSE 语音流：准备进度用轮询（低频、可停、无协议新增）；转写是一次性请求。
- 不用上传文件/multipart：沿用仓库 base64 JSON 惯例（与 `/send` 图片同族）。

### 4.8 端点登记与鉴权（必须满足门禁）

- `lib/index.js` 用**逐条精确分派**（`if (rest === "/voice/catalog") …`），不要用 `rest.startsWith("/voice/")`——门禁的正则只识别 `rest === "…"` 与 `new Set([...]).has(rest)`，`startsWith` 会变成「看不见的端点」。
- `lib/endpoint-registry.js` 增 4 条：`{path:"/voice/catalog", methods:"GET", capability:"speech"}`, `{path:"/voice/prepare", methods:"POST", capability:"speech"}`, `{path:"/voice/prepare/cancel", methods:"POST", capability:"speech"}`, `{path:"/voice/transcribe", methods:"POST", capability:"speech"}`（`capability:"speech"` 已在 bootstrap 的 `capabilities` 块声明，门禁可过）。
- 鉴权：靠 `/m/api/*` 的**全局门**（`x-mobile-token`/cookie，401 `auth-required`）。端点内不重复实现鉴权；但**不得**把这些端点加进 `/qr-config`、匿名 APK 那类豁免分支。

---

## 5. DeepSeek 云端 ASR

### 5.1 宿主新增 provider（唯一实现方式）

```js
// lib/voice-cloud-provider.js
export function createDeepSeekSpeechProvider({ resolveKey, fetchImpl, maxDurationSeconds, maxAudioBytes })
  → { info: { id:'deepseek-cloud', name:'DeepSeek ASR (cloud)', location:'cloud',
              languages:['auto','zh','en','yue','ja','ko'] },
      transcribe(input, signal) → { text, audioSeconds, inferenceSeconds } }
```

- **id 用 `deepseek-cloud`**（不用 `deepseek`）：避免与将来任何同名 provider 冲突；`voice_input.dart` 的 `hostProviderId` 映射同步改（§8.4）。
- `languages` 故意与 SenseVoice 同集合：因为 `SpeechToText.resolve()` 会用**全局默认 language**（默认 `auto`，浏览器端可能被改成 `zh` 等）校验所选 provider；云端没有语言参数，接受全部集合才能不被别人的语言偏好打断（提示语由 provider 忽略）。
- **无 `preparation`**：云端即时可用（不下载、不占磁盘）；因此 `preparation:""`，UI 不得对云端显示准备流程。
- 注册（只在服务存在时，可选依赖，不加入 `inject` 数组以免变成硬依赖）：

```js
ctx.inject(["speechToText"], (speechCtx) => {
  const off = speechCtx.effect(() => {
    const dispose = speechCtx.speechToText.register(provider);   // 重复 id 会抛错
    return () => { void dispose().catch(() => {}); };
  });
  // register 抛错（id 冲突/服务异常）→ 一行脱敏 warn，不阻断插件
});
```

`ctx.inject` 是 Cordis 的可选注入写法（`dsh-agent`、`dsh-api-remote-access` 等同款用法）：服务不存在时回调不跑，出现时补跑，服务消失时随之释放。

### 5.2 请求/响应映射

- 先本地校验：canonical WAV（复用 `validateCanonicalWave`）、`duration ≤ min(宿主 maxDuration, 120)`、`bytes ≤ min(宿主 maxAudioBytes, 8 MiB)`，越界直接抛稳定码（`audio-too-long`/`audio-too-large`），**绝不把超限音频发给上游再吃 400/413**。
- `POST https://api.deepseek.com/v1/tools/asr`，`Authorization: Bearer <key>`，`FormData` 的 `file` 字段（`Blob([audio],{type:'audio/wav'})`，文件名 `speech.wav`），`signal` 直连。
- 200 → `{text, audioSeconds: duration_ms/1000, inferenceSeconds: 本地实测}`。
- 状态码映射：400→`invalid-audio`；413→`audio-too-large`；408/504→`upstream-timeout`；429/503→`upstream-busy`；401/403→`credentials-invalid`；网络/DNS/证书→`transcription-failed`；200 但 body 非 JSON 或缺 `text`→`transcription-failed`。
- `text` 允许为空串（= 没识别到语音），由 App 显示「没有识别到内容」，不视为错误。

### 5.3 凭据复用边界（手机永不持有 Key）

| 层 | 允许 | 禁止 |
|---|---|---|
| 手机 App | 拿 `configured:false` 布尔 → 提示「请在电脑端配置」 | 任何 Key 字段、输入框、存储、日志、URL 查询、请求头自定义 |
| 宿主端点 | 只转发 `providerId/language/audioBase64` | 在响应里回显 Key 或凭据指纹 |
| 宿主 provider | `credentials.resolve(credentialRef('DEEPSEEK_API_KEY'))`，缺则回退 `process.env.DEEPSEEK_API_KEY`（与 `/balance` 同源策略） | 把 Key 写日志/错误/`setUp`/profile；从手机请求体读取 Key |

### 5.4 首次启用告知（必须有，且之后持续标识）

- 首次选中云端方式（或首次点击云端录音）时弹**一次性**确认：
  - 发送对象：「音频将发送到 **DeepSeek 官方 ASR（api.deepseek.com）**，由电脑端已配置的 DeepSeek 凭据调用。」
  - 费用：「按音频时长计费（官方文档：0.78 元/小时，限时 0.39 元/小时；以使用时官方文档为准）。最长 120 秒。」
  - 隐私：「音频不落盘、不进会话、不进日志，请求结束即从内存释放。」
  - 按钮：「同意并继续」/「取消」（默认取消）。
- 同意状态存本机布尔 `voice_cloud_consent_v1`（**只存布尔**），重装/清数据后重新询问。
- 之后：**录音界面持续显示云端标识**（如「云端 · DeepSeek」），且每次云端转写期间可见。
- 未配置凭据（`configured:false`）时：方式面板直接显示「不可用：请在电脑端 设置 → 模型 填写 DEEPSEEK_API_KEY」，点击不发起请求（也就不会弹费用确认）。

### 5.5 计费口径（不得夸大、不得承诺）

- 文案只陈述「按音频时长计费」+ 官方价格区间 + 文档链接，不写「大约几分钱」之类自造换算。
- **重试=再次计费**：保留段落的重试按钮在云端方式下必须显示「重试会再次计费」。
- **取消不退费**：转写发出后用户取消/失败，音频可能已被上游按秒计费；不能承诺「取消不扣费」。
- 自动触顶识别（§3.8）对云端=一次付费调用，用户已在开始录音前看到上限与云端标识。

### 5.6 失败不自动切换

任何云端失败（含 `credentials-missing`、`upstream-*`）都**不得**改走本地/系统。UI 只给「重试（再次计费）」「丢弃」「改用其它方式（用户显式选择）」。宿主侧同样不切换：`speechController.transcribe` 只走 `resolve()` 定下的 provider（上游契约已如此，我们不包装回退）。

### 5.7 已知风险

1. **浏览器侧可见**：`speechToText` roster 是共享的，注册 `deepseek-cloud` 后 **DSH Web 端语音选择器也会看到它**（同样的 provider 列表）。这是「单一 roster」的必然代价；若要只在手机出现，得让上游 UI 支持按来源过滤（本轮不做）。**待裁决 Q2。**
2. **id 冲突**：若别的插件先注册了 `deepseek-cloud`，我们的 `register()` 会抛错（不替换）。处理：一行脱敏 warn + 该 provider 使用既存注册（我们无法保证其行为）。风险低但须记录。
3. **上游计费不可退**：见 §5.5。
4. **DeepSeek 文档变动**：格式/限额/价格以使用时官方文档为准（本文摘录仅 2026-12-01 事实）。

---

## 6. 隐私与日志

### 6.1 数据分类

| 数据 | 敏感度 | 允许的落点 | 生命周期 |
|---|---|---|---|
| 原始 PCM / WAV | **最高** | 仅进程内存（Dart `List<int>` / Kotlin `ByteArray`） | 成功/取消/丢弃/离开页面即释放；进程死亡即消失 |
| 转写文字 | 高（用户内容） | 输入框草稿（现有 per-session 草稿）、用户显式发送后的消息 | 与草稿同寿命（现有清草稿逻辑） |
| 云端凭据 | **最高** | 只存在电脑端 `credentials`/环境变量 | 手机永不接触 |
| 方式偏好 / 云端同意 | 低 | `shared_preferences`（`voice_method`、`voice_cloud_consent_v1`） | 直到用户改/清数据 |
| 准备状态、上限、provider 元数据 | 低 | 响应与内存 | 瞬时 |

### 6.2 禁止落点（硬约束）

- ❌ 会话事件、SSE 帧（含 `hello`/能力位）、会话附件、`/m/api/send`
- ❌ 任何文件：不写 WAV/临时文件、不写 App 目录、不进 MediaStore、不进 `path_provider` 目录
- ❌ AppLog（`lib/logger.dart`，会写本地文件 + 设置页可复制）与宿主日志：**不得**出现音频字节、base64 片段、转写文字、Key、provider 原始错误 message、URL 查询串
- ❌ 错误响应 `detail`、`/diagnostics`、崩溃上报字段
- ✅ 允许：`method`、稳定 `reason` 码、`phase` 在 DEBUG 级别出现（无内容、无时长、无字节数）

### 6.3 迟到写入与跨会话

- `VoiceController` 增 **generation 守卫**（§8.1）：`cancel/discard/interrupt/start` 都 `++generation`；识别返回时若 generation 变了 → 丢弃结果、不插入、不改状态。
- UI 层再守一道：录音开始时捕获 `(sessionId, api.connectionEpoch)`；结果返回时若 `sessionId != 当前会话` 或 `connectionEpoch` 变了 → **不插入**、不改任何草稿、提示「会话已切换，识别结果已丢弃」。**不**把结果写回旧会话草稿（避免用户看不见的跨会话写入）。
- 宿主不保存任何语音相关状态（除 provider 准备状态与缓存模型），因此宿主侧不存在「跨会话迟到写入」。

### 6.4 清理时机（对齐 4237）

成功识别 → 立刻清内存段；用户取消 → 清；用户丢弃 → 清；离开会话/页面销毁 → 清；切换连接 → 清；准备失败不影响音频（音频只在录音期存在）。

---

## 7. App 交互与状态

### 7.1 入口

- 位置：composer 第二层右侧固定组，建议顺序 `[语音][上下文圆环][发送]`；图标按钮与发送按钮同尺寸（32×32 视觉），**命中区 ≥ 44dp**；录音中按钮变为「停止」态（同位置，语义确定，不移动按钮位置）。
- 长按（或 ⊕ 菜单项「语音输入方式」）打开方式面板；面板内容：三方式 + 每项的诚实状态标签（可用 / 需准备（含大小）/ 未验证 / 不可用（原因）/ 未配置凭据）。
- 未连接宿主时：语音按钮隐藏或禁用（系统方式其实不依赖宿主——**决策**：未连接时仍允许系统方式，因为它是纯手机能力；宿主方式在面板里标「未连接」）。这条符合 `voice_input.dart` 的「宿主缺失不影响系统方式」不变量。

### 7.2 用户可见状态机

| 状态 | 触发 | UI | 允许的操作 |
|---|---|---|---|
| `idle` | 初始/成功后 | 麦克风（可点） | 开始录音、打开方式面板 |
| `permissionPrompt` | 首次点击且未授权 | 系统权限弹窗 | 允许/拒绝 |
| `needsPreparation` | 选 host-local 且 preparation 的 **phase**（`:` 前）∉ `{ready, standby}` | 面板：需准备 + 宿主数字 + 磁盘/内存提示 | 准备 / 取消 / 换方式 |
| `preparing` | 已 POST prepare | 进度（轮询）+「取消准备」 | 取消准备（**不是**取消轮询） |
| `cloudConsent` | 首次云端 | 告知弹窗（对象/费用/隐私） | 同意 / 取消 |
| `recording` | 已授权 + 已准备 | 计时环 + 上限 + 波形 + 「点一次结束」+ 云端标识 | 结束、取消（`abortRecording`） |
| `recognizing` | 录音结束 | 进度（不定长）+ 当前方式 | 无取消按钮（见下） |
| `awaitingDecision` | 失败/中断（保留段落） | 卡片：保留这段 / 丢弃 / 换方式 | 重试（同一方式，云端提示再次计费）/ 丢弃 / 换方式 |
| `failedNoRetain` | 系统方式失败/中断 | 卡片：「重新录音」/「改用电脑端」 | 重新录音 / 换方式 |

- `recognizing` 不提供取消：手机侧取消不会让上游退款，也不会让宿主更省（DSH 单 worker 会做完并回收）。如用户离开页面 → 页面销毁即丢弃结果（§6.3 守卫）。**这是一条明确的产品取舍**，须在评审时知悉。
- 切方式只在 `idle` 允许；`recording/recognizing/awaitingDecision` 禁止切换（`VoiceSession.selectMethod` 已如此实现）。

### 7.3 方式选择与记忆

- 键：全局 `shared_preferences` `voice_method`，值 = `storageKey`（`system`/`host-local`/`deepseek-cloud`）；未知值 → 回默认方式（#194 前为 `system`，现为 `deepseek-cloud`；fail-closed，不猜）。
- 默认 `system`（4237 明确）。**GitLab #194 起已变更**：默认改为 `deepseek-cloud`，系统识别降为可选；变更与理由见 §15（本节其余语义不变）。
- 记忆的是**用户选择**，不是可用性：选中的方式后来变不可用 → 面板如实显示「不可用（原因）」，并保留选择（不自动换成别的）。
- 未连接宿主时若记忆的是 host-local/cloud → 面板标「未连接电脑端」，按钮点击只提示，不回退系统方式。

### 7.4 插入光标/选区与发送

- 录音结束 → 识别 → `applyTranscriptToDraft(draft:_inputCtrl.text, selectionStart/End:_inputCtrl.selection, transcript)` → 用 `TextEditingValue` 一次性写回（先清 IME composing），再 `store.saveDraft(sessionId, 新文本)`。
- 不做 trim、不自动加空格/标点、不追加换行。
- **不发送**：发送仍由用户点现有发送按钮；语音不碰 `/m/api/send`、不碰附件、不碰队列。
- 失败时草稿**逐字不变**（领域层保证；UI 不得为了「显示识别中」改写输入框内容）。

### 7.5 诚实降级提示文案（必须逐条落地，中英双语 `L10n.t`）

| 场景 | 文案要点 |
|---|---|
| 系统方式 | 「语音由系统识别服务处理，**可能联网**。」+ 失败后「系统识别无法保留这段音频（Android 限制），只能重新录音。」 |
| 宿主未启用语音服务 | 「电脑端未启用语音服务（实验性语音输入 Bundle）；系统识别仍可用。」 |
| 宿主方式未验证 | 「该方式尚未在真实设备/宿主上验收，可能失败。」 |
| 云端首次 | 见 §5.4 |
| 云端未配置凭据 | 「请在电脑端 设置 → 模型 填写 DEEPSEEK_API_KEY。」 |
| 未准备模型 | 「需要先在电脑端准备模型（约 X MB 磁盘、Y MB 内存）。」/ 无估算时兜底文案 |
| 识别失败（保留段落） | 「识别失败，这段音频已保留（仅内存）。重试仍用当前方式。」 |
| 云端重试 | 「重试会再次计费。」 |
| 会话已切换 | 「会话已切换，识别结果已丢弃。」 |

### 7.6 与 ui-designer 的分工

本契约定：状态集、可用性语义、必现文案要点、命中区下限、云端持续标识、按钮语义。**视觉**（图标、颜色、动效、波形样式、面板排版）由 ui-designer 出规范，但不得删减上述状态或文案要点，也不得把「未验证/不可用」画成可用。

---

## 8. 领域层必须补的改动（实现方清单，均在 `voice_input.dart` + 其测试内）

> 这些是新增需求导致的**必要**修正，不是重构。全部要配单测。

### 8.1 generation 守卫（正确性缺陷修复）

现状：`cancel()` 可在 `recognizing` 调用（回 idle），但迟到的 `recognizer.recognize(...)` 成功会执行 `session.succeed()` 并返回 `success(transcript)`，调用方可能把文字插进已取消的会话。

契约：`VoiceController` 加 `int _generation`；`start/finishRecording/cancel/discard/interruptForBackground` 中任何**使当前识别失效**的动作都 `++_generation`；`_recognizeRetained()` 捕获当时的 generation，完成后若不等 → 返回 `failure(VoiceReason.recordingCancelled)`，不 `succeed()`、不清别人已清的段。

### 8.2 可用性语义（准备/凭据）

- 新增 `VoiceAvailability.needsPreparation`：`host-local` 且 provider 存在但 preparation 的 **phase**（`:` 前）∉ `{ready, standby}` → `needsPreparation`（**不是** `available`，也**不是** `unavailable`）。
- `deepSeekCloud`：provider 存在且 `configured == true` → `available`；`configured == false` → `unavailable`；字段缺失（旧宿主）→ `unverified`（允许尝试，失败给稳定码）。
- `preparation == 'unknown'`（白名单外）→ 按 `needsPreparation` 处理（保守：不让用户在状态不明时录音）。
- `system`：保持永远 `unverified`（真机未验证），`isUsable` 语义不变。
- 现有断言「provider 存在即 available」的测试需要相应更新并新增三态用例。

### 8.3 新增 `VoiceReason`

`credentialsMissing`、`providerUnprepared`、`busy`（`wireName` 分别为 `credentialsMissing`/`providerUnprepared`/`busy`），与 §4.4 的 HTTP 码一一映射。

### 8.4 provider id 映射

`VoiceMethod.deepSeekCloud.hostProviderId` 由 `'deepseek'` 改为 `'deepseek-cloud'`（§5.1）；对应测试同步改。

### 8.5 新增测试（最小集）

`cancel during recognizing → 迟到成功被丢弃`、`interrupt 后迟到成功不插入`、`needsPreparation 三态`、`configured 缺失/true/false`、`providerId 映射`、`audioTooLong 由 catalog 上限驱动`。

---

## 9. 实施切片（写入范围不重叠，可并行交接）

| 切片 | 内容 | 写入范围 | 依赖 |
|---|---|---|---|
| **S1 宿主端点 + 投影扩展** | `voice-adapter.js`（新）、`voice-capabilities.js`（导出复用 + `buildVoiceCatalog`）、`index.js` 4 端点 + 注册调用、`endpoint-registry.js` | `lib/**` | 无（可立即做） |
| **S2 云端 provider** | `voice-cloud-provider.js`（新）+ `index.js` 接线 | `lib/**`（与 S1 同一文件区，需串行或明确分块） | 无 |
| **S3 领域层修正** | §8 全部 + 测试 | `dsh-mobile-app/lib/voice_input.dart`、`dsh-mobile-app/test/voice_input_test.dart` | 无 |
| **S4 App 传输/平台缝** | `voice_host_recognizer.dart`、`voice_native.dart`、`voice_prefs.dart`、`api.dart` 4 方法、manifest、`VoiceBridge.kt`、`MainActivity.kt` | `dsh-mobile-app/lib/*`、`dsh-mobile-app/android/**` | S3（类型）、S1（端点形状） |
| **S5 UI 接线** | `chat_screen.dart`：按钮/面板/告知/插入/守卫/文案 | `dsh-mobile-app/lib/screens/chat_screen.dart` | S3、S4 |

S1 与 S2 都写 `lib/index.js` → 必须串行或事先约定插入点（建议 S1 先落 4 端点与 `import`，S2 只加 provider 注册两行 + 独立文件）。

---

## 10. 验证矩阵

### 10.1 本机可自动化（本轮必须全绿，作为交付证据）

| 范围 | 命令 | 覆盖 |
|---|---|---|
| Dart 领域 | `cd dsh-mobile-app && flutter test --no-pub test/voice_input_test.dart` | 现有 30 例 + §8.5 新增 |
| Dart 传输/UI | `flutter test --no-pub test/voice_host_recognizer_test.dart test/voice_ui_test.dart`（新增） | 请求体/错误码映射/偏好/同意门/跨会话守卫/按钮状态/文案存在性（**假 recognizer + 假 native + 假 http**） |
| Node 纯函数 | `node --test test/voice-capabilities.test.mjs test/voice-adapter.test.mjs test/voice-cloud-provider.test.mjs`（后两个新增） | 投影白名单/`configured`/`setupEstimate` 脱敏、请求校验、体限函数、错误映射、multipart 构造、状态码分类、Key 不出现在任何错误/日志参数、abort |
| 端点门禁 | `node --test test/endpoint-registration.test.mjs` | 4 条新端点已登记、方法一致、`capability:"speech"` 已在 bootstrap 声明 |
| 静态 | `cd dsh-mobile-app && flutter analyze`；`node --check lib/*.js` | 类型/语法 |
| 交付 | `tools/worktree.sh verify`（干净提交后） | 仓库门禁（真机与真实宿主**不在**门禁内） |

### 10.2 需要真实宿主（本机可做，但本轮**不做**，必须标未验证）

- 真实宿主启用实验语音 Bundle 后：`/m/api/voice/catalog` 真返回 `sensevoice-local`；`prepare` 真实下载（239 MB 量级）；真实 WAV 转写出中文。
- 真实宿主**未**启用 Bundle 时：端点 503 `speech-service-missing`、App 显示诚实降级（可用假 ctx 单测覆盖，但「真宿主没装 Bundle」这一态未实测）。

### 10.3 必须真机（整体延后，用户已裁决）

| 项 | 为什么必须真机 |
|---|---|
| 权限授予/拒绝/永久拒绝三态 | 系统弹窗与 `shouldShowRequestPermissionRationale` 行为依赖 ROM |
| `AudioRecord` 16k 采集质量、AGC/降噪差异 | 设备与 `AudioSource` 实现差异 |
| `SpeechRecognizer` 可用性、联网/离线、错误码分布 | 识别服务由 Google/OEM 提供，行为不同 |
| 系统方式失败后「不能重试同段」的体验 | 需要真实识别服务验证 |
| 来电/音频焦点中断、切后台停录 | 需要真实通话与系统生命周期 |
| 锁屏/息屏、省电策略（MIUI/HyperOS 冻结） | 与仓库既有通知可靠性教训同源 |
| 云端真实调用（**付费**） | 需要真实 Key 与计费 |

### 10.4 未验证清单（本轮结束时必须在实现 PR/记录中原样保留，**不得**宣称）

- 三种方式均未在真机验收；系统方式**永远** `unverified`。
- 宿主本地方式未在真实宿主 + 真实模型上跑过（无 prepare、无下载、无转写）。
- DeepSeek 云端未做真实调用（无付费请求），格式/限额/价格仅按 2026-12-01 官方文档实现。
- Android 录音链路（权限/采集/中断/焦点）零真机证据。
- 跨会话隔离有领域层 + UI 守卫 + 单测，但**无真机长流程验证**。
- `minSdk`/`targetSdk` 实际值未核对（构建环境未运行）；API 31/33 分支仅按运行时判断实现。

---

## 11. 风险与待裁决

| # | 风险 / 问题 | 影响 | 建议 |
|---|---|---|---|
| R1 | 系统方式**无法**保留失败段落（Android 官方语义决定） | 与 4237「失败希望临时保留该段」不一致（仅系统方式） | 接受并把文案写实（§3.9）；真机后再评估 `EXTRA_AUDIO_SOURCE`（API 33+，服务依赖） |
| R2 | 云端 provider 会出现在 DSH Web 端语音选择器 | 浏览器用户多看到一个付费选项 | 接受（单一 roster 的一致性收益更大）；若要隔离，需上游 UI 支持来源过滤 |
| R3 | 云端重试会重复计费、取消不退 | 用户误解成本 | UI 强制提示（§5.5） |
| R4 | 宿主 `speechController` 是**实验性**服务，可能随 DSH 升级改形状 | 旧/新宿主行为不一致 | `ctx.get` + fail-closed + `catalog` 权威；不写死版本判断（ADR 0017 的能力探测思路） |
| R5 | 120 s / 4 MiB / 8 MiB 三组上限叠加（宿主默认、云端限制、体限函数） | 边界容易算错 | 上限一律由 `catalog` 驱动 + 纯函数单测（`voiceBodyLimit`、云端的 `min` 收敛） |
| R6 | 大 base64 体（≈5.1 MB）在弱网/低内存机型 | OOM/超时 | 端点先按 `content-length` 预检 413；App 超时 120/180 s；录音上限 120 s 封顶 |
| R7 | `MainActivity` 新增权限回调与既有通道注册顺序 | 可能影响悬浮球/文件通道 | 只新增 `onRequestPermissionsResult` 覆写与一个新通道，不改既有；构建后核对合并清单（仓库既有教训：`KeepAliveService` 曾漏声明） |
| R8 | base64 进 JSON 后 `api.dart` 的 `postJson` 会 `await` 完整响应 | 交互期间无法中断 | `recognizing` 不提供取消（§7.2），页面销毁丢弃结果 |

**需要用户/lead 裁决（Q）**

1. **Q1**：系统方式「失败不能重试同一段」是否可以接受（替代是继续研究 API 33+ `EXTRA_AUDIO_SOURCE`，需真机且可能不支持）？建议：接受，文案写实。
2. **Q2**：云端 provider 出现在 DSH Web 端语音选择器是否可接受？建议：接受。
3. **Q3**：`recognizing` 阶段不提供「取消」（避免「取消不退款/不省资源」的假承诺）是否可接受？建议：接受。
4. **Q4**：本轮**不**暴露模型下载源选择（`downloadSource`）是否可接受？建议：接受（宿主默认探活策略）。

---

## 12. 假设（若不成立需回炉）

- A1：目标宿主 DSH 版本 ≥ 0.2.2-rc.5 且用户会**手动启用**实验语音输入 Bundle；未启用时三种方式里只有系统方式可用（诚实降级）。
- A2：手机与电脑在同一局域网、`/m/api` 可达、口令已配置（既有连接前提）。
- A3：云端 Key 已在电脑端配置（`credentials` 或 `DEEPSEEK_API_KEY`），手机不参与配置。
- A4：`flutter.minSdkVersion` 与 `targetSdkVersion` 不阻碍 `AudioRecord`/`SpeechRecognizer`（两者 API 8+）；API 31/33 特性只做运行时分支。
- A5：录音仅在 App 前台，不需要麦克风前台服务（README/4237 语义一致）。
- A6：宿主 `speechController` 的 `maxAudioBytes`/`maxDurationSeconds` 不会被配置成超过 8 MiB / 120 s 后仍期望云端可用（云端会自行收敛）。

---

## 13. 待完成（本文档不代做）

- 上述 S1–S5 的实现与测试（执行者）。
- `docs/03-api.md`、`docs/09-compatibility.md`、`docs/04-security.md` 的对应条目更新（执行者，随实现提交）。
- 若需固化为 ADR（「语音输入三方式的边界与凭据/隐私契约」），合入 develop 后由集成执行者写 `docs/adr/`；本文件 §11 即素材。
- 真机验收清单（§10.3）在拿到设备后另立任务，**不得**在未验收前关闭 #181。

---

## 14. 实施修订（2026-12-01，经实测）

> 本节只记录 S1/S2 实施中与上文契约不一致、经 lead 裁定的偏离与实测事实；契约正文（§0–§13）保持不变。

1. **transcribe 的 abort 监听点（修正 §4.3）**：原文写监听 `req.on('close')`；实测 Node 在请求体读完后立即触发 `req 'close'`（此时 `res.writableEnded === false`），照原文实现会在转写开始前 abort 每一次正常请求。实施改为监听 `res.on('close')`，且仅当 `!res.writableEnded` 时 abort；语义（客户端断开即释放宿主资源，手机侧取消不依赖它）不变。
2. **language 不被 provider 接受时的错误码（补充 §4.3/§4.4）**：契约表未给该场景的码。经裁定维持 **400 `unknown-provider`**（provider + language 选型整体不可用），在调用 provider 前拒绝；本轮 App 一律不传 language，无用户影响，契约表不改。
3. **catalog 云端 `preparation` 的实际值（修正 §4.2 示例）**：DSH 的 `snapshot()` 会为无 preparation 的 provider 填 `{phase:'ready'}`，因此投影为真实的 `"ready"` 而非示例中的 `""`；App 对云端按 `configured` 判定，不做空串特判。
4. **错误响应省略 `detail`（细化 §4.4 detail 纪律）**：语音端点错误体只回 `{error:<稳定码>}`，不带 `detail`。契约只允许 `detail` 为固定短常量，省略是安全子集；App 按 `error` 码映射 `VoiceReason`。

---

## 15. 默认值变更：系统识别 → DeepSeek 云端 ASR（2026-12-03，GitLab #194）

> 本节记录对 §7.3「默认 `system`」的**显式变更**，不修改 §0–§14 的历史结论。
> 用户裁决：issue #194 评论 4377（2026-12-03）。

### 15.1 变更内容

| 项 | #181 原契约 | #194 变更后 |
|---|---|---|
| 无偏好/未知偏好 | 默认 `system` | 默认 `deepseek-cloud`（`VoicePreference.defaultMethod`） |
| 老用户已保存偏好 | 保持用户选择 | **一次性幂等迁移**：启动时把所有已保存偏好重置为云端一次；迁移标记存在后永不再改，用户之后的手动选择保留 |
| Key 未配置 | 云端不可用，不自动换方式 | 不变（停用并引导，不自动回退系统识别）；默认方式变为云端后，此场景成为首次安装的主要状态，故补全配置指引 |
| 系统识别 | 默认方式 | 可选方式（设置页标注「取决于系统识别服务，部分机型可能不可用」） |
| 云端首次同意 | 必须 | 不变（发送对象 + 按音频时长计费；未同意不上传） |

### 15.2 理由（实机事实）

- 实机小米 14 / HyperOS 3.0.307.0 / Android 16：系统语音识别服务被指向 TTS 引擎
  （`com.google.android.tts`），调用即 `ERROR_INSUFFICIENT_PERMISSIONS(9)`；
  国行 ROM 常见「没有可用的标准 `RecognitionService`」。把系统识别当默认，
  等于默认语音输入在主力机型上不可用。
- #192 已让云端 ASR **不依赖**宿主 `speechToText`（catalog 无服务时仍投影云端 provider、
  直接探测 `DEEPSEEK_API_KEY` 存在性），并在实机验收通过。云端因此成为唯一
  「装好 App + 电脑端配 Key 即可用」的路径。
- 不自动回退仍保留（#181 不变量 2）：Key 未配置时明确停用并引导配置，
  绝不静默改送系统识别，避免用户以为在用云端/以为音频不出手机。

### 15.3 实现与测试锚点

- 默认值：`VoicePreference.defaultKey = 'deepseek-cloud'`、`VoicePreference.defaultMethod`；
  `VoicePrefs.loadMethod()` 缺失/未知值回云端。
- 迁移：独立 key `voice_method_default_cloud_migrated_v1`；只由 `main()` 在 `runApp`
  前调用 `VoicePrefs.ensureDefaultMethodMigration()` 执行一次；进程内串行、flag 检查后写入，
  迁移后用户选择不被覆盖。
- UI：设置页云端置顶并标「推荐 · 默认」；系统识别标注机型风险；电脑端本地识别标注前置条件；
  Key 缺失时设置页与语音面板均显示「电脑端未配置 DEEPSEEK_API_KEY」+「电脑端 设置 → 模型」
  填写 + 保存后重启宿主。
- 回归：默认值、迁移一次性/幂等、迁移后选择保留、Key 缺失不回退、云端同意流程、
  设置页顺序与标记（`test/issue194_voice_default_cloud_test.dart` 等）。

## 16. 系统识别预检四态 + 三级归因（2026-12-08，GitLab #193）

> 本节修正 §3.2/§7.2 对「系统识别可用性」的判定，不修改 §0–§15 的历史结论。
> 用户已逐项确认 issue #193 描述（四态、时机、UI、归因、诊断、兼容、验收）。

### 16.1 问题（已实证）

`SpeechRecognizer.isRecognitionAvailable()` 只看系统里**存在**识别服务，不看
`Settings.Secure "voice_recognition_service"` 指向谁。Android 16 / sdkInt 36 实机上该
setting 被指向 TTS 包 `com.google.android.tts`，`isRecognitionAvailable()` 仍为 `true`，
真正调用才抛 `ERROR_INSUFFICIENT_PERMISSIONS(9)`，用户看起来像「权限问题」。

### 16.2 四态稳定码（仅 App 本地，不硬编码包名）

| 稳定码 | 判定 |
|---|---|
| `recognizer-ok` | 设置里的包 ∈ `queryIntentServices(RecognitionService)` 列表 |
| `recognizer-misconfigured` | 设置包非空但**不在**注册列表（TTS 包天然不注册识别服务） |
| `recognizer-unset` | 设置为空但列表非空 → 沿用「取第一个」回退，**不算异常**，仅标记未配置 |
| `no-recognizer` | 注册列表为空（设备确实没有识别服务） |

- `recognizerServiceAvailable`（保留字段）语义改为「四态可用」：`ok`/`unset` 为 true；
  `misconfigured`/`no-recognizer` 为 false。旧原生不带四态时 Dart 回退该布尔（`unknown`）。
- 计算时机：App 启动算一次（原生进程内缓存）+ 手动「重新检测」（`capability(refresh:true)`）；
  **不**在每次录音前重算。麦克风权限不进缓存，每次读取现取。
- 语言包**不**预检（无法可靠预验证，仍由服务运行时提示）。

### 16.3 capability / diagnostics 白名单

`MethodChannel("dsh/voice")` 的 `capability` 新增：`recognizerRegistered`（布尔原始事实：
设置包非空且已注册）、`recognizerStatus`（四态稳定码）；`recognizerService` 在
`unset` 时回退为第一个注册包。原生 `error` 事件的 `diagnostics` 追加
`recognizerStatus`、`recognizerRegistered`、`microphoneGranted`。

**宿主 `/m/api/voice/diagnostics` v2 契约不变**：`VoiceRecognitionDiagnostics.toJson()`
仍是原五字段，四态/注册布尔/麦克风权限只用于 App 本地展示与归因。

### 16.4 UI

- 系统识别不可用（`misconfigured`/`no-recognizer`）→ 选项**可见但禁用**（灰），旁注状态文案；
  `no-recognizer`（「设备没有可用的识别服务」）与 `recognizer-misconfigured`
  （「识别服务配置异常」）文案与指引分开；**不自动切换**其它方式。
- 「打开系统语音设置」（`Settings.ACTION_VOICE_INPUT_SETTINGS`；`resolveActivity` 为空/抛异常
  →返回 false→ 文字指引）与「重新检测」：设置页系统项旁、语音面板失败卡各一处；
  重查结果 toast「已重新检测：<结果>」。
- 快捷「改用云端」/「改用电脑端」：**点击才改偏好**；目标不可用时立即展示该方式的现有引导
  （Key 未配置 / bundle 未启用-待重启-服务缺失 / 系统预检异常）。
- 三种方式都不可用 → 设置页「语音识别方式」顶部一行汇总 + 分项指引；语音面板空状态与
  失败卡同步该汇总。

### 16.5 三级归因（`ERROR_INSUFFICIENT_PERMISSIONS(9)`）

| 事实 | 归因文案 |
|---|---|
| App 缺 `RECORD_AUDIO` | 「App 还没有麦克风权限」（不是识别服务的问题） |
| App 有权限 + 预检异常（`misconfigured`/`no-recognizer`） | 「不是权限问题：系统的语音识别服务被指向了非识别包…」/「不是权限问题：设备没有可用的…」 |
| App 有权限 + 预检正常（`ok`/`unset`）+ 仍 code 9 | 「识别服务自身拒绝了录音权限（可能是服务自身权限）」 |
| 证据不足（旧原生无四态/权限快照） | 保持 #190 原措辞，不硬下结论 |

四态取值顺序：当前能力快照显示异常（用户刚重查过）优先，其次失败快照，最后 `unknown`。

### 16.6 实现与测试锚点

- Kotlin 纯函数：`SystemRecognizerStatus.evaluate(settingPackage, registeredPackages, microphoneGranted)`
  （`dsh-mobile-app/android/app/src/main/kotlin/com/dsh/remote/SystemRecognizerStatus.kt`）；
  `SystemRecognizerStatusTest` 覆盖 TTS 指向 / 未注册包 / 正常 / 无 setting 回退 / 列表空 /
  `package/component` 规范化 / 麦克风权限不参与判定。真机改不了该 setting（无
  `WRITE_SECURE_SETTINGS`），「指向未注册包」只由单测覆盖。
- Dart：`VoiceSystemRecognizerStatus`、`VoiceSystemCapability.recognizerUsable/availability`、
  `voicePermissionBlame`、`voiceRecognizerStatusLabel/Guidance`、`voiceSystemUnavailableText`、
  `allVoiceMethodsUnavailable`、`VoiceFlow.recheckSystemRecognizer/openSystemVoiceSettings`。
- 测试：`test/issue193_recognizer_preflight_test.dart`（四态解析/文案分叉/三级归因/诊断白名单/
  重查 toast/设置页禁用与快捷切换/面板汇总），以及既有 voice 测试（#181/#190/#192/#194/#196）回归。
- 未验证：真机真实 TTS 场景（本设备）与「服务正常设备」回归需真机验收；验收清单另行排期。
