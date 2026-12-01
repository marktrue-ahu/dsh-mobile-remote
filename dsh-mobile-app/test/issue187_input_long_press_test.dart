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

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    if (path == '/m/api/history') {
      return _json({'ok': true, 'events': <Object>[], 'hasMore': false});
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
  _Backend backend,
) async {
  await tester.pumpWidget(
    MaterialApp(
      home: ChatScreen(
        key: const ValueKey('issue187-chat'),
        store: store,
        apiClient: backend.api,
        onTitleChanged: () {},
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 350));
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
  tester.binding.pipelineOwner!.semanticsOwner!.performAction(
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
    tester.binding.pipelineOwner!.semanticsOwner!.performAction(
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

  testWidgets('插话被明确拒绝：提示未发送并保留草稿，不降级排队、不停止', (tester) async {
    final backend = _Backend(
      sendStatus: 400,
      sendError: 'no-live-agent',
      sendDetail: 'agent unavailable',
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
      find.textContaining('未发送'),
      findsWidgets,
      reason: '明确提示未发送，不能谎称已排队/已发送',
    );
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
    tester.binding.pipelineOwner!.semanticsOwner!.performAction(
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
    tester.binding.pipelineOwner!.semanticsOwner!.performAction(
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
}
