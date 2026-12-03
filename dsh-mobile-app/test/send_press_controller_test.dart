// issue #187：composer 长按状态机纯 Dart 单测。
// 用手写假时钟（PressTicker）精确触发 1 秒门限，避免真实 sleep 与框架手势计时抖动。
// 覆盖：短按、1 秒长按、取消、竞态/重复触发、状态锁定、dispose、无障碍动作语义。
import 'dart:async';

import 'package:dsh_mobile_app/send_press_controller.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeTicker implements PressTicker {
  final List<_Scheduled> scheduled = [];
  final List<_Scheduled> cancelled = [];

  @override
  Timer schedule(Duration delay, void Function() callback) {
    final entry = _Scheduled(delay, callback);
    scheduled.add(entry);
    // 返回一个会标记取消的假 Timer；真正触发由 fireNext() 控制。
    return _FakeTimer(() {
      if (!cancelled.contains(entry)) cancelled.add(entry);
    });
  }

  @override
  Timer periodic(Duration interval, void Function(Timer timer) callback) =>
      _FakeTimer(() {});

  bool fireNext() {
    // 跳过已取消的计时器，只触发最近一个仍活跃的一次性计时器。
    final idx = scheduled.indexWhere((e) => !cancelled.contains(e));
    if (idx == -1) return false;
    final entry = scheduled.removeAt(idx);
    entry.callback();
    return true;
  }
}

class _FakeTimer implements Timer {
  _FakeTimer(this.onCancel);
  final void Function() onCancel;

  @override
  bool get isActive => true;

  @override
  int get tick => 0;

  @override
  void cancel() => onCancel();
}

class _Scheduled {
  const _Scheduled(this.delay, this.callback);
  final Duration delay;
  final void Function() callback;
}

/// 可控时钟：进度计算与真实时间解耦，才能断言「半程」和大跨度推进。
class _FakeClock {
  DateTime value = DateTime(2026, 1, 1);
  DateTime now() => value;
  void advance(Duration d) => value = value.add(d);
}

class _Recorder {
  _Recorder({required this.action}) {
    delegate = ComposerPressDelegate(
      action: action,
      // 纯 Dart 单测模拟状态在按压期间不变；漂移取消另有专门用例。
      canActivate: () => true,
      onProgress: (p) => progress.add(p),
      onStop: () async {
        calls.add('stop');
      },
      onQueue: () async {
        calls.add('queue');
      },
      onSteer: () async {
        calls.add('steer');
      },
      onSend: () async {
        calls.add('send');
      },
      onLongPressUnavailable: () => calls.add('unavailable'),
      onStopShortPress: () => shortPresses.add('stop-short'),
    );
  }

  final ComposerPressAction action;
  final List<String> calls = [];
  final List<String> shortPresses = [];
  final List<double> progress = [];
  late final ComposerPressDelegate delegate;
}

