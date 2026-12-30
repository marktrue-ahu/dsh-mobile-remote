// #279：当前连接插件升级的本地等待状态机（不持久化，不依赖旧 operation 轮询）。
//
// 流程：强确认 → 基线 bootstrap 探测 → 同时启动 POST 与定时器 → 每 10s 探测
// `/api/bootstrap`，以「运行版本 trim 精确等于目标版本」作为唯一成功依据；旧实例仍
// 在线时不提前判失败，只有出现重载证据（instanceId 变化或版本变化）且版本 != 目标才
// 判版本不符。无 HMR 时通过 POST 返回的 opId 做 best-effort 提示，进入 needsRestart
// 后继续探测直到版本确认/总超时。
import 'dart:async';

import '../api.dart';
import '../plugin_inventory.dart';

const Duration currentPluginUpgradeProbeInterval = Duration(seconds: 10);
const Duration currentPluginUpgradeProbeTimeout = Duration(seconds: 8);
const Duration currentPluginUpgradeTotalTimeout = Duration(minutes: 5);
const Duration currentPluginUpgradeOpTimeout = Duration(seconds: 5);
const Duration currentPluginUpgradeInstalledCheckTimeout = Duration(seconds: 5);

enum CurrentPluginUpgradeResult {
  success,
  versionMismatch,
  operationFailed,
  requestRejected,
  baselineFailed,
  alreadyAtTarget,
  needsRestart,
  timeout,
  cancelled,
  connectionChanged,
  authInvalid,
}

enum CurrentPluginUpgradeStage {
  submitting,
  stillOnline,
  disconnected,
  reconnected,
  restartWaiting,
}

class CurrentPluginUpgradeView {
  final String pluginName;
  final String targetVersion;
  final CurrentPluginUpgradeStage stage;
  final CurrentPluginUpgradeResult? result;

  /// 是否仍在等待/探测（needsRestart 仍为 true；终止结果/停止/超时后为 false）。
  final bool active;
  final String baselineVersion;

  /// 最近一次成功探测/baseline 观察到的运行版本（needsRestart/versionMismatch 展示用）。
  final String actualVersion;
  final String errorCode;
  final bool timeoutInstalledHint;
  final DateTime? startedAt;
  final Duration elapsed;

  const CurrentPluginUpgradeView({
    this.pluginName = '',
    this.targetVersion = '',
    this.stage = CurrentPluginUpgradeStage.submitting,
    this.result,
    this.active = false,
    this.baselineVersion = '',
    this.actualVersion = '',
    this.errorCode = '',
    this.timeoutInstalledHint = false,
    this.startedAt,
    this.elapsed = Duration.zero,
  });
}

class CurrentPluginUpgradeController {
  CurrentPluginUpgradeController({
    required String pluginName,
    required String targetVersion,
    required this.probe,
    required this.postUpdate,
    required this.pollOperation,
    required this.readInstalledVersion,
    required this.connectionChanged,
    required this.onChanged,
    required this.onSettled,
    DateTime Function()? now,
    this.probeInterval = currentPluginUpgradeProbeInterval,
    this.probeTimeout = currentPluginUpgradeProbeTimeout,
    this.totalTimeout = currentPluginUpgradeTotalTimeout,
    this.opTimeout = currentPluginUpgradeOpTimeout,
    this.installedCheckTimeout = currentPluginUpgradeInstalledCheckTimeout,
  }) : pluginName = pluginName.trim(),
       targetVersion = targetVersion.trim(),
       now = now ?? DateTime.now;

  final String pluginName;
  final String targetVersion;
  final Future<PluginRuntimeProbe> Function() probe;
  final Future<PluginOperation> Function(String name, String version)
  postUpdate;
  final Future<PluginOperation> Function(String opId) pollOperation;
  final Future<String?> Function(String name) readInstalledVersion;
  final bool Function() connectionChanged;
  final void Function(CurrentPluginUpgradeView view) onChanged;
  final void Function(CurrentPluginUpgradeResult result, String pluginName)
  onSettled;
  final DateTime Function() now;
  final Duration probeInterval;
  final Duration probeTimeout;
  final Duration totalTimeout;
  final Duration opTimeout;
  final Duration installedCheckTimeout;

  int _generation = 0;
  bool _disposed = false;
  bool _active = false;
  bool _paused = false;
  bool _probing = false;
  int _probeToken = 0;

  Timer? _probeTimer;
  Timer? _deadlineTimer;
  Timer? _ticker;

