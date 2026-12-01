// GitLab #181：语音输入的流程编排（UI 之下、领域层之上；无 Widget，可在纯测试里驱动）。
//
// 职责：
// - 读 catalog（权威上限/准备/凭据三态）→ 权限 → 录音或系统识别 → 转写 → 回调结果；
// - 准备流程（用户确认后才 prepare、轮询、显式取消）；
// - 云端首次告知（只存布尔）、失败不自动切换方式、后台/来电中断进入等待决定；
// - 音频只在本对象内存里过一手：成功后立刻丢，取消/丢弃/离开页面即释放。
//
// 不做：不发送消息、不写日志/事件/附件、不落盘、不持有 Key。
import 'dart:async';

import 'package:flutter/foundation.dart';

import 'api.dart';
import 'voice_host_recognizer.dart';
import 'voice_input.dart';
import 'voice_native.dart';
import 'voice_prefs.dart';

/// UI 可见阶段（契约 §7.2 的用户可见状态机；系统权限弹窗由平台承担）。
enum VoiceUiPhase {
  idle,

  /// 已点麦克风、正在做 catalog/权限/原生启动等异步准备；此阶段也可能被后台打断。
  starting,
  preparing,
  recording,
  recognizing,

  /// 失败/中断后等待用户决定（宿主方式有保留段；系统方式只能重新录音）。
  awaitingDecision,
}

/// 点麦克风的结果（UI 据此给不同提示/弹窗）。
enum VoiceStartOutcome {
  started,
  permissionDenied,
  permissionPermanentlyDenied,
  needsPreparation,
  needsCloudConsent,
  cloudNotConfigured,
  unavailable,
  busy,
  failed,

  /// 启动途中被切后台/取消：什么都没启动（或已立即取消），UI 不需要再提示。
  abortedByBackground,
}

class VoiceFlow extends ChangeNotifier {
  final Api api;
  final VoicePlatform platform;
  final VoicePrefs prefs;
  final VoiceRecognizer? recognizerOverride;

  /// 准备状态轮询间隔（生产 1 s，测试注入更短）。
  final Duration pollInterval;

  /// 准备轮询最长时长（生产 30 min，契约 §4.6）。
  final Duration prepareTimeout;

  VoiceFlow({
    required this.api,
    required this.platform,
    this.prefs = const VoicePrefs(),
    this.recognizerOverride,
    this.pollInterval = const Duration(seconds: 1),
    this.prepareTimeout = const Duration(minutes: 30),
  }) {
    _recognizer = recognizerOverride ?? VoiceHostRecognizer(api);
  }

  late final VoiceRecognizer _recognizer;
  StreamSubscription<VoiceNativeEvent>? _sub;

  VoiceCapabilities _caps = const VoiceCapabilities();
  VoiceSystemCapability _system = const VoiceSystemCapability();
  VoiceMethod _method = VoiceMethod.system;
  VoiceController? _controller;
  VoiceUiPhase _phase = VoiceUiPhase.idle;
  VoiceReason _reason = VoiceReason.none;
  double _level = 0;
  bool _stopping = false;
  bool _disposed = false;

  /// 是否在前台（由 UI 生命周期驱动；start 的每个 await 之后都要复核）。
  bool _foreground = true;
  int _prepareToken = 0;
  int _flowGeneration = 0;
  Timer? _autoStop;
  Timer? _pollTimer;
  Completer<void>? _pollWait;
  Completer<VoiceTranscript>? _systemResult;

  /// 转写成功（UI 负责插入光标/选区；**不发送**）。
  void Function(VoiceTranscript transcript)? onTranscript;

  /// 失败/中断（reason 为稳定码；UI 按 reason 给文案）。
  void Function(VoiceReason reason)? onFailure;

  /// 状态变化（测试可直接挂回调；Widget 用 [ListenableBuilder] 监听本对象）。
  void Function()? onChange;

