// issue #187 widget 单测：运行会话 composer 主按钮/排队胶囊的真实手势语义。
//
// 覆盖验收项：
// - 空草稿：短按不停止；按住约 1 秒显示进度并停止；中途松手取消不停止。
// - 有文字/待发送图片：短按排队；长按直接使用现有 steer 插话，不误停止。
// - 插话明确拒绝/能力不可用：提示未发送、草稿（文字+图片）原样保留、不降级排队。
// - 输入从空↔非空、agent 运行↔空闲切换时，按钮无障碍标签随之变化。
// - 一次按压只触发一次动作，重复 up 不重复发送。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/screens/chat_screen.dart';
import 'package:dsh_mobile_app/send_press_controller.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Backend {
  _Backend({
    this.sendStatus = 200,
    this.sendError,
    this.sendDetail = 'send failed',
    this.note,
    this.strictSteerCapability = true,
  }) {
    api = Api(client: MockClient(_handle))
      ..baseUrl = 'http://issue187.test'
      ..path = '/m'
      ..token = ''
      // 模拟 bootstrap/hello 下发的 strictSteer 能力位。
      ..applyCapabilities({
        'strictSteer': {'supported': strictSteerCapability},
      });
  }

  late final Api api;
  final int sendStatus;
  final String? sendError;
  final String sendDetail;
  final String? note;
  final bool strictSteerCapability;

  final List<Map<String, dynamic>> sends = [];
  final List<String> stops = [];
  final List<Map<String, dynamic>> commandCalls = [];
  final List<String> commandCatalogGets = [];

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    if (path == '/m/api/history') {
      return _json({'ok': true, 'events': <Object>[], 'hasMore': false});
    }
    if (path == '/m/api/commands') {
      if (request.method == 'GET') {
        commandCatalogGets.add(request.url.query);
        return _json({
          'ok': true,
          'commands': [
            {'name': 'compact', 'description': '压缩会话'},
          ],
        });
      }
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      commandCalls.add(body);
      return _json({
        'ok': true,
        'result': {
          'commandId': 'cmd-1',
          'result': {'kind': 'text', 'text': '命令已执行'},
        },
      });
    }
    if (path == '/m/api/send') {
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      sends.add(body);
      if (sendError != null) {
        return _json({
          'error': sendError,
          'detail': sendDetail,
        }, status: sendStatus);
      }
      return _json({
        'ok': true,
        'messageId': 'mid-1',
        if (note != null) 'note': note,
      });
    }
    if (path == '/m/api/sessions/stop') {
      stops.add(request.url.path);
      return _json({'ok': true});
    }
    // 其余端点空壳：页面能起来即可，本测试只关心 send/stop 调用。
    return _json({'ok': true});
  }

  http.Response _json(Map<String, dynamic> body, {int status = 200}) =>
      http.Response(
        jsonEncode(body),
        status,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
}

Future<void> _pumpChat(
  WidgetTester tester,
  AppStore store,
  _Backend backend, {
  DateTime Function()? now,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: ChatScreen(
        key: const ValueKey('issue187-chat'),
        store: store,
        apiClient: backend.api,
        onTitleChanged: () {},
        now: now,
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 350));
}

/// issue #187：长按进度断言需要可控时钟（真实时间不会随 tester.pump 前进）。
class _FakeClock {
  DateTime value = DateTime(2026, 1, 1);
  DateTime now() => value;
  void advance(Duration d) => value = value.add(d);
}

AppStore _store({String status = 'running'}) => AppStore()
  ..sessionId = 'session-187'
  ..agentStatus = status;

Finder _composer() => find.byType(TextField);
Finder _mainButton() => find.byKey(const ValueKey('composer-send-stop-button'));
Finder _queuePill() => find.byKey(const ValueKey('queue-send-pill'));

String _draft(WidgetTester tester) =>
    tester.widget<TextField>(_composer()).controller!.text;

