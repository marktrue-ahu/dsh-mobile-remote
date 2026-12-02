// issue #188（切片 1/2）：零契约客户端语义对齐的**渲染**测试。
//
// 覆盖纯函数之外、必须由 widget 证明的行为：
// - M3：opaque developer/message 在普通模式渲染为「上下文注入」行（无正文、无裸类型名），
//       调试模式仍保留原始事件卡（事件保真）；
// - M5：思考行标题固定「思考」，标准/详细档折叠态显示首行摘要；
// - S4：只有 name delta 时是不可展开的 preparing 行，tool/call 到达后恢复工具行；
// - S5：单项工具变更降级为不可展开的一行，多项仍是 #184 计数折叠卡；
// - M4：过程组抬头是类别标签，不是调用计数；
// - 普通模式可见面未扩大（#184 的受限投影与门控不变）。

import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/chat_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/turn_process.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _session = 'session-188';

class _Backend {
  _Backend({required this.events});
  final List<Map<String, dynamic>> events;

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://issue188.test'
    ..path = '/m'
    ..token = ''
    ..timelineCapabilities = const TimelineCapabilities(
      version: 1,
      live: true,
      history: true,
      detail: true,
      unknownEvents: true,
      callCorrelation: true,
    );

  Future<http.Response> _handle(http.Request request) async {
    Map<String, Object?> body;
    if (request.url.path == '/m/api/history') {
      body = {'ok': true, 'events': events, 'hasMore': false};
    } else if (request.url.path == '/m/api/queue') {
      body = {'ok': true, 'rows': <Object>[]};
    } else if (request.url.path == '/m/api/todos') {
      body = {'ok': true, 'todos': <Object>[]};
    } else if (request.url.path == '/m/api/session-config') {
      body = {'ok': true, 'config': <String, dynamic>{}};
    } else if (request.url.path == '/m/api/commands' ||
        request.url.path == '/m/api/skills') {
      body = {'ok': true, 'commands': <Object>[], 'skills': <Object>[]};
    } else {
      body = {'ok': true};
    }
    return http.Response(jsonEncode(body), 200,
        headers: {'content-type': 'application/json; charset=utf-8'});
  }
}

/// 服务端 fail-closed 的真实形状：opaque developer/message **没有 data**。
Map<String, dynamic> _opaqueDeveloper(int seq) => {
      'seq': seq,
      'type': 'developer/message',
      'time': 1730000000000 + seq,
    };

Map<String, dynamic> _toolChange(
  int seq, {
  List<String> added = const ['read'],
  List<String> removed = const [],
}) => {
      'seq': seq,
      'type': 'developer/message',
      'time': 1730000000000 + seq,
      'data': {
        'toolChanges': {'added': added, 'removed': removed},
      },
    };