  VoiceCapabilities get capabilities => _caps;
  VoiceSystemCapability get systemCapability => _system;
  VoiceMethod get method => _method;
  VoiceUiPhase get phase => _phase;
  VoiceReason get reason => _reason;
  double get level => _level;
  bool get isRecording => _phase == VoiceUiPhase.recording;
  bool get isBusy =>
      _phase == VoiceUiPhase.starting ||
      _phase == VoiceUiPhase.recognizing ||
      _phase == VoiceUiPhase.preparing;

  /// 当前方式的可用性（catalog + 系统能力，fail-closed）。
  VoiceAvailability get availability => capsFor(_method);

  /// 指定方式的可用性（方式面板逐项展示）。
  VoiceAvailability capsFor(VoiceMethod m) =>
      _caps.availabilityFor(m, system: _system);

  /// 当前方式的宿主 provider 投影（可能为 null）。
  VoiceProviderInfo? get provider => _caps.providerOf(_method);

  /// 当前方式录音上限（秒；系统方式也按 catalog 收敛，缺省 120）。
  int get maxDurationSeconds => _caps.maxDurationFor(_method);

  bool get hasRetainedClip => _controller?.hasRetainedClip ?? false;

  /// 读取记住的方式（未知/缺失 → system）并刷新能力。
  Future<void> init() async {
    final stored = await prefs.loadMethod();
    _method = stored ?? VoiceMethod.system;
    await refreshSystemCapability();
    _ensureEventSubscription();
    await refreshCatalog();
  }

  /// 只在原生通道确实存在时订阅事件流。
  ///
  /// 理由：`EventChannel.receiveBroadcastStream()` 在无实现时会经
  /// `FlutterError.reportError` 报「MissingPluginException」（旧包/非 Android/单测环境），
  /// 而这属于可预期的「没有原生语音通道」，不该污染错误上报。
  void _ensureEventSubscription() {
    if (_sub != null || !_system.platformAvailable) return;
    _sub = platform.events.listen(_onNativeEvent, onError: (_) {});
  }

  /// 刷新 catalog（每次现取；失败 → fail-closed，不缓存旧 true）。
  Future<void> refreshCatalog() async {
    try {
      _caps = await api.voiceCatalog();
    } catch (_) {
      _caps = const VoiceCapabilities(reason: 'voice-unavailable');
    }
    _notify();
  }

  Future<void> refreshSystemCapability() async {
    _system = (await platform.capability()).toSystemCapability();
    _notify();
  }

  /// 用户切换方式（只存选择，不自动改可用性；非 idle 不允许切换）。
  Future<bool> chooseMethod(VoiceMethod next) async {
    if (_phase != VoiceUiPhase.idle) return false;
    _flowGeneration++;
    _controller?.cancel();
    _controller = null;
    _method = next;
    _reason = VoiceReason.none;
    await prefs.saveMethod(next);
    _notify();
    return true;
  }

  Future<bool> cloudConsentGiven() => prefs.cloudConsentGiven();

  Future<void> acceptCloudConsent() async {
    await prefs.setCloudConsent(true);
    _notify();
  }

  /// 由 UI 生命周期驱动（inactive/paused/hidden → false，resumed → true）。
  ///
  /// `starting` 阶段同样立即失效：catalog/权限/原生启动的 await 返回后不得再开麦。
  Future<void> handleAppLifecycle(bool foreground) async {
    if (_disposed) return;
    _foreground = foreground;
    if (!foreground &&
        (_phase == VoiceUiPhase.starting ||
            _phase == VoiceUiPhase.recording ||
            _phase == VoiceUiPhase.recognizing)) {
      await interrupt();
    }
  }

