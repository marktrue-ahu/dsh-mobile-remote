// issue #203：图内切档后「筛选按钮」与实际数据模式不一致的回归。
//
// 覆盖：
// - 5 → 不限（宿主支持 graphAll）：走 openAllGraph / all 数据，隐藏筛选按钮；
// - 不限 → 10：恢复选择集与筛选按钮，数据按选择集重载；
// - 宿主有 tips/POST 但无 graphAll：不限仍是选择集，不崩，并明确说明；
// - 真旧宿主（无 tips/POST）：只运行时降级 5，不写全局偏好；重连新宿主自动 all；
// - controller 未显式传档位时使用生产默认（不限）。

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/git_browser_controller.dart';
import 'package:dsh_mobile_app/git_graph_prefs.dart';
import 'package:dsh_mobile_app/git_models.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/screens/git_browser_sheet.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _allCaps = GitReadCapabilities(
  available: true,
  features: {'graph': true, 'refsDetail': true},
  graphTipsMax: 128,
  graphTipsGetMax: 32,
  graphAllPageSize: 16,
  graphAllMaxRefs: 4096,
  graphAllMaxScan: 5000,
);

/// 有 POST tips 能力、但没有 graphAll 的阶段旧宿主（unlimited 选择集可用）。
const _postNoAllCaps = GitReadCapabilities(
  available: true,
  features: {'graph': true},
  graphTipsMax: 128,
  graphTipsGetMax: 32,
);

/// 真正旧宿主：无 graphTips/POST，也无 graphAll（运行时降级为 5）。
const _trueLegacyCaps = GitReadCapabilities(
  available: true,
  features: {'graph': true},
);

const _repo = GitRepository(
  repositoryId: 'repo',
  name: 'repo',
  headOid: 'oid-0',
  currentBranch: 'refs/heads/b0',
);

List<GitBranch> _branches() => [
  for (var i = 0; i < 6; i++)
    GitBranch(
      name: 'refs/heads/b$i',
      displayName: 'b$i',
      oid: 'oid-$i',
      kind: 'local',
      current: i == 0,
    ),
];

GitGraphPage _page({
  required String snapshotId,
  required bool all,
  String? focus,
}) => GitGraphPage(
  snapshotId: snapshotId,
  all: all,
  focusOid: focus,
  pageSize: all ? 16 : null,
  commits: [
    for (var i = 0; i < 4; i++)
      GitCommitSummary(
        oid: 'c$i',
        parents: i == 3 ? const [] : ['c${i + 1}'],
        subject: 'commit $i',
      ),
  ],
);

class _SwitchApi implements GitReadApi, GitGraphPostApi, GitGraphAllApi {
  _SwitchApi({this.caps = _allCaps});

  final GitReadCapabilities caps;
  int allCalls = 0;
  int graphCalls = 0;

  @override
  Future<GitReadCapabilities> capabilities(String sessionId) async => caps;

  @override
  Future<GitRepository> repository(String sessionId) async => _repo;

  @override
  Future<List<GitBranch>> branches(
    String sessionId,
    String repositoryId,
  ) async => _branches();

  @override
  Future<GitGraphPage> graph(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    graphCalls++;
    return _page(snapshotId: 'selection', all: false);
  }

  @override
  Future<GitGraphPage> graphPost(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) {
    graphCalls++;
    return Future.value(_page(snapshotId: 'selection', all: false));
  }

  @override
  Future<GitGraphPage> graphAll(
    String sessionId,
    String repositoryId, {
    required bool all,
    String? focus,
    String? snapshotId,
    String? cursor,
    int limit = 16,
    Duration timeout = const Duration(seconds: 35),
  }) async {
    allCalls++;
    return _page(snapshotId: 'all', all: true, focus: focus);
  }

  @override
  Future<GitCommitDetails> commitDetails(
    String sessionId,
    String repositoryId,
    String oid, {
    String? filesCursor,
    int filesLimit = 100,
  }) async => GitCommitDetails(oid: oid);

  @override
  Future<GitWorktreeSnapshot> worktree(
    String sessionId,
    String repositoryId,
  ) async => const GitWorktreeSnapshot(repositoryId: 'repo', snapshotId: 'wt');

  @override
  Future<GitFilePreview> preview(
    String sessionId,
    String repositoryId, {
    required String kind,
    required String path,
    String? snapshotId,
    String? oid,
  }) async =>
      GitFilePreview(repositoryId: repositoryId, kind: kind, path: path);

