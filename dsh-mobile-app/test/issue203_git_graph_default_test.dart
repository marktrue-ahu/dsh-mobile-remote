// issue #203：分支图上限默认「不限」+ 老用户一次性迁移。
//
// 覆盖：
// - 默认值：fallback / 未知存储值回 unlimited，显式 '5'/'10'/'unlimited' 稳定解析；
// - AppStore 未保存偏好 → unlimited；
// - 迁移：首次写入 unlimited 并落独立 flag，二次 no-op；
// - 老用户已保存 5/10 → 迁移一次重置为 unlimited；
// - 迁移后用户手动改回 5/10：重启与再次迁移都不得覆盖；
// - 并发调用同一进程内串行，只执行一次迁移。

import 'package:dsh_mobile_app/git_graph_prefs.dart';
import 'package:dsh_mobile_app/git_models.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('默认值（issue #203）', () {
    test('fallback/未知值 → unlimited；显式档位稳定解析', () {
      expect(GitGraphBranchLimit.fallback, GitGraphBranchLimit.unlimited);
      expect(
        GitGraphBranchLimit.fromStorage(null),
        GitGraphBranchLimit.unlimited,
      );
      expect(
        GitGraphBranchLimit.fromStorage('99'),
        GitGraphBranchLimit.unlimited,
      );
      expect(
        GitGraphBranchLimit.fromStorage(''),
        GitGraphBranchLimit.unlimited,
      );
      expect(GitGraphBranchLimit.fromStorage('5'), GitGraphBranchLimit.five);
      expect(GitGraphBranchLimit.fromStorage('10'), GitGraphBranchLimit.ten);
      expect(
        GitGraphBranchLimit.fromStorage('unlimited'),
        GitGraphBranchLimit.unlimited,
      );
    });

    test('AppStore 无已保存偏好 → 默认不限', () async {
      final store = AppStore();
      await store.loadPrefs();
      expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
      expect(
        GitGraphBranchLimit.fromStorage(null),
        GitGraphBranchLimit.unlimited,
      );
    });
  });

  group('一次性迁移（issue #203）', () {
    test('首次执行写 unlimited + flag；二次调用 no-op', () async {
      final first = await const GitGraphPrefs()
          .ensureDefaultUnlimitedMigration();
      expect(first, isTrue);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(GitGraphPrefs.limitKey), 'unlimited');
      expect(prefs.getBool(GitGraphPrefs.migrationKey), isTrue);

      final second = await const GitGraphPrefs()
          .ensureDefaultUnlimitedMigration();
      expect(second, isFalse);
      expect(prefs.getString(GitGraphPrefs.limitKey), 'unlimited');
    });

    test('老用户已保存 10 → 迁移重置为不限，AppStore 读到不限', () async {
      SharedPreferences.setMockInitialValues({GitGraphPrefs.limitKey: '10'});
      final migrated = await const GitGraphPrefs()
          .ensureDefaultUnlimitedMigration();
      expect(migrated, isTrue);

      final store = AppStore();
      await store.loadPrefs();
      expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    });

    test('迁移后用户改回 10：重启与再次迁移都不覆盖', () async {
      SharedPreferences.setMockInitialValues({GitGraphPrefs.limitKey: '5'});
      expect(
        await const GitGraphPrefs().ensureDefaultUnlimitedMigration(),
        isTrue,
      );

      // 迁移后的用户主动选择。
      final store = AppStore();
      await store.loadPrefs();
      expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
      await store.setGitGraphBranchLimit(GitGraphBranchLimit.ten);

      // 再次启动：迁移 no-op，偏好仍是用户选择的 10。
      expect(
        await const GitGraphPrefs().ensureDefaultUnlimitedMigration(),
        isFalse,
      );
      final restored = AppStore();
      await restored.loadPrefs();
      expect(restored.gitGraphBranchLimit, GitGraphBranchLimit.ten);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(GitGraphPrefs.limitKey), '10');

      // 用户再改回 5：后续重启/迁移同样保留。
      await restored.setGitGraphBranchLimit(GitGraphBranchLimit.five);
      expect(
        await const GitGraphPrefs().ensureDefaultUnlimitedMigration(),
        isFalse,
      );
      final restoredFive = AppStore();
      await restoredFive.loadPrefs();
      expect(restoredFive.gitGraphBranchLimit, GitGraphBranchLimit.five);
      expect(prefs.getString(GitGraphPrefs.limitKey), '5');
    });

    test('flag 已存在时即使偏好是 5 也不覆盖（幂等保护）', () async {
      SharedPreferences.setMockInitialValues({
        GitGraphPrefs.limitKey: '5',
        GitGraphPrefs.migrationKey: true,
      });
      expect(
        await const GitGraphPrefs().ensureDefaultUnlimitedMigration(),
        isFalse,
      );
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(GitGraphPrefs.limitKey), '5');
    });

    test('并发调用按序执行，只迁移一次', () async {
      final results = await Future.wait([
        for (var i = 0; i < 8; i++)
          const GitGraphPrefs().ensureDefaultUnlimitedMigration(),
      ]);
      expect(results.where((migrated) => migrated).length, 1);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(GitGraphPrefs.limitKey), 'unlimited');
      expect(prefs.getBool(GitGraphPrefs.migrationKey), isTrue);

      final again = await Future.wait([
        for (var i = 0; i < 4; i++)
          const GitGraphPrefs().ensureDefaultUnlimitedMigration(),
      ]);
      expect(again, everyElement(isFalse));
    });
  });
}