  /// 点麦克风。返回 UI 需要处理的结果；音频/网络都在内部完成前置校验。
  ///
  /// **第一行就标记 starting 并捕获代次**：catalog、权限、原生启动任一 await 期间
  /// 切后台/取消都会让本次启动作废，绝不在 await 返回后偷偷开麦（契约 §3.6）。
  Future<VoiceStartOutcome> start({String? languageTag}) async {
    if (_phase != VoiceUiPhase.idle) return VoiceStartOutcome.busy;
    final generation = ++_flowGeneration;
    _phase = VoiceUiPhase.starting;
    _reason = VoiceReason.none;
    _notify();
    bool stale() => _disposed || generation != _flowGeneration || !_foreground;

    await refreshCatalog();
    if (stale()) return _abortStart();

    final availability = this.availability;
    switch (availability) {
      case VoiceAvailability.unavailable:
        if (_method == VoiceMethod.deepSeekCloud &&
            provider?.configured == false) {
          return _failStart(
            VoiceReason.credentialsMissing,
            VoiceStartOutcome.cloudNotConfigured,
          );
        }
        return _failStart(
          VoiceReason.methodUnavailable,
          VoiceStartOutcome.unavailable,
        );
      case VoiceAvailability.needsPreparation:
        return _failStart(
          VoiceReason.providerUnprepared,
          VoiceStartOutcome.needsPreparation,
        );
      case VoiceAvailability.available:
      case VoiceAvailability.unverified:
        break;
    }
    if (_method == VoiceMethod.deepSeekCloud && !await cloudConsentGiven()) {
      return _failStart(VoiceReason.none, VoiceStartOutcome.needsCloudConsent);
    }
    if (stale()) return _abortStart();

    final permission = await platform.requestPermission();
    if (stale()) return _abortStart();
    _system = VoiceSystemCapability(
      platformAvailable: _system.platformAvailable,
      microphoneGranted: permission.isGranted,
      recognizerServiceAvailable: _system.recognizerServiceAvailable,
    );
    _notify();
    if (!permission.isGranted) {
      return _failStart(
        VoiceReason.permissionDenied,
        permission == VoicePermission.permanentlyDenied
            ? VoiceStartOutcome.permissionPermanentlyDenied
            : VoiceStartOutcome.permissionDenied,
      );
    }

    final controller = VoiceController(
      recognizer: _recognizer,
      capabilities: _caps,
      system: _system,
      method: _method,
      // 系统方式无法保留同段音频（契约 §3.9）：失败只能重新录音。
      retainFailedClip: _method != VoiceMethod.system,
    );
    _controller = controller;
    if (!controller.start()) {
      return _failStart(VoiceReason.none, VoiceStartOutcome.busy);
    }
    final limit = controller.maxDurationSeconds;
    try {
      if (_method == VoiceMethod.system) {
        _systemResult = Completer<VoiceTranscript>();
        // 中断/取消路径可能先完成这个 Future：先挂一个空监听，避免 unhandled error。
        _systemResult!.future.ignore();
        await platform.startSystemRecognition(
          languageTag: languageTag,
          maxSeconds: limit,
        );
      } else {
        await platform.startRecording(maxSeconds: limit);
      }
    } on VoicePlatformException catch (e) {
      controller.cancel();
      return _failStart(
        e.code == 'voice-permission'
            ? VoiceReason.permissionDenied
            : VoiceReason.methodUnavailable,
        VoiceStartOutcome.failed,
      );
    }
    // 原生启动回调返回后必须再复核：await 期间可能已切后台/被取消。
    if (stale()) {
      // 原生可能真的开了麦：立刻停掉（无采集时调用是幂等空操作）。
      await _cancelNative();
      controller.cancel();
      return _abortStart();
    }
    _phase = VoiceUiPhase.recording;
    _level = 0;
    // Dart 侧计时器双保险：原生到点也会发 autoStopped。
    _autoStop = Timer(Duration(seconds: limit), () {
      unawaited(stop());
    });
    _notify();
    return VoiceStartOutcome.started;
  }

  /// 启动前置检查失败：回到 idle 并给出稳定原因。
  VoiceStartOutcome _failStart(VoiceReason reason, VoiceStartOutcome outcome) {
    if (_phase == VoiceUiPhase.starting) {
      _phase = VoiceUiPhase.idle;
      _reason = reason;
      _notify();
    }
    return outcome;
  }

