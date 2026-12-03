// issue #191（#188 切片 3）：上下文注入 sourceLabel（C1）+ 能力位（C2）的 App 消费。
//
// 覆盖：
//  - C2 解析失败关闭（缺失/版本 <1/producers 非数组 → 不支持）；
//  - C1 客户端纵深防御（非字符串/空/超长/控制字符 → 整字段忽略，不截断）；
//  - opaque developer/message 普通模式 → 无正文注入行（标题带生产者短名；旧宿主回退）；
//  - user/message 注入行在调试模式使用 C1 标签，能力位缺失回退 sourceKind 粗标签；
//  - 可见面不扩大：普通模式下非 trigger 的系统注入仍不渲染（issue #101 现状）；
//  - 调试模式仍保留原始 developer/message 事件卡（事件保真）。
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

const _session = 'session-191';

class _Backend {
  _Backend({required this.events, this.contextInjection});
  final List<Map<String, dynamic>> events;
  final Map<String, dynamic>? contextInjection;

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://issue191.test'
    ..path = '/m'
    ..token = ''
    ..timelineCapabilities = const TimelineCapabilities(
      version: 1,
      live: true,
      history: true,
      detail: true,
      unknownEvents: true,
      callCorrelation: true,
    )
    ..contextInjectionCapabilities = ContextInjectionCapabilities.fromJson(
      contextInjection,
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

const _capability = {
  'version': 1,
  'producers': [
    'agent-instructions',
    'skill-invocation',
    'session-reference',
  ],
};

Map<String, dynamic> _developerWithLabel(String label) => {
      'seq': 3,
      'type': 'developer/message',
      'time': 1730000000000 + 3,
      'data': {'sourceLabel': label},
    };

Map<String, dynamic> _opaqueDeveloper(int seq) => {
      'seq': seq,
      'type': 'developer/message',
      'time': 1730000000000 + seq,
    };

Map<String, dynamic> _userInject(
  String kind, {
  String? label,
  String text = '内部注入正文',
  int seq = 4,
}) => {
      'seq': seq,
      'type': 'user/message',
      'data': {
        'messageId': 'inj-$seq',
        'text': text,
        'sourceKind': kind,
        'sourceLabel': ?label,
      },
    };

List<Map<String, dynamic>> _fixture(List<Map<String, dynamic>> middle) => [
      {'seq': 1, 'type': 'turn/start', 'data': {'turn': 1}},
      {
        'seq': 2,
        'type': 'user/message',
        'data': {'messageId': 'u-1', 'text': '请处理'},
      },
      ...middle,
      {
        'seq': 9,
        'type': 'assistant/message',
        'data': {'turn': 1, 'step': 1, 'messageId': 'a-1', 'text': '完成'},
      },
      {'seq': 10, 'type': 'turn/end', 'data': {'turn': 1}},
    ];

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
  await tester.pump(const Duration(milliseconds: 200));
  await tester.pump(const Duration(milliseconds: 200));
  return store;
}

void main() {
  group('C2 能力位解析（失败关闭）', () {
    test('合法声明：version>=1 且 producers 为字符串数组', () {
      final caps = ContextInjectionCapabilities.fromJson(_capability);
      expect(caps.supported, isTrue);
      expect(caps.supports('agent-instructions'), isTrue);
      expect(caps.supports('tool-registry'), isFalse);
      expect(caps.supports(null), isFalse);
    });

    test('缺失/版本<1/producers 非数组或空 → 视为不支持（旧宿主回退）', () {
      for (final json in <Map<String, dynamic>?>[
        null,
        const {},
        const {'version': 0, 'producers': ['agent-instructions']},
        const {'producers': ['agent-instructions']},
        const {'version': 1},
        const {'version': 1, 'producers': 'agent-instructions'},
        const {'version': 1, 'producers': []},
        const {'version': 1, 'producers': [1, 2]},
      ]) {
        final caps = ContextInjectionCapabilities.fromJson(json);
        expect(caps.supported, isFalse, reason: '$json');
      }
    });

    test('Api.applyCapabilities 解析 contextInjection；reset 清空（连接代不残留）', () {
      final api = Api();
      api.applyCapabilities({'contextInjection': _capability});
      expect(api.contextInjectionCapabilities.supported, isTrue);
      // 旧宿主：冒泡里没有该键 → 不支持。
      api.applyCapabilities({'eventTimeline': {'version': 1}});
      expect(api.contextInjectionCapabilities.supported, isFalse);
      // 字段异常 → 不支持。
      api.applyCapabilities({
        'contextInjection': {'version': 1, 'producers': 'bad'},
      });
      expect(api.contextInjectionCapabilities.supported, isFalse);
    });
  });

  group('C1 标签客户端校验（纵深防御）', () {
    test('合法短名原样保留', () {
      expect(
        timelineContextInjectionLabelOf({'sourceLabel': 'AGENTS.md'}),
        'AGENTS.md',
      );
      expect(
        timelineContextInjectionLabelOf({'sourceLabel': '上一轮排障、契约讨论'}),
        '上一轮排障、契约讨论',
      );
    });

    test('非字符串/空/超长/控制字符整字段忽略（不截断）', () {
      expect(timelineContextInjectionLabelOf(null), isNull);
      expect(timelineContextInjectionLabelOf(const {}), isNull);
      expect(timelineContextInjectionLabelOf({'sourceLabel': 42}), isNull);
      expect(timelineContextInjectionLabelOf({'sourceLabel': ''}), isNull);
      expect(timelineContextInjectionLabelOf({'sourceLabel': '   '}), isNull);
      expect(
        timelineContextInjectionLabelOf({
          'sourceLabel': 'x' * (timelineContextInjectionLabelMax + 1),
        }),
        isNull,
      );
      expect(
        timelineContextInjectionLabelOf({
          'sourceLabel': 'x' * timelineContextInjectionLabelMax,
        }),
        'x' * timelineContextInjectionLabelMax,
      );
      for (final bad in ['注入\n伪造', '注入\r', '注入\t', '注入\u0000', '注入\u007f']) {
        expect(
          timelineContextInjectionLabelOf({'sourceLabel': bad}),
          isNull,
          reason: jsonEncode(bad),
        );
      }
    });
  });

  group('Q1 可见性判据（与宿主 producer 白名单同源）', () {
    test('只有三个 C1 producer 在普通模式可见；其余 #101 隐藏', () {
      for (final kind in const [
        'agent-instructions',
        'skill-invocation',
        'session-reference',
      ]) {
        expect(timelineShowsContextInjectionInOrdinary(kind), isTrue, reason: kind);
      }
      for (final kind in const [
        'plugin',
        'tool',
        'runtime-context',
        'system-prompt',
        'model',
        'agent-message',
        'team-message',
        'subagent-settled',
        'tool-registry',
      ]) {
        expect(timelineShowsContextInjectionInOrdinary(kind), isFalse, reason: kind);
      }
      expect(timelineShowsContextInjectionInOrdinary(null), isFalse);
    });
  });

  group('注入行标题', () {
    test('角色 + 生产者短名；session-reference 用「跨会话召回」', () {
      expect(timelineContextInjectionTitle(), '上下文注入');
      expect(
        timelineContextInjectionTitle(sourceLabel: 'AGENTS.md'),
        '上下文注入 · AGENTS.md',
      );
      expect(
        timelineContextInjectionTitle(
          sourceKind: 'session-reference',
          sourceLabel: '上一轮排障',
        ),
        '跨会话召回 · 上一轮排障',
      );
      expect(
        timelineContextInjectionTitle(sourceKind: 'skill-invocation'),
        '上下文注入',
      );
    });
  });

  group('opaque developer/message 注入行（普通模式）', () {
    testWidgets('新宿主 + 能力位：标题含生产者短名，无正文、无展开手势', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([_developerWithLabel('AGENTS.md')]),
          contextInjection: _capability,
        ),
      );
      expect(
        find.byKey(const Key('context-injection-row')),
        findsOneWidget,
      );
      expect(find.text('上下文注入 · AGENTS.md'), findsOneWidget);
      expect(find.textContaining('developer/message'), findsNothing,
          reason: '普通模式不得出现裸类型名');
      // 无正文：打开详情不得显示任何原始载荷（本事件也没有详情指针）。
      expect(find.textContaining('SECRET'), findsNothing);
      expect(find.textContaining('内部注入正文'), findsNothing);
    });

