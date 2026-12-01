// issue #184：developer/message(tool-registry) 的受限工具变更折叠行。
// 覆盖历史回放/实时顺序、默认收起与展开、可靠关联才归属（此处无 callId ⇒ 独立卡片、
// 不重复）、隐私（展开只显示受限 toolChanges 字段，不显示 raw developer/header）。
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

Future<void> _pump(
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
}

void main() {
  test('纯函数：只接受受限 toolChanges 字段，形状异常返回 null', () {
    expect(timelineToolRegistryChangeOf({
      'toolChanges': {'added': ['a'], 'removed': ['b']},
    })!.added, ['a']);
    expect(timelineToolRegistryChangeOf({'toolChanges': {'added': [], 'removed': []}}), isNull);
    expect(timelineToolRegistryChangeOf({'toolChanges': 'bad'}), isNull);
    expect(
      timelineToolRegistryChangeOf({
        'message': {'source': {'kind': 'tool-registry'}},
      }),
      isNull,
      reason: '不能从原始 developer 消息猜内容',
    );
    expect(timelineTitleFor('developer/message'), '工具变更');
  });

  testWidgets('历史回放：折叠行在原位置出现一次，默认收起，展开显示工具名', (tester) async {
    await _pump(tester, _Backend(events: _fixture()));
    final card = find.byKey(const Key('tool-registry-change-card'));
    expect(card, findsOneWidget, reason: '工具注入不重复，也不作为独立 developer 行');
    expect(find.text('新增 2 项 · 移除 1 项'), findsOneWidget);
    expect(find.textContaining('read_file'), findsNothing, reason: '默认收起');
    expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing, reason: '不展示原始 developer 载荷');

    await tester.tap(card);
    await tester.pumpAndSettle();
    expect(find.textContaining('read_file'), findsOneWidget);
    expect(find.textContaining('shell'), findsWidgets);
    expect(find.textContaining('old_tool'), findsOneWidget);
    expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing);
    expect(find.textContaining('headerSeq'), findsNothing);

    // 顺序：折叠行位于用户消息之后、助手回复之前。
    final user = find.text('请看工具变更');
    final assistant = find.text('完成');
    expect(tester.getTopLeft(card).dy, greaterThan(tester.getTopLeft(user).dy));
    expect(tester.getTopLeft(card).dy, lessThan(tester.getTopLeft(assistant).dy));
  });

  testWidgets('有同轮工具调用也不按 headerSeq/时间猜关联：仍独立折叠一次', (tester) async {
    await _pump(tester, _Backend(events: _fixture(withToolCall: true)));
    expect(find.byKey(const Key('tool-registry-change-card')), findsOneWidget);
    expect(find.text('新增 2 项 · 移除 1 项'), findsOneWidget);
    // 工具卡仍按自己的 callId 呈现，工具变更没有借 callId 合并进去。
    expect(find.textContaining('shell'), findsWidgets);
  });

  testWidgets('调试模式同样不暴露原始 developer/header', (tester) async {
    await _pump(tester, _Backend(events: _fixture()), debug: true);
    final card = find.byKey(const Key('tool-registry-change-card'));
    expect(card, findsOneWidget);
    await tester.tap(card);
    await tester.pumpAndSettle();
    expect(find.textContaining('SECRET-DEV-PAYLOAD'), findsNothing);
    expect(find.textContaining('headerSeq'), findsNothing);
  });
}