  /// 启动途中被后台/取消：丢弃本次启动（若原生已启动，调用方先 cancel 原生）。
  VoiceStartOutcome _abortStart() {
    _controller?.cancel();
    _controller = null;
    _completeSystem(
      const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
    );
    _phase = VoiceUiPhase.idle;
    _level = 0;
    _reason = VoiceReason.backgrounded;
    _notify();
    return VoiceStartOutcome.abortedByBackground;
  }

  /// 结束录音并识别（自动触顶/用户再点一次都走这里）。
  Future<void> stop() async {
    if (_phase != VoiceUiPhase.recording || _stopping) return;
    _stopping = true;
    _autoStop?.cancel();
    final generation = _flowGeneration;
    final controller = _controller;
    _phase = VoiceUiPhase.recognizing;
    _level = 0;
    _notify();
    VoiceAttemptResult? result;
    try {
      if (_method == VoiceMethod.system) {
        final wait = _systemResult ?? Completer<VoiceTranscript>();
        _systemResult = wait;
        wait.future.ignore();
        try {
          await platform.stopSystemRecognition();
        } on VoicePlatformException {
          _completeSystem(
            const VoiceRecognizerFailure(VoiceReason.recognitionFailed),
          );
        }
        if (controller != null) {
          result = await controller.recognizeSystem(
            () => wait.future.timeout(
              const Duration(seconds: 60),
              onTimeout: () => throw const VoiceRecognizerFailure(
                VoiceReason.recognitionFailed,
              ),
            ),
          );
        }
      } else {
        final clip = await platform.stopRecording();
        if (clip.pcm16le.isEmpty) {
          controller?.cancel();
          _settle(
            VoiceAttemptResult.failure(VoiceReason.audioInvalid),
            generation,
          );
          return;
        }
        List<int> wav;
        try {
          wav = CanonicalWav.build(
            clip.pcm16le,
            maxBytes: _caps.maxAudioBytesFor(_method),
          );
        } on ArgumentError {
          controller?.cancel();
          _settle(
            VoiceAttemptResult.failure(VoiceReason.audioTooLong),
            generation,
          );
          return;
        }
        if (controller != null) {
          result = await controller.finishRecording(wav);
        }
      }
    } on VoicePlatformException {
      controller?.cancel();
      _settle(VoiceAttemptResult.failure(VoiceReason.audioInvalid), generation);
      return;
    } finally {
      _stopping = false;
    }
    _settle(result, generation);
  }

  /// 重试保留段落（仅宿主方式；云端每次都会再次计费，由 UI 提示）。
  Future<void> retryRetained() async {
    if (_phase != VoiceUiPhase.awaitingDecision) return;
    final controller = _controller;
    // 系统方式/无保留段落时没有「同一段」可重试（契约 §3.9）：保持等待决定。
    if (controller == null || !controller.hasRetainedClip) return;
    final generation = _flowGeneration;
    _phase = VoiceUiPhase.recognizing;
    _notify();
    final result = await controller.retryRetained();
    _settle(result, generation);
  }

  /// 丢弃保留段落 / 放弃当前流程。
  Future<void> discard() async {
    _flowGeneration++;
    _autoStop?.cancel();
    _controller?.discard();
    _phase = VoiceUiPhase.idle;
    _level = 0;
    _reason = VoiceReason.none;
    _notify();
  }

  /// 用户取消（录音中/等待决定）：丢弃音频，回 idle。
  Future<void> cancel() async {
    _flowGeneration++;
    _autoStop?.cancel();
    _controller?.cancel();
    _completeSystem(
      const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
    );
    await _cancelNative();
    _phase = VoiceUiPhase.idle;
    _level = 0;
    _reason = VoiceReason.none;
    _notify();
  }