    testWidgets('旧宿主（无能力位）：即便服务端多塞 sourceLabel 也回退固定标题', (tester) async {
      await _pump(
        tester,
        _Backend(events: _fixture([_developerWithLabel('AGENTS.md')])),
      );
      expect(find.text('上下文注入'), findsOneWidget);
      expect(find.text('上下文注入 · AGENTS.md'), findsNothing,
          reason: '无能力位不得使用 C1 标签');
      expect(find.textContaining('developer/message'), findsNothing);
    });

    testWidgets('新宿主 + 能力位但事件无标签：固定标题，不显示占位符', (tester) async {
      await _pump(
        tester,
        _Backend(events: _fixture([_opaqueDeveloper(3)]), contextInjection: _capability),
      );
      expect(find.text('上下文注入'), findsOneWidget);
      expect(find.textContaining('null'), findsNothing);
      expect(find.textContaining('上下文注入 · '), findsNothing);
    });

    testWidgets('调试模式仍渲染原始事件卡（事件保真），不渲染注入行', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([_developerWithLabel('AGENTS.md')]),
          contextInjection: _capability,
        ),
        debug: true,
      );
      expect(find.byKey(const Key('context-injection-row')), findsNothing);
      expect(find.textContaining('developer/message'), findsWidgets);
    });
  });

  group('user/message 注入标签（调试模式可见面）', () {
    testWidgets('新宿主 + 能力位：agent-instructions 用「上下文注入 · 路径」标题', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([
            _userInject('agent-instructions', label: 'AGENTS.md'),
          ]),
          contextInjection: _capability,
        ),
        debug: true,
      );
      expect(find.textContaining('上下文注入 · AGENTS.md'), findsOneWidget);
      expect(find.textContaining('系统指令注入'), findsNothing);
    });

    testWidgets('session-reference：标题表达「跨会话召回」+ 引用标签', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([
            _userInject('session-reference', label: '上一轮排障'),
          ]),
          contextInjection: _capability,
        ),
        debug: true,
      );
      expect(find.textContaining('跨会话召回 · 上一轮排障'), findsOneWidget);
    });

    testWidgets('旧宿主 / 无能力位：回退 sourceKind 粗标签', (tester) async {
      await _pump(
        tester,
        _Backend(events: _fixture([
          _userInject('agent-instructions', label: 'AGENTS.md'),
        ])),
        debug: true,
      );
      expect(find.textContaining('系统指令注入'), findsOneWidget);
      expect(find.textContaining('AGENTS.md'), findsNothing,
          reason: '无能力位不得使用 C1 标签');
    });

    testWidgets('能力位存在但 producer 不在 producers：回退粗标签', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([
            _userInject('plugin', label: 'skill:foo'),
          ]),
          contextInjection: const {
            'version': 1,
            'producers': ['agent-instructions'],
          },
        ),
        debug: true,
      );
      expect(find.textContaining('插件注入'), findsOneWidget);
      expect(find.textContaining('skill:foo'), findsNothing);
    });

    testWidgets('恶意/异常标签（超长/控制字符）整字段忽略，回退粗标签', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([
            _userInject(
              'skill-invocation',
              label: 'skill\n注入' * 20,
            ),
          ]),
          contextInjection: _capability,
        ),
        debug: true,
      );
      expect(find.textContaining('系统注入'), findsOneWidget);
      expect(find.textContaining('skill'), findsNothing);
    });
  });

  group('Q1：普通模式白名单注入可见、默认折叠、无正文（取代 #101 隐藏）', () {
    testWidgets('agent-instructions + 能力位：标题带生产者，正文/图片不展示', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([
            _userInject('agent-instructions', label: 'AGENTS.md'),
          ]),
          contextInjection: _capability,
        ),
      );
      final row = find.byKey(const Key('context-injection-row'));
      expect(row, findsOneWidget);
      expect(find.text('上下文注入 · AGENTS.md'), findsOneWidget);
      expect(find.textContaining('内部注入正文'), findsNothing,
          reason: '无正文：不渲染注入文本');
      // 收起态：没有展开箭头 / 点击不会展开正文。
      await tester.tap(row);
      await tester.pump(const Duration(milliseconds: 200));
      expect(find.textContaining('内部注入正文'), findsNothing);
      // 对话与回复仍正常。
      expect(find.text('请处理'), findsOneWidget);
      expect(find.text('完成'), findsOneWidget);
    });

    testWidgets('session-reference：普通模式标题表达「跨会话召回」', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([
            _userInject('session-reference', label: '上一轮排障'),
          ]),
          contextInjection: _capability,
        ),
      );
      expect(find.text('跨会话召回 · 上一轮排障'), findsOneWidget);
    });

    testWidgets('旧宿主无能力位：固定「上下文注入」标题行，不崩不空行', (tester) async {
      await _pump(
        tester,
        _Backend(events: _fixture([
          _userInject('agent-instructions', label: 'AGENTS.md'),
        ])),
      );
      expect(find.text('上下文注入'), findsOneWidget);
      expect(find.text('上下文注入 · AGENTS.md'), findsNothing,
          reason: '无能力位不得使用 C1 标签');
      expect(find.textContaining('内部注入正文'), findsNothing);
    });

    testWidgets('白名单外仍按 #101 隐藏（plugin / tool / runtime-context）', (tester) async {
      await _pump(
        tester,
        _Backend(
          events: _fixture([
            _userInject('plugin', label: 'plugin:x'),
            _userInject('tool', seq: 5),
            _userInject('runtime-context', seq: 6),
          ]),
          contextInjection: _capability,
        ),
      );
      expect(find.byKey(const Key('context-injection-row')), findsNothing);
      expect(find.textContaining('内部注入正文'), findsNothing);
      expect(find.text('请处理'), findsOneWidget);
      expect(find.text('完成'), findsOneWidget);
    });
  });
}
