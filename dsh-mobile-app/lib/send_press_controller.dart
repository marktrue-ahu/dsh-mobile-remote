// issue #187：会话运行时 composer 主按钮/排队胶囊共用的按压状态机。
//
// 不依赖 State/setState：所有回调由宿主把渲染决策转成显式闭包，便于纯 Dart 单测覆盖
// 短按、长按、1 秒门限、中途取消、重复触发与状态漂移竞态。
//
// 时序契约：
// - 长按时长固定 1000ms，倒计时从 pointer down 起算，宿主须用 CircularProgressIndicator
//   之类的可感知进度呈现；松手/取消/移出命中区都会取消，取消后不执行任何动作。
// - 手势种类（停止/排队/插话）在按下瞬间锁定；但激活前会调用 [ComposerPressDelegate.canActivate]
//   复核状态，若草稿/运行态已漂移则取消本次手势，绝不按陈旧语义停止/插话。
// - 一次按压只产生一次动作：即使在门限后再次 pointer up、或旧计时器迟到，也不会
//   二次发送/停止。计时器回调绑定 down 时捕获的 generation，取消后的旧回调不会误激活新手势。
// - 计时器由宿主在 dispose 中调用 [dispose] 清理；页面卸载后的迟到回调不会执行。

import 'dart:async';

/// 按下时锁定的动作种类。
enum ComposerPressAction {
  /// 草稿为空 + agent 运行中：长按 1 秒停止；短按什么都不做。
  stopOnLongPress,

  /// 草稿非空 + agent 运行中：短按排队发送；长按使用现有插话（steer）能力。
  queueThenSteer,

  /// agent 空闲：沿用原发送行为（短按发送）；长按不引入新语义。
  sendOnly,
}

/// [ComposerPressController] 的宿主接口。
class ComposerPressDelegate {
  const ComposerPressDelegate({
    required this.action,
    required this.onProgress,
    required this.onStop,
    required this.onQueue,
    required this.onSteer,
    required this.onSend,
    required this.onLongPressUnavailable,
    this.onStopShortPress,
    this.canActivate,
  });

  final ComposerPressAction action;

  /// 进度变化：[progress] ∈ [0, 1]。1 表示长按已激活，宿主应立即执行动作。
  final void Function(double progress) onProgress;

  /// 长按激活前复核：返回 false 表示状态已漂移（例如空草稿变成有内容），
  /// 控制器取消本次手势且不执行任何动作。
  final bool Function()? canActivate;

  final Future<void> Function() onStop;
  final Future<void> Function() onQueue;
  final Future<void> Function() onSteer;
  final Future<void> Function() onSend;

  /// 长按已激活但此手势在当前状态下没有可执行动作（例如停止/插话能力不可用）。
  /// 宿主据此提示「未发送并保留草稿」，绝不降级为排队或停止。
  final void Function() onLongPressUnavailable;

  /// GitLab #189：空草稿短按不会停止；宿主据此提示「短按不会停止 · 请长按 1 秒」。
  /// 仅在短按真正落到 [ComposerPressAction.stopOnLongPress] 时调用。
  final void Function()? onStopShortPress;
}

/// 一次按压的最小计时接口；生产用 [Timer]，测试可注入假时钟避免真实 sleep。
abstract class PressTicker {
  Timer schedule(Duration delay, void Function() callback);

  /// 可选周期 tick（用于连续进度）；默认不提供，测试可保持无 tick。
  Timer periodic(Duration interval, void Function(Timer timer) callback) =>
      Timer.periodic(interval, callback);
}

class _TimerTicker implements PressTicker {
  @override
  Timer schedule(Duration delay, void Function() callback) =>
      Timer(delay, callback);

  @override
  Timer periodic(Duration interval, void Function(Timer timer) callback) =>
      Timer.periodic(interval, callback);
}

class ComposerPressController {
  ComposerPressController({
    PressTicker? ticker,
    this.duration = const Duration(seconds: 1),
    this.progressInterval,
    DateTime Function()? now,
  }) : _ticker = ticker ?? _TimerTicker(),
       _now = now ?? DateTime.now;

  /// 需求基线：长按约 1 秒。抽出常量便于 UI 文案/测试引用，不随设备或主题改变。
  static const Duration kLongPressDuration = Duration(seconds: 1);

  final PressTicker _ticker;
  final Duration duration;
  final DateTime Function() _now;

  /// 连续进度刷新间隔；null 表示只靠宿主外部重绘。
  final Duration? progressInterval;