  DateTime? _startedAt;
  String _baselineVersion = '';
  String _baselineInstance = '';
  String _baselineHostId = '';
  String _actualVersion = '';
  CurrentPluginUpgradeStage _stage = CurrentPluginUpgradeStage.submitting;
  CurrentPluginUpgradeResult? _result;
  String _errorCode = '';
  bool _needsRestart = false;
  bool _interrupted = false;
  bool _confirmedOldInstance = false;
  String? _opId;
  bool _opHintDone = false;
  bool _opHintInFlight = false;
  bool _deadlineHit = false;
  bool _timeoutInstalledHint = false;
  bool _baselineReady = false;
  Object? _pendingPostError;
  String? _pendingPostOpId;

  bool get active => _active;
  CurrentPluginUpgradeView get view => _snapshot();

  /// 开始一次升级（基线探测 → POST + 定时器）；重复调用会替换本次尝试。
  void begin() {
    if (_disposed) return;
    _cancelTimers();
    _generation++;
    final gen = _generation;
    _active = true;
    _paused = false;
    _probing = true;
    _probeToken++;
    _startedAt = null;
    _baselineVersion = '';
    _baselineInstance = '';
    _baselineHostId = '';
    _actualVersion = '';
    _stage = CurrentPluginUpgradeStage.submitting;
    _result = null;
    _errorCode = '';
    _needsRestart = false;
    _interrupted = false;
    _confirmedOldInstance = false;
    _opId = null;
    _opHintDone = false;
    _opHintInFlight = false;
    _deadlineHit = false;
    _timeoutInstalledHint = false;
    _baselineReady = false;
    _pendingPostError = null;
    _pendingPostOpId = null;
    _emit();
    if (targetVersion.isEmpty) {
      _probing = false;
      _finish(gen, CurrentPluginUpgradeResult.baselineFailed);
      return;
    }
    unawaited(_runBaseline(gen));
  }

  Future<PluginRuntimeProbe> _probeWithTimeout() async {
    try {
      final future = probe();
      return await future.timeout(probeTimeout);
    } catch (_) {
      return const PluginRuntimeProbe();
    }
  }

  Future<void> _runBaseline(int gen) async {
    final token = ++_probeToken;
    final result = await _probeWithTimeout();
    if (_disposed || gen != _generation || !_active || token != _probeToken) {
      return;
    }
    _probing = false;
    if (connectionChanged()) {
      _finish(gen, CurrentPluginUpgradeResult.connectionChanged);
      return;
    }
    final version = result.version.trim();
    final instance = result.instanceId.trim();
    final host = result.hostId.trim();
    if (result.status != 200 || version.isEmpty) {
      _finish(gen, CurrentPluginUpgradeResult.baselineFailed);
      return;
    }
    _baselineVersion = version;
    _baselineInstance = instance;
    _baselineHostId = host;
    _actualVersion = version;
    if (version == targetVersion) {
      _finish(gen, CurrentPluginUpgradeResult.alreadyAtTarget);
      return;
    }

    _baselineReady = true;
    if (_paused) {
      // 基线期间切到后台：记录基线但不启动 POST/定时器，等回前台再开始。
      _emit();
      return;
    }
    _startWaitingAfterBaseline(gen);
  }

  void _startWaitingAfterBaseline(int gen) {
    if (!_isActive(gen) || _paused || _startedAt != null) return;
    // POST 与定时器同时启动：不等待 POST settle 才排第一个 10 秒探测。
    _startedAt = now();
    _deadlineHit = false;
    _startTimers(gen);
    _emit();
    Future<PluginOperation> post;
    try {
      post = postUpdate(pluginName, targetVersion);
    } catch (e) {
      _handlePostError(gen, e);
      return;
    }
    unawaited(_awaitPost(gen, post));
  }

  Future<void> _awaitPost(int gen, Future<PluginOperation> post) async {
    try {
      final op = await post;
      if (!_isActive(gen)) return;
      final id = op.opId.trim();
      if (_paused) {
        // 后台不写结果；回前台时先落 opId 再做探测/提示查询。
        _pendingPostOpId = id;
        return;
      }
      if (id.isNotEmpty) _opId = id;
      // 200 只表示已接受；operation.status/restartRequired 不作为成功依据。
    } catch (e) {
      _handlePostError(gen, e);
    }
  }

