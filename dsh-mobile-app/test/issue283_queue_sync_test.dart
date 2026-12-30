// issue #283：队列帧/REST 校准、删除已认领队列项语义化。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/chat_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

Map<String, dynamic> row(String id, String text) => {
  'id': id,
  'text': text,
  'placement': 'queued',
};

class _QueueBackend {
  _QueueBackend({
    this.queueRows = const [],
    this.errorCode = 'session/queue-item-not-found',
    this.errorDetail = 'queued item is no longer pending',
    this.queueAfterRemove = const [],
  });

  List<Map<String, dynamic>> queueRows;
  final String? errorCode;
  final String errorDetail;
  final List<Map<String, dynamic>> queueAfterRemove;
  Completer<void>? queueGate;
  int queueRequests = 0;
  int messageRequests = 0;

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://queue.test'
    ..path = '/m'
    ..token = '';

  Future<http.Response> _handle(http.Request req) async {
    Map<String, dynamic> body;
    var status = 200;
    if (req.url.path == '/m/api/history') {
      body = {'ok': true, 'events': <Object>[], 'hasMore': false};
    } else if (req.url.path == '/m/api/queue') {
      queueRequests += 1;
      final gate = queueGate;
      if (gate != null) await gate.future;
      body = {'ok': true, 'queue': queueRows};
    } else if (req.url.path == '/m/api/messages') {
      messageRequests += 1;
      queueRows = queueAfterRemove;
      status = 400;
      body = {
        if (errorCode != null) 'error': errorCode,
        'detail': errorDetail,
      };
    } else if (req.url.path == '/m/api/todos') {
      body = {'ok': true, 'todos': <Object>[]};
    } else if (req.url.path == '/m/api/session-config') {
      body = {'ok': true, 'config': <String, dynamic>{}};
    } else {
      body = {'ok': true};
    }
    return http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );
  }
}

