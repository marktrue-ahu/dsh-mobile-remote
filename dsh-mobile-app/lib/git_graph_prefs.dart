// GitLab #203：Git 分支图上限默认改为「不限制」，并对老用户做一次性重置迁移。
//
// 与 #194 语音方式迁移同一模式：
// - `dsh_mr_git_graph_branch_limit` = 档位偏好（'5' / '10' / 'unlimited'），与
//   `AppStore._kGitGraphBranchLimit` 同一个 key（该 key 不按连接档案分命名空间）；
// - `git_graph_limit_default_unlimited_migrated_v1` = 一次性迁移标记；标记存在后
//   [ensureDefaultUnlimitedMigration] 永远 no-op，因此用户迁移后手动改回 5/10 不会被覆盖；
// - 迁移先写 `'unlimited'`、后落标记：中途崩溃时下次启动重跑，结果仍是 unlimited（幂等）；
// - 进程内并发调用通过静态队列串行，flag 在真正写入前检查，保证只写一次。
import 'git_models.dart';
import 'prefs_migration.dart';

class GitGraphPrefs {
  /// 与 `AppStore` 的 `_kGitGraphBranchLimit` 保持一致（SharedPreferences 全局 key）。
  static const String limitKey = 'dsh_mr_git_graph_branch_limit';

  /// GitLab #203 一次性迁移标记：独立 key，与档位偏好分开。
  static const String migrationKey =
      'git_graph_limit_default_unlimited_migrated_v1';

  /// 迁移串行队列：同一进程内多个调用方并发触发时按序执行。
  static Future<void> _migrationQueue = Future<void>.value();

  /// [store] 仅供测试注入持久层替身（模拟写入失败）；生产代码用默认值。
  const GitGraphPrefs({PrefsStore? store})
    // ignore: prefer_initializing_formals —— 公开参数名 store 与私有字段 _store 不能同名
    : _store = store;

  final PrefsStore? _store;

  Future<PrefsStore> _openStore() async =>
      _store ?? await SharedPreferencesStore.open();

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
    final store = await _openStore();
    // 先改档位、校验写入结果、成功后才落标记：值写失败时不落 flag，下次启动重试
    // （#208；写入成功但崩溃时同样重跑，结果仍是不限，幂等）。
    return writeValueThenFlag(
      store: store,
      valueKey: limitKey,
      value: GitGraphBranchLimit.unlimited.storageValue,
      flagKey: migrationKey,
    );
  }
}
