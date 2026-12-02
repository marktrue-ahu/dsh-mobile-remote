// GitLab #181：语音输入的 Widget 片段（麦克风按钮 / 状态卡片 / 方式面板 / 云端告知）。
//
// 只负责呈现与用户显式动作；音频、请求、状态机都在 `VoiceFlow`（可单测）。
// 文案遵循契约 §7.5：必须写出「可能联网」「无法保留这段音频」「重试会再次计费」
// 「会话已切换」等诚实口径，绝不把未验证/不可用画成可用。
import 'package:flutter/material.dart';

import '../l10n.dart';
import '../theme.dart';
import '../voice_flow.dart';
import '../voice_input.dart';

/// 方式可用性的诚实标签（面板逐项展示用）。
String voiceAvailabilityLabel(VoiceMethod method, VoiceAvailability availability) {
  switch (availability) {
    case VoiceAvailability.available:
      return L10n.t('可用', 'Available');
    case VoiceAvailability.unverified:
      return method == VoiceMethod.system
          ? L10n.t('未验证（真机未验收）', 'Unverified (no device test yet)')
          : L10n.t('未验证（允许尝试）', 'Unverified (may fail)');
    case VoiceAvailability.needsPreparation:
      return L10n.t('需先准备模型', 'Needs model preparation');
    case VoiceAvailability.unavailable:
      return method == VoiceMethod.deepSeekCloud
          ? L10n.t('不可用（电脑端未配置凭据）', 'Unavailable (no host credentials)')
          : L10n.t('不可用', 'Unavailable');
  }
}

/// 稳定原因码 → 用户文案（含诚实提示，不暴露宿主/上游原文）。
String voiceReasonText(VoiceReason reason) {
  switch (reason) {
    case VoiceReason.none:
      return '';
    case VoiceReason.permissionDenied:
      return L10n.t(
        '需要麦克风权限才能语音输入；文字输入不受影响。',
        'Microphone permission is required for voice input; typing still works.',
      );
    case VoiceReason.recordingCancelled:
      return L10n.t('已取消录音。', 'Recording cancelled.');
    case VoiceReason.audioTooLong:
      return L10n.t(
        '录音超出长度上限，已丢弃这一段。',
        'Recording exceeded the limit and was discarded.',
      );
    case VoiceReason.audioInvalid:
      return L10n.t(
        '录音数据异常（未能生成有效音频），请重新录音。',
        'The recording was invalid; please record again.',
      );
    case VoiceReason.recognitionFailed:
      return L10n.t('识别失败。', 'Recognition failed.');
    case VoiceReason.methodUnavailable:
      return L10n.t(
        '该方式当前不可用（电脑端未连接或未启用语音服务）；系统识别仍可用。',
        'This method is unavailable (host not connected or speech service disabled); system recognition still works.',
      );
    case VoiceReason.backgrounded:
      return L10n.t(
        '录音已停止（切到后台或被来电中断）。',
        'Recording stopped (app backgrounded or interrupted).',
      );
    case VoiceReason.serviceInterrupted:
      return L10n.t('识别服务被中断。', 'Recognition service was interrupted.');
    case VoiceReason.notVerified:
      return L10n.t(
        '该方式尚未在真实设备/宿主上验收，可能失败。',
        'This method has not been verified on a real device/host; it may fail.',
      );
    case VoiceReason.credentialsMissing:
      return L10n.t(
        '电脑端未配置 DeepSeek 凭据（DEEPSEEK_API_KEY），云端方式不可用。',
        'DeepSeek credentials (DEEPSEEK_API_KEY) are not configured on the computer.',
      );
    case VoiceReason.providerUnprepared:
      return L10n.t(
        '电脑端模型尚未准备好，请先准备模型再录音。',
        'The host model is not ready; prepare it before recording.',
      );
    case VoiceReason.busy:
      return L10n.t(
        '识别服务忙（并发上限），请稍后重试。',
        'Recognition service is busy; try again shortly.',
      );
  }
}

