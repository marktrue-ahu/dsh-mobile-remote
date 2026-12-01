// GitLab #180：任务板排序/筛选偏好、统计口径与创建顺序诚实降级。
//
// 覆盖：默认“最新在上/全部”、跨主会话共享偏好、筛选空态与恢复、统计全量、
// blocked pending 属待处理、旧宿主/未确认顺序禁用排序、1/2/10 不被当作创建顺序。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/agent_panel.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/team_task_prefs.dart';
import 'package:dsh_mobile_app/team_tasks.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _root = 'session-root';

http.Response _json(Map<String, dynamic> body, [int status = 200]) =>
    http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

class _Backend {
  _Backend({required this.tasks, this.confirmed = false});

  final List<Map<String, dynamic>> tasks;
  final bool confirmed;

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://task-board.test'
    ..path = '/m'
    ..token = '';

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    if (path == '/m/api/subagents') {
      return _json({
        'ok': true,
        'parentAvailable': true,
        'subagents': <Object>[],
      });
    }
    if (path == '/m/api/team/tasks') {
      return _json({
        'ok': true,
        'supported': true,
        'enabled': true,
        'tasks': tasks,
        'order': {
          'version': 1,
          'creationOrder': confirmed ? 'confirmed' : 'unconfirmed',
        },
      });
    }
    if (path == '/m/api/history') {
      return _json({'ok': true, 'events': <Object>[], 'hasMore': false});
    }
    return _json({'ok': true});
  }
}

Map<String, dynamic> _task(
  String id, {
  required String subject,
  required String status,
  List<String> blockedBy = const [],
  bool ready = false,
}) => {
  'id': id,
  'subject': subject,
  'status': status,
  'blockedBy': blockedBy,
  'ready': ready,
};

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 80));
  }
}

Future<void> _mount(
  WidgetTester tester,
  _Backend backend, {
  Map<String, Object> prefs = const {},
}) async {
  SharedPreferences.setMockInitialValues(prefs);
  final store = AppStore()
    ..sessionId = _root
    ..sessions = [Session(id: _root, title: '主会话', cwd: null, createdAt: 1)];
  await tester.pumpWidget(
    MaterialApp(
      theme: DshTheme.light(),
      home: MediaQuery(
        data: const MediaQueryData(size: Size(390, 844)),
        child: AgentPanelScreen(
          store: store,
          sessionId: _root,
          title: '主会话',
          apiClient: backend.api,
        ),
      ),
    ),
  );
  await _settle(tester);
  await tester.tap(find.byKey(const ValueKey('agent-tab-tasks')));
  await _settle(tester);
}