Future<AppStore> pumpQueueChat(
  WidgetTester tester,
  _QueueBackend backend,
) async {
  SharedPreferences.setMockInitialValues({});
  final store = AppStore()
    ..sessionId = 'session-q'
    ..sessions = [
      Session(id: 'session-q', title: 'Q', cwd: null, createdAt: 1),
    ];
  addTearDown(store.dispose);
  store.injectFrame({
    'type': 'mobile/queue',
    'sessionId': 'session-q',
    'rows': [row('q1', '记录issue，已发送')],
  });
  await tester.pumpWidget(
    MaterialApp(
      home: ChatScreen(
        store: store,
        apiClient: backend.api,
        onTitleChanged: () {},
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 350));
  return store;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => L10n.lang = 'zh');

  test('#283 帧到达后 REST 空快照可校准清除陈旧行', () {
    final store = AppStore();
    addTearDown(store.dispose);
    store.injectFrame({
      'type': 'mobile/queue',
      'sessionId': 's1',
      'rows': [row('old', '旧排队消息')],
    });
    expect(store.queueOf('s1').map((r) => r['id']), ['old']);
    final version = store.queueFrameVersionOf('s1');
    expect(version, 1);
    // 帧后到达的 REST 空快照：没有更新的帧，必须接受并清行（旧实现永久丢弃）。
    final applied = store.applyQueue(
      's1',
      const [],
      fromFrame: false,
      expectedFrameVersion: version,
    );
    expect(applied, isTrue);
    expect(store.queueOf('s1'), isEmpty);
  });

  test('#283 REST 请求期间有新帧到达：旧 REST 被丢弃，不覆盖新帧', () {
    final store = AppStore();
    addTearDown(store.dispose);
    final beforeRequest = store.queueFrameVersionOf('s1');
    store.injectFrame({
      'type': 'mobile/queue',
      'sessionId': 's1',
      'rows': [row('frame-new', '帧里的新状态')],
    });
    final applied = store.applyQueue(
      's1',
      [row('rest-old', '请求发出时的旧快照')],
      fromFrame: false,
      expectedFrameVersion: beforeRequest,
    );
    expect(applied, isFalse);
    expect(store.queueOf('s1').map((r) => r['id']), ['frame-new']);
  });

  test('#283 removeQueueRow 立即摘除并递增版本，旧 REST 不能写回', () {
    final store = AppStore();
    addTearDown(store.dispose);
    store.injectFrame({
      'type': 'mobile/queue',
      'sessionId': 's1',
      'rows': [row('a', 'A'), row('b', 'B')],
    });
    final beforeRemove = store.queueFrameVersionOf('s1');
    store.removeQueueRow('s1', 'a');
    expect(store.queueOf('s1').map((r) => r['id']), ['b']);
    expect(store.queueFrameVersionOf('s1'), beforeRemove + 1);
    final stale = store.applyQueue(
      's1',
      [row('a', 'A'), row('b', 'B')],
      fromFrame: false,
      expectedFrameVersion: beforeRemove,
    );
    expect(stale, isFalse);
    expect(store.queueOf('s1').map((r) => r['id']), ['b']);
    // 摘除后的新 REST 仍可正常校准。
    final fresh = store.applyQueue(
      's1',
      const [],
      fromFrame: false,
      expectedFrameVersion: store.queueFrameVersionOf('s1'),
    );
    expect(fresh, isTrue);
    expect(store.queueOf('s1'), isEmpty);
  });

  test('#283 Api.updateQueueMessage 透传 session/queue-item-not-found 与 no longer pending', () async {
    final backend = _QueueBackend();
    await expectLater(
      backend.api.updateQueueMessage('session-q', 'gone', {
        'kind': 'remove',
      }),
      throwsA(
        isA<ApiException>()
            .having((e) => e.status, 'status', 400)
            .having(
              (e) => e.code,
              'code',
              'session/queue-item-not-found',
            )
            .having(
              (e) => e.message,
              'message',
              contains('queued item is no longer pending'),
            ),
      ),
    );
  });

  for (final c in <({String? code, String detail})>[
    (
      code: 'queue-item-not-found',
      detail: 'queued item is no longer pending',
    ),
    (
      code: 'session/queue-item-not-found',
      detail: 'queued item is no longer pending',
    ),
    (
      code: null,
      detail: 'queued item is no longer pending',
    ),
  ]) {
    testWidgets('#283 删除已认领队列项语义提示并清行（${c.code ?? 'raw detail'}）', (
      tester,
    ) async {
      final backend = _QueueBackend(
        queueRows: [row('q1', '记录issue，已发送')],
        errorCode: c.code,
        errorDetail: c.detail,
        queueAfterRemove: const [],
      );
      await pumpQueueChat(tester, backend);
      expect(find.text('记录issue，已发送'), findsOneWidget);

      await tester.tap(find.byTooltip('删除'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(FilledButton, '删除'));
      await tester.pumpAndSettle();

      expect(backend.messageRequests, 1);
      expect(find.textContaining('已被 agent 认领或已不在队列，未能删除'), findsOneWidget);
      expect(
        find.textContaining('queued item is no longer pending'),
        findsNothing,
        reason: '不得回显英文内核原文',
      );
      expect(find.text('记录issue，已发送'), findsNothing, reason: '陈旧行必须立即移除');
      expect(find.byTooltip('删除'), findsNothing);
    });
  }

  testWidgets('#283 其它删除错误仍走通用失败提示，不误判为已认领', (tester) async {
    final backend = _QueueBackend(
      queueRows: [row('q1', '记录issue，已发送')],
      errorCode: 'some-other-error',
      errorDetail: 'permission denied',
      queueAfterRemove: [row('q1', '记录issue，已发送')],
    );
    await pumpQueueChat(tester, backend);
    await tester.tap(find.byTooltip('删除'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, '删除'));
    await tester.pumpAndSettle();

    expect(find.textContaining('删除失败：'), findsOneWidget);
    expect(find.textContaining('已被 agent 认领或已不在队列'), findsNothing);
    expect(find.text('记录issue，已发送'), findsOneWidget);
  });

  testWidgets('#283 帧后 REST 空快照可校准并清空 dock 陈旧行', (tester) async {
    final backend = _QueueBackend(queueRows: const []);
    await pumpQueueChat(tester, backend);
    await tester.pumpAndSettle();
    expect(backend.queueRequests, greaterThan(0));
    expect(
      find.text('记录issue，已发送'),
      findsNothing,
      reason: '收到过帧不再永久忽略 REST；空快照必须清掉陈旧行',
    );
  });

  testWidgets('#283 REST 请求期间有新帧到达：旧 REST 不会覆盖帧并让陈旧行回魂', (
    tester,
  ) async {
    final gate = Completer<void>();
    final backend = _QueueBackend(
      queueRows: [row('rest-old', 'REST 旧快照')],
    )..queueGate = gate;
    final store = await pumpQueueChat(tester, backend);
    await tester.pump();
    store.injectFrame({
      'type': 'mobile/queue',
      'sessionId': 'session-q',
      'rows': [row('frame-new', '帧新快照')],
    });
    await tester.pump();
    expect(find.text('帧新快照'), findsOneWidget);
    gate.complete();
    await tester.pumpAndSettle();
    expect(store.queueOf('session-q').map((r) => r['id']), ['frame-new']);
    expect(find.text('帧新快照'), findsOneWidget);
    expect(find.text('REST 旧快照'), findsNothing);
  });
}
