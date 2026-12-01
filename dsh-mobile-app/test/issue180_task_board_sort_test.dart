// GitLab #180：任务板排序/筛选偏好、统计口径与创建顺序诚实降级。
//
// 覆盖（评论 4236）：默认“最新在上/全部”、四状态筛选、被依赖阻塞的 pending 仍属待处理、
// 同一手机跨主会话记住偏好、统计永远按全量、旧宿主/未知契约版本/缺方向一律禁用排序
// （fail-closed，保持宿主顺序）、筛选空态与恢复、排序只改展示不改任务。
//
// 说明：服务端**当前**没有任何真实宿主能力声明来源（见 lib/index.js 注释证据）；
// “已确认”有两条来源：宿主显式声明（version + creationOrder + direction + source=declared），
// 或服务端响应自核验（source=response-self-check，依据宿主 task-<n> 编号单调性）。
// 这里只能验证 App 侧契约处理，真机 / 真实宿主未验证。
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

/// 宿主显式声明形状（第一优先来源）。
Map<String, dynamic> _confirmed(String direction, {String source = 'declared'}) => {
  'version': 1,
  'creationOrder': 'confirmed',
  'direction': direction,
  'source': source,
};

/// 服务端响应自核验形状（无宿主声明时的降级证据：`task-<n>` 严格递增）。
Map<String, dynamic> _selfChecked() =>
    _confirmed('ascending', source: 'response-self-check');

const Map<String, dynamic> _unconfirmed = {
  'version': 1,
  'creationOrder': 'unconfirmed',
};

class _Backend {
  _Backend({required this.tasks, this.order = _unconfirmed, this.failure});

  /// 可在测试中途替换：模拟“刷新时宿主数据/声明变了”。
  List<Map<String, dynamic>> tasks;

  /// `null` 模拟旧宿主：响应里完全没有 `order` 字段。
  Map<String, dynamic>? order;

  /// 非空模拟本端点返回 failure（此时 tasks 为空，UI 保留旧列表）。
  String? failure;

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
        // 失败响应与真实端点一致：failure + tasks 为空（UI 据此保留旧列表）。
        'tasks': failure == null ? tasks : <Object>[],
        if (order != null) 'order': order,
        if (failure != null) 'failure': failure,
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

TeamTask _model(
  String id, {
  required TeamTaskStatus status,
  List<String> blockedBy = const [],
  bool ready = false,
}) => TeamTask(
  id: id,
  subject: id,
  status: status,
  blockedBy: blockedBy,
  ready: ready,
);

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 80));
  }
}

