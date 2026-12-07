// GitLab #201 widget 测试：新建会话复用 #189「模型与权限」全屏抽屉。
//
// 覆盖验收项：
// - 新建会话入口打开的是同一个 `ModelPermissionDrawer`，默认值/分组默认态/搜索/
//   不可用模型说明与会话内一致；
// - 抽屉里的模型、推理强度、权限只写入新建草稿（不触发 session-config 写入、
//   不修改当前会话 sessionConfig），点「创建」时随创建请求提交；
// - 权限预设 danger 仍需二次确认，确认后创建请求带 confirmDanger: true。
//
// 会话内入口（直接写 sessionConfig）由 issue189_composer_drawer_test.dart 覆盖。
import 'dart:convert';
import 'dart:ui' show Tristate;

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/sheets.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _catalogJson = <String, dynamic>{
  'providers': [
    {'id': 'deepseek', 'name': 'DeepSeek', 'dormant': false},
    {'id': 'anthropic', 'name': 'Anthropic', 'dormant': false},
    {'id': 'local', 'name': 'Ollama (本地)', 'dormant': true},
  ],
  'models': [
    {
      'provider': 'deepseek',
      'id': 'deepseek-v4',
      'name': 'deepseek-v4',
      'contextWindow': 128000,
      'reasoning': {
        'defaultEffort': 'high',
        'efforts': [
          {'id': 'high', 'name': '高'},
          {'id': 'low', 'name': '低'},
        ],
      },
    },
    {
      'provider': 'deepseek',
      'id': 'deepseek-v4-flash',
      'name': 'deepseek-v4-flash',
      'contextWindow': 64000,
      'imageSupported': true,
    },
    {
      'provider': 'anthropic',
      'id': 'claude-sonnet-4.5',
      'name': 'claude-sonnet-4.5',
      'contextWindow': 200000,
      'imageSupported': true,
    },
    {
      'provider': 'local',
      'id': 'qwen3',
      'name': 'qwen3',
      'contextWindow': 32000,
    },
  ],
  'permissionPresets': [
    {'id': 'read-only', 'name': '只读', 'description': '仅查看，不写入'},
    {'id': 'workspace-write', 'name': '工作区读写', 'description': '仅限当前工作区'},
    {'id': 'danger-full-access', 'name': '完全访问', 'description': '需二次确认风险'},
  ],
  'defaults': {'permissionPreset': 'workspace-write'},
};

class _Backend {
  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://issue201.test'
    ..path = '/m'
    ..token = '';

  final List<Map<String, dynamic>> configPatches = [];
  final List<Map<String, dynamic>> creates = [];
  final List<String> created = [];

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    if (path == '/m/api/catalog') {
      return _json(_catalogJson);
    }
    if (path == '/m/api/session-config') {
      if (request.method == 'GET') {
        return _json({
          'ok': true,
          'config': {
            'provider': 'anthropic',
            'model': 'claude-sonnet-4.5',
            'reasoningEffort': 'high',
            'permissionPreset': 'read-only',
          },
        });
      }
      configPatches.add(jsonDecode(request.body) as Map<String, dynamic>);
      return _json({'ok': true});
    }
    if (path == '/m/api/workspaces') {
      return _json({
        'workspaces': [
          {'path': '/work'},
        ],
      });
    }
    if (path == '/m/api/sessions') {
      creates.add(jsonDecode(request.body) as Map<String, dynamic>);
      return _json({'ok': true, 'sessionId': 'new-201'});
    }
    return _json({'ok': true});
  }

  http.Response _json(Map<String, dynamic> body, {int status = 200}) =>
      http.Response(
        jsonEncode(body),
        status,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
}

AppStore _store(_Backend backend) => AppStore(apiClient: backend.api)
  ..sessionId = 'session-existing'
  ..catalog = Catalog.fromJson(_catalogJson)
  ..workspaces = [
    {'path': '/work'},
  ]
  ..sessionConfig = SessionConfig(
    provider: 'anthropic',
    model: 'claude-sonnet-4.5',
    reasoningEffort: 'high',
    permissionPreset: 'read-only',
  );

/// 打开「新建会话」弹层。
Future<void> _openNewSessionSheet(
  WidgetTester tester,
  AppStore store,
  _Backend backend,
) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => TextButton(
            key: const ValueKey('open-new-session'),
            onPressed: () => showNewSessionSheet(context, store, (id) async {
              backend.created.add(id);
            }),
            child: const Text('新建会话'),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.byKey(const ValueKey('open-new-session')));
  await tester.pumpAndSettle();
}

