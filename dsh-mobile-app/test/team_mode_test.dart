// GitLab #200（F4）：智能体团队开关——模型/权限抽屉里的当前会话开关。
//
// 契约（docs/03-api.md §6.32）：
// - `config.teamMode == null` 表示宿主不支持（或该会话没有投影）→ 隐藏开关；
// - `enabled` 只认插件回传值，App 不做乐观更新；
// - 子代理会话不显示（只认 origin；fork 出来的独立会话仍是新的根）；
// - 新建会话草稿不显示团队开关（由调用方传 enabled=false）。
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/model_permission_drawer.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/widgets/team_mode_switch.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Catalog _catalog() => Catalog.fromJson({
  'defaults': {'provider': 'a', 'model': 'alpha'},
  'models': [
    {'provider': 'a', 'id': 'alpha', 'name': 'Alpha'},
  ],
});

Future<void> _openDrawer(WidgetTester tester, AppStore store) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => TextButton(
            key: const ValueKey('open-drawer'),
            onPressed: () => showModelPermissionDrawer(context, store),
            child: const Text('打开'),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.byKey(const ValueKey('open-drawer')));
  await tester.pumpAndSettle();
}

AppStore _store({SessionTeamMode? teamMode, String id = 'session-200'}) =>
    AppStore()
      ..sessionId = id
      ..catalog = _catalog()
      ..sessionConfig = SessionConfig(
        provider: 'a',
        model: 'alpha',
        teamMode: teamMode,
      );

void main() {
  test('SessionConfig 解析 teamMode：缺失与 null 都是"不支持"', () {
    expect(SessionConfig.fromJson({}).teamMode, isNull);
    expect(SessionConfig.fromJson({'teamMode': null}).teamMode, isNull);
    // 旧插件把字段省略/给 null 时不能抛，也不能伪造一个"已关闭"的开关。
    expect(SessionConfig.fromJson({'teamMode': 'oops'}).teamMode, isNull);
  });

  test('SessionConfig 解析 teamMode：enabled/tasks/failure/source', () {
    final mode = SessionConfig.fromJson({
      'teamMode': {
        'supported': true,
        'enabled': true,
        'tasks': 3,
        'failure': 'TEAM_TASK_STALE_REVISION',
        'source': 'projection',
      },
    }).teamMode;
    expect(mode, isNotNull);
    expect(mode!.enabled, isTrue);
    expect(mode.tasks, 3);
    expect(mode.failure, 'TEAM_TASK_STALE_REVISION');
    expect(mode.source, 'projection');
  });

  test('teamMode 空 failure 与脏 tasks 归一，不把空串当真错误', () {
    final mode = SessionConfig.fromJson({
      'teamMode': {'enabled': false, 'tasks': 'x', 'failure': ''},
    }).teamMode;
    expect(mode!.enabled, isFalse);
    expect(mode.tasks, 0);
    expect(mode.failure, isNull);
  });

  test('currentSessionIsSubagent 只认 origin：fork（仅 parentSession）仍是新的根', () {
    final store = AppStore()
      ..sessionId = 'sub'
      ..sessions = [
        Session(id: 'sub', createdAt: 0, origin: 'subagent', parentSession: 'root'),
        Session(id: 'fork', createdAt: 0, parentSession: 'root'),
        Session(id: 'root', createdAt: 0),
      ];
    expect(store.currentSessionIsSubagent, isTrue);
    store.sessionId = 'fork';
    expect(store.currentSessionIsSubagent, isFalse);
    store.sessionId = 'missing';
    expect(store.currentSessionIsSubagent, isFalse);
    store.sessionId = null;
    expect(store.currentSessionIsSubagent, isFalse);
  });

  testWidgets('支持时抽屉显示团队开关，状态取自服务端', (tester) async {
    final store = _store(
      teamMode: const SessionTeamMode(enabled: true, tasks: 2),
    );
    await _openDrawer(tester, store);
    expect(find.text('智能体团队'), findsOneWidget);
    expect(find.text('启用智能体团队协作'), findsOneWidget);
    expect(find.text('共享任务板 · 2 个任务'), findsOneWidget);
    final toggle = tester.widget<Switch>(
      find.byKey(const ValueKey('team-mode-toggle')),
    );
    expect(toggle.value, isTrue);
  });

  testWidgets('宿主不支持（teamMode 为 null）时不渲染开关', (tester) async {
    await _openDrawer(tester, _store());
    expect(find.byKey(const ValueKey('team-mode-section')), findsNothing);
    expect(find.byType(Switch), findsNothing);
  });

  testWidgets('子代理会话不显示团队开关（即使宿主下发了 teamMode）', (tester) async {
    final store = _store(
      id: 'sub',
      teamMode: const SessionTeamMode(enabled: true),
    )..sessions = [Session(id: 'sub', createdAt: 0, origin: 'subagent')];
    await _openDrawer(tester, store);
    expect(find.byKey(const ValueKey('team-mode-section')), findsNothing);
  });

  testWidgets('fork 会话（仅 parentSession）照常显示并可切换', (tester) async {
    final store = _store(
      id: 'fork',
      teamMode: const SessionTeamMode(enabled: false),
    )..sessions = [Session(id: 'fork', createdAt: 0, parentSession: 'root')];
    await _openDrawer(tester, store);
    expect(find.byKey(const ValueKey('team-mode-section')), findsOneWidget);
    final toggle = tester.widget<Switch>(
      find.byKey(const ValueKey('team-mode-toggle')),
    );
    expect(toggle.value, isFalse);
  });

  testWidgets('新建会话草稿（enabled=false）不显示团队开关', (tester) async {
    final store = _store(
      teamMode: const SessionTeamMode(enabled: false),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TeamModeSwitch(store: store, enabled: false),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('team-mode-section')), findsNothing);
  });

  testWidgets('任务板持久化失败时副标题提示异常，开关仍按投影值渲染', (tester) async {
    final store = _store(
      teamMode: const SessionTeamMode(
        enabled: true,
        failure: 'TEAM_TASK_STALE_REVISION',
      ),
    );
    await _openDrawer(tester, store);
    expect(find.text('任务板状态异常：TEAM_TASK_STALE_REVISION'), findsOneWidget);
    final toggle = tester.widget<Switch>(
      find.byKey(const ValueKey('team-mode-toggle')),
    );
    expect(toggle.value, isTrue);
  });
}
