// GitLab #203：Git 分支图上限默认改为「不限制」，并对老用户做一次性重置迁移。
//
// 与 #194 语音方式迁移同一模式：
// - `dsh_mr_git_graph_branch_limit` = 档位偏好（'5' / '10' / 'unlimited'），与
//   `AppStore._kGitGraphBranchLimit` 同一个 key（该 key 不按连接档案分命名空间）；
// - `git_graph_limit_default_unlimited_migrated_v1` = 一次性迁移标记；标记存在后
//   [ensureDefaultUnlimitedMigration] 永远 no-op，因此用户迁移后手动改回 5/10 不会被覆盖；
// - 迁移先写 `'unlimited'`、后落标记：中途崩溃时下次启动重跑，结果仍是 unlimited（幂等）；
// - 进程内并发调用通过静态队列串行，flag 在真正写入前检查，保证只写一次。
import 'package:shared_preferences/shared_preferences.dart';

import 'git_models.dart';

class GitGraphPrefs {
  /// 与 `AppStore` 的 `_kGitGraphBranchLimit` 保持一致（SharedPreferences 全局 key）。
  static const String limitKey = 'dsh_mr_git_graph_branch_limit';

  /// GitLab #203 一次性迁移标记：独立 key，与档位偏好分开。
  static const String migrationKey =
      'git_graph_limit_default_unlimited_migrated_v1';

  /// 迁移串行队列：同一进程内多个调用方并发触发时按序执行。
  static Future<void> _migrationQueue = Future<void>.value();

  const GitGraphPrefs();

  /// **一次性、幂等**地把已保存的档位重置为「不限」。
  ///
  /// 由 App 启动入口（`main()`）在读取偏好前调用一次；返回 `true` 表示本次确实
  /// 执行了迁移（供启动日志与测试断言）。迁移只写一次，之后用户手动切换档位由
  /// `AppStore.setGitGraphBranchLimit` 持久化，不会被再次覆盖。
  Future<bool> ensureDefaultUnlimitedMigration() {
    final run = _migrationQueue.then((_) => _runDefaultUnlimitedMigration());
    _migrationQueue = run.then<void>(
      (_) {},
      onError: (Object error, StackTrace stack) {},
    );
    return run;
  }

  Future<bool> _runDefaultUnlimitedMigration() async {
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getBool(migrationKey) == true) return false;
    await prefs.setString(limitKey, GitGraphBranchLimit.unlimited.storageValue);
    // 先改档位、后落标记：若中途崩溃，下次启动会重跑（结果仍是不限，幂等）。
    await prefs.setBool(migrationKey, true);
    return true;
  }
}