  Timer? _timer;
  Timer? _progressTimer;
  ComposerPressDelegate? _active;
  bool _fired = false;
  DateTime? _downAt;
  int _generation = 0;

  bool get isPressing => _active != null;

  /// 当前按压的进度（0..1）；无按压时为 0。
  double get progress {
    final active = _active;
    if (active == null) return 0;
    if (_fired) return 1;
    final downAt = _downAt;
    if (downAt == null) return 0;
    final elapsed = _now().difference(downAt).inMicroseconds;
    final total = duration.inMicroseconds;
    if (total <= 0) return 1;
    return (elapsed / total).clamp(0.0, 1.0).toDouble();
  }

  /// 开始一次按压。重复 down（例如多指同时按住）不改变已有手势。
  void down(ComposerPressDelegate delegate) {
    if (_active != null) return;
    final generation = ++_generation;
    _active = delegate;
    _fired = false;
    _downAt = _now();
    delegate.onProgress(0);
    // 关键修复：捕获 generation，旧计时器回调即使迟到也只匹配自己那一次手势。
    _timer = _ticker.schedule(duration, () => _activate(generation));
    final interval = progressInterval;
    if (interval != null) {
      _progressTimer = _ticker.periodic(interval, (timer) {
        if (_active != null && !_fired && generation == _generation) {
          delegate.onProgress(progress);
        }
      });
    }
  }

  /// 松手：长按已激活时松手不再触发短按动作；未激活则执行该手势的短按语义。
  Future<void> up() async {
    final delegate = _active;
    if (delegate == null) return;
    _generation++;
    _cancelTimers();
    _active = null;
    delegate.onProgress(0);
    if (_fired) return;
    _fired = true;
    await _runShortAction(delegate);
  }

  /// 手势取消（指针移出命中区、系统打断、页面卸载等）：不执行任何动作。
  void cancel() {
    final delegate = _active;
    if (delegate == null) return;
    _generation++;
    _cancelTimers();
    _active = null;
    _fired = true;
    delegate.onProgress(0);
  }

  /// 无障碍语义 longPress：由可访问性服务直接发出，没有真实 1s 按住过程，
  /// 按语义即「长按已激活」处理；仍走同一 [canActivate] 漂移复核与去重逻辑。
  Future<void> semanticsLongPress() async {
    final delegate = _active;
    if (delegate == null || _fired) return;
    _cancelTimers();
    await _activate(_generation);
  }

  Future<void> _activate(int generation) async {
    final delegate = _active;
    if (delegate == null || generation != _generation || _fired) return;
    // 漂移复核：按下时锁定动作，但激活前若状态已变化则取消，绝不按陈旧语义执行。
    final canActivate = delegate.canActivate;
    if (canActivate != null && !canActivate()) {
      cancel();
      return;
    }
    _fired = true;
    _cancelTimers();
    delegate.onProgress(1);
    // 保留 _active 以便 progress 在松手前保持 1（视觉完成态）；
    // _fired 已保证不会再触发任何动作，up()/cancel() 会清掉它。
    switch (delegate.action) {
      case ComposerPressAction.stopOnLongPress:
        await delegate.onStop();
      case ComposerPressAction.queueThenSteer:
        await delegate.onSteer();
      case ComposerPressAction.sendOnly:
        // 空闲态长按沿用发送：只发一次，不引入插话/停止。
        await delegate.onSend();
    }
  }

  Future<void> _runShortAction(ComposerPressDelegate delegate) async {
    switch (delegate.action) {
      case ComposerPressAction.stopOnLongPress:
        // 空草稿短按不得停止，也不得发送空内容；给出「长按才能停止」的提示。
        delegate.onStopShortPress?.call();
        return;
      case ComposerPressAction.queueThenSteer:
        await delegate.onQueue();
      case ComposerPressAction.sendOnly:
        await delegate.onSend();
    }
  }

  void _cancelTimers() {
    _timer?.cancel();
    _timer = null;
    _progressTimer?.cancel();
    _progressTimer = null;
  }

  /// 页面 dispose 时调用：取消计时器且不触发任何回调（宿主可能正在卸载，
  /// 此时 onProgress 里 setState 会触发 defunct element 断言）。
  void dispose() {
    final hadActive = _active != null;
    _generation++;
    _cancelTimers();
    _active = null;
    _fired = true;
    _downAt = null;
    if (hadActive) {
      // 只清内部状态，不回调宿主；宿主在 dispose 中已不再需要渲染进度。
    }
  }
}