  @override
  Future<GitFileList> files(
    String sessionId,
    String repositoryId, {
    String? q,
    int limit = 200,
  }) async => const GitFileList();

  @override
  Future<GitFileHistoryPage> fileHistory(
    String sessionId,
    String repositoryId, {
    required String path,
    String? cursor,
    int limit = 20,
  }) async => const GitFileHistoryPage();
}

Future<
  ({GitBrowserController controller, AppStore store, ScrollController scroll})
>
_mountSheet(
  WidgetTester tester,
  _SwitchApi api, {
  GitGraphBranchLimit? limit,
  AppStore? store,
}) async {
  final controller = GitBrowserController(
    api,
    // 传 null 时使用 controller 的生产默认档位（issue #203：不限）。
    branchLimit: limit ?? GitGraphBranchLimit.fallback,
  );
  final resolvedStore =
      store ?? (AppStore()..gitGraphBranchLimit = controller.branchLimit);
  final scroll = ScrollController();
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  addTearDown(scroll.dispose);
  addTearDown(controller.dispose);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: GitBrowserSheet(
          controller: controller,
          scrollController: scroll,
          tabs: const ['graph'],
          store: resolvedStore,
        ),
      ),
    ),
  );
  await controller.open('session-a');
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
  return (controller: controller, store: resolvedStore, scroll: scroll);
}

Future<void> _openFilter(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('git-graph-filter')));
  await tester.pumpAndSettle();
}

