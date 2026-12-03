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
          system.platformAvailable && system.recognizerServiceAvailable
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
      if (provider == null) {
        modelState = VoiceConditionState.unsatisfied;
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
          // 可用时是友好名；不可用时是稳定原因码（如 speech-service-missing）。
          detail: speechOk ? provider.name : (provider?.reason ?? ''),
        ),
        VoiceCondition('host.model', modelState, detail: phase),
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
