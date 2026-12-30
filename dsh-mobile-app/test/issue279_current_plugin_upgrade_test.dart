// #279：恢复 App 插件管理页升级当前连接插件（强确认 → 断线→10s 重连→版本核对）。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/plugin_inventory.dart';
import 'package:dsh_mobile_app/screens/current_plugin_upgrade.dart';
import 'package:dsh_mobile_app/screens/plugin_inventory_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class TestClock {
  DateTime value;
  TestClock([DateTime? start]) : value = start ?? DateTime.utc(2026, 1, 1);
  DateTime now() => value;
  void advance(Duration duration) => value = value.add(duration);
}

PluginVersionCheck listed(String latest) => PluginVersionCheck(
  status: 'listed',
  installedVersion: '1.0.0',
  answeredRegistry: 'https://registry.npmjs.org/',
  versions: [PluginVersionInfo(version: latest)],
);

PluginOperation operation({
  String opId = 'op-1',
  String action = 'update',
  String name = 'dsh-mobile-remote',
  String status = 'running',
  bool restartRequired = false,
  String errorCode = '',
}) => PluginOperation(
  opId: opId,
  action: action,
  name: name,
  status: status,
  restartRequired: restartRequired,
  errorCode: errorCode,
);

PluginInfo currentPlugin({
  String name = 'dsh-mobile-remote',
  String version = '1.0.0',
  bool canUpdate = true,
  bool current = true,
}) => PluginInfo(
  id: name,
  name: name,
  packageName: name,
  version: version,
  health: const PluginHealth(state: 'ok'),
  current: current,
  canUpdate: canUpdate,
  canUninstall: true,
  canToggle: true,
  updateKind: 'registry',
);

PluginInfo otherPlugin({
  String name = 'other-plugin',
  String version = '1.0.0',
}) => PluginInfo(
  id: name,
  name: name,
  packageName: name,
  version: version,
  health: const PluginHealth(state: 'ok'),
  current: false,
  canUpdate: true,
  updateKind: 'registry',
);

class FakeUpgradeBackend {
  PluginVersionCheck versions = listed('3.5.0');
  PluginRuntimeProbe baseline = const PluginRuntimeProbe(
    status: 200,
    version: '1.0.0',
    instanceId: 'inst-1',
    hostId: 'host-1',
  );
  Future<PluginRuntimeProbe> Function(int call)? onProbe;
  Future<PluginOperation> Function(String name, String version)? onUpgrade;
  Future<PluginOperation> Function(String opId)? onPoll;
  bool withProbe = true;
  int probeCalls = 0;
  int upgradeCalls = 0;
  int pollCalls = 0;
  int restartCalls = 0;
  int cancelCalls = 0;
  int checkCalls = 0;
  int installCalls = 0;
  int uninstallCalls = 0;
  int toggleCalls = 0;
  String? lastUpgradeVersion;

  PluginInventoryActions actions() => PluginInventoryActions(
    checkVersions: (name) async {
      checkCalls += 1;
      return versions;
    },
    install: (_) async {
      installCalls += 1;
      return operation(action: 'install');
    },
    upgrade: (name, version) async {
      upgradeCalls += 1;
      lastUpgradeVersion = version;
      return onUpgrade != null
          ? onUpgrade!(name, version)
          : operation(name: name, status: 'running');
    },
    uninstall: (_) async {
      uninstallCalls += 1;
      return operation(action: 'uninstall');
    },
    toggle: (_, _) async {
      toggleCalls += 1;
      return operation(action: 'toggle');
    },
    restartHost: () async {
      restartCalls += 1;
      return 'respawn';
    },
    poll: (opId) async {
      pollCalls += 1;
      return onPoll != null
          ? onPoll!(opId)
          : operation(opId: opId, status: 'running');
    },
    cancel: (_) async {
      cancelCalls += 1;
      return 'cancelled';
    },
    probeCurrentPlugin: withProbe
        ? () async {
            probeCalls += 1;
            return onProbe != null ? onProbe!(probeCalls) : baseline;
          }
        : null,
  );
}

class TestEnv {
  final FakeUpgradeBackend backend;
  final TestClock clock;
  final AppStore store;
  final bool restartSupported;
  List<PluginInfo> plugins;
  int loadCalls = 0;
  int refreshAllCalls = 0;
  bool failLoads = false;
  TestEnv({
    required this.backend,
    required this.clock,
    required this.store,
    required this.restartSupported,
    required this.plugins,
  });

  PluginInventory get inventory => PluginInventory(
    supported: true,
    complete: true,
    host: PluginInventoryHost(
      id: 'host-1',
      pluginVersion: '1.0.0',
      restartSupported: restartSupported,
    ),
    plugins: plugins,
  );
}

Future<TestEnv> pumpScreen(
  WidgetTester tester, {
  FakeUpgradeBackend? backend,
  TestClock? clock,
  bool restartSupported = false,
  List<PluginInfo>? plugins,
  Size size = const Size(390, 844),
  double textScale = 1.0,
  Brightness brightness = Brightness.light,
  String? language,
}) async {
  SharedPreferences.setMockInitialValues({});
  final store = AppStore();
  await store.loadPrefs();
  if (language != null) L10n.lang = language;
  store.api.baseUrl = 'http://192.168.1.20:3080';
  store.api.profileId = 'profile-1';
  store.api.hostIdentity = 'host-1';
  store.api.token = 'token-1';
  store.connState = 'connected';
  final b = backend ?? FakeUpgradeBackend();
  final c = clock ?? TestClock();
  final env = TestEnv(
    backend: b,
    clock: c,
    store: store,
    restartSupported: restartSupported,
    plugins: plugins ?? [currentPlugin()],
  );
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    MaterialApp(
      theme: DshTheme.forSkin(DshSkin.dsh, brightness),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(
          context,
        ).copyWith(textScaler: TextScaler.linear(textScale)),
        child: child!,
      ),
      home: PluginInventoryScreen(
        store: store,
        actions: b.actions(),
        refreshAll: () async {
          env.refreshAllCalls += 1;
        },
        loader: () async {
          env.loadCalls += 1;
          if (env.failLoads) {
            throw ApiException('loader failed', status: 500);
          }
          return env.inventory;
        },
        officialCardsLoader: () async => {
          'ok': true,
          'available': true,
          'cards': <Object>[],
        },
        now: env.clock.now,
      ),
    ),
  );
  await tester.pumpAndSettle();
  return env;
}

Future<void> openCurrentCheckAndTapUpgrade(WidgetTester tester) async {
  await tester.tap(find.text('dsh-mobile-remote'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('检查更新'));
  await tester.pumpAndSettle();
  await tester.tap(find.widgetWithText(TextButton, '升级并重连'));
  await tester.pumpAndSettle();
}

Future<void> confirmCurrentUpgrade(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey('current-upgrade-confirm')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 1));
}