/// 准备资源估算文案（只用宿主给的数字；缺失用兜底，不硬编码 239 MB）。
String voiceSetupEstimateText(VoiceSetupEstimate? estimate) {
  if (estimate == null) {
    return L10n.t(
      '模型需要下载并在电脑端占用磁盘与内存（大小以电脑端提示为准）。',
      'The model must be downloaded and will use disk and memory on the computer.',
    );
  }
  String mb(int bytes) => '${(bytes / (1024 * 1024)).ceil()} MB';
  return L10n.t(
    '约 ${mb(estimate.diskBytes)} 磁盘、${mb(estimate.memoryBytes)} 内存，'
        '预计 ${estimate.minutesMin}–${estimate.minutesMax} 分钟。',
    'About ${mb(estimate.diskBytes)} disk and ${mb(estimate.memoryBytes)} memory, '
        'est. ${estimate.minutesMin}–${estimate.minutesMax} min.',
  );
}

/// 麦克风按钮（视觉 32×32，命中区 44dp；录音中同位置变「停止」）。
class VoiceMicButton extends StatelessWidget {
  final VoiceFlow flow;
  final VoidCallback onTap;
  final VoidCallback onLongPress;
  final bool enabled;

  const VoiceMicButton({
    super.key,
    required this.flow,
    required this.onTap,
    required this.onLongPress,
    this.enabled = true,
  });