List<Map<String, dynamic>> _turnFixture({
  List<Map<String, dynamic>> middle = const [],
  bool withBash = true,
  String reasoning = '先看目录\n再看测试',
}) {
  final events = <Map<String, dynamic>>[
    {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
    {
      'seq': 2,
      'type': 'user/message',
      'data': {'messageId': 'u-1', 'text': '开始', 'sourceKind': 'user'},
    },
    {
      'seq': 3,
      'type': 'assistant/message',
      'data': {
        'turn': 1,
        'step': 1,
        'messageId': 'a-0',
        'text': '',
        'reasoning': reasoning,
        'reasoningChars': reasoning.length,
      },
    },
    if (withBash) ...[
      {
        'seq': 4,
        'type': 'tool/call',
        'data': {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'name': 'bash',
          'arguments': '{"command":"ls"}',
        },
      },
      {
        'seq': 5,
        'type': 'tool/result',
        'data': {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'name': 'bash',
          'text': 'ok',
        },
      },
    ],
    ...middle,
    {
      'seq': 90,
      'type': 'assistant/message',
      'data': {
        'turn': 1,
        'step': 2,
        'messageId': 'a-1',
        'text': '完成',
      },
    },
    {
      'seq': 91,
      'type': 'turn/end',
      'data': {
        'turn': 1,
        'reason': {'kind': 'completed'},
      },
    },
  ];
  return events;
}

Future<AppStore> _pump(
  WidgetTester tester,
  _Backend backend, {
  bool debug = false,
  WorkStepDisplayMode mode = WorkStepDisplayMode.detailed,
}) async {
  L10n.lang = 'zh';
  tester.view.physicalSize = const Size(420, 1400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  final store = AppStore()
    ..sessionId = _session
    ..sessions = [Session(id: _session, title: 'S', cwd: null, createdAt: 1)]
    ..timelineDebug = debug
    ..stepDisplayMode = mode;
  await tester.pumpWidget(MaterialApp(
    home: ChatScreen(
      store: store,
      apiClient: backend.api,
      onTitleChanged: () {},
    ),
  ));
  await tester.pump(const Duration(milliseconds: 350));
  await tester.pump(const Duration(milliseconds: 200));
  await tester.pump(const Duration(milliseconds: 200));
  return store;
}

Future<void> _inject(
  WidgetTester tester,
  AppStore store,
  Map<String, dynamic> event,
) async {
  store.injectFrame({
    'type': 'session/event',
    'sessionId': _session,
    'event': event,
  });
  await tester.pump();
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
  await tester.pump(const Duration(seconds: 1));
}

Finder _toolRegistryCard() =>
    find.byKey(const Key('tool-registry-change-card'));

void main() {
  group('M3：opaque developer/message 普通模式 = 上下文注入行', () {
    testWidgets('不再出现裸类型名；固定标题、无正文、不可展开', (tester) async {
      final events = _turnFixture(middle: [_opaqueDeveloper(6)]);
      await _pump(tester, _Backend(events: events));
      final row = find.byKey(const ValueKey<String>('context-injection:6'));
      expect(row, findsOneWidget);
      expect(find.text('上下文注入'), findsOneWidget);
      expect(find.textContaining('developer/message'), findsNothing,
          reason: '普通模式不得出现裸类型名');
      // 无正文：行内没有 InkWell/箭头，点按不会展开任何 body。
      expect(
        find.descendant(of: row, matching: find.byType(InkWell)),
        findsNothing,
      );
      expect(
        find.descendant(
          of: row,
          matching: find.byIcon(Icons.keyboard_arrow_down),
        ),
        findsNothing,
      );
      await tester.tap(row);
      await tester.pump();
      expect(find.text('上下文注入'), findsOneWidget);
    });

    testWidgets('调试模式仍可审阅原始事件卡（事件保真）', (tester) async {
      final events = _turnFixture(middle: [_opaqueDeveloper(6)]);
      await _pump(tester, _Backend(events: events), debug: true);
      expect(
        find.byKey(const ValueKey<String>('context-injection:6')),
        findsNothing,
      );
      expect(find.textContaining('developer/message'), findsOneWidget);
    });
  });

  group('S5：单项工具变更降级为不可展开的一行', () {
    testWidgets('单项新增 → 「已添加工具：X」，不生成 #184 卡片', (tester) async {
      final events = _turnFixture(middle: [_toolChange(6)]);
      await _pump(tester, _Backend(events: events));
      expect(_toolRegistryCard(), findsNothing);
      expect(find.text('已添加工具：read'), findsOneWidget);
      final row = find.byKey(const ValueKey<String>('tool-change-single:6'));
      expect(row, findsOneWidget);
      expect(
        find.descendant(of: row, matching: find.byType(InkWell)),
        findsNothing,
      );
    });

    testWidgets('单项移除 → 「已移除工具：X」', (tester) async {
      final events = _turnFixture(
        middle: [
          _toolChange(6, added: const [], removed: const ['old_tool']),
        ],
      );
      await _pump(tester, _Backend(events: events));
      expect(find.text('已移除工具：old_tool'), findsOneWidget);
      expect(_toolRegistryCard(), findsNothing);
    });

    testWidgets('多项仍走 #184 计数折叠卡（默认收起）', (tester) async {
      final events = _turnFixture(
        middle: [
          _toolChange(6, added: const ['read', 'shell'], removed: const ['old']),
        ],
      );
      await _pump(tester, _Backend(events: events));
      expect(_toolRegistryCard(), findsOneWidget);
      expect(find.text('新增 2 项 · 移除 1 项'), findsOneWidget);
      expect(find.textContaining('已添加工具：'), findsNothing);
    });
  });

  group('S4：preparing 行不可展开；tool/call 到达后恢复', () {
    testWidgets('name delta-only → preparing 行；tool/call → 工具行', (tester) async {
      final store = await _pump(
        tester,
        _Backend(events: [
          {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
          {
            'seq': 2,
            'type': 'user/message',
            'data': {'messageId': 'u-1', 'text': '开始', 'sourceKind': 'user'},
          },
        ]),
      );
      await _inject(tester, store, {
        'seq': 3,
        'type': 'assistant/chunk',
        'data': {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'toolCall': 'read',
          'argumentsDelta': '{"pa',
        },
      });
      final preparing = find.byKey(
        const ValueKey<String>('preparing-tool-row:1:c1'),
      );
      expect(preparing, findsOneWidget);
      expect(find.text('正在准备调用'), findsOneWidget);
      expect(find.text('准备读取文件'), findsOneWidget,
          reason: '组抬头用类别的预备标签');
      expect(
        find.descendant(of: preparing, matching: find.byType(InkWell)),
        findsNothing,
        reason: 'preparing 行不可展开',
      );
      expect(
        find.descendant(
          of: preparing,
          matching: find.byIcon(Icons.keyboard_arrow_down),
        ),
        findsNothing,
      );

      await _inject(tester, store, {
        'seq': 4,
        'type': 'tool/call',
        'data': {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'name': 'read',
          'arguments': '{}',
        },
      });
      expect(
        find.byKey(const ValueKey<String>('preparing-tool-row:1:c1')),
        findsNothing,
      );
      expect(find.text('正在读取文件'), findsOneWidget);
    });
  });

  group('M4 / M5：类别抬头与思考行标题', () {
    testWidgets('详细档：组抬头是「执行了命令」，思考行标题固定「思考」+ 首行摘要', (tester) async {
      await _pump(tester, _Backend(events: _turnFixture()));
      expect(find.text('执行了命令'), findsOneWidget);
      expect(find.textContaining('次工具调用'), findsNothing,
          reason: '组抬头不再出现调用计数');
      // 详细档已完成轮的组默认折叠：展开组后才构建思考行。
      await tester.tap(find.text('执行了命令'));
      await tester.pumpAndSettle();
      expect(find.text('思考'), findsOneWidget);
      expect(find.text('先看目录'), findsOneWidget,
          reason: 'settledReasoningPreview 在详细档显示首行');
      expect(find.textContaining('思维链'), findsNothing);
    });

    testWidgets('标准档：运行中组抬头用类别标签（无计数）', (tester) async {
      await _pump(
        tester,
        _Backend(events: [
          {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
          {
            'seq': 2,
            'type': 'user/message',
            'data': {'messageId': 'u-1', 'text': '开始', 'sourceKind': 'user'},
          },
          {
            'seq': 3,
            'type': 'tool/call',
            'data': {
              'turn': 1,
              'step': 1,
              'callId': 'c1',
              'name': 'bash',
              'arguments': '{"command":"ls"}',
            },
          },
        ]),
        mode: WorkStepDisplayMode.standard,
      );
      expect(find.text('正在运行命令'), findsOneWidget);
      expect(find.textContaining('次工具调用 · 进行中'), findsNothing);
      expect(find.textContaining('正在调用工具…'), findsNothing);
    });
  });
}