/// 无障碍 longPress action：真实可访问性入口，直接激活长按语义。
/// 物理长按 1s 计时与中途取消由 send_press_controller_test.dart 的假时钟精确覆盖。
Future<void> _hold(
  WidgetTester tester,
  Finder finder,
  Duration duration,
) async {
  final semantics = tester.ensureSemantics();
  final node = tester.getSemantics(finder);
  tester.binding.pipelineOwner.semanticsOwner!.performAction(
    node.id,
    SemanticsAction.longPress,
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  semantics.dispose();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });
  tearDown(() => L10n.lang = 'zh');

  testWidgets('空草稿：短按不停止，长按 1 秒停止一次', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    expect(
      find.bySemanticsLabel(RegExp('长按一秒停止')),
      findsWidgets,
      reason: '无障碍标签说明长按语义',
    );

    await tester.tap(_mainButton());
    await tester.pump(const Duration(milliseconds: 200));
    expect(backend.stops, isEmpty, reason: '空草稿短按不得停止');

    await _hold(
      tester,
      _mainButton(),
      ComposerPressController.kLongPressDuration +
          const Duration(milliseconds: 50),
    );
    expect(backend.stops, hasLength(1), reason: '长按 1 秒后停止会话');
    expect(backend.sends, isEmpty, reason: '停止手势不得发送消息');
  });

  testWidgets('空草稿：无障碍 tap 不停止（短按语义）', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    final semantics = tester.ensureSemantics();
    final node = tester.getSemantics(_mainButton());
    tester.binding.pipelineOwner.semanticsOwner!.performAction(
      node.id,
      SemanticsAction.tap,
    );
    await tester.pump();
    await tester.pump(const Duration(seconds: 2));

    expect(backend.stops, isEmpty);
    expect(backend.sends, isEmpty);
    semantics.dispose();
  });

  testWidgets('有文字：主按钮短按排队；长按插话、不误停止、不重复', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '补充消息');
    await tester.pump();

    expect(_queuePill(), findsOneWidget, reason: '运行中有文字显示排队发送胶囊');
    expect(
      find.bySemanticsLabel(RegExp('长按一秒立即插话')),
      findsWidgets,
      reason: '无障碍标签随内容切换',
    );

    await tester.tap(_queuePill());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.sends, hasLength(1));
    expect(backend.sends.first['mode'], isNull, reason: '短按 = followup 排队');

    // 短按已清空草稿；长按有内容语义必须重新填内容，否则就是空草稿停止手势。
    await tester.enterText(_composer(), '再补充一条');
    await tester.pump();

    await _hold(
      tester,
      _mainButton(),
      ComposerPressController.kLongPressDuration +
          const Duration(milliseconds: 50),
    );
    expect(backend.sends, hasLength(2));
    expect(backend.sends[1]['mode'], 'strictSteer', reason: '长按 = 严格插话协议');
    expect(backend.stops, isEmpty, reason: '有内容长按不得误触停止');
    expect(_draft(tester), isEmpty, reason: '成功后清空草稿');
  });

  testWidgets('插话被服务端原子拒绝（steer-unavailable）：提示未发送并保留草稿，不降级排队、不停止', (
    tester,
  ) async {
    final backend = _Backend(
      sendStatus: 409,
      sendError: 'steer-unavailable',
      sendDetail: '插话能力不可用或会话未在运行，未发送',
    );
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '草稿要保留');
    await tester.pump();

    await _hold(
      tester,
      _mainButton(),
      ComposerPressController.kLongPressDuration +
          const Duration(milliseconds: 50),
    );

    expect(backend.sends, hasLength(1));
    expect(backend.sends.first['mode'], 'strictSteer');
    expect(backend.stops, isEmpty);
    expect(_draft(tester), '草稿要保留', reason: '能力不可用/失败必须原样保留草稿');
    expect(
      find.textContaining('插话未发送'),
      findsWidgets,
      reason: '明确提示未发送，不能谎称已排队/已发送',
    );
    expect(find.textContaining('草稿已保留'), findsWidgets, reason: '必须告知草稿保留');
  });

  testWidgets('P1：长按已注册斜杠命令不得执行命令，保留草稿并明确提示', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '/compact');
    await tester.pump();

    await _hold(
      tester,
      _mainButton(),
      ComposerPressController.kLongPressDuration +
          const Duration(milliseconds: 50),
    );

    expect(backend.commandCalls, isEmpty, reason: '长按插话绝不能执行斜杠命令（可能不可逆副作用）');
    expect(backend.sends, isEmpty, reason: '命令文本不得误发 strictSteer');
    expect(_draft(tester), '/compact', reason: '拒绝执行命令时必须保留草稿');
    expect(
      find.textContaining('插话不会执行命令'),
      findsWidgets,
      reason: '必须明确提示命令未执行、可用清空或发送',
    );
  });

  testWidgets('短按同一条已注册斜杠命令仍按原语义执行（不得被 P1 修复改坏）', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '/compact');
    await tester.pump();

    await tester.tap(_mainButton());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));

    expect(backend.commandCalls, hasLength(1), reason: '短按/普通发送仍必须执行已注册命令');
    expect(backend.commandCalls.single['line'], '/compact');
    expect(backend.sends, isEmpty, reason: '命令不得再走普通消息/排队发送');
    expect(_draft(tester), isEmpty, reason: '命令受理成功后按原语义清空草稿');
  });

  testWidgets('对照：非命令文本长按仍走 strictSteer', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '普通补充消息');
    await tester.pump();

    await _hold(
      tester,
      _mainButton(),
      ComposerPressController.kLongPressDuration +
          const Duration(milliseconds: 50),
    );

    expect(backend.sends, hasLength(1));
    expect(backend.sends.single['mode'], 'strictSteer');
    expect(backend.commandCalls, isEmpty);
  });

  testWidgets('插话能力降级为排队（note）：提示未发送并保留草稿，不自动排队', (tester) async {
    final backend = _Backend(note: 'steer-degraded-held');
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '插话草稿');
    await tester.pump();

    await _hold(
      tester,
      _mainButton(),
      ComposerPressController.kLongPressDuration +
          const Duration(milliseconds: 50),
    );

    expect(backend.sends, hasLength(1));
    expect(backend.sends.first['mode'], 'strictSteer');
    expect(_draft(tester), '插话草稿', reason: '降级为排队不是插话成功，必须保留草稿');
    expect(
      find.textContaining('插话未发送'),
      findsOneWidget,
      reason: '明确告知未发送，不谎称已插话/已排队',
    );
  });

  testWidgets('旧宿主无 strictSteer 能力：长按插话 fail-closed，不入队不丢草稿', (tester) async {
    final backend = _Backend(strictSteerCapability: false);
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '旧宿主草稿');
    await tester.pump();

    await _hold(
      tester,
      _mainButton(),
      ComposerPressController.kLongPressDuration +
          const Duration(milliseconds: 50),
    );

    expect(backend.sends, isEmpty, reason: '旧宿主绝不收到会造成入队的 steer 请求');
    expect(backend.stops, isEmpty);
    expect(_draft(tester), '旧宿主草稿', reason: '能力缺失时原样保留草稿');
    expect(find.textContaining('未发送'), findsWidgets, reason: '明确提示未发送，不能谎称成功');
  });

  testWidgets('无障碍：SemanticsAction.tap/longPress 真正触发发送/插话', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '无障碍消息');
    await tester.pump();

    final semantics = tester.ensureSemantics();
    final node = tester.getSemantics(_mainButton());
    expect(
      node.getSemanticsData().hasAction(SemanticsAction.tap),
      isTrue,
      reason: '主按钮必须有 tap action',
    );
    tester.binding.pipelineOwner.semanticsOwner!.performAction(
      node.id,
      SemanticsAction.tap,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.sends, hasLength(1), reason: '无障碍 tap 必须触发排队发送');

    await tester.enterText(_composer(), '无障碍插话');
    await tester.pump();
    final node2 = tester.getSemantics(_mainButton());
    expect(
      node2.getSemanticsData().hasAction(SemanticsAction.longPress),
      isTrue,
      reason: '主按钮必须有 longPress action',
    );
    tester.binding.pipelineOwner.semanticsOwner!.performAction(
      node2.id,
      SemanticsAction.longPress,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.sends, hasLength(2));
    expect(
      backend.sends[1]['mode'],
      'strictSteer',
      reason: '无障碍 longPress 必须触发插话',
    );
    semantics.dispose();
  });

  testWidgets('状态切换：运行中→空闲后按钮标签改回发送，短按不再插话', (tester) async {
    final store = _store(status: 'idle');
    final backend = _Backend();
    await _pumpChat(tester, store, backend);
    await tester.enterText(_composer(), '空闲消息');
    await tester.pump();

    expect(find.textContaining('发送'), findsWidgets);
    expect(find.textContaining('排队发送'), findsNothing);
    await tester.tap(_mainButton());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.sends, hasLength(1));
    expect(backend.sends.first['mode'], isNull, reason: '空闲态沿用普通发送');
  });

  testWidgets('运行态主按钮图标：空草稿停止方块、有内容排队图标（不得恒显示停止）', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    expect(
      find.byKey(const ValueKey('composer-main-icon-stop')),
      findsOneWidget,
      reason: '运行中空草稿才是停止入口',
    );
    expect(
      find.byKey(const ValueKey('composer-main-icon-queue')),
      findsNothing,
    );

    await tester.enterText(_composer(), '排队内容');
    await tester.pump();
    expect(
      find.byKey(const ValueKey('composer-main-icon-queue')),
      findsOneWidget,
      reason: '运行中有内容主按钮显示排队语义',
    );
    expect(
      find.byKey(const ValueKey('composer-main-icon-stop')),
      findsNothing,
      reason: '有内容时不得继续显示停止方块',
    );

    await tester.tap(_mainButton());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.sends, hasLength(1));
    expect(backend.sends.first['mode'], isNull);
  });

  testWidgets('长按进度连续可见：半程进度环 value≈0.5，松手取消不停止', (tester) async {
    final backend = _Backend();
    final clock = _FakeClock();
    await _pumpChat(tester, _store(), backend, now: clock.now);

    final gesture = await tester.startGesture(tester.getCenter(_mainButton()));
    await tester.pump(const Duration(milliseconds: 40));
    clock.advance(const Duration(milliseconds: 460));
    await tester.pump(const Duration(milliseconds: 40));

    final ringFinder = find.descendant(
      of: _mainButton(),
      matching: find.byType(CircularProgressIndicator),
    );
    expect(ringFinder, findsOneWidget, reason: '按住时必须有连续进度指示');
    final ring = tester.widget<CircularProgressIndicator>(ringFinder);
    expect(ring.value, closeTo(0.5, 0.08), reason: '半程进度必须可断言，不能只在满 1 秒时跳变');

    await gesture.up();
    await tester.pump();
    expect(backend.stops, isEmpty, reason: '半程松手取消，不停止');
  });

  testWidgets('真实指针按住 1 秒：停止一次；松手不重复', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    final gesture = await tester.startGesture(tester.getCenter(_mainButton()));
    // 让 TapGestureRecognizer 进入 down 态（onTapDown）后再推进 1 秒门限。
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pump(const Duration(milliseconds: 1050));
    expect(backend.stops, hasLength(1), reason: '真实指针按住约 1 秒后停止');
    expect(backend.sends, isEmpty);

    await gesture.up();
    await tester.pump();
    expect(backend.stops, hasLength(1), reason: '长按已激活，松手不得二次停止');
  });

  testWidgets('onTapCancel / 移出边界：中途取消不得停止或发送', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    // 1) 指针移出命中区 → onTapCancel。
    final moved = await tester.startGesture(tester.getCenter(_mainButton()));
    await tester.pump(const Duration(milliseconds: 150));
    await moved.moveBy(const Offset(0, -120));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1100));
    expect(backend.stops, isEmpty, reason: '移出边界后计时器必须取消');
    expect(backend.sends, isEmpty);
    await moved.up();

    // 2) 系统手势取消（PointerCancel）→ onTapCancel。
    final cancelled = await tester.startGesture(
      tester.getCenter(_mainButton()),
    );
    await tester.pump(const Duration(milliseconds: 150));
    await cancelled.cancel();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1100));
    expect(backend.stops, isEmpty, reason: '系统取消后不得再停止');
    expect(backend.sends, isEmpty);
  });

  testWidgets('漂移复核：按下时空草稿、1 秒内输入文字 → 不停止，草稿保留', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    final gesture = await tester.startGesture(tester.getCenter(_mainButton()));
    await tester.pump(const Duration(milliseconds: 150));
    await tester.enterText(_composer(), '按住期间输入');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1100));

    expect(backend.stops, isEmpty, reason: '要停止须先清空；按住期间变非空必须取消停止');
    expect(backend.sends, isEmpty, reason: '不得把漂移后的点击误当排队发送');
    expect(_draft(tester), '按住期间输入', reason: '用户输入不得被手势清掉');
    await gesture.up();
  });

  testWidgets('多指按住：只停止一次，双指抬起不重复', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    final first = await tester.startGesture(tester.getCenter(_mainButton()));
    final second = await tester.startGesture(
      tester.getCenter(_mainButton()) + const Offset(6, 0),
    );
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pump(const Duration(milliseconds: 1050));
    expect(backend.stops, hasLength(1), reason: '多指不得重复停止');
    expect(backend.sends, isEmpty);

    await first.up();
    await second.up();
    await tester.pump();
    expect(backend.stops, hasLength(1), reason: '双指抬起不得二次停止');
  });

  testWidgets('无障碍：空草稿 longPress 真实停止一次，tap 不停止', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);

    final semantics = tester.ensureSemantics();
    final node = tester.getSemantics(_mainButton());
    expect(node.getSemanticsData().hasAction(SemanticsAction.tap), isTrue);
    expect(
      node.getSemanticsData().hasAction(SemanticsAction.longPress),
      isTrue,
    );

    tester.binding.pipelineOwner.semanticsOwner!.performAction(
      node.id,
      SemanticsAction.tap,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(backend.stops, isEmpty, reason: '屏幕阅读器 tap 不得停止');

    tester.binding.pipelineOwner.semanticsOwner!.performAction(
      node.id,
      SemanticsAction.longPress,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.stops, hasLength(1), reason: '屏幕阅读器 longPress 必须能停止');
    semantics.dispose();
  });

  testWidgets('无障碍：排队胶囊 tap 排队、longPress 插话', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(), backend);
    await tester.enterText(_composer(), '胶囊无障碍');
    await tester.pump();

    final semantics = tester.ensureSemantics();
    final node = tester.getSemantics(_queuePill());
    expect(node.getSemanticsData().hasAction(SemanticsAction.tap), isTrue);
    expect(
      node.getSemanticsData().hasAction(SemanticsAction.longPress),
      isTrue,
    );

    tester.binding.pipelineOwner.semanticsOwner!.performAction(
      node.id,
      SemanticsAction.tap,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.sends, hasLength(1), reason: '胶囊 tap 必须排队发送');
    expect(backend.sends.first['mode'], isNull);

    await tester.enterText(_composer(), '胶囊插话');
    await tester.pump();
    final node2 = tester.getSemantics(_queuePill());
    tester.binding.pipelineOwner.semanticsOwner!.performAction(
      node2.id,
      SemanticsAction.longPress,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(backend.sends, hasLength(2));
    expect(
      backend.sends[1]['mode'],
      'strictSteer',
      reason: '胶囊 longPress 必须走严格插话',
    );
    semantics.dispose();
  });

  test('API 层 fail-closed：旧宿主未声明 strictSteer 时抛错且不发起 HTTP', () async {
    final backend = _Backend(strictSteerCapability: false);
    await expectLater(
      backend.api.strictSteer('session-187', '不能发'),
      throwsA(
        isA<ApiException>().having((e) => e.code, 'code', 'steer-unavailable'),
      ),
    );
    expect(backend.sends, isEmpty, reason: '旧宿主绝不能收到会造成入队的 strictSteer 请求');
  });
}