  /// 后台/来电中断：停录并进入等待决定，绝不自动上传。
  Future<void> interrupt() async {
    _autoStop?.cancel();
    if (_phase == VoiceUiPhase.starting) {
      // 启动途中（catalog/权限/原生启动 await）：作废代次并尽力停掉可能已启动的原生。
      _flowGeneration++;
      await _cancelNative();
      _controller?.cancel();
      _controller = null;
      _completeSystem(
        const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
      );
      _phase = VoiceUiPhase.idle;
      _level = 0;
      _reason = VoiceReason.backgrounded;
      _notify();
      return;
    }
    if (_phase == VoiceUiPhase.recognizing) {
      // 识别中离开：迟到结果由 generation 守卫丢弃。
      _flowGeneration++;
      _controller?.interruptForBackground();
      _phase = VoiceUiPhase.idle;
      _level = 0;
      _reason = VoiceReason.backgrounded;
      _notify();
      return;
    }
    if (_phase != VoiceUiPhase.recording) return;
    final controller = _controller;
    if (_method == VoiceMethod.system) {
      _flowGeneration++;
      await _cancelNative();
      _completeSystem(
        const VoiceRecognizerFailure(VoiceReason.backgrounded),
      );
      controller?.interruptForBackground();
      _phase = VoiceUiPhase.awaitingDecision;
      _level = 0;
      _reason = VoiceReason.backgrounded;
      _notify();
      return;
    }
    _flowGeneration++;
    try {
      final clip = await platform.stopRecording();
      if (clip.pcm16le.isEmpty) {
        controller?.interruptForBackground();
      } else {
        final wav = CanonicalWav.build(
          clip.pcm16le,
          maxBytes: _caps.maxAudioBytesFor(_method),
        );
        // 保留已录段落供用户回前台选择「识别已录内容」或「丢弃」。
        controller?.retainInterruptedClip(wav);
      }
    } on Object {
      // 原生已停/无字节：仍进入等待决定（用户可重新录音），不静默丢流程。
      controller?.interruptForBackground();
    }
    _phase = VoiceUiPhase.awaitingDecision;
    _level = 0;
    _reason = VoiceReason.backgrounded;
    _notify();
  }

  /// 开始准备宿主本地模型（**只有用户确认后才调用**；join-or-start）。
  Future<void> prepareHostLocal() async {
    if (_phase != VoiceUiPhase.idle) return;
    final providerId = VoiceMethod.hostLocal.hostProviderId;
    if (providerId == null) return;
    final token = ++_prepareToken;
    _phase = VoiceUiPhase.preparing;
    _reason = VoiceReason.none;
    _notify();
    try {
      await api.voicePrepare(providerId);
    } on ApiException catch (e) {
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.fromHostError(e.code);
      _notify();
      return;
    } catch (_) {
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.methodUnavailable;
      _notify();
      return;
    }
    final deadline = DateTime.now().add(prepareTimeout);
    while (!_disposed && token == _prepareToken &&
        DateTime.now().isBefore(deadline)) {
      await _pollDelay(pollInterval);
      if (_disposed || token != _prepareToken) return;
      await refreshCatalog();
      if (_disposed || token != _prepareToken) return;
      final local = _caps.providerOf(VoiceMethod.hostLocal);
      if (local == null) {
        _phase = VoiceUiPhase.idle;
        _reason = VoiceReason.methodUnavailable;
        _notify();
        return;
      }
      if (local.isPrepared) {
        _phase = VoiceUiPhase.idle;
        _notify();
        return;
      }
      final phase = local.preparationPhase;
      if (phase == 'failed' || phase == 'cancelled') {
        _phase = VoiceUiPhase.idle;
        _reason = VoiceReason.recognitionFailed;
        _notify();
        return;
      }
    }
    if (!_disposed && token == _prepareToken) {
      // 轮询到点：准备仍由宿主拥有（可能仍在进行），这里只提示，不取消。
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.providerUnprepared;
      _notify();
    }
  }

