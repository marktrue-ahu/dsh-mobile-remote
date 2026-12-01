// GitLab #180：任务板筛选/排序偏好与纯函数投影。
//
// 设计约束（来自 issue 评论 4236 + 架构发现）：
// - 首次默认“最新在上 / 全部”。只有宿主显式声明 creationOrder=confirmed 时，
//   “最新在上”才代表真实创建顺序；unconfirmed 时保留宿主顺序，排序控件禁用，
//   不按 task-1/task-10/task-2 或数组索引猜创建时间。
// - 偏好按“同一手机、不同主会话”共享：使用非会话作用域的 SharedPreferences key。
// - 筛选只影响列表；统计始终由全部任务计算。

import 'package:shared_preferences/shared_preferences.dart';

import 'team_tasks.dart';

enum TeamTaskFilter { all, pending, inProgress, completed }

enum TeamTaskSort { newestFirst, oldestFirst }

class TeamTaskPrefs {
  const TeamTaskPrefs({
    this.filter = TeamTaskFilter.all,
    this.sort = TeamTaskSort.newestFirst,
  });

  final TeamTaskFilter filter;
  final TeamTaskSort sort;

  TeamTaskPrefs copyWith({TeamTaskFilter? filter, TeamTaskSort? sort}) =>
      TeamTaskPrefs(filter: filter ?? this.filter, sort: sort ?? this.sort);

  static TeamTaskFilter filterOf(String? raw) => switch (raw) {
    'pending' => TeamTaskFilter.pending,
    'in_progress' => TeamTaskFilter.inProgress,
    'completed' => TeamTaskFilter.completed,
    _ => TeamTaskFilter.all,
  };

  static TeamTaskSort sortOf(String? raw) => raw == 'oldestFirst'
      ? TeamTaskSort.oldestFirst
      : TeamTaskSort.newestFirst;

  static String filterKey(TeamTaskFilter filter) => switch (filter) {
    TeamTaskFilter.all => 'all',
    TeamTaskFilter.pending => 'pending',
    TeamTaskFilter.inProgress => 'in_progress',
    TeamTaskFilter.completed => 'completed',
  };

  static String sortKey(TeamTaskSort sort) => switch (sort) {
    TeamTaskSort.newestFirst => 'newestFirst',
    TeamTaskSort.oldestFirst => 'oldestFirst',
  };

  /// #180：跨主会话共享的偏好键（不带 sessionId）。损坏值回退默认，不抛错。
  static const filterPrefKey = 'dsh_mr_team_task_filter_v1';
  static const sortPrefKey = 'dsh_mr_team_task_sort_v1';

  static Future<TeamTaskPrefs> load() async {
    final prefs = await SharedPreferences.getInstance();
    return TeamTaskPrefs(
      filter: filterOf(prefs.getString(filterPrefKey)),
      sort: sortOf(prefs.getString(sortPrefKey)),
    );
  }

  Future<void> save() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(filterPrefKey, filterKey(filter));
    await prefs.setString(sortPrefKey, sortKey(sort));
  }
}

/// #180：筛选只过滤展示列表，统计永远基于 [all]（含被依赖阻塞的 pending）。
List<TeamTask> filterTeamTasks(List<TeamTask> all, TeamTaskFilter filter) =>
    switch (filter) {
      TeamTaskFilter.all => List.unmodifiable(all),
      TeamTaskFilter.pending => List.unmodifiable(
        all.where((task) => task.status == TeamTaskStatus.pending),
      ),
      TeamTaskFilter.inProgress => List.unmodifiable(
        all.where((task) => task.status == TeamTaskStatus.inProgress),
      ),
      TeamTaskFilter.completed => List.unmodifiable(
        all.where((task) => task.status == TeamTaskStatus.completed),
      ),
    };

/// #180：只在真实创建顺序被确认时改变展示顺序；否则保持宿主顺序。
///
/// 不从 ID 格式或旧宿主数组推断先后。`newestFirst` 对已确认顺序做反转，
/// `oldestFirst` 保持宿主升序（DSH 已确认时 listTasks 为创建升序）。
List<TeamTask> applyTeamTaskSort(
  List<TeamTask> tasks, {
  required bool creationOrderConfirmed,
  required TeamTaskSort sort,
}) {
  if (!creationOrderConfirmed) return List.unmodifiable(tasks);
  if (sort == TeamTaskSort.newestFirst) {
    return List.unmodifiable(tasks.reversed);
  }
  return List.unmodifiable(tasks);
}