  @override
  Widget build(BuildContext context) {
    final recording = flow.isRecording;
    final busy = flow.isBusy;
    final color = recording
        ? DshColors.danger(context)
        : DshColors.ink2(context);
    final tooltip = recording
        ? L10n.t('结束录音', 'Stop recording')
        : L10n.t('语音输入（长按选择方式）', 'Voice input (long press for method)');
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: enabled && !busy ? onTap : null,
        onLongPress: enabled && !busy ? onLongPress : null,
        borderRadius: BorderRadius.circular(22),
        child: SizedBox(
          width: 44,
          height: 44,
          child: Center(
            child: Container(
              width: 32,
              height: 32,
              decoration: BoxDecoration(
                color: recording
                    ? DshColors.danger(context).withValues(alpha: 0.12)
                    : DshColors.line(context),
                borderRadius: BorderRadius.circular(9),
              ),
              child: Icon(
                recording ? Icons.stop_rounded : Icons.mic_none_rounded,
                size: 18,
                color: enabled ? color : DshColors.ink3(context),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 录音/识别/准备/等待决定的状态条（放在输入框上方，composer 内顶部）。
class VoiceStatusCard extends StatelessWidget {
  final VoiceFlow flow;
  final VoidCallback onRetry;
  final VoidCallback onStopRecording;

  /// 录音中「取消」：必须让原生真正停采（与等待决定里的「丢弃」不同）。
  final VoidCallback onCancelRecording;
  final VoidCallback onDiscard;
  final VoidCallback onCancelPrepare;
  final VoidCallback onPickMethod;

  const VoiceStatusCard({
    super.key,
    required this.flow,
    required this.onRetry,
    required this.onStopRecording,
    required this.onCancelRecording,
    required this.onDiscard,
    required this.onCancelPrepare,
    required this.onPickMethod,
  });

  bool get _visible =>
      flow.phase != VoiceUiPhase.idle || flow.hasRetainedClip;

  @override
  Widget build(BuildContext context) {
    if (!_visible) return const SizedBox.shrink();
    final cloud = flow.method == VoiceMethod.deepSeekCloud;
    switch (flow.phase) {
      case VoiceUiPhase.starting:
        return _shell(
          context,
          icon: Icons.mic_none_rounded,
          title: L10n.t('正在启动麦克风…', 'Starting microphone…'),
          body: [
            Text(
              L10n.t(
                '切到后台会立即中止，不会在后台录音或上传。',
                'Going to background aborts immediately; nothing records or uploads in background.',
              ),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
          ],
          actions: [
            TextButton(
              onPressed: onCancelRecording,
              child: Text(L10n.t('取消', 'Cancel')),
            ),
          ],
        );
      case VoiceUiPhase.preparing:
        final provider = flow.capabilities.providerOf(VoiceMethod.hostLocal);
        return _shell(
          context,
          icon: Icons.downloading_rounded,
          title: L10n.t('正在准备电脑端模型…', 'Preparing host model…'),
          body: [
            Text(
              voiceSetupEstimateText(provider?.setupEstimate),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
            if (provider?.preparationProgress case final progress?)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: LinearProgressIndicator(value: progress, minHeight: 3),
              ),
          ],
          actions: [
            TextButton(
              onPressed: onCancelPrepare,
              child: Text(L10n.t('取消准备', 'Cancel preparation')),
            ),
          ],
        );
      case VoiceUiPhase.recording:
        return _shell(
          context,
          icon: Icons.graphic_eq_rounded,
          title: cloud
              ? L10n.t('录音中 · 云端 · DeepSeek', 'Recording · Cloud · DeepSeek')
              : L10n.t('录音中', 'Recording'),
          body: [
            Text(
              [
                L10n.t('最长 ${flow.maxDurationSeconds} 秒', 'up to ${flow.maxDurationSeconds}s'),
                if (flow.method == VoiceMethod.system)
                  L10n.t('语音由系统识别服务处理，可能联网。', 'Processed by the system recognizer; may use the network.'),
              ].join(' · '),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
            if (cloud)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  L10n.t('音频将发送到 DeepSeek 官方 ASR，按音频时长计费。', 'Audio is sent to DeepSeek ASR and billed by duration.'),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                ),
              ),
          ],
          actions: [
            TextButton(
              onPressed: onStopRecording,
              child: Text(L10n.t('结束并识别', 'Stop & recognize')),
            ),
            TextButton(
              onPressed: onCancelRecording,
              child: Text(L10n.t('取消', 'Cancel')),
            ),
          ],
        );
      case VoiceUiPhase.recognizing:
        return _shell(
          context,
          icon: Icons.hourglass_top_rounded,
          title: cloud
              ? L10n.t('识别中 · 云端 · DeepSeek', 'Recognizing · Cloud · DeepSeek')
              : L10n.t('识别中…', 'Recognizing…'),
          body: [
            Text(
              L10n.t(
                '结果只插入输入框，不会自动发送。',
                'The result is inserted into the composer; nothing is sent automatically.',
              ),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
          ],
          actions: const [],
        );
      case VoiceUiPhase.awaitingDecision:
        final retained = flow.hasRetainedClip;
        final interrupted = flow.reason == VoiceReason.backgrounded;
        return _shell(
          context,
          icon: Icons.info_outline_rounded,
          title: interrupted
              ? L10n.t('录音已停止（切后台或被来电中断）', 'Recording stopped (backgrounded or interrupted)')
              : retained
                  ? L10n.t('识别失败，这段音频已保留（仅内存）', 'Recognition failed; clip kept in memory')
                  : L10n.t('系统识别失败', 'System recognition failed'),
          body: [
            Text(
              interrupted
                  ? (retained
                      ? L10n.t(
                          '可以识别刚才已录的内容，或直接丢弃。',
                          'You can recognize the recorded clip or discard it.',
                        )
                      : L10n.t(
                          '这一段已作废，需要重新录音。',
                          'This attempt was dropped; record again.',
                        ))
                  : retained
                      ? L10n.t(
                          '重试仍用当前方式。${cloud ? '重试会再次计费。' : ''}',
                          'Retry keeps the current method. ${cloud ? 'Retrying is billed again.' : ''}',
                        )
                      : L10n.t(
                          '系统识别无法保留这段音频（Android 限制），只能重新录音；你也可以改用电脑端识别。',
                          'Android cannot retain this clip for system recognition; record again or use the computer.',
                        ),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
            if (interrupted || (flow.reason != VoiceReason.none))
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  voiceReasonText(flow.reason),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                ),
              ),
          ],
          actions: [
            if (retained)
              TextButton(
                onPressed: onRetry,
                child: Text(
                  cloud
                      ? L10n.t('重试（再次计费）', 'Retry (billed again)')
                      : L10n.t('重试这一段', 'Retry this clip'),
                ),
              )
            else
              TextButton(
                onPressed: onRetry,
                child: Text(L10n.t('重新录音', 'Record again')),
              ),
            TextButton(
              onPressed: onPickMethod,
              child: Text(L10n.t('改用电脑端', 'Use computer')),
            ),
            TextButton(
              onPressed: onDiscard,
              child: Text(L10n.t('丢弃', 'Discard')),
            ),
          ],
        );
      case VoiceUiPhase.idle:
        return const SizedBox.shrink();
    }
  }

  Widget _shell(
    BuildContext context, {
    required IconData icon,
    required String title,
    required List<Widget> body,
    required List<Widget> actions,
  }) {
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(10, 8, 6, 4),
      decoration: BoxDecoration(
        color: DshColors.brandSoft(context),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Icon(icon, size: 15, color: DshColors.brand(context)),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  title,
                  style: const TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          ...body,
          if (actions.isNotEmpty)
            Wrap(spacing: 2, alignment: WrapAlignment.end, children: actions),
        ],
      ),
    );
  }
}

/// 方式选择面板（底部弹层）：逐项诚实状态 + 准备入口 + 云端告知要点。
class VoiceMethodSheet extends StatelessWidget {
  final VoiceFlow flow;
  final Future<void> Function(VoiceMethod method) onChoose;

  const VoiceMethodSheet({
    super.key,
    required this.flow,
    required this.onChoose,
  });

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: ListenableBuilder(
        listenable: flow,
        builder: (context, _) {
          final local = flow.capabilities.providerOf(VoiceMethod.hostLocal);
          return SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 14, 20, 4),
                  child: Row(
                    children: [
                      const Icon(Icons.mic_none_rounded, size: 16),
                      const SizedBox(width: 6),
                      Text(
                        L10n.t('语音输入方式', 'Voice input method'),
                        style: const TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ],
                  ),
                ),
                _tile(
                  context,
                  method: VoiceMethod.system,
                  title: L10n.t('手机系统识别', 'Phone system recognition'),
                  notes: [
                    L10n.t(
                      '语音由系统识别服务处理，可能联网。',
                      'Audio is processed by the system recognizer and may use the network.',
                    ),
                    L10n.t(
                      '失败后无法保留这段音频（Android 限制），只能重新录音。',
                      'Android cannot keep the clip on failure; record again instead.',
                    ),
                  ],
                ),
                _tile(
                  context,
                  method: VoiceMethod.hostLocal,
                  title: L10n.t('电脑端本地识别（SenseVoice）', 'Computer local (SenseVoice)'),
                  notes: [
                    L10n.t(
                      '音频只送到你自己的电脑，模型准备需你确认后才会下载。',
                      'Audio goes only to your computer; the model is downloaded only after you confirm.',
                    ),
                    if (flow.capsFor(VoiceMethod.hostLocal) ==
                        VoiceAvailability.needsPreparation) ...[
                      voiceSetupEstimateText(local?.setupEstimate),
                      if (flow.phase == VoiceUiPhase.preparing)
                        L10n.t('正在准备…', 'Preparing…'),
                    ],
                  ],
                  extra: flow.capsFor(VoiceMethod.hostLocal) ==
                          VoiceAvailability.needsPreparation
                      ? Row(
                          children: [
                            if (flow.phase == VoiceUiPhase.preparing)
                              TextButton(
                                onPressed: flow.cancelPrepare,
                                child: Text(L10n.t('取消准备', 'Cancel preparation')),
                              )
                            else
                              TextButton(
                                onPressed: flow.prepareHostLocal,
                                child: Text(L10n.t('准备模型', 'Prepare model')),
                              ),
                          ],
                        )
                      : null,
                ),
                _tile(
                  context,
                  method: VoiceMethod.deepSeekCloud,
                  title: L10n.t('DeepSeek 云端 ASR', 'DeepSeek cloud ASR'),
                  notes: [
                    L10n.t(
                      '音频发送到 DeepSeek 官方 ASR（api.deepseek.com），由电脑端已配置的凭据调用。',
                      'Audio is sent to DeepSeek ASR (api.deepseek.com) using the credentials configured on your computer.',
                    ),
                    L10n.t(
                      '按音频时长计费（官方文档：0.78 元/小时，限时 0.39 元/小时；以使用时官方文档为准）。最长 120 秒，重试会再次计费。',
                      'Billed by audio duration (official: ¥0.78/hour, limited-time ¥0.39/hour; see official docs). Max 120 s; retries are billed again.',
                    ),
                    if (flow.capsFor(VoiceMethod.deepSeekCloud) ==
                        VoiceAvailability.unavailable)
                      L10n.t(
                        '不可用：请在电脑端 设置 → 模型 填写 DEEPSEEK_API_KEY。',
                        'Unavailable: set DEEPSEEK_API_KEY on the computer (Settings → Models).',
                      ),
                  ],
                ),
                const SizedBox(height: 8),
              ],
            ),
          );
        },
      ),
    );
  }

  Widget _tile(
    BuildContext context, {
    required VoiceMethod method,
    required String title,
    required List<String> notes,
    Widget? extra,
  }) {
    final availability = flow.capsFor(method);
    final selected = flow.method == method;
    final selectable =
        availability != VoiceAvailability.unavailable && flow.phase == VoiceUiPhase.idle;
    return ListTile(
      dense: true,
      enabled: selectable,
      leading: Icon(
        selected ? Icons.radio_button_checked : Icons.radio_button_unchecked,
        size: 20,
        color: selected ? DshColors.brand(context) : DshColors.ink3(context),
      ),
      title: Row(
        children: [
          Expanded(
            child: Text(title, style: const TextStyle(fontSize: 14)),
          ),
          Text(
            voiceAvailabilityLabel(method, availability),
            style: TextStyle(
              fontSize: 11,
              color: availability == VoiceAvailability.available
                  ? DshColors.ok(context)
                  : DshColors.ink3(context),
            ),
          ),
        ],
      ),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // 契约 §3.8：方式面板必须显示该方式的录音上限。
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Text(
              L10n.t(
                '最长 ${flow.capabilities.maxDurationFor(method)} 秒',
                'Up to ${flow.capabilities.maxDurationFor(method)}s',
              ),
              style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
            ),
          ),
          for (final note in notes)
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: Text(
                note,
                style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
              ),
            ),
          ?extra,
        ],
      ),
      onTap: selectable ? () => onChoose(method) : null,
    );
  }
}

