// GitLab #190：语音识别方式的**前置条件**判定（纯 Dart，无 Flutter 依赖）。
//
// 唯一目的：设置页「语音识别方式」逐条展示「满足 / 不满足+原因 / 无法预验证」，
// 且与语音面板/失败提示使用同一份能力投影（VoiceCapabilities + VoiceSystemCapability），
// 避免两处各写一套条件文案。
//
// 纪律：
// - 不猜：无法在设置页验证的项（系统语言包、网络）标 unknown，不画成绿色可用；
// - 不静默隐藏：不可用项仍返回条件与原因；
// - 不含音频、转写文本、凭据、路径或宿主地址。
import 'l10n.dart';
import 'voice_input.dart';

/// 方式的用户可见名称（设置页/提示共用，避免两处文案不一致）。
String voiceMethodTitle(VoiceMethod method) => switch (method) {
      VoiceMethod.system => L10n.t('手机系统识别', 'Phone system recognition'),
      VoiceMethod.hostLocal =>
        L10n.t('电脑端本地识别（SenseVoice）', 'Computer local (SenseVoice)'),
      VoiceMethod.deepSeekCloud =>
        L10n.t('DeepSeek 云端 ASR', 'DeepSeek cloud ASR'),
    };

/// 电脑端本地识别依赖的 DSH 实验性语音输入 bundle（GitLab #196；稳定包名，只用于文案）。
const String voiceInputBundlePackage =
    '@deepseek-ai/dsh-experimental-voice-input-bundle';

/// 电脑端本地识别的细分状态（GitLab #196；由宿主 catalog 的稳定 reason 码映射）。
///
/// 与 [VoiceAvailability] 的分工：可用性仍是唯一判定入口（决定能否选中/开录），
/// 本枚举只回答「为什么不可用 / 下一步做什么」，供设置页与语音面板给可操作文案。
enum VoiceHostLocalState {
  /// 宿主 provider 已 ready/standby，可直接录音。
  ready,

  /// 宿主语音服务已启用，但 SenseVoice 模型未准备（复用既有 prepare 引导）。
  needsPreparation,

  /// profile 的 `dsh.profile.bundles` 未声明语音输入 bundle（明确未启用）。
  bundleDisabled,

  /// bundle 已声明但 `speechToText` 服务未加载（启用后尚未重启电脑端 DSH）。
  bundlePendingRestart,

  /// 无法判定（旧宿主/读取失败/无 profile 事实）→ 保持 #192 的笼统提示。
  serviceMissing,

  /// 其它不可用（provider 缺失、投影失败、未知原因码）。
  unavailable,
}

/// 宿主稳定 reason 码 → 细分状态（未知码不猜，回退 [VoiceHostLocalState.unavailable]）。
VoiceHostLocalState voiceHostLocalStateForReason(String reason) => switch (reason) {
      'voice-input-bundle-disabled' => VoiceHostLocalState.bundleDisabled,
      'voice-input-bundle-pending-restart' =>
        VoiceHostLocalState.bundlePendingRestart,
      'speech-service-missing' => VoiceHostLocalState.serviceMissing,
      _ => VoiceHostLocalState.unavailable,
    };

/// 从一次能力投影判定 host-local 细分状态（不额外发请求、不自动切换方式）。
VoiceHostLocalState voiceHostLocalStateOf(VoiceCapabilities capabilities) {
  final provider = capabilities.providerOf(VoiceMethod.hostLocal);
  if (!capabilities.supported || provider == null) {
    return VoiceHostLocalState.unavailable;
  }
  if (provider.available == false) {
    return voiceHostLocalStateForReason(provider.reason);
  }
  return provider.isPrepared
      ? VoiceHostLocalState.ready
      : VoiceHostLocalState.needsPreparation;
}