void main() {
  setUp(() => L10n.lang = 'en');
  tearDown(() => L10n.lang = 'zh');

  testWidgets('5 → 不限：进入 all 模式、筛选按钮消失，不再只是选择集重载', (tester) async {
    final api = _SwitchApi();
    final mounted = await _mountSheet(
      tester,
      api,
      limit: GitGraphBranchLimit.five,
    );
    final controller = mounted.controller;
    expect(controller.branchLimit, GitGraphBranchLimit.five);
    expect(find.byKey(const Key('git-graph-filter')), findsOneWidget);

    // 选满 5 档（b0 在打开时默认选中）。
    for (var i = 1; i < 5; i++) {
      await controller.toggleGraphBranch(_branches()[i]);
    }
    await tester.pump();
    expect(controller.state.selectedBranches, hasLength(5));
    expect(controller.graphAllMode, isFalse);

    // 第 6 个触发「已达上限」快捷改档，切到不限。
    await _openFilter(tester);
    final pickerScroll = find.descendant(
      of: find.byKey(const Key('git-graph-branch-list')),
      matching: find.byType(Scrollable),
    );
    final sixth = find.byKey(const Key('git-filter-refs/heads/b5'));
    await tester.scrollUntilVisible(sixth, 80, scrollable: pickerScroll);
    await tester.tap(sixth);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('git-graph-limit-unlimited')), findsOneWidget);
    await tester.tap(find.byKey(const Key('git-graph-limit-unlimited')));
    await tester.pumpAndSettle();

    expect(controller.branchLimit, GitGraphBranchLimit.unlimited);
    expect(controller.graphAllMode, isTrue, reason: '切不限后必须进入 all 数据模式');
    expect(
      controller.state.selectedBranches,
      hasLength(5),
      reason: '进入 all 模式后不再补选触发改档的第 6 个分支',
    );
    expect(api.allCalls, 1);
    expect(mounted.store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    expect(find.byKey(const Key('git-graph-all-label')), findsOneWidget);
    expect(find.byKey(const Key('git-graph-filter')), findsNothing);
    expect(find.byKey(const Key('git-graph-all-unsupported')), findsNothing);
  });

  testWidgets('不限 → 10：恢复选择集与筛选按钮', (tester) async {
    final api = _SwitchApi();
    final mounted = await _mountSheet(
      tester,
      api,
      limit: GitGraphBranchLimit.unlimited,
    );
    final controller = mounted.controller;
    // 打开面板即自动 all（issue #93）。
    expect(controller.graphAllMode, isTrue);
    expect(find.byKey(const Key('git-graph-filter')), findsNothing);
    final selectionBefore = controller.state.selectedBranches
        .map((branch) => branch.name)
        .toList();
    expect(selectionBefore, isNotEmpty);
    final graphCallsBefore = api.graphCalls;

    controller.setBranchLimit(GitGraphBranchLimit.ten);
    await tester.pumpAndSettle();

    expect(controller.branchLimit, GitGraphBranchLimit.ten);
    expect(controller.graphAllMode, isFalse);
    expect(api.graphCalls, greaterThan(graphCallsBefore), reason: '按选择集重载');
    expect(find.byKey(const Key('git-graph-filter')), findsOneWidget);
    expect(find.byKey(const Key('git-graph-all-label')), findsNothing);
    expect(
      controller.state.selectedBranches.map((branch) => branch.name).toList(),
      selectionBefore,
      reason: '切换档位保留选择集',
    );
  });

  testWidgets('旧宿主无 graphAll：默认不限仍走选择集、不崩且明确说明', (tester) async {
    final api = _SwitchApi(caps: _postNoAllCaps);
    final mounted = await _mountSheet(tester, api);
    final controller = mounted.controller;

    // controller 未显式传档位 → 生产默认不限。
    expect(controller.branchLimit, GitGraphBranchLimit.unlimited);
    expect(controller.supportsAllGraph, isFalse);
    expect(controller.graphAllMode, isFalse);
    expect(api.allCalls, 0);
    expect(find.byKey(const Key('git-graph-filter')), findsOneWidget);
    expect(find.byKey(const Key('git-graph-all-unsupported')), findsOneWidget);
    expect(
      find.text(
        'This desktop does not support all-branch graphs; showing up to 128 selected branches for now',
      ),
      findsOneWidget,
    );
    expect(mounted.store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    expect(tester.takeException(), isNull);

    // 5 → 不限（旧宿主）仍保持选择集，不尝试 all。
    controller.setBranchLimit(GitGraphBranchLimit.five);
    await tester.pump();
    controller.setBranchLimit(GitGraphBranchLimit.unlimited);
    await tester.pump();
    expect(controller.branchLimit, GitGraphBranchLimit.unlimited);
    expect(controller.graphAllMode, isFalse);
    expect(api.allCalls, 0);
    expect(find.byKey(const Key('git-graph-filter')), findsOneWidget);
    expect(find.byKey(const Key('git-graph-all-unsupported')), findsOneWidget);
  });

  testWidgets('真旧宿主（无 graphTips/POST）：只运行时降级 5，不写全局偏好', (tester) async {
    SharedPreferences.setMockInitialValues({
      GitGraphPrefs.limitKey: 'unlimited',
    });
    final store = AppStore();
    await store.loadPrefs();
    L10n.lang = 'en'; // loadPrefs 会按偏好语言重置，测试固定英文文案。
    final api = _SwitchApi(caps: _trueLegacyCaps);
    final mounted = await _mountSheet(tester, api, store: store);
    final controller = mounted.controller;

    // 运行时选择集降级到 5，但用户偏好仍是「不限」。
    expect(controller.branchLimit, GitGraphBranchLimit.five);
    expect(controller.effectiveSelectionCap, 5);
    expect(mounted.store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    final prefs = await SharedPreferences.getInstance();
    expect(
      prefs.getString(GitGraphPrefs.limitKey),
      'unlimited',
      reason: '旧宿主不得把全局偏好写回 5（issue #210）',
    );
    expect(api.allCalls, 0);
    expect(find.byKey(const Key('git-graph-filter')), findsOneWidget);
    expect(find.byKey(const Key('git-graph-all-unsupported')), findsOneWidget);
    expect(
      tester
          .widget<Text>(find.byKey(const Key('git-graph-all-unsupported')))
          .data,
      'This desktop does not support all-branch graphs; showing up to 5 selected branches for now',
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('旧宿主降级后重连支持 graphAll 的新宿主：自动进入 all 模式', (tester) async {
    SharedPreferences.setMockInitialValues({
      GitGraphPrefs.limitKey: 'unlimited',
    });
    final store = AppStore();
    await store.loadPrefs();
    L10n.lang = 'en';

    final oldApi = _SwitchApi(caps: _trueLegacyCaps);
    final oldMounted = await _mountSheet(tester, oldApi, store: store);
    expect(oldMounted.controller.branchLimit, GitGraphBranchLimit.five);
    expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);

    // 断开旧宿主：卸载 sheet（新连接由新 controller/sheet 承载同一全局偏好）。
    await tester.pumpWidget(const SizedBox());
    await tester.pumpAndSettle();

    final newApi = _SwitchApi();
    final newMounted = await _mountSheet(tester, newApi, store: store);
    await tester.pumpAndSettle();
    expect(newMounted.controller.branchLimit, GitGraphBranchLimit.unlimited);
    expect(newMounted.controller.graphAllMode, isTrue);
    expect(newApi.allCalls, 1);
    expect(find.byKey(const Key('git-graph-filter')), findsNothing);
    expect(find.byKey(const Key('git-graph-all-label')), findsOneWidget);
    expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
  });
}