Future<void> _mount(
  WidgetTester tester,
  _Backend backend, {
  Map<String, Object> prefs = const {},
  bool resetPrefs = true,
  String sessionId = _root,
  TextScaler textScaler = TextScaler.noScaling,
  Size size = const Size(390, 844),
}) async {
  if (resetPrefs) SharedPreferences.setMockInitialValues(prefs);
  final store = AppStore()
    ..sessionId = sessionId
    ..sessions = [
      Session(id: sessionId, title: '主会话', cwd: null, createdAt: 1),
    ];
  await tester.pumpWidget(
    MaterialApp(
      theme: DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: textScaler),
        child: AgentPanelScreen(
          store: store,
          sessionId: sessionId,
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

/// 从任务行 key（`agent-task-<id>`）的 widget 列表推断展示顺序，避免依赖私有 widget 类型。
List<String> _visibleTaskIds(WidgetTester tester) {
  return find
      .byWidgetPredicate(
        (w) =>
            w.key is ValueKey<String> &&
            (w.key! as ValueKey<String>).value.startsWith('agent-task-') &&
            !(w.key! as ValueKey<String>).value.startsWith(
              'agent-task-status-',
            ) &&
            !(w.key! as ValueKey<String>).value.startsWith(
              'agent-task-details-',
            ),
      )
      .evaluate()
      .map((element) => (element.widget.key! as ValueKey<String>).value)
      .map((value) => value.substring('agent-task-'.length))
      .toList();
}

bool _sortChipEnabled(WidgetTester tester, String key) {
  final chip = tester.widget<ChoiceChip>(
    find.descendant(
      of: find.byKey(ValueKey(key)),
      matching: find.byType(ChoiceChip),
    ),
  );
  return chip.onSelected != null;
}

bool _sortChipSelected(WidgetTester tester, String key) {
  final chip = tester.widget<ChoiceChip>(
    find.descendant(
      of: find.byKey(ValueKey(key)),
      matching: find.byType(ChoiceChip),
    ),
  );
  return chip.selected;
}

List<Map<String, dynamic>> _mixedTasks() => [
  _task('task-1', subject: '一', status: 'completed'),
  _task('task-2', subject: '二', status: 'in_progress'),
  _task('task-3', subject: '三', status: 'pending'),
  _task('task-10', subject: '十', status: 'completed'),
];

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('纯函数契约', () {
    test('统计使用全量任务，筛选只影响列表', () {
      final tasks = [
        _model('1', status: TeamTaskStatus.completed),
        _model('2', status: TeamTaskStatus.inProgress),
        _model('3', status: TeamTaskStatus.pending, blockedBy: const ['1']),
      ];
      expect(filterTeamTasks(tasks, TeamTaskFilter.all).length, 3);
      // 被依赖阻塞的 pending 仍属待处理（不能用 ready 把 blocked 排除掉）。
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
      expect(filterTeamTasks(tasks, TeamTaskFilter.pending).single.ready, isFalse);
      expect(
        filterTeamTasks(tasks, TeamTaskFilter.pending).single.blocked,
        isTrue,
      );
    });

    test('方向未确认时任何排序都保持宿主顺序（1/2/10 不按字符串重排）', () {
      final tasks = [
        _model('task-1', status: TeamTaskStatus.pending),
        _model('task-2', status: TeamTaskStatus.pending),
        _model('task-10', status: TeamTaskStatus.pending),
      ];
      for (final sort in TeamTaskSort.values) {
        expect(
          applyTeamTaskSort(tasks, direction: null, sort: sort).map((t) => t.id),
          ['task-1', 'task-2', 'task-10'],
          reason: '未确认方向时不得改序（$sort）',
        );
      }
    });

    test('方向确认后按数字创建序号排序，不按字符串比较', () {
      final ascending = [
        _model('task-2', status: TeamTaskStatus.pending),
        _model('task-10', status: TeamTaskStatus.pending),
      ];
      expect(
        applyTeamTaskSort(
          ascending,
          direction: TeamTaskOrderDirection.ascending,
          sort: TeamTaskSort.newestFirst,
        ).map((t) => t.id),
        ['task-10', 'task-2'],
        reason: '数字 10 > 2，字符串比较会把 task-10 排到 task-2 前面',
      );
      expect(
        applyTeamTaskSort(
          ascending,
          direction: TeamTaskOrderDirection.ascending,
          sort: TeamTaskSort.oldestFirst,
        ).map((t) => t.id),
        ['task-2', 'task-10'],
      );
      // 宿主本就是最新在前（descending）：两种选择都必须给出正确结果。
      final descending = [
        _model('task-10', status: TeamTaskStatus.pending),
        _model('task-2', status: TeamTaskStatus.pending),
      ];
      expect(
        applyTeamTaskSort(
          descending,
          direction: TeamTaskOrderDirection.descending,
          sort: TeamTaskSort.newestFirst,
        ).map((t) => t.id),
        ['task-10', 'task-2'],
      );
      expect(
        applyTeamTaskSort(
          descending,
          direction: TeamTaskOrderDirection.descending,
          sort: TeamTaskSort.oldestFirst,
        ).map((t) => t.id),
        ['task-2', 'task-10'],
      );
    });

    test('排序只作用于副本：不改输入列表与任务记录', () {
      final first = _model('task-1', status: TeamTaskStatus.pending, ready: true);
      final second = _model('task-2', status: TeamTaskStatus.completed);
      final input = [first, second];
      final sorted = applyTeamTaskSort(
        input,
        direction: TeamTaskOrderDirection.ascending,
        sort: TeamTaskSort.newestFirst,
      );
      expect(sorted.map((t) => t.id), ['task-2', 'task-1']);
      expect(input.map((t) => t.id), ['task-1', 'task-2'], reason: '宿主顺序不得被改写');
      expect(identical(input.first, first), isTrue);
      expect(first.status, TeamTaskStatus.pending);
      expect(second.status, TeamTaskStatus.completed);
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
      final reloaded = await TeamTaskPrefs.load();
      expect(reloaded.filter, TeamTaskFilter.inProgress);
      expect(reloaded.sort, TeamTaskSort.oldestFirst);
    });

    test('偏好键不带会话作用域（同一手机跨主会话共用）', () async {
      expect(TeamTaskPrefs.filterPrefKey.contains('session'), isFalse);
      expect(TeamTaskPrefs.sortPrefKey.contains('session'), isFalse);
      await TeamTaskPrefs(
        filter: TeamTaskFilter.completed,
        sort: TeamTaskSort.oldestFirst,
      ).save();
      // 模拟“App 重启”：重新拿到 SharedPreferences 实例后仍是同一份选择。
      final store = await SharedPreferences.getInstance();
      expect(store.getString(TeamTaskPrefs.filterPrefKey), 'completed');
      expect(store.getString(TeamTaskPrefs.sortPrefKey), 'oldestFirst');
      expect((await TeamTaskPrefs.load()).filter, TeamTaskFilter.completed);
    });

    test('order 契约解析：只认已知版本 + confirmed + 明确方向', () {
      expect(teamTaskOrderDirectionOf(null), isNull);
      expect(teamTaskOrderDirectionOf(<String, dynamic>{}), isNull);
      expect(
        teamTaskOrderDirectionOf(_confirmed('ascending')),
        TeamTaskOrderDirection.ascending,
      );
      expect(
        teamTaskOrderDirectionOf(_confirmed('descending')),
        TeamTaskOrderDirection.descending,
      );
      // 旧形状（只有布尔 declaration）：缺版本 + 缺方向 → 不能确认。
      expect(
        teamTaskOrderDirectionOf({'creationOrder': 'confirmed'}),
        isNull,
      );
      expect(
        teamTaskOrderDirectionOf({
          'version': 1,
          'creationOrder': 'confirmed',
          'direction': 'sideways',
        }),
        isNull,
      );
      expect(
        teamTaskOrderDirectionOf({
          'version': 999,
          'creationOrder': 'confirmed',
          'direction': 'ascending',
        }),
        isNull,
        reason: '未来版本不兼容，必须当未确认',
      );
      expect(
        teamTaskOrderDirectionOf({
          'version': 1,
          'creationOrder': 'unconfirmed',
          'direction': 'ascending',
        }),
        isNull,
      );
      expect(
        teamTaskOrderDirectionOf({
          'version': 1,
          'creationOrder': 'confirmed',
        }),
        isNull,
        reason: '缺方向不能假定升序',
      );
    });

    test('order 来源解析：可区分宿主声明 / 响应自核验 / 未知', () {
      expect(
        teamTaskOrderSourceOf(_confirmed('ascending')),
        TeamTaskOrderSource.declared,
      );
      expect(
        teamTaskOrderSourceOf(_selfChecked()),
        TeamTaskOrderSource.responseSelfCheck,
      );
      expect(teamTaskOrderSourceOf(null), TeamTaskOrderSource.unknown);
      expect(
        teamTaskOrderSourceOf({'source': 'made-up'}),
        TeamTaskOrderSource.unknown,
      );
      expect(
        teamTaskOrderSourceOf({
          'version': 999,
          'creationOrder': 'confirmed',
          'direction': 'ascending',
          'source': 'response-self-check',
        }),
        TeamTaskOrderSource.unknown,
        reason: '未知版本整体不接受',
      );
    });

    test('TeamTaskBoard.fromJson：旧宿主无 order 仍可解析任务，顺序未确认', () {
      final board = TeamTaskBoard.fromJson({
        'ok': true,
        'supported': true,
        'enabled': true,
        'tasks': [
          _task('task-1', subject: '一', status: 'completed'),
          _task('task-2', subject: '二', status: 'pending'),
        ],
        'failure': '任务记录无效（缺少 id/subject 或未知状态）',
      });
      expect(board.supported, isTrue);
      expect(board.enabled, isTrue);
      expect(board.tasks.map((t) => t.id), ['task-1', 'task-2']);
      expect(board.creationOrderConfirmed, isFalse);
      expect(board.creationOrderDirection, isNull);
      expect(board.failure, isNotNull);
    });

    test('TeamTaskBoard.fromJson：版本/方向不合规一律未确认', () {
      for (final order in <Map<String, dynamic>>[
        {'version': 999, 'creationOrder': 'confirmed', 'direction': 'ascending'},
        {'creationOrder': 'confirmed', 'direction': 'ascending'},
        {'version': 1, 'creationOrder': 'confirmed'},
        {'version': 1, 'creationOrder': 'confirmed', 'direction': 'up'},
      ]) {
        final board = TeamTaskBoard.fromJson({
          'ok': true,
          'supported': true,
          'enabled': true,
          'tasks': [_task('task-1', subject: '一', status: 'pending')],
          'order': order,
        });
        expect(board.creationOrderConfirmed, isFalse, reason: '$order');
      }
      final ascending = TeamTaskBoard.fromJson({
        'ok': true,
        'supported': true,
        'enabled': true,
        'tasks': [_task('task-1', subject: '一', status: 'pending')],
        'order': _confirmed('ascending'),
      });
      expect(ascending.creationOrderDirection, TeamTaskOrderDirection.ascending);
      expect(ascending.creationOrderSource, TeamTaskOrderSource.declared);
      final selfChecked = TeamTaskBoard.fromJson({
        'ok': true,
        'supported': true,
        'enabled': true,
        'tasks': [_task('task-1', subject: '一', status: 'pending')],
        'order': _selfChecked(),
      });
      expect(
        selfChecked.creationOrderSource,
        TeamTaskOrderSource.responseSelfCheck,
      );
    });
  });

  group('界面：降级与排序', () {
    testWidgets('未确认顺序：排序禁用、提示可见、保持宿主顺序、统计仍全量', (tester) async {
      await _mount(
        tester,
        _Backend(
          tasks: [
            _task('task-1', subject: '一', status: 'pending'),
            _task('task-2', subject: '二', status: 'in_progress'),
            _task('task-10', subject: '十', status: 'completed'),
          ],
        ),
      );

      expect(
        find.byKey(const ValueKey('agent-tasks-order-unconfirmed')),
        findsOneWidget,
      );
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isFalse);
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-oldest'), isFalse);
      expect(find.text('1 已完成 · 1 进行中 · 1 待处理'), findsOneWidget);
      expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-10']);
      // 点禁用 chip 不应改序（负例）。
      await tester.tap(find.byKey(const ValueKey('agent-tasks-sort-newest')));
      await _settle(tester);
      expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-10']);
    });

    testWidgets('旧宿主（响应无 order 字段）：任务照常显示、排序禁用', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: null,
          tasks: [
            _task('task-1', subject: '一', status: 'pending'),
            _task('task-2', subject: '二', status: 'completed'),
          ],
        ),
      );
      expect(find.text('1 已完成 · 1 待处理'), findsOneWidget);
      expect(_visibleTaskIds(tester), ['task-1', 'task-2']);
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isFalse);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-unconfirmed')),
        findsOneWidget,
      );
    });

    testWidgets('未来版本 / 缺方向：禁用排序且不重排', (tester) async {
      for (final order in <Map<String, dynamic>>[
        {'version': 999, 'creationOrder': 'confirmed', 'direction': 'ascending'},
        {'version': 1, 'creationOrder': 'confirmed'},
      ]) {
        await _mount(
          tester,
          _Backend(
            order: order,
            tasks: [
              _task('task-1', subject: '一', status: 'pending'),
              _task('task-2', subject: '二', status: 'pending'),
            ],
          ),
        );
        expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isFalse,
            reason: '$order');
        expect(_visibleTaskIds(tester), ['task-1', 'task-2'], reason: '$order');
      }
    });

    testWidgets('已确认升序：默认最新在上，可切回最早在前', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: _confirmed('ascending'),
          tasks: [
            _task('task-1', subject: '一', status: 'pending'),
            _task('task-2', subject: '二', status: 'pending'),
            _task('task-10', subject: '十', status: 'pending'),
          ],
        ),
      );
      expect(
        find.byKey(const ValueKey('agent-tasks-order-unconfirmed')),
        findsNothing,
      );
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isTrue);
      expect(_sortChipSelected(tester, 'agent-tasks-sort-newest'), isTrue);
      expect(_visibleTaskIds(tester), ['task-10', 'task-2', 'task-1']);

      await tester.tap(find.byKey(const ValueKey('agent-tasks-sort-oldest')));
      await _settle(tester);
      expect(_sortChipSelected(tester, 'agent-tasks-sort-oldest'), isTrue);
      expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-10']);
    });

    testWidgets('P2：刷新失败保留旧列表时不得替换旧顺序证据', (tester) async {
      final backend = _Backend(
        order: _selfChecked(),
        tasks: [
          _task('task-1', subject: '一', status: 'pending'),
          _task('task-2', subject: '二', status: 'pending'),
          _task('task-3', subject: '三', status: 'pending'),
        ],
      );
      await _mount(tester, backend);
      expect(_visibleTaskIds(tester), ['task-3', 'task-2', 'task-1']);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-self-check')),
        findsOneWidget,
      );

      // 刷新时宿主改成 declared descending，但 listTasks 抛错 → 旧列表被保留。
      backend
        ..order = _confirmed('descending')
        ..failure = '任务记录无效（缺少 id/subject 或未知状态）';
      await tester.tap(find.byTooltip('刷新'));
      await _settle(tester);

      // 旧列表必须仍按它自己的证据（ascending self-check）渲染：最新仍在最上。
      expect(_visibleTaskIds(tester), ['task-3', 'task-2', 'task-1']);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-self-check')),
        findsOneWidget,
        reason: '来源必须还是旧列表的自核验，不能变成新响应的声明',
      );
      expect(
        find.byKey(const ValueKey('agent-tasks-order-unconfirmed')),
        findsNothing,
      );
      expect(_sortChipSelected(tester, 'agent-tasks-sort-newest'), isTrue);
      // 降级提示仍在，但顺序证据没被替换。
      expect(find.byKey(const ValueKey('agent-tasks-degraded')), findsOneWidget);
    });

    testWidgets('P2：旧列表未确认 + 新声明 + 刷新失败 → 不得变成可排序', (tester) async {
      final backend = _Backend(
        order: null,
        tasks: [
          _task('task-1', subject: '一', status: 'pending'),
          _task('task-2', subject: '二', status: 'pending'),
        ],
      );
      await _mount(tester, backend);
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isFalse);

      backend
        ..order = _confirmed('descending')
        ..failure = '任务记录无效（缺少 id/subject 或未知状态）';
      await tester.tap(find.byTooltip('刷新'));
      await _settle(tester);

      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isFalse);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-unconfirmed')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('agent-tasks-order-self-check')),
        findsNothing,
      );
      expect(_visibleTaskIds(tester), ['task-1', 'task-2']);
    });

    testWidgets('成功刷新：按新响应的顺序证据更新（对照）', (tester) async {
      final backend = _Backend(
        order: null,
        tasks: [
          _task('task-1', subject: '一', status: 'pending'),
          _task('task-2', subject: '二', status: 'pending'),
        ],
      );
      await _mount(tester, backend);
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isFalse);

      backend
        ..order = _confirmed('descending')
        ..tasks = [
          _task('task-3', subject: '三', status: 'pending'),
          _task('task-2', subject: '二', status: 'pending'),
          _task('task-1', subject: '一', status: 'pending'),
        ];
      await tester.tap(find.byTooltip('刷新'));
      await _settle(tester);

      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isTrue);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-self-check')),
        findsNothing,
        reason: 'declared 来源不显示自核验说明',
      );
      // 宿主最新在前（descending），默认“最新在前”即宿主顺序。
      expect(_visibleTaskIds(tester), ['task-3', 'task-2', 'task-1']);
      await tester.tap(find.byKey(const ValueKey('agent-tasks-sort-oldest')));
      await _settle(tester);
      expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-3']);
    });

    testWidgets('响应自核验来源：可排序并明示依据不是宿主显式能力', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: _selfChecked(),
          tasks: [
            _task('task-1', subject: '一', status: 'pending'),
            _task('task-2', subject: '二', status: 'pending'),
            _task('task-10', subject: '十', status: 'pending'),
          ],
        ),
      );
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isTrue);
      expect(_sortChipSelected(tester, 'agent-tasks-sort-newest'), isTrue);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-self-check')),
        findsOneWidget,
      );
      expect(find.text('顺序依据宿主任务 ID 单调性核验，非宿主显式能力声明'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-unconfirmed')),
        findsNothing,
      );
      expect(_visibleTaskIds(tester), ['task-10', 'task-2', 'task-1']);
      await tester.tap(find.byKey(const ValueKey('agent-tasks-sort-oldest')));
      await _settle(tester);
      expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-10']);
    });

    testWidgets('宿主显式声明来源：可排序且不显示自核验说明', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: _confirmed('ascending'),
          tasks: [
            _task('task-1', subject: '一', status: 'pending'),
            _task('task-2', subject: '二', status: 'pending'),
          ],
        ),
      );
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isTrue);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-self-check')),
        findsNothing,
      );
      expect(_visibleTaskIds(tester), ['task-2', 'task-1']);
    });

    testWidgets('来源未知但契约完整：可排序，且不谎称自核验', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: {
            'version': 1,
            'creationOrder': 'confirmed',
            'direction': 'ascending',
          },
          tasks: [
            _task('task-1', subject: '一', status: 'pending'),
            _task('task-2', subject: '二', status: 'pending'),
          ],
        ),
      );
      expect(_sortChipEnabled(tester, 'agent-tasks-sort-newest'), isTrue);
      expect(
        find.byKey(const ValueKey('agent-tasks-order-self-check')),
        findsNothing,
      );
      expect(_visibleTaskIds(tester), ['task-2', 'task-1']);
    });

    testWidgets('已确认降序（宿主最新在前）：默认最新在上即宿主顺序', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: _confirmed('descending'),
          tasks: [
            _task('task-3', subject: '三', status: 'pending'),
            _task('task-2', subject: '二', status: 'pending'),
            _task('task-1', subject: '一', status: 'pending'),
          ],
        ),
      );
      expect(_visibleTaskIds(tester), ['task-3', 'task-2', 'task-1']);
      await tester.tap(find.byKey(const ValueKey('agent-tasks-sort-oldest')));
      await _settle(tester);
      expect(_visibleTaskIds(tester), ['task-1', 'task-2', 'task-3']);
    });

    testWidgets('筛选：四状态与两种排序组合不丢任务、统计不变', (tester) async {
      await _mount(
        tester,
        _Backend(order: _confirmed('ascending'), tasks: _mixedTasks()),
      );
      const summary = '2 已完成 · 1 进行中 · 1 待处理';
      expect(find.text(summary), findsOneWidget);

      // 默认「全部 + 最新在上」。
      expect(_visibleTaskIds(tester), ['task-10', 'task-3', 'task-2', 'task-1']);

      final expected = <String, List<String>>{
        'all': ['task-10', 'task-3', 'task-2', 'task-1'],
        'pending': ['task-3'],
        'in_progress': ['task-2'],
        'completed': ['task-10', 'task-1'],
      };
      final oldest = <String, List<String>>{
        'all': ['task-1', 'task-2', 'task-3', 'task-10'],
        'pending': ['task-3'],
        'in_progress': ['task-2'],
        'completed': ['task-1', 'task-10'],
      };
      for (final sort in ['newest', 'oldest']) {
        if (sort == 'oldest') {
          await tester.tap(
            find.byKey(const ValueKey('agent-tasks-sort-oldest')),
          );
          await _settle(tester);
        }
        for (final entry in (sort == 'newest' ? expected : oldest).entries) {
          await tester.tap(
            find.byKey(ValueKey('agent-tasks-filter-${entry.key}')),
          );
          await _settle(tester);
          expect(
            _visibleTaskIds(tester),
            entry.value,
            reason: '$sort × ${entry.key}',
          );
          // 统计永远是全量口径，不随筛选变化。
          expect(find.text(summary), findsOneWidget, reason: '${entry.key} 统计');
        }
      }
    });

    testWidgets('筛选空态：明确反馈并可一键恢复全部', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: _confirmed('ascending'),
          tasks: [
            _task('task-1', subject: '一', status: 'pending'),
            _task('task-2', subject: '二', status: 'in_progress'),
          ],
        ),
      );
      await tester.tap(
        find.byKey(const ValueKey('agent-tasks-filter-completed')),
      );
      await _settle(tester);
      expect(
        find.byKey(const ValueKey('agent-tasks-filter-empty')),
        findsOneWidget,
      );
      expect(find.text('当前筛选没有任务'), findsOneWidget);
      expect(_visibleTaskIds(tester), isEmpty);
      await tester.tap(find.byKey(const ValueKey('agent-tasks-filter-reset')));
      await _settle(tester);
      expect(_visibleTaskIds(tester).length, 2);
      expect(find.text('1 进行中 · 1 待处理'), findsOneWidget);
    });

    testWidgets('被依赖阻塞的 pending：出现在待处理筛选，行内仍标「被依赖阻塞」', (tester) async {
      await _mount(
        tester,
        _Backend(
          order: _confirmed('ascending'),
          tasks: [
            _task('task-1', subject: '一', status: 'completed'),
            _task(
              'task-2',
              subject: '阻塞待处理',
              status: 'pending',
              blockedBy: ['task-1'],
            ),
          ],
        ),
      );
      await tester.tap(
        find.byKey(const ValueKey('agent-tasks-filter-pending')),
      );
      await _settle(tester);
      expect(_visibleTaskIds(tester), ['task-2']);
      expect(find.text('被依赖阻塞'), findsOneWidget);
      // 统计中仍是 1 待处理（全量口径）。
      expect(find.text('1 已完成 · 1 待处理'), findsOneWidget);
    });

    testWidgets('偏好跨主会话共享且重开面板仍生效', (tester) async {
      final backend = _Backend(
        order: _confirmed('ascending'),
        tasks: [
          _task('task-1', subject: '一', status: 'completed'),
          _task('task-2', subject: '二', status: 'pending'),
        ],
      );
      await _mount(tester, backend);
      await tester.tap(
        find.byKey(const ValueKey('agent-tasks-filter-completed')),
      );
      await _settle(tester);
      await tester.tap(find.byKey(const ValueKey('agent-tasks-sort-oldest')));
      await _settle(tester);
      expect(_visibleTaskIds(tester), ['task-1']);

      // 换一个主会话、复用同一份 SharedPreferences（不重置）= 同一台手机。
      await _mount(tester, backend, resetPrefs: false, sessionId: 'other-root');
      await tester.tap(
        find.byKey(const ValueKey('agent-tab-tasks')),
        warnIfMissed: false,
      );
      await _settle(tester);
      expect(_sortChipSelected(tester, 'agent-tasks-sort-oldest'), isTrue);
      expect(_visibleTaskIds(tester), ['task-1']);
      expect(find.text('1 已完成 · 1 待处理'), findsOneWidget);
    });

    testWidgets('320 宽 / 1.5 倍字号与大字号 2.0×：控件不溢出且可操作', (tester) async {
      for (final configuration in const [
        (Size(320, 640), 1.5),
        (Size(390, 844), 2.0),
      ]) {
        await _mount(
          tester,
          _Backend(
            tasks: [
              _task(
                'task-1',
                subject: '这是一个非常长的任务标题，用于验证排序与筛选控件换行后的布局',
                status: 'pending',
              ),
              _task('task-2', subject: '二', status: 'completed'),
            ],
          ),
          size: configuration.$1,
          textScaler: TextScaler.linear(configuration.$2),
        );
        expect(tester.takeException(), isNull, reason: '${configuration.$1}');
        expect(
          find.byKey(const ValueKey('agent-tasks-controls')),
          findsOneWidget,
        );
        expect(
          find.byKey(const ValueKey('agent-tasks-order-unconfirmed')),
          findsOneWidget,
        );
        // 大字号下筛选仍可点，空态可恢复。
        await tester.tap(
          find.byKey(const ValueKey('agent-tasks-filter-in_progress')),
        );
        await _settle(tester);
        expect(tester.takeException(), isNull);
        expect(
          find.byKey(const ValueKey('agent-tasks-filter-empty')),
          findsOneWidget,
        );
      }
    });
  });
}