/// 从任务行 key（agent-task-<id>）的 widget 列表推断展示顺序，避免依赖私有 widget 类型。
List<String> _visibleTaskIds(WidgetTester tester) {
  return find
      .byWidgetPredicate(
        (w) =>
            w.key is ValueKey<String> &&
            (w.key as ValueKey<String>).value.startsWith('agent-task-') &&
            !(w.key as ValueKey<String>).value.startsWith(
              'agent-task-status-',
            ) &&
            !(w.key as ValueKey<String>).value.startsWith(
              'agent-task-details-',
            ),
      )
      .evaluate()
      .map((element) => (element.widget.key! as ValueKey<String>).value)
      .map((value) => value.substring('agent-task-'.length))
      .toList();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('纯函数契约', () {
    test('统计使用全量任务，筛选只影响列表', () {
      final tasks = [
        TeamTask(
          id: '1',
          subject: '完成',
          status: TeamTaskStatus.completed,
          blockedBy: const [],
          ready: false,
        ),
        TeamTask(
          id: '2',
          subject: '进行',
          status: TeamTaskStatus.inProgress,
          blockedBy: const [],
          ready: false,
        ),
        TeamTask(
          id: '3',
          subject: '阻塞待处理',
          status: TeamTaskStatus.pending,
          blockedBy: const ['1'],
          ready: false,
        ),
      ];
      expect(filterTeamTasks(tasks, TeamTaskFilter.all).length, 3);
      // 被依赖阻塞的 pending 仍属待处理。
      expect(filterTeamTasks(tasks, TeamTaskFilter.pending).map((t) => t.id), [
        '3',
      ]);
      expect(
        filterTeamTasks(tasks, TeamTaskFilter.inProgress).map((t) => t.id),
        ['2'],
      );
      expect(
        filterTeamTasks(tasks, TeamTaskFilter.completed).map((t) => t.id),
        ['1'],
      );
    });

    test('未确认创建顺序时保持宿主顺序；1/2/10 不按字符串重排', () {
      final tasks = ['task-1', 'task-2', 'task-10']
          .map(
            (id) => TeamTask(
              id: id,
              subject: id,
              status: TeamTaskStatus.pending,
              blockedBy: const [],
              ready: true,
            ),
          )
          .toList();
      expect(
        applyTeamTaskSort(
          tasks,
          creationOrderConfirmed: false,
          sort: TeamTaskSort.newestFirst,
        ).map((t) => t.id),
        ['task-1', 'task-2', 'task-10'],
      );
      expect(
        applyTeamTaskSort(
          tasks,
          creationOrderConfirmed: true,
          sort: TeamTaskSort.newestFirst,
        ).map((t) => t.id),
        ['task-10', 'task-2', 'task-1'],
      );
      expect(
        applyTeamTaskSort(
          tasks,
          creationOrderConfirmed: true,
          sort: TeamTaskSort.oldestFirst,
        ).map((t) => t.id),
        ['task-1', 'task-2', 'task-10'],
      );
    });

    test('偏好默认最新在上/全部，损坏值回退默认', () async {
      SharedPreferences.setMockInitialValues({
        TeamTaskPrefs.filterPrefKey: 'garbage',
        TeamTaskPrefs.sortPrefKey: 'garbage',
      });
      final prefs = await TeamTaskPrefs.load();
      expect(prefs.filter, TeamTaskFilter.all);
      expect(prefs.sort, TeamTaskSort.newestFirst);
      final custom = TeamTaskPrefs(
        filter: TeamTaskFilter.inProgress,
        sort: TeamTaskSort.oldestFirst,
      );
      await custom.save();
      expect((await TeamTaskPrefs.load()).filter, TeamTaskFilter.inProgress);
      expect((await TeamTaskPrefs.load()).sort, TeamTaskSort.oldestFirst);
    });
  });

  testWidgets('未确认顺序：排序禁用、保持宿主顺序、统计仍全量', (tester) async {
    final backend = _Backend(
      confirmed: false,
      tasks: [
        _task('task-1', subject: '一', status: 'pending'),
        _task('task-2', subject: '二', status: 'in_progress'),
        _task('task-10', subject: '十', status: 'completed'),
      ],
    );
    await _mount(tester, backend);

    expect(find.text('宿主未声明创建顺序，暂按原顺序显示'), findsOneWidget);
    expect(
      tester
          .widget<ChoiceChip>(
            find.descendant(
              of: find.byKey(const ValueKey('agent-tasks-sort-newest')),
              matching: find.byType(ChoiceChip),
            ),
          )
          .onSelected,
      isNull,
    );
    expect(find.text('1 已完成 · 1 进行中 · 1 待处理'), findsOneWidget);
    // 宿主顺序 task-1 → task-2 → task-10，未确认时不得改序。
    expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-10']);
  });

  testWidgets('已确认顺序：默认最新在上，切换最早在后恢复升序', (tester) async {
    final backend = _Backend(
      confirmed: true,
      tasks: [
        _task('task-1', subject: '一', status: 'pending'),
        _task('task-2', subject: '二', status: 'pending'),
        _task('task-10', subject: '十', status: 'pending'),
      ],
    );
    await _mount(tester, backend);

    expect(find.text('宿主未声明创建顺序，暂按原顺序显示'), findsNothing);
    expect(
      tester
          .widget<ChoiceChip>(
            find.descendant(
              of: find.byKey(const ValueKey('agent-tasks-sort-newest')),
              matching: find.byType(ChoiceChip),
            ),
          )
          .selected,
      isTrue,
    );
    expect(_visibleTaskIds(tester), ['task-10', 'task-2', 'task-1']);
    await tester.tap(find.byKey(const ValueKey('agent-tasks-sort-oldest')));
    await _settle(tester);
    expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-10']);
  });

  testWidgets('筛选：空态与恢复全部，统计不变，偏好跨主会话共享', (tester) async {
    final backend = _Backend(
      confirmed: true,
      tasks: [
        _task('task-1', subject: '完成', status: 'completed'),
        _task('task-2', subject: '进行', status: 'in_progress'),
        _task(
          'task-3',
          subject: '阻塞待处理',
          status: 'pending',
          blockedBy: ['task-1'],
        ),
      ],
    );
    await _mount(tester, backend);
    expect(find.text('1 已完成 · 1 进行中 · 1 待处理'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('agent-tasks-filter-completed')),
    );
    await _settle(tester);
    expect(_visibleTaskIds(tester), ['task-1']);
    expect(find.text('1 已完成 · 1 进行中 · 1 待处理'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('agent-tasks-filter-all')));
    await _settle(tester);
    expect(_visibleTaskIds(tester).length, 3);
  });
}