void main() {
  test('空草稿停止：短按不停止，长按 1 秒只停止一次', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.stopOnLongPress);

    ctrl.down(rec.delegate);
    expect(ticker.scheduled.single.delay, const Duration(seconds: 1));
    expect(rec.progress, [0], reason: '按下即呈现 0 进度');

    await ctrl.up();
    expect(rec.calls, isEmpty, reason: '空草稿短按不得停止');
    expect(rec.shortPresses, ['stop-short'], reason: '短按只触发「长按才能停止」提示');
    expect(ticker.scheduled, hasLength(1));
    ticker.fireNext(); // 短按后的迟到计时不得触发
    await Future<void>.delayed(Duration.zero);
    expect(rec.calls, isEmpty, reason: '短按取消后计时器不得再触发停止');

    ctrl.down(rec.delegate);
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(rec.calls, ['stop']);
    expect(rec.shortPresses, hasLength(1), reason: '长按激活后不得再走短按提示');
    expect(rec.progress.last, 1.0, reason: '长按激活时进度到 1，界面呈现完成');
    await ctrl.up(); // 长按激活后松手不再短按
    expect(rec.calls, ['stop'], reason: '重复 up 不得二次停止');
    ctrl.dispose();
  });

  test('有内容：短按排队一次；长按 1 秒插话一次，不误停止、不重复', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.queueThenSteer);

    ctrl.down(rec.delegate);
    await ctrl.up();
    expect(rec.calls, ['queue'], reason: '有内容短按 = 排队发送');

    ctrl.down(rec.delegate);
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(rec.calls, ['queue', 'steer']);
    expect(rec.calls, isNot(contains('stop')), reason: '有内容长按不得误触停止');
    await ctrl.up();
    expect(rec.calls, ['queue', 'steer'], reason: '长按后松手不得再排队');
    ctrl.dispose();
  });

  test('取消手势：中途取消不排队、不插话、不停止', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.queueThenSteer);

    ctrl.down(rec.delegate);
    ctrl.cancel(); // 模拟指针移出命中区 / 系统打断
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    await ctrl.up();
    expect(rec.calls, isEmpty, reason: '取消后所有迟到回调都不得产生副作用');
    expect(rec.progress, [0, 0], reason: '按下与取消都把进度归零');
    ctrl.dispose();
  });

  test('竞态：按下期间动作类型变化不改变本次手势语义（状态在按下瞬间锁定）', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final empty = _Recorder(action: ComposerPressAction.stopOnLongPress);
    final withText = _Recorder(action: ComposerPressAction.queueThenSteer);

    ctrl.down(empty.delegate);
    // 用户按住时输入了文字：delegate 换成「有内容」，但本次手势仍是空草稿停止。
    ctrl.down(withText.delegate);
    expect(ticker.scheduled, hasLength(1), reason: '重复 down 不启动第二个计时器');
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(empty.calls, ['stop']);
    expect(withText.calls, isEmpty);
    await ctrl.up();
    ctrl.dispose();
  });

  test('dispose：页面卸载后长按计时不得触发任何动作', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.stopOnLongPress);

    ctrl.down(rec.delegate);
    ctrl.dispose();
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(rec.calls, isEmpty, reason: '卸载后不可再停止会话');
  });

  test('空闲态：短按与长按都只发送一次，不引入插话/停止', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.sendOnly);

    ctrl.down(rec.delegate);
    await ctrl.up();
    expect(rec.calls, ['send']);

    ctrl.down(rec.delegate);
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    await ctrl.up();
    expect(rec.calls, ['send', 'send'], reason: '空闲长按沿用发送，且只发一次');
    expect(rec.calls, isNot(contains('steer')));
    ctrl.dispose();
  });

  test('旧计时器迟到：取消后新手势开始，旧回调不得误激活新手势', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final oldRec = _Recorder(action: ComposerPressAction.stopOnLongPress);
    final newRec = _Recorder(action: ComposerPressAction.queueThenSteer);

    ctrl.down(oldRec.delegate);
    final stale = ticker.scheduled.single;
    ctrl.cancel(); // 旧手势取消，但计时器可能已经排队等待回调
    ctrl.down(newRec.delegate);
    // 旧计时器迟到：必须被 generation 挡住，不得激活新手势。
    stale.callback();
    await Future<void>.delayed(Duration.zero);
    expect(oldRec.calls, isEmpty, reason: '旧手势的迟到计时不得触发停止');
    expect(newRec.calls, isEmpty, reason: '旧计时器也不得误激活新手势');
    expect(ctrl.isPressing, isTrue, reason: '新手势必须仍存活');
    // 新手势自己的计时器仍正常工作。
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(newRec.calls, ['steer']);
    ctrl.dispose();
  });

  test('多指同时按住：只保留第一次手势，松手只触发一次短按，重复 up 无动作', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.queueThenSteer);

    ctrl.down(rec.delegate);
    ctrl.down(rec.delegate); // 第二根手指：不得重置计时/替换 delegate
    expect(ticker.scheduled, hasLength(1), reason: '多指不得启动第二个计时器');
    await ctrl.up();
    expect(rec.calls, ['queue'], reason: '一次按压只执行一次短按语义');
    await ctrl.up(); // 第二根手指抬起
    expect(rec.calls, ['queue'], reason: '重复 up 不得二次发送');
    expect(ctrl.isPressing, isFalse);
    ctrl.dispose();
  });

  test('多指 + 长按：第二次 down 不延长/重置，长按只激活一次', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.stopOnLongPress);

    ctrl.down(rec.delegate);
    ctrl.down(rec.delegate);
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(rec.calls, ['stop']);
    await ctrl.up();
    await ctrl.up();
    expect(rec.calls, ['stop'], reason: '多指松手不得重复停止');
    ctrl.dispose();
  });

  test('状态漂移：1 秒内草稿从空变有内容，长按停止在激活前复核并取消', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    var hasContent = false;
    final calls = <String>[];
    final delegate = ComposerPressDelegate(
      action: ComposerPressAction.stopOnLongPress,
      canActivate: () => !hasContent,
      onProgress: (_) {},
      onStop: () async => calls.add('stop'),
      onQueue: () async => calls.add('queue'),
      onSteer: () async => calls.add('steer'),
      onSend: () async => calls.add('send'),
      onLongPressUnavailable: () {},
    );

    ctrl.down(delegate);
    hasContent = true; // 按住期间用户输入了文字
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(calls, isEmpty, reason: '状态漂移后不得按陈旧语义停止');
    expect(ctrl.isPressing, isFalse, reason: '漂移应取消本次手势');
    ctrl.dispose();
  });

  test('状态漂移：按住有内容期间草稿被清空，长按插话在激活前取消', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    var hasContent = true;
    final calls = <String>[];
    final delegate = ComposerPressDelegate(
      action: ComposerPressAction.queueThenSteer,
      canActivate: () => hasContent,
      onProgress: (_) {},
      onStop: () async => calls.add('stop'),
      onQueue: () async => calls.add('queue'),
      onSteer: () async => calls.add('steer'),
      onSend: () async => calls.add('send'),
      onLongPressUnavailable: () {},
    );

    ctrl.down(delegate);
    hasContent = false; // 用户按住时清空了草稿（要停止须先清空，但不能沿用旧插话语义）
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(calls, isEmpty, reason: '内容已清空时不得用旧插话语义发送，也不得自动停止');
    expect(ctrl.isPressing, isFalse);
    ctrl.dispose();
  });

  test('进度：可注入时钟断言半程，大跨度时间推进仍只在门限回调时激活一次', () async {
    final ticker = _FakeTicker();
    final clock = _FakeClock();
    final ctrl = ComposerPressController(ticker: ticker, now: clock.now);
    final rec = _Recorder(action: ComposerPressAction.stopOnLongPress);

    ctrl.down(rec.delegate);
    clock.advance(const Duration(milliseconds: 500));
    expect(ctrl.progress, closeTo(0.5, 0.001), reason: '半程进度必须连续可见');
    clock.advance(const Duration(seconds: 9, milliseconds: 500));
    expect(ctrl.progress, 1.0, reason: '超过门限后进度钳制为 1');
    await Future<void>.delayed(Duration.zero);
    expect(rec.calls, isEmpty, reason: '时间跳跃本身不激活，只由计时器回调裁决');
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    expect(rec.calls, ['stop'], reason: '大跨度时间推进只停止一次');
    expect(ctrl.progress, 1.0, reason: '激活后保持完成态直到松手');
    await ctrl.up();
    expect(ctrl.progress, 0);
    ctrl.dispose();
  });

  test('无障碍语义 longPress：直接激活一次，不产生重复动作', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.queueThenSteer);

    ctrl.down(rec.delegate);
    await ctrl.semanticsLongPress();
    expect(rec.calls, ['steer']);
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    await ctrl.up();
    expect(rec.calls, ['steer'], reason: '语义 action 与计时器/up 不重复');
    ctrl.dispose();
  });

  test('dispose 不回调宿主：避免页面卸载时 setState 断言', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.stopOnLongPress);

    ctrl.down(rec.delegate);
    final before = List<int>.from(rec.progress.map((p) => p.toInt()));
    ctrl.dispose();
    expect(
      rec.progress.map((p) => p.toInt()).toList(),
      before,
      reason: 'dispose 不得触发 onProgress（宿主正在卸载）',
    );
    expect(rec.calls, isEmpty);
    expect(ctrl.isPressing, isFalse);
  });

  test('进度接口：按下为 0、激活为 1、松手/取消归零', () async {
    final ticker = _FakeTicker();
    final ctrl = ComposerPressController(ticker: ticker);
    final rec = _Recorder(action: ComposerPressAction.stopOnLongPress);

    expect(ctrl.progress, 0);
    ctrl.down(rec.delegate);
    expect(ctrl.progress, greaterThanOrEqualTo(0));
    expect(ctrl.progress, lessThanOrEqualTo(1));
    ticker.fireNext();
    await Future<void>.delayed(Duration.zero);
    // 激活后控制器清空 active 并通过 onProgress(1) 通知宿主呈现完成态；
    // 宿主负责保持视觉进度到松手（见 _pressProgress）。
    expect(ctrl.progress, 1, reason: '激活后进度保持 1（直到松手/取消才归零）');
    expect(rec.progress, [0, 1], reason: '宿主收到激活进度 1；激活后 up 不再重复回调');
    await ctrl.up();
    expect(ctrl.progress, 0, reason: '松手后进度归零');
    expect(rec.progress, [0, 1, 0], reason: '松手后宿主收到进度归零');
    ctrl.dispose();
  });
}