Future<void> openCurrentCheckAndTapUpgradeEn(WidgetTester tester) async {
  await tester.scrollUntilVisible(
    find.text('dsh-mobile-remote'),
    160,
    scrollable: find.byType(Scrollable).first,
  );
  await tester.pumpAndSettle();
  await tester.tap(find.text('dsh-mobile-remote'));
  await tester.pumpAndSettle();
  await tester.ensureVisible(find.text('Check for updates'));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Check for updates'));
  await tester.pumpAndSettle();
  await tester.ensureVisible(
    find.widgetWithText(TextButton, 'Update and reconnect'),
  );
  await tester.pumpAndSettle();
  await tester.tap(find.widgetWithText(TextButton, 'Update and reconnect'));
  await tester.pumpAndSettle();
}

Future<void> advance(
  WidgetTester tester,
  TestEnv env,
  Duration duration,
) async {
  env.clock.advance(duration);
  await tester.pump(duration);
  await tester.pump();
}

/// 停止等待现在需要二次确认：默认焦点「继续等待」，确认后只停本页检测。
Future<void> stopWaitingAndConfirm(
  WidgetTester tester, {
  String? expectedTitle,
}) async {
  final stop = find.byKey(const ValueKey('current-upgrade-stop'));
  await tester.ensureVisible(stop);
  await tester.pumpAndSettle();
  await tester.tap(stop);
  await tester.pumpAndSettle();
  if (expectedTitle != null) {
    expect(find.text(expectedTitle), findsOneWidget);
  }
  expect(find.byKey(const ValueKey('current-upgrade-stop-cancel')), findsOneWidget);
  expect(find.byKey(const ValueKey('current-upgrade-stop-confirm')), findsOneWidget);
  final cancel = tester.widget<TextButton>(
    find.byKey(const ValueKey('current-upgrade-stop-cancel')),
  );
  expect(cancel.autofocus, isTrue, reason: '停止等待二次确认默认焦点继续等待');
  expect(
    find.descendant(
      of: find.byType(AlertDialog),
      matching: find.textContaining(
        RegExp(r'只停止本页检测|Stops checking on this page only'),
      ),
    ),
    findsOneWidget,
  );
  await tester.tap(find.byKey(const ValueKey('current-upgrade-stop-confirm')));
  await tester.pumpAndSettle();
}

void backgroundApp(WidgetTester tester) {
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
}

void foregroundApp(WidgetTester tester) {
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
}

