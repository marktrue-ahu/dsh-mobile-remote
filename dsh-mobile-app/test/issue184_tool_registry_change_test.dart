// issue #184：developer/message(tool-registry) 的受限工具变更折叠行。
// 覆盖历史回放/实时顺序、默认收起与展开、可靠关联才归属（此处无 callId ⇒ 独立卡片、
// 不重复）、隐私（展开只显示受限 toolChanges 字段，不显示 raw developer/header），
// 以及 review P2：opaque 开发者消息（非 tool-registry / 旧宿主无投影）**不得**被
// 谎称成「工具变更」。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/chat_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/timeline.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _session = 'session-184';

class _Backend {
  _Backend({required this.events});
  final List<Map<String, dynamic>> events;

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://issue184.test'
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

Map<String, dynamic> _toolChange(int seq, {String? callId}) => {
      'seq': seq,
      'type': 'developer/message',
      'time': 1730000000000 + seq,
      'data': {
        'toolChanges': {
          'added': ['read_file', 'shell'],
          'removed': ['old_tool'],
        },
        // 隐私负例：即便旧宿主/异常服务端多塞了原始字段，App 也必须忽略。
        'headerSeq': 7,
        'message': {
          'source': {'kind': 'tool-registry'},
          'content': [
            {'type': 'text', 'text': 'SECRET-DEV-PAYLOAD'},
          ],
        },
        if (callId != null) 'callId': callId,
      },
    };

/// 服务端 fail-closed 的真实形状：opaque developer/message **没有 data**。
Map<String, dynamic> _opaqueDeveloper(int seq) => {
      'seq': seq,
      'type': 'developer/message',
      'time': 1730000000000 + seq,
    };

/// 旧宿主降级：data 只有原始 developer 消息，没有受限 toolChanges 投影。
Map<String, dynamic> _legacyDeveloper(int seq) => {
      'seq': seq,
      'type': 'developer/message',
      'time': 1730000000000 + seq,
      'data': {
        'message': {
          'source': {'kind': 'tool-registry'},
          'content': [
            {
              'type': 'tool-addition',
              'toolName': 'LEGACY-RAW-NAME',
            },
          ],
        },
      },
    };

List<Map<String, dynamic>> _fixture({bool withToolCall = false}) {
  final events = <Map<String, dynamic>>[
    {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
    {
      'seq': 2,
      'type': 'user/message',
      'data': {'messageId': 'u-1', 'text': '请看工具变更'},
    },
  ];
  if (withToolCall) {
    events.add({
      'seq': 3,
      'type': 'tool/call',
      'data': {
        'turn': 1,
        'step': 1,
        'callId': 'call-1',
        'name': 'shell',
        'arguments': '{}',
      },
    });
  }
  events.add(_toolChange(withToolCall ? 4 : 3));
  events.add({
    'seq': 10,
    'type': 'assistant/message',
    'data': {
      'turn': 1,
      'step': 1,
      'messageId': 'a-1',
      'text': '完成',
    },
  });
  events.add({'seq': 11, 'type': 'turn/end', 'data': {'turn': 1}});
  return events;
}

Future<AppStore> _pump(
  WidgetTester tester,
  _Backend backend, {
  bool debug = false,
}) async {
  L10n.lang = 'zh';
  tester.view.physicalSize = const Size(420, 1400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  final store = AppStore()
    ..sessionId = _session
    ..sessions = [Session(id: _session, title: 'S', cwd: null, createdAt: 1)]
    ..timelineDebug = debug;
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

/// 实时链路：与生产相同的 SSE 帧入口，不重挂页面。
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
  // session 帧的 800ms debounce 计时器必须在测试结束前落地（否则 pending timer 断言失败）。
  await tester.pump(const Duration(seconds: 1));
}

Finder _card() => find.byKey(const Key('tool-registry-change-card'));

void main() {
  group('纯函数：只接受受限 toolChanges 字段', () {
    test('形状异常返回 null，不从原始 developer 消息猜内容', () {
      expect(
        timelineToolRegistryChangeOf({
          'toolChanges': {'added': ['a'], 'removed': ['b']},
        })!.added,
        ['a'],
      );
      expect(timelineToolRegistryChangeOf({'toolChanges': {'added': [], 'removed': []}}), isNull);
      expect(timelineToolRegistryChangeOf({'toolChanges': 'bad'}), isNull);
      expect(
        timelineToolRegistryChangeOf({
          'message': {'source': {'kind': 'tool-registry'}},
        }),
        isNull,
        reason: '不能从原始 developer 消息猜内容',
      );
    });

    test('长内容/恶意内容按服务端同口径整条降级', () {
      List<String> names(int n) => List<String>.generate(n, (i) => 'tool_$i');
      expect(
        timelineToolRegistryChangeOf({
          'toolChanges': {'added': names(64), 'removed': const <String>[]},
        }),
        isNotNull,
        reason: '64 个工具名是服务端上限',
      );
      expect(
        timelineToolRegistryChangeOf({
          'toolChanges': {'added': names(65), 'removed': const <String>[]},
        }),
        isNull,
        reason: '超过 64 项不得 join 进折叠行',
      );
      expect(
        timelineToolRegistryChangeOf({
          'toolChanges': {
            'added': [List<String>.filled(timelineToolRegistryNameMax + 1, 'x').join()],
            'removed': const <String>[],
          },
        }),
        isNull,
      );
      expect(
        timelineToolRegistryChangeOf({
          'toolChanges': {
            'added': ['evil\n新增 99 项'],
            'removed': const <String>[],
          },
        }),
        isNull,
        reason: '控制字符不得伪造折叠行摘要',
      );
    });

    test('developer/message 没有通用「工具变更」标题（review P2）', () {
      expect(timelineTitleFor('developer/message'), 'developer/message');
      expect(timelineTitleFor('developer/message'), isNot('工具变更'));
    });
  });

  group('历史回放', () {
    testWidgets('折叠行在原位置出现一次，默认收起，展开显示工具名', (tester) async {
      await _pump(tester, _Backend(events: _fixture()));
      expect(_card(), findsOneWidget, reason: '工具注入不重复，也不作为独立 developer 行');
      expect(find.text('新增 2 项 · 移除 1 项'), findsOneWidget);
      expect(find.textContaining('read_file'), findsNothing, reason: '默认收起');
      expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing, reason: '不展示原始 developer 载荷');

      await tester.tap(_card());
      await tester.pumpAndSettle();
      expect(find.textContaining('read_file'), findsOneWidget);
      expect(find.textContaining('shell'), findsWidgets);
      expect(find.textContaining('old_tool'), findsOneWidget);
      expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing);
      expect(find.textContaining('headerSeq'), findsNothing);

      // 顺序：折叠行位于用户消息之后、助手回复之前。
      final user = find.text('请看工具变更');
      final assistant = find.text('完成');
      expect(tester.getTopLeft(_card()).dy, greaterThan(tester.getTopLeft(user).dy));
      expect(tester.getTopLeft(_card()).dy, lessThan(tester.getTopLeft(assistant).dy));
    });

    testWidgets('有同轮工具调用也不按 headerSeq/时间猜关联：仍独立折叠一次', (tester) async {
      await _pump(tester, _Backend(events: _fixture(withToolCall: true)));
      expect(_card(), findsOneWidget);
      expect(find.text('新增 2 项 · 移除 1 项'), findsOneWidget);
      // 工具卡仍按自己的 callId 呈现，工具变更没有借 callId 合并进去。
      expect(find.textContaining('shell'), findsWidgets);
    });

    testWidgets('opaque 开发者消息与旧宿主无投影都没有「工具变更」卡片/标题', (tester) async {
      final events = <Map<String, dynamic>>[
        {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
        _opaqueDeveloper(2),
        _legacyDeveloper(3),
        {'seq': 4, 'type': 'turn/end', 'data': {'turn': 1}},
      ];
      await _pump(tester, _Backend(events: events));
      expect(_card(), findsNothing, reason: '没有受限投影就不得显示工具变更卡');
      expect(find.textContaining('工具变更'), findsNothing, reason: 'opaque 消息不得谎称是工具注入');
      expect(find.textContaining('LEGACY-RAW-NAME'), findsNothing, reason: '旧宿主原始块不得被猜出来展示');
      // issue #191（#188 Q3）：opaque developer/message 在原位渲染为「上下文注入」行，
      // 不再出现裸类型名；两处 opaque（服务端兜底形状 + 旧宿主无投影）各一行。
      // 本夹具没有 sourceLabel（旧宿主），标题回退为固定角色名。
      expect(find.text('上下文注入'), findsNWidgets(2));
      expect(find.textContaining('developer/message'), findsNothing,
          reason: '普通模式不得出现裸类型名');
    });
  });

  group('实时链路', () {
    testWidgets('实时注入与历史同形：默认收起、可展开、只出现一次', (tester) async {
      final store = await _pump(tester, _Backend(events: [
        {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
        {
          'seq': 2,
          'type': 'user/message',
          'data': {'messageId': 'u-1', 'text': '请看工具变更'},
        },
      ]));
      expect(_card(), findsNothing, reason: '挂载时还没有工具变更事件');

      await _inject(tester, store, _toolChange(3));
      expect(_card(), findsOneWidget);
      expect(find.text('新增 2 项 · 移除 1 项'), findsOneWidget);
      expect(find.textContaining('read_file'), findsNothing, reason: '实时默认也收起');
      expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing);

      await tester.tap(_card());
      await tester.pumpAndSettle();
      expect(find.textContaining('read_file'), findsOneWidget);
      expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing);

      // 再来一条实时事件：折叠行不重复、不丢失。
      await _inject(tester, store, {
        'seq': 4,
        'type': 'assistant/message',
        'data': {
          'turn': 1,
          'step': 1,
          'messageId': 'a-1',
          'text': '完成',
        },
      });
      expect(_card(), findsOneWidget);
      // 渲染顺序仍是时间正序：后到的助手消息在折叠行下方。
      expect(
        tester.getTopLeft(find.text('完成')).dy,
        greaterThan(tester.getTopLeft(_card()).dy),
      );
    });

    testWidgets('实时 opaque 开发者消息不产生折叠卡', (tester) async {
      final store = await _pump(tester, _Backend(events: [
        {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
      ]));
      await _inject(tester, store, _opaqueDeveloper(2));
      expect(_card(), findsNothing);
      expect(find.textContaining('工具变更'), findsNothing);
    });
  });

  testWidgets('调试模式同样不暴露原始 developer/header', (tester) async {
    await _pump(tester, _Backend(events: _fixture()), debug: true);
    expect(_card(), findsOneWidget);
    await tester.tap(_card());
    await tester.pumpAndSettle();
    expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing);
    expect(find.textContaining('headerSeq'), findsNothing);
  });
}