Future<void> _openDraftDrawer(WidgetTester tester, {int tab = 0}) async {
  await tester.tap(
    find.byKey(
      ValueKey(
        tab == 0 ? 'new-session-model-row' : 'new-session-permission-row',
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Finder _cardText(String text) => find.descendant(
  of: find.byKey(const ValueKey('drawer-current-config')),
  matching: find.text(text),
);

bool _isSelected(WidgetTester tester, String key) {
  final semantics = tester.ensureSemantics();
  final node = tester.getSemantics(find.byKey(ValueKey(key)));
  final data = node.getSemanticsData();
  final selected = data.flagsCollection.isSelected == Tristate.isTrue;
  semantics.dispose();
  return selected;
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });
  tearDown(() => L10n.lang = 'zh');

  testWidgets('新建会话入口打开同一抽屉：默认电脑端默认 + 当前分组展开', (tester) async {
    final backend = _Backend();
    final store = _store(backend);
    await _openNewSessionSheet(tester, store, backend);

    expect(find.byKey(const ValueKey('new-session-model-row')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('new-session-permission-row')),
      findsOneWidget,
    );

    await _openDraftDrawer(tester);

    expect(
      find.byKey(const ValueKey('model-permission-drawer')),
      findsOneWidget,
      reason: '新建会话复用 #189 的同一个抽屉组件',
    );
    expect(_isSelected(tester, 'drawer-tab-models'), isTrue);
    expect(find.text('新建会话模型'), findsOneWidget);
    expect(_cardText('电脑端默认'), findsOneWidget);
    expect(_isSelected(tester, 'drawer-model-default'), isTrue);
    expect(
      find.byKey(const ValueKey('drawer-model-deepseek-deepseek-v4')),
      findsOneWidget,
      reason: '未选模型时默认展开第一组，避免列表全折叠',
    );
    expect(
      find.byKey(const ValueKey('drawer-model-anthropic-claude-sonnet-4.5')),
      findsNothing,
      reason: '非当前分组默认折叠',
    );
  });

  testWidgets('抽屉选择只写草稿，点「创建」时随创建请求提交', (tester) async {
    final backend = _Backend();
    final store = _store(backend);
    await _openNewSessionSheet(tester, store, backend);
    await _openDraftDrawer(tester);

    await tester.tap(
      find.byKey(const ValueKey('drawer-model-deepseek-deepseek-v4')),
    );
    await tester.pumpAndSettle();
    expect(find.text('deepseek-v4'), findsWidgets);
    expect(backend.configPatches, isEmpty, reason: '选模型不得写当前会话配置');
    expect(store.sessionConfig.model, 'claude-sonnet-4.5');

    await tester.tap(find.byKey(const ValueKey('drawer-effort-pill')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('drawer-effort-low')));
    await tester.pumpAndSettle();
    expect(backend.configPatches, isEmpty, reason: '选强度不得写当前会话配置');
    expect(store.sessionConfig.reasoningEffort, 'high');

    await tester.tap(find.byKey(const ValueKey('model-drawer-done')));
    await tester.pumpAndSettle();

    expect(find.text('deepseek-v4 · 低'), findsOneWidget, reason: '草稿摘要回显');
    expect(store.sessionConfig.model, 'claude-sonnet-4.5');
    expect(store.sessionConfig.reasoningEffort, 'high');

    await tester.tap(find.text('创建会话'));
    await tester.pumpAndSettle();

    expect(backend.creates, hasLength(1));
    expect(backend.creates.single, {
      'preset': 'standard',
      'cwd': '/work',
      'provider': 'deepseek',
      'model': 'deepseek-v4',
      'reasoningEffort': 'low',
      'permissionPreset': 'workspace-write',
    });
    expect(backend.configPatches, isEmpty, reason: '创建全流程不得改当前会话配置');
    expect(backend.created, ['new-201']);
  });

  testWidgets('新建会话权限：danger 二次确认后创建请求带 confirmDanger', (tester) async {
    final backend = _Backend();
    final store = _store(backend);
    await _openNewSessionSheet(tester, store, backend);
    await _openDraftDrawer(tester, tab: 1);

    expect(_isSelected(tester, 'drawer-tab-permissions'), isTrue);
    expect(find.text('新建会话权限'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('drawer-permission-danger-full-access')),
    );
    await tester.pumpAndSettle();
    expect(find.text('⚠ 风险确认'), findsOneWidget);
    await tester.tap(find.text('取消').last);
    await tester.pumpAndSettle();
    expect(find.text('工作区读写'), findsWidgets, reason: '取消确认不得改变草稿');

    await tester.tap(
      find.byKey(const ValueKey('drawer-permission-danger-full-access')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('我理解风险，启用'));
    await tester.pumpAndSettle();
    expect(find.text('完全访问'), findsWidgets);
    expect(backend.configPatches, isEmpty, reason: '权限选择不得写当前会话配置');

    await tester.tap(find.byKey(const ValueKey('model-drawer-done')));
    await tester.pumpAndSettle();
    expect(find.text('完全访问'), findsOneWidget, reason: '已确认后摘要不再标「需风险确认」');
    expect(find.textContaining('需风险确认'), findsNothing);

    await tester.tap(find.text('创建会话'));
    await tester.pumpAndSettle();

    expect(backend.creates.single['permissionPreset'], 'danger-full-access');
    expect(backend.creates.single['confirmDanger'], isTrue);
    expect(backend.configPatches, isEmpty);
  });

  testWidgets('草稿模式搜索范围与不可用模型说明与会话内一致', (tester) async {
    final backend = _Backend();
    final store = _store(backend);
    await _openNewSessionSheet(tester, store, backend);
    await _openDraftDrawer(tester);

    final search = find.byKey(const ValueKey('drawer-model-search'));
    await tester.enterText(search, 'claude');
    await tester.pump(const Duration(milliseconds: 350));
    expect(find.text('找到 1 个模型'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('drawer-model-anthropic-claude-sonnet-4.5')),
      findsOneWidget,
    );

    await tester.enterText(search, 'zzz');
    await tester.pump(const Duration(milliseconds: 350));
    expect(find.byKey(const ValueKey('drawer-search-empty')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('drawer-search-empty-clear')));
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('drawer-provider-local')));
    await tester.pump();
    expect(
      find.byKey(const ValueKey('drawer-model-local-qwen3')),
      findsOneWidget,
    );
    expect(find.textContaining('提供商未配置密钥'), findsOneWidget);

    final dormantRow = find.byKey(const ValueKey('drawer-model-local-qwen3'));
    await tester.ensureVisible(dormantRow);
    await tester.pumpAndSettle();
    await tester.tap(dormantRow);
    await tester.pumpAndSettle();
    expect(_cardText('电脑端默认'), findsOneWidget, reason: '不可用模型不得写入草稿');
  });
}