void restoreAppLifecycle(WidgetTester tester) {
  final state = tester.binding.lifecycleState;
  if (state == null || state == AppLifecycleState.resumed) return;
  if (state == AppLifecycleState.paused) {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
  }
  if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
  }
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => L10n.lang = 'zh');

  testWidgets('#279 强确认内容、默认焦点取消、取消零请求零计时器', (tester) async {
    final env = await pumpScreen(tester);
    await openCurrentCheckAndTapUpgrade(tester);
    expect(find.byType(AlertDialog), findsOneWidget);
    expect(find.textContaining('升级会先卸载 dsh-mobile-remote'), findsOneWidget);
    expect(find.textContaining('每 10 秒检测一次重连'), findsOneWidget);
    expect(find.textContaining('v3.5.0 才视为成功'), findsOneWidget);
    final cancel = tester.widget<TextButton>(
      find.byKey(const ValueKey('current-upgrade-cancel')),
    );
    expect(cancel.autofocus, isTrue);
    expect(find.byKey(const ValueKey('current-upgrade-confirm')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('current-upgrade-cancel')));
    await tester.pumpAndSettle();
    expect(env.backend.probeCalls, 0);
    expect(env.backend.upgradeCalls, 0);
    expect(find.byKey(const ValueKey('current-upgrade-card')), findsNothing);
    // 取消后不留下定时器：推进时间无任何探测/请求。
    await advance(tester, env, const Duration(seconds: 30));
    expect(env.backend.probeCalls, 0);
    expect(env.backend.upgradeCalls, 0);
  });

  testWidgets('#279 基线探测失败/畸形：不发送 POST，可关闭重试', (tester) async {
    final backend = FakeUpgradeBackend()
      ..onProbe = (call) async => const PluginRuntimeProbe(status: 500);
    await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    expect(find.textContaining('未能读取当前连接插件版本，未开始升级'), findsOneWidget);
    expect(backend.upgradeCalls, 0);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('current-upgrade-close')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('current-upgrade-card')), findsNothing);
  });

  testWidgets('#279 基线版本==目标：不发送 POST、不记成功、刷新并使扫描失效', (tester) async {
    final backend = FakeUpgradeBackend()
      ..versions = listed('1.0.0')
      ..baseline = const PluginRuntimeProbe(
        status: 200,
        version: '1.0.0',
        instanceId: 'inst-1',
        hostId: 'host-1',
      );
    final env = await pumpScreen(tester, backend: backend);
    final beforeLoads = env.loadCalls;
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(find.textContaining('当前已运行目标版本 v1.0.0，无需升级'), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(backend.upgradeCalls, 0);
    expect(env.loadCalls, greaterThan(beforeLoads));
    expect(env.refreshAllCalls, greaterThan(0));
  });

  testWidgets('#279 确认后 POST 不返回时 10 秒探针仍启动；版本==目标成功并刷新', (tester) async {
    final pendingPost = Completer<PluginOperation>();
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) => pendingPost.future;
    backend.onProbe = (call) async => call == 1
          ? const PluginRuntimeProbe(
              status: 200,
              version: '1.0.0',
              instanceId: 'inst-1',
              hostId: 'host-1',
            )
          : const PluginRuntimeProbe(
              status: 200,
              version: '3.5.0',
              instanceId: 'inst-2',
              hostId: 'host-1',
            );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(backend.upgradeCalls, 1);
    expect(backend.probeCalls, 1, reason: '仅基线探测');
    expect(find.byKey(const ValueKey('current-upgrade-card')), findsOneWidget);
    expect(find.textContaining('每 10 秒检测重连'), findsOneWidget);
    await advance(tester, env, const Duration(seconds: 10));
    expect(backend.probeCalls, 2, reason: 'POST 未返回也必须按 10s 探测');
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
    expect(env.refreshAllCalls, greaterThan(0));
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
  });

  testWidgets('#279 POST HTTP 4xx 立即失败停表；旧宿主 409 提示电脑端 DSH 页', (tester) async {
    final backend = FakeUpgradeBackend()
      ..onUpgrade = (_, _) async => throw ApiException(
        'old host',
        status: 409,
        code: 'current-plugin-update-desktop-required',
      );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(find.textContaining('升级未开始'), findsWidgets);
    expect(find.textContaining('请在电脑端 DSH 插件页更新'), findsOneWidget);
    final probesAtFailure = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probesAtFailure, reason: '立即失败必须停表');
    expect(find.textContaining('升级成功'), findsNothing);
  });

  testWidgets('#279 阈值常量：10s 间隔、8s 探针、5min 总限', (tester) async {
    expect(currentPluginUpgradeProbeInterval, const Duration(seconds: 10));
    expect(currentPluginUpgradeProbeTimeout, const Duration(seconds: 8));
    expect(currentPluginUpgradeTotalTimeout, const Duration(minutes: 5));
  });

  testWidgets('#279 同一时刻只允许一个探针在飞：tick 遇到在飞请求跳过不排队', (tester) async {
    await tester.pumpWidget(const SizedBox());
    final clock = TestClock();
    final pendingProbe = Completer<PluginRuntimeProbe>();
    var probeCalls = 0;
    var postCalls = 0;
    var settled = 0;
    final controller = CurrentPluginUpgradeController(
      pluginName: 'dsh-mobile-remote',
      targetVersion: '3.5.0',
      probe: () {
        probeCalls += 1;
        if (probeCalls == 1) {
          return Future.value(
            const PluginRuntimeProbe(
              status: 200,
              version: '1.0.0',
              instanceId: 'inst-1',
              hostId: 'host-1',
            ),
          );
        }
        if (probeCalls == 2) return pendingProbe.future;
        return Future.value(
          const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          ),
        );
      },
      postUpdate: (_, _) async {
        postCalls += 1;
        return operation(opId: 'op-1');
      },
      pollOperation: (_) async => operation(status: 'running'),
      readInstalledVersion: (_) async => null,
      connectionChanged: () => false,
      onChanged: (_) {},
      onSettled: (_, _) => settled += 1,
      now: clock.now,
      probeTimeout: const Duration(seconds: 30),
    );
    addTearDown(controller.dispose);
    controller.begin();
    await tester.pump();
    await tester.pump();
    expect(probeCalls, 1);
    expect(postCalls, 1);

    clock.advance(const Duration(seconds: 10));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(probeCalls, 2, reason: '+10s 启动第一次周期探测');

    clock.advance(const Duration(seconds: 10));
    await tester.pump(const Duration(seconds: 10));
    await tester.pump();
    expect(probeCalls, 2, reason: '在飞探针未超时，下一 tick 必须跳过且不排队');

    pendingProbe.complete(
      const PluginRuntimeProbe(
        status: 200,
        version: '3.5.0',
        instanceId: 'inst-2',
        hostId: 'host-1',
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(controller.view.result, CurrentPluginUpgradeResult.success);
    expect(settled, 1);
    expect(controller.view.active, isFalse);
  });

  testWidgets('#279 默认探针 8 秒超时：第 10 秒发出、18 秒无结论继续等待、20 秒再探测', (
    tester,
  ) async {
    final pendingProbe = Completer<PluginRuntimeProbe>();
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) {
      if (call == 1) return Future.value(backend.baseline);
      if (call == 2) return pendingProbe.future;
      return Future.value(
        const PluginRuntimeProbe(
          status: 200,
          version: '3.5.0',
          instanceId: 'inst-2',
          hostId: 'host-1',
        ),
      );
    };
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(backend.probeCalls, 1);
    await advance(tester, env, const Duration(seconds: 9));
    expect(backend.probeCalls, 1, reason: '首轮探测在 +10s，不是立刻');
    await advance(tester, env, const Duration(seconds: 1));
    expect(backend.probeCalls, 2);
    await advance(tester, env, const Duration(seconds: 8));
    expect(backend.probeCalls, 2, reason: '探针在飞未超时不得并发/重发');
    expect(find.textContaining('连接暂时中断，正在等待重连并核对版本'), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.textContaining('升级未达到目标'), findsNothing);
    await advance(tester, env, const Duration(seconds: 2));
    expect(backend.probeCalls, 3);
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 旧实例单次探测失败后恢复仍继续等待；新实例非目标才判版本不符（不称回滚）', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async {
      if (call == 1 || call == 3) return backend.baseline;
      if (call == 2) return const PluginRuntimeProbe();
      return const PluginRuntimeProbe(
        status: 200,
        version: '3.4.0',
        instanceId: 'inst-2',
        hostId: 'host-1',
      );
    };
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('连接暂时中断，正在等待重连并核对版本'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.textContaining('升级未达到目标'), findsNothing);

    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('仍在运行旧实例；继续等待'), findsOneWidget);
    expect(find.textContaining('升级未达到目标'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);

    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('升级未达到目标'), findsOneWidget);
    expect(
      find.textContaining('当前运行版本为 v3.4.0，目标版本为 v3.5.0'),
      findsOneWidget,
    );
    expect(find.textContaining('已回滚'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes, reason: '版本不符终止后必须停表');
  });

  testWidgets('#279 版本 trim 后精确相等才成功（含预发布/构建元数据）', (tester) async {
    final backend = FakeUpgradeBackend()..versions = listed(' 3.5.0-rc.1+build.7 ');
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0-rc.1+build.7 ',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(
      find.textContaining('版本核对通过：当前运行版本为 v3.5.0-rc.1+build.7'),
      findsOneWidget,
    );
  });

  testWidgets('#279 版本大小写不同不算成功（只 trim，不做 semver 等价）', (tester) async {
    final backend = FakeUpgradeBackend()..versions = listed('3.5.0-RC.1');
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0-rc.1',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('升级未达到目标'), findsOneWidget);
    expect(
      find.textContaining('当前运行版本为 v3.5.0-rc.1，目标版本为 v3.5.0-RC.1'),
      findsOneWidget,
    );
    expect(find.textContaining('升级成功'), findsNothing);
  });

  testWidgets('#279 构建元数据不同不算成功', (tester) async {
    final backend = FakeUpgradeBackend()..versions = listed('3.5.0+build.7');
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0+build.8',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('升级未达到目标'), findsOneWidget);
    expect(
      find.textContaining('当前运行版本为 v3.5.0+build.8，目标版本为 v3.5.0+build.7'),
      findsOneWidget,
    );
  });

  testWidgets('#279 旧实例持续到 5 分钟：timeout 未确认；清单版本==目标仅追加提示', (tester) async {
    final backend = FakeUpgradeBackend();
    final env = await pumpScreen(
      tester,
      backend: backend,
      plugins: [currentPlugin(version: '3.5.0')],
    );
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(minutes: 5));
    await tester.pump();
    expect(find.text('未能确认升级结果'), findsOneWidget);
    expect(
      find.textContaining('等待超时，未能确认升级结果。升级可能仍在电脑端进行'),
      findsOneWidget,
    );
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.textContaining('已回滚'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-restart')), findsNothing);
    expect(backend.restartCalls, 0);
    expect(
      find.textContaining('插件清单显示已安装 v3.5.0，但当前运行版本仍为 v1.0.0'),
      findsOneWidget,
      reason: '清单提示只是附加说明，不改变 timeout 结论',
    );
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes, reason: '超时结算后必须停表');
  });

  testWidgets('#279 POST 网络异常（无 HTTP 状态）不判失败，继续等待到探测成功', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => throw ApiException('network down');
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : call == 2
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(find.textContaining('升级未开始'), findsNothing);
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.textContaining('升级未开始'), findsNothing);
    expect(backend.pollCalls, 0, reason: '没有 opId，不查询 /op');
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 POST 200 只表示已接受：operation 无 opId/显示成功也不得判成功', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async =>
        operation(opId: '', status: 'succeeded', restartRequired: false);
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : call == 2
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(backend.pollCalls, 0);
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 探测 401/403：认证失效停止等待，不判成功/失败', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(status: 401, errorCode: 'auth-required');
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('无法验证升级结果'), findsOneWidget);
    expect(
      find.textContaining('当前连接认证失效，请重新连接后核对'),
      findsOneWidget,
    );
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.textContaining('升级未达到目标'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes);
  });

  testWidgets('#279 探测 hostId 与基线不同：连接已切换，不把它机结果当成本次结果', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-2',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.text('连接已切换'), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes);
  });

  testWidgets('#279 同宿主候选地址自动轮换（baseUrl 变化）仍继续等待并按目标成功', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    env.store.api.baseUrl = 'http://192.168.1.21:3080';
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
    expect(find.textContaining('连接已切换'), findsNothing);
  });

  testWidgets('#279 显式切换连接（口令/归属变化）立即停止本次等待，不在新连接判成功', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    env.store.api.token = 'token-2';
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.text('连接已切换'), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
  });

  testWidgets('#279 停止等待：二次确认默认继续等待；确认后只停本机、不调用宿主取消', (tester) async {
    final backend = FakeUpgradeBackend();
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('current-upgrade-stop')));
    await tester.pumpAndSettle();
    expect(find.text('停止等待升级结果？'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('current-upgrade-stop-cancel')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.text('已停止等待'), findsNothing);
    await stopWaitingAndConfirm(tester, expectedTitle: '停止等待升级结果？');
    expect(find.textContaining('已停止等待'), findsWidgets);
    expect(
      find.textContaining('已停止等待；升级可能仍在电脑端进行'),
      findsOneWidget,
    );
    expect(backend.cancelCalls, 0, reason: '不得调用宿主 cancel');
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes, reason: '停止后不得再探测');
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.textContaining('升级未达到目标'), findsNothing);
  });

  testWidgets('#279 切后台暂停周期探测、回前台立即探测并按目标成功', (tester) async {
    addTearDown(() => restoreAppLifecycle(tester));
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(backend.probeCalls, 1);
    backgroundApp(tester);
    await tester.pump();
    env.clock.advance(const Duration(seconds: 30));
    await tester.pump(const Duration(seconds: 30));
    await tester.pump();
    expect(backend.probeCalls, 1, reason: '后台期间不得按 10s 继续探测');
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    foregroundApp(tester);
    await tester.pump();
    await tester.pump();
    expect(backend.probeCalls, 2, reason: '回前台立即探测，不等下一个 10s');
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 后台计时仍计入 5 分钟：回前台先做最终探测，旧实例则 timeout', (tester) async {
    addTearDown(() => restoreAppLifecycle(tester));
    final backend = FakeUpgradeBackend();
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    backgroundApp(tester);
    await tester.pump();
    env.clock.advance(const Duration(minutes: 5));
    await tester.pump(const Duration(minutes: 5));
    await tester.pump();
    expect(backend.probeCalls, 1, reason: '后台不计时探测，但墙钟仍走');
    foregroundApp(tester);
    await tester.pump();
    await tester.pump();
    expect(backend.probeCalls, 2, reason: '超限回前台先做最后一次探测');
    expect(find.text('未能确认升级结果'), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
  });

  testWidgets('#279 页面销毁：取消定时器并忽略迟到 POST/探测，无迟到 setState', (tester) async {
    final pendingPost = Completer<PluginOperation>();
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) => pendingPost.future;
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(backend.probeCalls, 1);
    expect(backend.upgradeCalls, 1);
    await tester.pumpWidget(const SizedBox());
    await tester.pump();
    env.clock.advance(const Duration(seconds: 30));
    await tester.pump(const Duration(seconds: 30));
    await tester.pump();
    expect(backend.probeCalls, 1, reason: '销毁后不得再探测');
    pendingPost.complete(operation(opId: 'op-1'));
    await tester.pump();
    expect(tester.takeException(), isNull);
  });

  testWidgets('#279 无 HMR：op succeeded+restartRequired → needsRestart（非成功），继续探测到目标才成功', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async =>
        operation(opId: opId, status: 'succeeded', restartRequired: true);
    backend.onProbe = (call) async => call == 1 || call == 2 || call == 3
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(
      find.textContaining('新版本 v3.5.0 已安装，当前仍运行 v1.0.0'),
      findsOneWidget,
    );
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.textContaining('升级未达到目标'), findsNothing);
    expect(backend.pollCalls, 1);
    expect(backend.restartCalls, 0, reason: '绝不自动重启');
    expect(find.byKey(const ValueKey('current-upgrade-restart')), findsNothing);
    expect(
      find.textContaining('请在电脑端手动重启 DSH；重启后继续等待版本核对'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsNothing);
    final refreshedAtNeedsRestart = env.refreshAllCalls;

    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(backend.pollCalls, 1, reason: '进入 needsRestart 后停止操作提示查询');
    expect(backend.restartCalls, 0);

    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.textContaining('升级成功'), findsOneWidget);
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    expect(backend.restartCalls, 0);
    expect(env.refreshAllCalls, greaterThan(refreshedAtNeedsRestart));
  });

  testWidgets('#279 needsRestart + restartSupported：重启按钮走既有显式确认、绝不自动重启，重启后继续核对成功', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async =>
        operation(opId: opId, status: 'succeeded', restartRequired: true);
    backend.onProbe = (call) async => call == 1 || call == 2 || call == 3
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(
      tester,
      backend: backend,
      restartSupported: true,
    );
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-restart')), findsOneWidget);
    expect(backend.restartCalls, 0, reason: 'needsRestart 本身不得触发重启');
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(backend.restartCalls, 0);

    await tester.tap(find.byKey(const ValueKey('current-upgrade-restart')));
    await tester.pumpAndSettle();
    expect(find.text('重启电脑端宿主？'), findsOneWidget);
    expect(backend.restartCalls, 0, reason: '必须确认后才重启');
    await tester.tap(find.widgetWithText(FilledButton, '重启'));
    await tester.pumpAndSettle();
    expect(backend.restartCalls, 1);
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);

    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
    expect(backend.restartCalls, 1, reason: '只触发一次显式重启');
  });

  testWidgets('#279 needsRestart 到 5 分钟仍保持 needsRestart（不改 timeout、不谎报成功）', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async =>
        operation(opId: opId, status: 'succeeded', restartRequired: true);
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsOneWidget);
    final refreshed = env.refreshAllCalls;
    await advance(tester, env, const Duration(minutes: 4, seconds: 50));
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(
      find.textContaining('等待已结束，仍未能确认重启后的运行版本'),
      findsOneWidget,
    );
    expect(find.text('未能确认升级结果'), findsNothing);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsNothing);
    expect(env.refreshAllCalls, refreshed, reason: '5 分钟收口不重复刷新/不二次结算');
    expect(backend.restartCalls, 0);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes, reason: '收口后停表');
  });

  testWidgets('#279 op failed：旧实例上停止等待并显示稳定错误码（不声称已回滚）', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async => operation(
      opId: opId,
      status: 'failed',
      errorCode: 'incompatible-version',
    );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('升级操作未成功'), findsOneWidget);
    expect(
      find.textContaining('电脑端升级操作未成功（incompatible-version）'),
      findsOneWidget,
    );
    expect(find.textContaining('当前运行版本为 v1.0.0，目标版本为 v3.5.0'), findsOneWidget);
    expect(find.textContaining('未确认已回滚'), findsOneWidget);
    expect(find.textContaining('已自动恢复'), findsNothing);
    expect(find.textContaining('升级失败'), findsNothing);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes, reason: 'op failed 收口后停表');
  });

  testWidgets('#279 op 404 plugin-operation-not-found：永久忽略提示，不改变等待，后续目标成功', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (_) async => throw ApiException(
      'missing',
      status: 404,
      code: 'plugin-operation-not-found',
    );
    backend.onProbe = (call) async => call == 1 || call == 2 || call == 3
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(backend.pollCalls, 1);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.textContaining('未达到目标'), findsNothing);
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(backend.pollCalls, 1, reason: '404 后永久停用操作提示查询');
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 op succeeded 但无 restartRequired：忽略提示继续等待；不重复查询', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async =>
        operation(opId: opId, status: 'succeeded', restartRequired: false);
    backend.onProbe = (call) async => call == 1 || call == 2 || call == 3
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(backend.pollCalls, 1);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.textContaining('需要重启电脑端'), findsNothing);
    expect(find.textContaining('升级成功'), findsNothing);
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(backend.pollCalls, 1);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 op running：下次旧实例探测再查询；第二次 succeeded+restartRequired → needsRestart', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    var polls = 0;
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async {
      polls += 1;
      return polls == 1
          ? operation(opId: opId, status: 'running')
          : operation(opId: opId, status: 'succeeded', restartRequired: true);
    };
    backend.onProbe = (call) async => call == 1 || call == 2 || call == 3
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(backend.pollCalls, 1);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.textContaining('需要重启电脑端'), findsNothing);
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(backend.pollCalls, 2);
    expect(find.text('需要重启电脑端'), findsOneWidget);
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 等待中禁用扫描/刷新/下拉刷新与 current 详情升级/检查/卸载，不二次 POST', (tester) async {
    final pendingPost = Completer<PluginOperation>();
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) => pendingPost.future;
    await pumpScreen(
      tester,
      backend: backend,
      plugins: [currentPlugin(), otherPlugin()],
    );
    // 先在列表侧扫描，拿到 current 的“可更新”结果（后续走详情页 seed 后的升级入口）。
    await tester.tap(find.byKey(const ValueKey('plugin-check-all')));
    await tester.pumpAndSettle();
    expect(backend.checkCalls, 2, reason: 'current 与其它插件都进入检查');
    await tester.tap(find.text('dsh-mobile-remote'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('plugin-detail-upgrade')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-detail-upgrade')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('current-upgrade-confirm')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1));
    expect(backend.upgradeCalls, 1);

    final checkAll = tester.widget<FilledButton>(
      find.byKey(const ValueKey('plugin-check-all')),
    );
    expect(checkAll.onPressed, isNull, reason: '等待中禁用检查全部更新');
    final refresh = tester.widget<IconButton>(
      find.byKey(const ValueKey('plugin-refresh')),
    );
    expect(refresh.onPressed, isNull, reason: '等待中禁用刷新清单');
    expect(find.byType(RefreshIndicator), findsNothing, reason: '等待中禁用下拉刷新');

    await tester.tap(find.text('dsh-mobile-remote'));
    await tester.pumpAndSettle();
    expect(
      find.textContaining('正在升级当前连接插件，暂不可操作'),
      findsOneWidget,
    );
    final upgrade = tester.widget<FilledButton>(
      find.byKey(const ValueKey('plugin-detail-upgrade')),
    );
    expect(upgrade.onPressed, isNull, reason: '等待中禁用 current 升级');
    final recheck = tester.widget<TextButton>(
      find.widgetWithText(TextButton, '重新检查'),
    );
    expect(recheck.onPressed, isNull, reason: '等待中禁用 current 重新检查');
    final uninstall = tester.widget<TextButton>(
      find.widgetWithText(TextButton, '卸载插件'),
    );
    expect(uninstall.onPressed, isNull, reason: '等待中禁用 current 卸载');
    await tester.tap(
      find.byKey(const ValueKey('plugin-detail-upgrade')),
      warnIfMissed: false,
    );
    await tester.pump();
    expect(backend.upgradeCalls, 1, reason: '禁用按钮不得触发第二次 POST');

    // 关掉详情 sheet 后停止等待，清理定时器并确认没有新的 POST。
    await tester.tapAt(const Offset(12, 12));
    await tester.pumpAndSettle();
    await stopWaitingAndConfirm(tester);
    expect(backend.upgradeCalls, 1);
    expect(find.textContaining('已停止等待；升级可能仍在电脑端进行'), findsOneWidget);
  });

  testWidgets('#279 成功后刷新并作废 current 扫描缓存（旧“可更新”不残留）', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await tester.tap(find.byKey(const ValueKey('plugin-check-all')));
    await tester.pumpAndSettle();
    expect(find.textContaining('可更新 v3.5.0'), findsOneWidget);
    await tester.tap(find.text('dsh-mobile-remote'));
    await tester.pumpAndSettle();
    expect(find.text('升级并重连'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-detail-upgrade')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('current-upgrade-confirm')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1));
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
    expect(find.textContaining('可更新 v3.5.0'), findsNothing, reason: '扫描缓存必须失效');
    expect(env.refreshAllCalls, greaterThan(0));
    expect(env.loadCalls, greaterThan(1));
  });

  testWidgets('#279 成功后刷新失败不回滚已观察到的成功事实', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    env.failLoads = true;
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
    expect(find.textContaining('升级成功'), findsOneWidget);
    expect(
      find.textContaining('刷新清单失败：读取失败，请检查连接后重试'),
      findsOneWidget,
    );
    expect(find.textContaining('下面可能不是最新清单'), findsNothing,
        reason: '结果卡可见时不让通用错误条同时出现造成误导');
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('#279 320dp/2.0x/深色/英文 + 长预发布版本：确认、等待、版本不符卡片无溢出', (
    tester,
  ) async {
    addTearDown(() => L10n.lang = 'zh');
    const target = '3.5.0-rc.1+build.20261230.abcdef';
    const actual = '3.4.0-rc.2+build.20261229.abcdef';
    final backend = FakeUpgradeBackend()..versions = listed(target);
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: actual,
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(
      tester,
      backend: backend,
      size: const Size(320, 844),
      textScale: 2.0,
      brightness: Brightness.dark,
      language: 'en',
    );
    await openCurrentCheckAndTapUpgradeEn(tester);
    expect(find.byType(AlertDialog), findsOneWidget);
    expect(find.textContaining(target), findsWidgets);
    expect(tester.takeException(), isNull, reason: 'confirm dialog 320/2.0x/dark/en');
    await tester.tap(find.byKey(const ValueKey('current-upgrade-confirm')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1));
    expect(find.byKey(const ValueKey('current-upgrade-card')), findsOneWidget);
    expect(tester.takeException(), isNull, reason: 'waiting card 320/2.0x/dark/en');
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.text('Update did not reach the target'), findsOneWidget);
    expect(find.textContaining('v$actual'), findsWidgets);
    expect(find.textContaining('v$target'), findsWidgets);
    expect(tester.takeException(), isNull, reason: 'mismatch card 320/2.0x/dark/en');
  });

  testWidgets('#279 320dp/2.0x/深色/英文 + 长版本：needsRestart 与停止等待卡片无溢出', (
    tester,
  ) async {
    addTearDown(() => L10n.lang = 'zh');
    const target = '3.5.0-rc.1+build.20261230.abcdef';
    final backend = FakeUpgradeBackend()..versions = listed(target);
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async =>
        operation(opId: opId, status: 'succeeded', restartRequired: true);
    final env = await pumpScreen(
      tester,
      backend: backend,
      restartSupported: true,
      size: const Size(320, 844),
      textScale: 2.0,
      brightness: Brightness.dark,
      language: 'en',
    );
    await openCurrentCheckAndTapUpgradeEn(tester);
    await tester.tap(find.byKey(const ValueKey('current-upgrade-confirm')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1));
    expect(tester.takeException(), isNull, reason: 'waiting card');
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('Desktop restart required'), findsOneWidget);
    expect(find.textContaining('The new version v$target is installed'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-restart')), findsOneWidget);
    expect(tester.takeException(), isNull, reason: 'needsRestart card 320/2.0x/dark/en');
    await stopWaitingAndConfirm(tester);
    expect(find.text('Desktop restart required'), findsOneWidget);
    expect(find.text('Stopped waiting'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-restart')), findsOneWidget);
    expect(
      find.textContaining('Waiting has ended without confirming the restarted running version'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull, reason: 'needsRestart preserved after later 320/2.0x/dark/en');
  });

  testWidgets('#279 320dp/2.0x/深色/英文 + 长版本：超时未确认卡片无溢出', (tester) async {
    addTearDown(() => L10n.lang = 'zh');
    const target = '3.5.0-rc.1+build.20261230.abcdef';
    final backend = FakeUpgradeBackend()..versions = listed(target);
    final env = await pumpScreen(
      tester,
      backend: backend,
      size: const Size(320, 844),
      textScale: 2.0,
      brightness: Brightness.dark,
      language: 'en',
    );
    await openCurrentCheckAndTapUpgradeEn(tester);
    await tester.tap(find.byKey(const ValueKey('current-upgrade-confirm')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1));
    await advance(tester, env, const Duration(minutes: 5));
    await tester.pump();
    expect(find.text('Update result unconfirmed'), findsOneWidget);
    expect(
      find.textContaining('Timed out without confirming the update result'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull, reason: 'timeout card 320/2.0x/dark/en');
  });

  testWidgets('#279 基线探测 8 秒超时：不发送 POST，提示未开始升级', (tester) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (_) => Completer<PluginRuntimeProbe>().future;
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(backend.probeCalls, 1);
    expect(backend.upgradeCalls, 0);
    await advance(tester, env, const Duration(seconds: 8));
    expect(find.textContaining('未能读取当前连接插件版本，未开始升级'), findsOneWidget);
    expect(backend.upgradeCalls, 0, reason: '基线失败不得发送更新');
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes);
  });

  testWidgets('#279 基线响应畸形（缺运行版本）：不发送 POST', (tester) async {
    final backend = FakeUpgradeBackend()
      ..onProbe = (_) async =>
          const PluginRuntimeProbe(status: 200, instanceId: 'inst-1', hostId: 'host-1');
    await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    expect(find.textContaining('未能读取当前连接插件版本，未开始升级'), findsOneWidget);
    expect(backend.upgradeCalls, 0);
    expect(find.textContaining('升级成功'), findsNothing);
  });

  testWidgets('#279 needsRestart 后点「稍后」二次确认：保留 needsRestart/重启入口，不覆盖成取消/失败', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) async =>
        operation(opId: opId, status: 'succeeded', restartRequired: true);
    final env = await pumpScreen(
      tester,
      backend: backend,
      restartSupported: true,
    );
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(find.widgetWithText(TextButton, '稍后'), findsOneWidget);
    final refreshed = env.refreshAllCalls;
    await stopWaitingAndConfirm(tester, expectedTitle: '停止等待重启核对？');
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(
      find.textContaining('新版本 v3.5.0 已安装，当前仍运行 v1.0.0'),
      findsOneWidget,
    );
    expect(
      find.textContaining('等待已结束，仍未能确认重启后的运行版本'),
      findsOneWidget,
    );
    expect(find.text('已停止等待'), findsNothing);
    expect(find.textContaining('升级成功'), findsNothing);
    expect(find.textContaining('升级未达到目标'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    final restartButton = tester.widget<OutlinedButton>(
      find.byKey(const ValueKey('current-upgrade-restart')),
    );
    expect(restartButton.onPressed, isNotNull, reason: '稍后之后重启入口仍可用');
    expect(env.refreshAllCalls, refreshed, reason: '稍后不重复结算/刷新');
    final probes = backend.probeCalls;
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, probes, reason: '稍后后停表');
    expect(backend.restartCalls, 0, reason: '不得自动重启');
    await tester.tap(find.byKey(const ValueKey('current-upgrade-restart')));
    await tester.pumpAndSettle();
    expect(find.text('重启电脑端宿主？'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, '重启'));
    await tester.pumpAndSettle();
    expect(backend.restartCalls, 1);
    expect(find.text('需要重启电脑端'), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
  });

  testWidgets('#279 基线探测期间切后台：完成后不启动 POST/定时器，回前台才开始等待', (tester) async {
    addTearDown(() => restoreAppLifecycle(tester));
    final baselineCompleter = Completer<PluginRuntimeProbe>();
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) {
      if (call == 1) return baselineCompleter.future;
      return Future.value(
        const PluginRuntimeProbe(
          status: 200,
          version: '3.5.0',
          instanceId: 'inst-2',
          hostId: 'host-1',
        ),
      );
    };
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(backend.probeCalls, 1);
    expect(backend.upgradeCalls, 0);
    backgroundApp(tester);
    await tester.pump();
    baselineCompleter.complete(
      const PluginRuntimeProbe(
        status: 200,
        version: '1.0.0',
        instanceId: 'inst-1',
        hostId: 'host-1',
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(backend.upgradeCalls, 0, reason: '基线完成时在后台，不得启动 POST');
    expect(backend.probeCalls, 1);
    env.clock.advance(const Duration(seconds: 30));
    await tester.pump(const Duration(seconds: 30));
    await tester.pump();
    expect(backend.upgradeCalls, 0, reason: '后台期间不启动 POST');
    expect(backend.probeCalls, 1, reason: '后台期间不启动周期探测');
    foregroundApp(tester);
    await tester.pump();
    await tester.pump();
    expect(backend.upgradeCalls, 1, reason: '回前台才开始 POST');
    expect(backend.probeCalls, 1, reason: '周期探测仍从 POST 发出后 +10s 开始');
    await advance(tester, env, const Duration(seconds: 10));
    expect(backend.probeCalls, 2);
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 后台期间 POST 4xx 返回不结束等待，回前台按分类收口', (tester) async {
    addTearDown(() => restoreAppLifecycle(tester));
    final pendingPost = Completer<PluginOperation>();
    final backend = FakeUpgradeBackend();
    backend.onUpgrade = (_, _) => pendingPost.future;
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    expect(backend.upgradeCalls, 1);
    backgroundApp(tester);
    await tester.pump();
    pendingPost.completeError(
      ApiException(
        'busy',
        status: 409,
        code: 'plugin-mutation-busy',
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(find.text('正在升级当前连接插件'), findsOneWidget);
    expect(find.text('升级未开始'), findsNothing, reason: '后台不结束等待');
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsNothing);
    foregroundApp(tester);
    await tester.pump();
    await tester.pump();
    expect(find.text('升级未开始'), findsOneWidget);
    expect(find.textContaining('已有插件安装、升级或卸载正在进行'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-close')), findsOneWidget);
    expect(find.textContaining('升级成功'), findsNothing);
    await advance(tester, env, const Duration(seconds: 30));
    expect(backend.probeCalls, 1, reason: '回前台先按 POST 4xx 收口，不再探测');
  });

  testWidgets('#279 后台期间 op 提示结果不结束等待，回前台重新探测仍按旧实例重查', (tester) async {
    addTearDown(() => restoreAppLifecycle(tester));
    final pendingPoll = Completer<PluginOperation>();
    final backend = FakeUpgradeBackend();
    var polls = 0;
    backend.onUpgrade = (_, _) async => operation(opId: 'op-1');
    backend.onPoll = (opId) {
      polls += 1;
      if (polls == 1) return pendingPoll.future;
      return Future.value(
        operation(opId: opId, status: 'succeeded', restartRequired: true),
      );
    };
    backend.onProbe = (call) async => call == 1 || call == 2 || call == 3
        ? backend.baseline
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    expect(backend.probeCalls, 2);
    expect(backend.pollCalls, 1);
    backgroundApp(tester);
    await tester.pump();
    pendingPoll.complete(
      operation(opId: 'op-1', status: 'succeeded', restartRequired: true),
    );
    await tester.pump();
    await tester.pump();
    expect(find.text('需要重启电脑端'), findsNothing, reason: '后台不写 op 结果');
    expect(find.text('正在升级当前连接插件'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    foregroundApp(tester);
    await tester.pump();
    await tester.pump();
    await tester.pump();
    expect(backend.probeCalls, 3, reason: '回前台立即探测旧实例并重查 op');
    expect(backend.pollCalls, 2);
    expect(find.text('需要重启电脑端'), findsOneWidget);
    await stopWaitingAndConfirm(tester);
    expect(find.text('需要重启电脑端'), findsOneWidget);
  });

  testWidgets('#279 基线有 hostId、探测 200 缺 hostId：不判成功/版本不符，按无结论继续等待', (
    tester,
  ) async {
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? backend.baseline
        : call == 2
        ? const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: '',
          )
        : const PluginRuntimeProbe(
            status: 200,
            version: '3.5.0',
            instanceId: 'inst-2',
            hostId: 'host-1',
          );
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过'), findsNothing);
    expect(find.textContaining('升级未达到目标'), findsNothing);
    expect(find.textContaining('连接暂时中断，正在等待重连并核对版本'), findsOneWidget);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 旧宿主 pid 变化不算重载证据：版本不变继续等待，到目标才成功', (tester) async {
    final oldPid = PluginRuntimeProbe.fromBootstrap({
      'plugin': {'pid': 100, 'version': '1.0.0', 'hostId': 'host-1'},
    });
    final newPid = PluginRuntimeProbe.fromBootstrap({
      'plugin': {'pid': 200, 'version': '1.0.0', 'hostId': 'host-1'},
    });
    final target = PluginRuntimeProbe.fromBootstrap({
      'plugin': {'pid': 200, 'version': '3.5.0', 'hostId': 'host-1'},
    });
    expect(oldPid.instanceId, '');
    expect(newPid.instanceId, '', reason: 'pid 不能当作 instanceId 重载证据');
    final backend = FakeUpgradeBackend();
    backend.onProbe = (call) async => call == 1
        ? oldPid
        : call == 2
        ? newPid
        : target;
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('升级未达到目标'), findsNothing);
    expect(find.byKey(const ValueKey('current-upgrade-stop')), findsOneWidget);
    await advance(tester, env, const Duration(seconds: 10));
    expect(find.textContaining('版本核对通过：当前运行版本为 v3.5.0'), findsOneWidget);
  });

  testWidgets('#279 320x640/2.0x/深色/英文：确认框可滚动且提示勿重复操作；停止等待卡片无溢出', (
    tester,
  ) async {
    addTearDown(() => L10n.lang = 'zh');
    final backend = FakeUpgradeBackend();
    await pumpScreen(
      tester,
      backend: backend,
      size: const Size(320, 640),
      textScale: 2.0,
      brightness: Brightness.dark,
      language: 'en',
    );
    await openCurrentCheckAndTapUpgradeEn(tester);
    expect(find.byType(AlertDialog), findsOneWidget);
    expect(
      find.textContaining('do not tap again or operate other plugins'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull, reason: 'confirm dialog 320x640/2.0x/dark/en');
    await tester.tap(find.byKey(const ValueKey('current-upgrade-cancel')));
    await tester.pumpAndSettle();
    expect(backend.upgradeCalls, 0);
    await openCurrentCheckAndTapUpgradeEn(tester);
    await tester.tap(find.byKey(const ValueKey('current-upgrade-confirm')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 1));
    expect(find.byKey(const ValueKey('current-upgrade-card')), findsOneWidget);
    await stopWaitingAndConfirm(tester);
    expect(find.text('Stopped waiting'), findsOneWidget);
    expect(
      find.textContaining('Stopped waiting; the desktop update may still be running'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull, reason: 'cancelled card 320x640/2.0x/dark/en');
    expect(backend.upgradeCalls, 1);
  });

  test('#279 Api.pluginRuntimeProbe：200 解析 version/instanceId/hostId，忽略 pid，不吸收 Store 状态', () async {
    late http.Request seen;
    final api = Api(
      client: MockClient((req) async {
        seen = req;
        return http.Response(
          jsonEncode({
            'plugin': {
              'version': ' 3.5.0 ',
              'instanceId': ' inst-2 ',
              'hostId': ' host-1 ',
              'pid': 999,
            },
          }),
          200,
          headers: {'content-type': 'application/json; charset=utf-8'},
        );
      }),
    )
      ..baseUrl = 'http://192.168.1.20:3080'
      ..token = 'tok-1'
      ..profileId = 'p1'
      ..hostIdentity = 'sentinel-host'
      ..pluginVersion = '9.9.9'
      ..pluginInstanceId = 'sentinel-inst'
      ..path = '/m';
    final probe = await api.pluginRuntimeProbe();
    expect(seen.method, 'GET');
    expect(seen.url.path, '/m/api/bootstrap');
    expect(seen.headers['x-mobile-token'], 'tok-1');
    expect(probe.status, 200);
    expect(probe.ok, isTrue);
    expect(probe.version, '3.5.0');
    expect(probe.instanceId, 'inst-2');
    expect(probe.hostId, 'host-1');
    expect(api.hostIdentity, 'sentinel-host');
    expect(api.pluginVersion, '9.9.9');
    expect(api.pluginInstanceId, 'sentinel-inst');
  });

  test('#279 Api.pluginRuntimeProbe：401/403/500 返回状态与错误码，不抛', () async {
    for (final (status, code) in [
      (401, 'auth-required'),
      (403, 'forbidden'),
      (500, 'internal-error'),
    ]) {
      final api = Api(
        client: MockClient(
          (_) async => http.Response(
            jsonEncode({'error': code}),
            status,
            headers: {'content-type': 'application/json; charset=utf-8'},
          ),
        ),
      )..baseUrl = 'http://192.168.1.20:3080';
      final probe = await api.pluginRuntimeProbe();
      expect(probe.status, status);
      expect(probe.ok, isFalse);
      expect(probe.errorCode, code);
      expect(probe.authInvalid, status == 401 || status == 403);
    }
  });

  test('#279 Api.pluginRuntimeProbe：超时/非 JSON 200/缺字段均不抛，仅 pid 不当作 instanceId', () async {
    final hanging = Api(
      client: MockClient((_) => Completer<http.Response>().future),
    )..baseUrl = 'http://192.168.1.20:3080';
    final timedOut = await hanging.pluginRuntimeProbe(
      timeout: const Duration(milliseconds: 5),
    );
    expect(timedOut.status, isNull);
    expect(timedOut.ok, isFalse);

    final badJson = Api(
      client: MockClient(
        (_) async => http.Response('<html>oops</html>', 200),
      ),
    )..baseUrl = 'http://192.168.1.20:3080';
    final malformed = await badJson.pluginRuntimeProbe();
    expect(malformed.status, 200);
    expect(malformed.version, '');
    expect(malformed.instanceId, '');
    expect(malformed.hostId, '');

    final missing = Api(
      client: MockClient(
        (_) async => http.Response(
          jsonEncode({'ok': true}),
          200,
          headers: {'content-type': 'application/json; charset=utf-8'},
        ),
      ),
    )..baseUrl = 'http://192.168.1.20:3080';
    final absent = await missing.pluginRuntimeProbe();
    expect(absent.status, 200);
    expect(absent.version, '');
    expect(absent.instanceId, '');
    expect(absent.hostId, '');

    final pidOnly = PluginRuntimeProbe.fromBootstrap({
      'plugin': {'version': '1.0.0', 'pid': 123},
    });
    expect(pidOnly.version, '1.0.0');
    expect(pidOnly.instanceId, '');
    expect(pidOnly.hostId, '');
  });

  testWidgets('#279 liveRegion 单节点含标题+阶段，不含每秒计时刷新', (tester) async {
    final handle = tester.ensureSemantics();
    final backend = FakeUpgradeBackend();
    final env = await pumpScreen(tester, backend: backend);
    await openCurrentCheckAndTapUpgrade(tester);
    await confirmCurrentUpgrade(tester);
    await tester.pump();
    await advance(tester, env, const Duration(seconds: 10));
    await tester.pump();
    final liveLabel = RegExp(r'正在升级当前连接插件.*仍在线，尚未观察到断开');
    expect(find.bySemanticsLabel(liveLabel), findsOneWidget);
    expect(find.bySemanticsLabel(RegExp(r'已等待')), findsNothing);
    await advance(tester, env, const Duration(seconds: 1));
    expect(find.bySemanticsLabel(liveLabel), findsOneWidget,
        reason: '每秒计时应排除在 liveRegion 标签之外');
    await stopWaitingAndConfirm(tester);
    handle.dispose();
  });
}