/// 云端首次启用告知（一次性；只存布尔，不存任何音频/凭据）。
///
/// 返回 true = 用户明确同意。
Future<bool> showVoiceCloudConsent(BuildContext context) async {
  final ok = await showDialog<bool>(
    context: context,
    barrierDismissible: false,
    builder: (ctx) => AlertDialog(
      title: Text(L10n.t('启用 DeepSeek 云端识别？', 'Enable DeepSeek cloud recognition?')),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              L10n.t(
                '音频将发送到 DeepSeek 官方 ASR（api.deepseek.com），由电脑端已配置的 DeepSeek 凭据调用。',
                'Audio will be sent to DeepSeek ASR (api.deepseek.com) using the DeepSeek credentials configured on your computer.',
              ),
              style: const TextStyle(fontSize: 13),
            ),
            const SizedBox(height: 8),
            Text(
              L10n.t(
                '按音频时长计费（官方文档：0.78 元/小时，限时 0.39 元/小时；以使用时官方文档为准）。最长 120 秒，重试会再次计费，取消不退费。',
                'Billed by audio duration (official: ¥0.78/hour, limited-time ¥0.39/hour; see official docs). Max 120 s; retries are billed again and cancellation is not refunded.',
              ),
              style: const TextStyle(fontSize: 13),
            ),
            const SizedBox(height: 8),
            Text(
              L10n.t(
                '音频不落盘、不进会话、不进日志，请求结束即从内存释放。',
                'Audio is never written to disk, sessions, or logs; it is released from memory when the request ends.',
              ),
              style: const TextStyle(fontSize: 13),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(ctx).pop(false),
          child: Text(L10n.t('取消', 'Cancel')),
        ),
        FilledButton(
          onPressed: () => Navigator.of(ctx).pop(true),
          child: Text(L10n.t('同意并继续', 'Agree and continue')),
        ),
      ],
    ),
  );
  return ok == true;
}