/// 状态 → 可操作文案（设置页状态行、语音面板、点击提示共用同一份措辞）。
String voiceHostLocalStateText(VoiceHostLocalState state) => switch (state) {
      VoiceHostLocalState.ready => L10n.t('可用', 'Available'),
      VoiceHostLocalState.needsPreparation =>
        L10n.t('需先准备模型', 'Needs model preparation'),
      VoiceHostLocalState.bundleDisabled => L10n.t(
          '未启用：请在电脑端插件管理启用 $voiceInputBundlePackage',
          'Not enabled: enable $voiceInputBundlePackage in the computer plugin manager',
        ),
      VoiceHostLocalState.bundlePendingRestart => L10n.t(
          '已启用但未生效：重启电脑端 DSH 后可用',
          'Enabled but not active yet: restart DSH on the computer',
        ),
      VoiceHostLocalState.serviceMissing => L10n.t(
          '电脑端未启用语音服务',
          'Speech service not enabled on the computer',
        ),
      VoiceHostLocalState.unavailable => L10n.t('不可用', 'Unavailable'),
    };

/// 单条前置条件的当前状态。
enum VoiceConditionState {
  /// 已满足（可验证）。
  satisfied,

  /// 明确不满足；[VoiceCondition.detail] 说明缺什么。
  unsatisfied,

  /// 无法在设置页预验证（如系统语言包/网络）；如实标注，不冒充可用。
  unknown,
}

/// 一条前置条件（[id] 稳定，供 UI 本地化；不直接承载用户可见文案）。
class VoiceCondition {
  final String id;
  final VoiceConditionState state;

  /// 稳定补充信息（包名/阶段/服务名），可能为空；绝不含凭据或路径。
  final String detail;

  const VoiceCondition(this.id, this.state, {this.detail = ''});
}

/// 三种方式的前置条件清单（顺序稳定，UI 按序渲染）。
List<VoiceCondition> voiceConditionsFor(
  VoiceMethod method, {
  required VoiceCapabilities capabilities,
  required VoiceSystemCapability system,
  bool cloudConsentGiven = false,
}) {
  switch (method) {
    case VoiceMethod.system:
      return [
        VoiceCondition(
          'system.service',
          // GitLab #193：可用性按四态预检（ok/unset 才算有可用识别服务）。
          system.platformAvailable && system.recognizerUsable
              ? VoiceConditionState.satisfied
              : VoiceConditionState.unsatisfied,
          detail: system.recognizerService,
        ),
        VoiceCondition(
          'system.microphone',
          system.microphoneGranted
              ? VoiceConditionState.satisfied
              : VoiceConditionState.unsatisfied,
        ),
        // 语言包与网络无法在不发起识别的前提下可靠探测：如实标 unknown。
        const VoiceCondition('system.languagePack', VoiceConditionState.unknown),
        const VoiceCondition('system.network', VoiceConditionState.unknown),
      ];
    case VoiceMethod.hostLocal:
      final provider = capabilities.providerOf(VoiceMethod.hostLocal);
      // #192：宿主显式 available:false（电脑端未启用语音服务）时不得画成「已启用」。
      final speechOk = capabilities.supported &&
          provider != null &&
          provider.available != false;
      final phase = provider?.preparationPhase ?? 'unknown';
      VoiceConditionState modelState;
      if (!speechOk) {
        // #196：语音服务本身未加载时，模型状态不可知——不能画成「未准备」诱导下载，
        // 也不能画成「准备中」；等用户按提示启用/重启后再检查。
        modelState = VoiceConditionState.unknown;
      } else if (provider.isPrepared) {
        modelState = VoiceConditionState.satisfied;
      } else if (const {
        'downloading',
        'checking',
        'loading',
        'waking',
        'cancelling',
      }.contains(phase)) {
        // 宿主正在准备：既不是「已好」也不是「失败」。
        modelState = VoiceConditionState.unknown;
      } else {
        modelState = VoiceConditionState.unsatisfied;
      }
      return [
        VoiceCondition(
          'host.speech',
          speechOk
              ? VoiceConditionState.satisfied
              : VoiceConditionState.unsatisfied,
          // 可用时是友好名；不可用时是稳定原因码（#192/#196 的细分值）。
          detail: speechOk ? provider.name : (provider?.reason ?? ''),
        ),
        VoiceCondition(
          'host.model',
          modelState,
          // 服务未加载时给出稳定细节，UI 据此解释「为什么暂时看不到模型状态」。
          detail: !speechOk ? 'speech-not-loaded' : phase,
        ),
      ];
    case VoiceMethod.deepSeekCloud:
      final provider = capabilities.providerOf(VoiceMethod.deepSeekCloud);
      final configured = provider?.configured;
      return [
        VoiceCondition(
          'cloud.credentials',
          !capabilities.supported || provider == null
              ? VoiceConditionState.unsatisfied
              : configured == true
                  ? VoiceConditionState.satisfied
                  : configured == false
                      ? VoiceConditionState.unsatisfied
                      : VoiceConditionState.unknown,
        ),
        VoiceCondition(
          'cloud.consent',
          cloudConsentGiven
              ? VoiceConditionState.satisfied
              : VoiceConditionState.unknown,
        ),
      ];
  }
}