  /// 显式取消准备（轮询停止 ≠ 取消，只有这里才取消）。
  Future<void> cancelPrepare() async {
    _prepareToken++;
    _cancelPollWait();
    final providerId = VoiceMethod.hostLocal.hostProviderId;
    if (providerId != null) {
      try {
        await api.voicePrepareCancel(providerId);
      } catch (_) {
        // 取消失败只影响提示；不把用户卡在「准备中」。
      }
    }
    _phase = VoiceUiPhase.idle;
    _notify();
    await refreshCatalog();
  }

  /// 页面销毁：丢弃一切、解绑事件。
  @override
  void dispose() {
    _disposed = true;
    _prepareToken++;
    _flowGeneration++;
    _autoStop?.cancel();
    _cancelPollWait();
    _controller?.cancel();
    _completeSystem(
      const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
    );
    unawaited(_cancelNative());
    _sub?.cancel();
    _sub = null;
    _controller = null;
    super.dispose();
  }

  void _settle(VoiceAttemptResult? result, int generation) {
    if (_disposed || generation != _flowGeneration) {
      // 迟到结果：不插入、不改状态。
      return;
    }
    if (result == null) {
      _phase = VoiceUiPhase.idle;
      _notify();
      return;
    }
    if (result.ok && result.transcript != null) {
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.none;
      _notify();
      onTranscript?.call(result.transcript!);
      return;
    }
    final reason = result.reason;
    _reason = reason;
    if (reason == VoiceReason.recordingCancelled) {
      _phase = VoiceUiPhase.idle;
      _notify();
      return;
    }
    final controller = _controller;
    final awaiting = _method == VoiceMethod.system ||
        (controller != null &&
            controller.session.phase == VoiceSessionPhase.awaitingDecision);
    _phase = awaiting ? VoiceUiPhase.awaitingDecision : VoiceUiPhase.idle;
    _notify();
    onFailure?.call(reason);
  }

  /// 可取消的轮询等待：取消准备/页面销毁时立刻醒过来，不留下悬挂定时器。
  Future<void> _pollDelay(Duration delay) {
    final wait = Completer<void>();
    _pollWait = wait;
    _pollTimer = Timer(delay, () {
      _pollTimer = null;
      _pollWait = null;
      if (!wait.isCompleted) wait.complete();
    });
    return wait.future;
  }

  void _cancelPollWait() {
    _pollTimer?.cancel();
    _pollTimer = null;
    final wait = _pollWait;
    _pollWait = null;
    if (wait != null && !wait.isCompleted) wait.complete();
  }

  Future<void> _cancelNative() async {
    try {
      await platform.abortRecording();
    } catch (_) {}
    try {
      await platform.cancelSystemRecognition();
    } catch (_) {}
  }

  void _completeSystem(Object error) {
    final wait = _systemResult;
    if (wait != null && !wait.isCompleted) {
      wait.completeError(error);
    }
  }

  void _onNativeEvent(VoiceNativeEvent event) {
    if (_disposed) return;
    switch (event.type) {
      case 'level':
        if (_phase == VoiceUiPhase.recording) {
          _level = event.rms ?? 0;
          _notify();
        }
        break;
      case 'autoStopped':
        // 触顶自动结束并识别已录内容（契约 §3.8）。
        unawaited(stop());
        break;
      case 'interrupted':
        // 来电/抢焦点：停录进入等待决定。
        unawaited(interrupt());
        break;
      case 'final':
        final wait = _systemResult;
        if (wait != null && !wait.isCompleted) {
          wait.complete(VoiceTranscript(text: event.text ?? ''));
        }
        break;
      case 'error':
        _completeSystem(
          VoiceRecognizerFailure(VoiceReason.fromSystemErrorCode(event.code)),
        );
        break;
      case 'partial':
        // 契约 §3.10：partial 只用于本地 UI 预览，默认不展示、不上报。
        break;
    }
  }

  void _notify() {
    if (_disposed) return;
    onChange?.call();
    notifyListeners();
  }
}