  void _handlePostError(int gen, Object error) {
    if (!_isActive(gen)) return;
    if (_paused) {
      _pendingPostError = error;
      return;
    }
    _applyPostError(gen, error);
  }

  void _applyPostError(int gen, Object error) {
    if (!_isActive(gen)) return;
    if (error is ApiException && error.status != null && error.status! >= 400) {
      _errorCode = error.code ?? '';
      _finish(gen, CurrentPluginUpgradeResult.requestRejected);
    }
    // 网络异常/超时（无 HTTP 状态）进入等待，由探测与总超时决定结果。
  }

  void _startTimers(int gen) {
    _cancelTimers();
    _ticker = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!_isActive(gen) || _paused) return;
      _emit();
    });
    _probeTimer = Timer.periodic(probeInterval, (_) {
      if (!_isActive(gen) || _paused) return;
      _onProbeTick(gen);
    });
    final started = _startedAt;
    if (started == null) return;
    final elapsed = now().difference(started);
    final remaining = totalTimeout - elapsed;
    if (remaining <= Duration.zero) {
      _deadlineTimer = Timer(Duration.zero, () => _onDeadline(gen));
    } else {
      _deadlineTimer = Timer(remaining, () => _onDeadline(gen));
    }
  }

  void _cancelTimers() {
    _probeTimer?.cancel();
    _probeTimer = null;
    _deadlineTimer?.cancel();
    _deadlineTimer = null;
    _ticker?.cancel();
    _ticker = null;
  }

  void _onProbeTick(int gen) {
    if (!_isActive(gen) || _paused) return;
    if (_result != null &&
        _result != CurrentPluginUpgradeResult.needsRestart) {
      return;
    }
    if (_probing) return;
    _runProbe(gen, isFinal: false);
  }

  void _runProbe(int gen, {required bool isFinal}) {
    if (!_isActive(gen) || _paused) return;
    if (_probing) return;
    _probing = true;
    final token = ++_probeToken;
    unawaited(_executeProbe(gen, token, isFinal: isFinal));
  }

  Future<void> _executeProbe(
    int gen,
    int token, {
    required bool isFinal,
  }) async {
    final result = await _probeWithTimeout();
    if (_disposed || gen != _generation || token != _probeToken) return;
    _probing = false;
    if (!_active || _paused) return;
    _handleProbeResult(gen, result, finalProbe: isFinal || _deadlineHit);
  }

  void _onDeadline(int gen) {
    if (!_isActive(gen) || _paused) return;
    _deadlineTimer = null;
    _probeTimer?.cancel();
    _probeTimer = null;
    _ticker?.cancel();
    _ticker = null;
    _deadlineHit = true;
    if (_probing) return; // 在飞探测按最终探测处理
    _runProbe(gen, isFinal: true);
  }

  void _handleProbeResult(
    int gen,
    PluginRuntimeProbe result, {
    required bool finalProbe,
  }) {
    if (!_isActive(gen)) return;
    if (connectionChanged()) {
      _finish(gen, CurrentPluginUpgradeResult.connectionChanged);
      return;
    }
    final status = result.status;
    if (status == 401 || status == 403) {
      _finish(gen, CurrentPluginUpgradeResult.authInvalid);
      return;
    }
    if (status == 200) {
      final version = result.version.trim();
      final host = result.hostId.trim();
      if (_baselineHostId.isNotEmpty) {
        if (host.isNotEmpty && host != _baselineHostId) {
          _finish(gen, CurrentPluginUpgradeResult.connectionChanged);
          return;
        }
        // 基线明确有 hostId、本次 200 却缺 hostId：不能证明还是同一主机，
        // 不按版本判成功/不符，按无结论继续等待（最终探测仍无结论则结算）。
        if (host.isEmpty) {
          _confirmedOldInstance = false;
          if (!_needsRestart) {
            _interrupted = true;
            _stage = CurrentPluginUpgradeStage.disconnected;
          }
          if (finalProbe) {
            _settleFinalWithoutResult(gen);
            return;
          }
          if (!_needsRestart) _emit();
          return;
        }
      }
      if (version.isNotEmpty) {
        _actualVersion = version;
        if (version == targetVersion) {
          _finish(gen, CurrentPluginUpgradeResult.success);
          return;
        }
        final instance = result.instanceId.trim();
        final instanceChanged = _baselineInstance.isNotEmpty &&
            instance.isNotEmpty &&
            instance != _baselineInstance;
        final versionChanged = version != _baselineVersion;
        if (instanceChanged || versionChanged) {
          _finish(gen, CurrentPluginUpgradeResult.versionMismatch);
          return;
        }
        // 仍是基线旧实例/旧版本：继续等待；单次探针失败或旧实例在线都不提前失败。
        _confirmedOldInstance = true;
        if (!_needsRestart) {
          _stage = _interrupted
              ? CurrentPluginUpgradeStage.reconnected
              : CurrentPluginUpgradeStage.stillOnline;
        }
        if (finalProbe) {
          _settleFinalWithoutResult(gen);
          return;
        }
        if (!_needsRestart) {
          _maybeQueryOp(gen);
          _emit();
        }
        return;
      }
    }
    // 网络错误/超时/5xx/404/200 缺版本：无结论，继续等待。
    _confirmedOldInstance = false;
    if (!_needsRestart) {
      _interrupted = true;
      _stage = CurrentPluginUpgradeStage.disconnected;
    }
    if (finalProbe) {
      _settleFinalWithoutResult(gen);
      return;
    }
    if (!_needsRestart) _emit();
  }

  void _settleFinalWithoutResult(int gen) {
    if (!_isActive(gen)) return;
    if (_needsRestart) {
      // 总超时仍保持 needsRestart，不报成功，也不改成 timeout。
      _cancelTimers();
      _active = false;
      _paused = false;
      _probing = false;
      _probeToken++;
      _opHintInFlight = false;
      _result = CurrentPluginUpgradeResult.needsRestart;
      _stage = CurrentPluginUpgradeStage.restartWaiting;
      _emit();
      return;
    }
    _finish(gen, CurrentPluginUpgradeResult.timeout);
  }

  void _finish(
    int gen,
    CurrentPluginUpgradeResult result, {
    String? errorCode,
  }) {
    if (!_isActive(gen)) return;
    _cancelTimers();
    _active = false;
    _paused = false;
    _probing = false;
    _probeToken++;
    _opHintInFlight = false;
    _result = result;
    if (errorCode != null) _errorCode = errorCode;
    _emit();
    onSettled(result, pluginName);
    if (result == CurrentPluginUpgradeResult.timeout) {
      _scheduleInstalledHint(gen);
    }
  }

  void _enterNeedsRestart(int gen) {
    if (!_isActive(gen) || _needsRestart) return;
    _needsRestart = true;
    _result = CurrentPluginUpgradeResult.needsRestart;
    _stage = CurrentPluginUpgradeStage.restartWaiting;
    _opHintDone = true;
    _opHintInFlight = false;
    _emit();
    onSettled(CurrentPluginUpgradeResult.needsRestart, pluginName);
  }

  void _maybeQueryOp(int gen) {
    final opId = _opId;
    if (opId == null || opId.isEmpty) return;
    if (_opHintDone || _opHintInFlight || _needsRestart) return;
    if (!_isActive(gen) || _paused || !_confirmedOldInstance) return;
    _opHintInFlight = true;
    unawaited(_runOpHint(gen, opId));
  }

  Future<void> _runOpHint(int gen, String opId) async {
    PluginOperation? op;
    try {
      op = await pollOperation(opId).timeout(opTimeout);
    } on ApiException catch (e) {
      if (_isSameAttempt(gen)) {
        _opHintInFlight = false;
        if (e.status == 404 && !_paused) _opHintDone = true;
      }
      return;
    } catch (_) {
      if (_isSameAttempt(gen)) _opHintInFlight = false;
      return;
    }
    if (!_isSameAttempt(gen)) return;
    _opHintInFlight = false;
    // 后台完成的结果不写入等待状态；回前台后的主探测会在仍是旧实例时重查。
    if (_paused) return;
    if (!_active || _needsRestart || !_confirmedOldInstance) return;
    if (op.opId.trim() != opId) return;
    if (op.succeeded && op.restartRequired) {
      _enterNeedsRestart(gen);
      return;
    }
    if (op.failed || op.wasCancelled) {
      _finish(
        gen,
        CurrentPluginUpgradeResult.operationFailed,
        errorCode: op.errorCode,
      );
      return;
    }
    if (op.succeeded || op.overridden) {
      // 已成功但无 restartRequired：主探测会确认新版本/实例；停止提示查询。
      _opHintDone = true;
    }
    // running / 未知状态：忽略，下一次主探测仍确认旧实例时再做提示查询。
  }

  void _scheduleInstalledHint(int gen) {
    unawaited(() async {
      String? installed;
      try {
        installed = await readInstalledVersion(
          pluginName,
        ).timeout(installedCheckTimeout);
      } catch (_) {
        return;
      }
      if (_disposed || gen != _generation) return;
      if (_active || _result != CurrentPluginUpgradeResult.timeout) return;
      final version = installed?.trim() ?? '';
      if (version.isNotEmpty &&
          version == targetVersion &&
          _actualVersion.trim() != targetVersion) {
        _timeoutInstalledHint = true;
        _emit();
      }
    }());
  }

  /// 用户「停止等待」：只停本机等待，不调用宿主取消；电脑端升级可能仍在进行。
  void stopWaiting() {
    if (_disposed || !_active) return;
    if (_needsRestart) {
      // 新版本已安装/需重启是已确认事实；稍后停止轮询不能覆盖成“已取消”。
      _cancelTimers();
      _active = false;
      _paused = false;
      _probing = false;
      _probeToken++;
      _opHintInFlight = false;
      _pendingPostError = null;
      _pendingPostOpId = null;
      _result = CurrentPluginUpgradeResult.needsRestart;
      _stage = CurrentPluginUpgradeStage.restartWaiting;
      _emit();
      return;
    }
    _finish(_generation, CurrentPluginUpgradeResult.cancelled);
  }

  /// 连接显式切换检测（屏幕可监听 Store 变化调用；探测前后也会校验）。
  void checkConnectionChanged() {
    if (_disposed || !_active) return;
    if (connectionChanged()) {
      _finish(_generation, CurrentPluginUpgradeResult.connectionChanged);
    }
  }

  /// 切后台：暂停周期探测定时器（不结束等待），墙钟仍计入总预算。
  void pause() {
    if (_disposed || !_active || _paused) return;
    _paused = true;
    if (_startedAt == null) {
      // 基线探测/延迟启动阶段：保留基线探针使其完成并记录基线，
      // 但基线完成时不启动 POST/定时器，等 resume 后再开始。
      _emit();
      return;
    }
    _probeToken++;
    _probing = false;
    _cancelTimers();
    _emit();
  }

  /// 回前台：立即探测；若已超过 5 分钟墙钟，先做最终探测再按 needsRestart/timeout 结算。
  void resume() {
    if (_disposed || !_active || !_paused) return;
    _paused = false;
    final gen = _generation;
    if (_startedAt == null) {
      if (_baselineReady) {
        _startWaitingAfterBaseline(gen);
      } else {
        // 基线探测仍在飞；完成后会看到 _paused=false 并正常启动 POST/定时器。
        _emit();
      }
      return;
    }
    final pendingId = _pendingPostOpId;
    _pendingPostOpId = null;
    if (pendingId != null && pendingId.isNotEmpty) _opId = pendingId;
    final pendingError = _pendingPostError;
    _pendingPostError = null;
    if (pendingError != null) {
      _applyPostError(gen, pendingError);
      if (!_isActive(gen)) return;
    }
    final started = _startedAt;
    if (started == null) return;
    final elapsed = now().difference(started);
    if (elapsed >= totalTimeout || _deadlineHit) {
      _deadlineHit = true;
      _emit();
      _runProbe(gen, isFinal: true);
      return;
    }
    _startTimers(gen);
    _emit();
    _runProbe(gen, isFinal: false);
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _active = false;
    _paused = false;
    _probing = false;
    _opHintInFlight = false;
    _generation++;
    _probeToken++;
    _cancelTimers();
  }

  bool _isSameAttempt(int gen) => !_disposed && gen == _generation;
  bool _isActive(int gen) => _isSameAttempt(gen) && _active;

  CurrentPluginUpgradeView _snapshot() {
    var elapsed = Duration.zero;
    final started = _startedAt;
    if (started != null) {
      elapsed = now().difference(started);
      if (elapsed.isNegative) elapsed = Duration.zero;
    }
    return CurrentPluginUpgradeView(
      pluginName: pluginName,
      targetVersion: targetVersion,
      stage: _stage,
      result: _result,
      active: _active,
      baselineVersion: _baselineVersion,
      actualVersion: _actualVersion,
      errorCode: _errorCode,
      timeoutInstalledHint: _timeoutInstalledHint,
      startedAt: _startedAt,
      elapsed: elapsed,
    );
  }

  void _emit() {
    if (_disposed) return;
    onChanged(_snapshot());
  }
}