/// GitLab #194：设置页展示顺序——云端置顶（推荐/默认），系统识别与电脑端本地识别随后。
///
/// 只影响展示顺序，不改变 [VoiceMethod] 枚举值或持久化 key（历史偏好仍能解析）。
const List<VoiceMethod> voiceMethodDisplayOrder = [
  VoiceMethod.deepSeekCloud,
  VoiceMethod.system,
  VoiceMethod.hostLocal,
];

/// 是否为当前默认方式（GitLab #194：云端）。设置页据此显示「推荐 · 默认」标记。
bool isDefaultVoiceMethod(VoiceMethod method) =>
    method == VoicePreference.defaultMethod;

/// 默认方式标记文案（非默认方式返回空串）。
String voiceMethodDefaultBadge(VoiceMethod method) => isDefaultVoiceMethod(method)
    ? L10n.t('推荐 · 默认', 'Recommended · default')
    : '';

/// GitLab #193：系统识别预检四态 → 用户可见标签（设置页状态行、诊断卡、toast 共用）。
///
/// 纪律：`no-recognizer` 与 `recognizer-misconfigured` **必须分开表述**——前者是
/// 「设备没有识别服务」，后者是「识别服务被系统设置指向了非识别包」，用户下一步不同。
String voiceRecognizerStatusLabel(VoiceSystemRecognizerStatus status) =>
    switch (status) {
      VoiceSystemRecognizerStatus.ok =>
        L10n.t('识别服务正常', 'Recognizer OK'),
      VoiceSystemRecognizerStatus.misconfigured => L10n.t(
          '识别服务配置异常（被指向了非识别包）',
          'Recognizer misconfigured (points at a non-recognizer package)',
        ),
      VoiceSystemRecognizerStatus.unset => L10n.t(
          '系统未指定识别服务（使用系统默认）',
          'No default recognizer configured (system default is used)',
        ),
      VoiceSystemRecognizerStatus.noRecognizer => L10n.t(
          '设备没有可用的识别服务',
          'No recognizer available on this device',
        ),
      VoiceSystemRecognizerStatus.unknown => L10n.t(
          '四态预检结果不可用（旧版原生）',
          'Preflight result unavailable (older native)',
        ),
    };

/// GitLab #193：四态 → 下一步指引（失败卡/设置页/空状态共用同一份措辞，不自动换服务）。
String voiceRecognizerStatusGuidance(VoiceSystemRecognizerStatus status) =>
    switch (status) {
      VoiceSystemRecognizerStatus.ok => L10n.t(
          '系统识别服务正常。若仍然失败，请查看下方错误码。',
          'The system recognizer looks OK. If it still fails, see the error code below.',
        ),
      VoiceSystemRecognizerStatus.misconfigured => L10n.t(
          '系统的语音识别服务被指向了非识别包（常见于被指向 TTS 引擎），因此一调用就会报权限错误。'
              '请点「打开系统语音设置」把「语音识别服务」改回识别服务，或改用云端/电脑端识别。',
          'The system voice-recognition service points at a non-recognizer package (often a TTS engine), so every call fails with a permission error. Open the system voice-input settings and select a recognition service, or switch to cloud/computer recognition.',
        ),
      VoiceSystemRecognizerStatus.unset => L10n.t(
          '系统没有指定默认识别服务，目前使用系统回退。若识别失败，请打开系统语音设置选择识别服务。',
          'No default recognizer is configured, so the system fallback is used. If recognition fails, open the system voice-input settings and pick a recognizer.',
        ),
      VoiceSystemRecognizerStatus.noRecognizer => L10n.t(
          '这台设备没有安装可用的语音识别服务；请改用云端或电脑端识别。',
          'This device has no usable speech recognition service installed; use cloud or computer recognition instead.',
        ),
      VoiceSystemRecognizerStatus.unknown => L10n.t(
          '旧版原生没有提供四态预检结果，只能按运行时错误判断。',
          'The older native layer does not report the preflight state; only runtime errors are available.',
        ),
    };

/// GitLab #193：三种方式都不可用时的顶部汇总（设置页「语音识别方式」顶部 + 语音面板同步）。
String voiceAllMethodsUnavailableSummary() => L10n.t(
      '三种语音识别方式当前都不可用：请在电脑端启用语音服务并配置 DEEPSEEK_API_KEY，'
          '或到系统语音设置修复识别服务；文字输入不受影响。',
      'All three voice input methods are currently unavailable: enable the host speech service and configure DEEPSEEK_API_KEY, or fix the system recognizer in the system voice-input settings. Typing still works.',
    );

/// 三种方式是否**全部**不可用（#193 空状态汇总的唯一判定，不按文案猜）。
///
/// 能力还没探测完（App 启动首帧：平台未答且宿主未投影）时不下结论，
/// 避免「探测中」被误报成「全不可用」的横幅闪一下。
bool allVoiceMethodsUnavailable(
  VoiceCapabilities capabilities,
  VoiceSystemCapability system,
) {
  if (!system.platformAvailable && !capabilities.supported) return false;
  return VoiceMethod.values.every(
    (m) =>
        capabilities.availabilityFor(m, system: system) ==
        VoiceAvailability.unavailable,
  );
}

/// #193：系统识别不可用时的短指引（麦克风点按 toast / 面板提示共用）。
String voiceSystemUnavailableText(VoiceSystemRecognizerStatus status) =>
    switch (status) {
      VoiceSystemRecognizerStatus.misconfigured =>
        L10n.t(
          '系统识别服务配置异常：识别服务被指向了非识别包。请到「设置 → 对话 → 语音识别方式」点「打开系统语音设置」修复，或改用云端/电脑端识别。',
          'System recognition is misconfigured: the recognizer service points at a non-recognizer package. Fix it via Settings → Chat → Voice input method → Open system voice settings, or use cloud/computer recognition.',
        ),
      VoiceSystemRecognizerStatus.noRecognizer => L10n.t(
          '设备没有可用的系统语音识别服务，请改用云端或电脑端识别。',
          'This device has no usable system speech recognition service; use cloud or computer recognition.',
        ),
      _ => L10n.t(
          '手机系统语音识别当前不可用，请改用云端或电脑端识别。',
          'Phone system speech recognition is unavailable; use cloud or computer recognition.',
        ),
    };

/// 每种方式的固定说明（设置页标题下展示，不随当前可用性变化）。
///
/// 纪律：系统识别必须写明「取决于系统识别服务，部分机型可能不可用」；
/// 电脑端本地识别必须写明前置条件；云端写明只需电脑端 Key 与计费。
String voiceMethodNote(VoiceMethod method) => switch (method) {
      VoiceMethod.deepSeekCloud => L10n.t(
          '只需在电脑端配置 DEEPSEEK_API_KEY；音频发送到 DeepSeek 官方 ASR 并按音频时长计费。',
          'Only DEEPSEEK_API_KEY on the computer is required; audio is sent to DeepSeek ASR and billed by duration.',
        ),
      VoiceMethod.system => L10n.t(
          '取决于系统识别服务，部分机型可能不可用（国行 ROM 常见没有可用的识别服务）。',
          'Depends on the system recognition service; unavailable on some devices (common on China ROMs).',
        ),
      VoiceMethod.hostLocal => L10n.t(
          '前置条件：电脑端已启用语音服务，并已准备好本地模型（SenseVoice）。',
          'Requires the host speech service enabled and the local model (SenseVoice) prepared.',
        ),
    };
