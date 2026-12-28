// GitLab #236：同版本内容哈希更新（本地/预发布通道）+ 安装后内容确认 + 自动静默检查接线。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/main.dart' show RootScreen;
import 'package:dsh_mobile_app/screens/home_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:dsh_mobile_app/update_core.dart';
import 'package:dsh_mobile_app/updater.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const hostBase = 'http://192.168.1.5:3080';
const mount = '/m';
const oldHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const pluginHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const remoteAppHash = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const oldInstalledHash = 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

Map<String, dynamic> releaseJson({
  String appVersion = '3.4.3+84',
  String pluginVersion = '3.4.3-alpha.3',
  String appSha = remoteAppHash,
}) => {
  'schema': 1,
  'manifestUrl': '$hostBase$mount/api/update/manifest',
  'app': {
    'version': appVersion,
    'file': 'DSH-Remote-v3.4.3.apk',
    'size': 4096,
    'sha256': appSha,
    'url': '$hostBase$mount/api/update/apk?release=r1&sha256=$appSha',
  },
  'plugin': {
    'version': pluginVersion,
    'file': 'dsh-mobile-remote.tgz',
    'size': 2048,
    'sha256': oldHash,
    'contentSha256': pluginHash,
    'url': '$hostBase$mount/api/update/plugin?release=r1&sha256=$oldHash',
  },
};

ReleaseSnapshot releaseOf({
  String appVersion = '3.4.3+84',
  String pluginVersion = '3.4.3-alpha.3',
  String appSha = remoteAppHash,
}) => ReleaseSnapshot.fromJson(releaseJson(
  appVersion: appVersion,
  pluginVersion: pluginVersion,
  appSha: appSha,
))!;

Map<String, dynamic> bootstrapJson({
  Map<String, dynamic>? release,
  String pluginVersion = '3.4.3-alpha.3',
  String loaded = pluginHash,
}) {
  final rel = release ?? releaseJson(pluginVersion: pluginVersion);
  return {
    'plugin': {
      'version': pluginVersion,
      'contentSha256': loaded,
      'instanceId': 'inst-1',
    },
    'currentRelease': {'releaseId': 'r1', 'release': rel},
    'currentReleaseHealth': {
      'state': 'confirmed',
      'runningContentSha256': loaded,
      'instanceId': 'inst-1',
    },
  };
}

Api makeClient({Map<String, dynamic>? bootstrap, List<String>? paths}) {
  final client = Api(
    client: MockClient((request) async {
      paths?.add(request.url.path);
      if (request.url.path.endsWith('/api/bootstrap')) {
        return http.Response(
          jsonEncode(bootstrap ?? bootstrapJson()),
          200,
          headers: {'content-type': 'application/json; charset=utf-8'},
        );
      }
      return http.Response(
        jsonEncode({'error': 'not-found'}),
        404,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
    }),
  );
  client.baseUrl = hostBase;
  client.path = mount;
  client.token = 'test-token';
  return client;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('#236 verdictForContentHash / 预发布通道判定', () {
    final local = parseAppVersion('3.4.3+84')!;
    final sameVersion = parseAppVersion('3.4.3+84')!;

    test('预发布 & 同 core+build & 不同 sha → updateAvailable', () {
      expect(
        verdictForContentHash(
          local: local,
          remote: sameVersion,
          pluginVersion: '3.4.3-alpha.3',
          remoteAppSha256: remoteAppHash,
          installedApkSha256: oldInstalledHash,
        ),
        UpdateVerdict.updateAvailable,
      );
      expect(
        verdictForContentHash(
          local: local,
          remote: sameVersion,
          pluginVersion: '3.4.3-rc.1',
          remoteAppSha256: remoteAppHash,
          installedApkSha256: oldInstalledHash,
        ),
        UpdateVerdict.updateAvailable,
      );
    });

    test('同 sha → upToDate（忽略大小写/空白）；本机 hash 读不到或非法 → upToDate', () {
      expect(
        verdictForContentHash(
          local: local,
          remote: sameVersion,
          pluginVersion: '3.4.3-alpha.3',
          remoteAppSha256: remoteAppHash,
          installedApkSha256: remoteAppHash.toUpperCase(),
        ),
        UpdateVerdict.upToDate,
      );
      for (final bad in <String?>[null, '', 'not-a-hash', 'c' * 63, 'g' * 64]) {
        expect(
          verdictForContentHash(
            local: local,
            remote: sameVersion,
            pluginVersion: '3.4.3-alpha.3',
            remoteAppSha256: remoteAppHash,
            installedApkSha256: bad,
          ),
          UpdateVerdict.upToDate,
          reason: 'installed=$bad 应保守 upToDate',
        );
      }
    });

    test('远端 sha 非法 → upToDate；stable 插件 → upToDate（即使 sha 不同）', () {
      expect(
        verdictForContentHash(
          local: local,
          remote: sameVersion,
          pluginVersion: '3.4.3-alpha.3',
          remoteAppSha256: 'bad',
          installedApkSha256: oldInstalledHash,
        ),
        UpdateVerdict.upToDate,
      );
      for (final stable in ['3.4.3', '3.4.3+84', 'v3.4.3']) {
        expect(
          verdictForContentHash(
            local: local,
            remote: sameVersion,
            pluginVersion: stable,
            remoteAppSha256: remoteAppHash,
            installedApkSha256: oldInstalledHash,
          ),
          UpdateVerdict.upToDate,
          reason: '$stable 稳定版不得触发同版本内容更新',
        );
      }
    });

    test('remoteOlder 优先不降级；版本更新仍按版本判定', () {
      // 本机 build 更高：即使预发布且 sha 不同，也绝不降级。
      expect(
        verdictForContentHash(
          local: parseAppVersion('3.4.3+85')!,
          remote: sameVersion,
          pluginVersion: '3.4.3-alpha.3',
          remoteAppSha256: remoteAppHash,
          installedApkSha256: oldInstalledHash,
        ),
        UpdateVerdict.remoteOlder,
      );
      // 主版本更高同理。
      expect(
        verdictForContentHash(
          local: parseAppVersion('3.4.4+84')!,
          remote: sameVersion,
          pluginVersion: '3.4.3-alpha.3',
          remoteAppSha256: remoteAppHash,
          installedApkSha256: oldInstalledHash,
        ),
        UpdateVerdict.remoteOlder,
      );
      // 本机 build 更低：按版本更新（即便 stable、即使 hash 相同）。
      expect(
        verdictForContentHash(
          local: parseAppVersion('3.4.3+83')!,
          remote: sameVersion,
          pluginVersion: '3.4.3',
          remoteAppSha256: remoteAppHash,
          installedApkSha256: remoteAppHash,
        ),
        UpdateVerdict.updateAvailable,
      );
      // 任一侧未显式带 build：不进入同版本内容更新（保守 upToDate）。
      expect(
        verdictForContentHash(
          local: parseAppVersion('3.4.3')!,
          remote: parseAppVersion('3.4.3')!,
          pluginVersion: '3.4.3-alpha.3',
          remoteAppSha256: remoteAppHash,
          installedApkSha256: oldInstalledHash,
        ),
        UpdateVerdict.upToDate,
      );
    });

    test('isPrereleasePluginVersion / normalizeSha256Hex', () {
      expect(isPrereleasePluginVersion('3.4.3-alpha.3'), isTrue);
      expect(isPrereleasePluginVersion('3.4.3-rc.1'), isTrue);
      expect(isPrereleasePluginVersion('v3.4.3-alpha.3'), isTrue);
      expect(isPrereleasePluginVersion('3.4.3-alpha.3+84'), isTrue);
      expect(isPrereleasePluginVersion('3.4.3'), isFalse);
      expect(isPrereleasePluginVersion('3.4.3+84'), isFalse);
      expect(isPrereleasePluginVersion(''), isFalse);
      expect(isPrereleasePluginVersion('not-a-version'), isFalse);
      expect(normalizeSha256Hex('  $remoteAppHash  '), remoteAppHash);
      expect(normalizeSha256Hex(remoteAppHash.toUpperCase()), remoteAppHash);
      expect(normalizeSha256Hex(null), isNull);
      expect(normalizeSha256Hex('xyz'), isNull);
    });
  });

  // ── checkFixedAppUpdate 判定表 ────────────────────────────────────────

  group('#236 checkFixedAppUpdate：同版本内容哈希接入', () {
    Future<UpdateCheckOutcome> check({
      required AppVersion installedVersion,
      String? installedHash,
      String pluginVersion = '3.4.3-alpha.3',
      String appVersion = '3.4.3+84',
      String appSha = remoteAppHash,
      void Function()? onHashRead,
      Future<String?> Function()? hashProvider,
    }) async {
      final client = makeClient();
      final store = AppStore(
        apiClient: client,
        localVersion: () async => installedVersion,
        installedApkSha256: hashProvider ??
            () async {
              onHashRead?.call();
              return installedHash;
            },
      );
      addTearDown(store.dispose);
      return store.checkFixedAppUpdate(releaseOf(
        appVersion: appVersion,
        pluginVersion: pluginVersion,
        appSha: appSha,
      ));
    }

    final local = parseAppVersion('3.4.3+84')!;

    test('预发布同版本不同 sha → updateAvailable 且候选携带远端 sha', () async {
      var reads = 0;
      final outcome = await check(
        installedVersion: local,
        installedHash: oldInstalledHash,
        onHashRead: () => reads++,
      );
      expect(outcome.verdict, UpdateVerdict.updateAvailable);
      expect(outcome.candidate?.version, '3.4.3+84', reason: '不伪造版本号/manifest 版本');
      expect(outcome.candidate?.sha256, remoteAppHash);
      expect(outcome.candidate?.sizeBytes, 4096);
      expect(reads, 1);
    });

    test('同 sha → upToDate；本机 hash 读取失败/抛错/非法 → upToDate（保守）', () async {
      final same = await check(
        installedVersion: local,
        installedHash: remoteAppHash,
      );
      expect(same.verdict, UpdateVerdict.upToDate);
      expect(same.candidate, isNotNull);

      for (final bad in <Future<String?> Function()>[
        () async => null,
        () async => 'not-a-hash',
        () async => throw StateError('read failed'),
      ]) {
        final outcome = await check(
          installedVersion: local,
          hashProvider: bad,
        );
        expect(outcome.verdict, UpdateVerdict.upToDate);
      }
    });

    test('stable 插件同版本不同 sha → upToDate，且不读取本机 APK hash', () async {
      var reads = 0;
      final outcome = await check(
        installedVersion: local,
        installedHash: oldInstalledHash,
        pluginVersion: '3.4.3',
        onHashRead: () => reads++,
      );
      expect(outcome.verdict, UpdateVerdict.upToDate);
      expect(reads, 0, reason: 'stable 不触发同版本内容更新，也不应哈希大 APK');
    });

    test('remoteOlder 优先不降级，且不读取本机 hash', () async {
      var reads = 0;
      final outcome = await check(
        installedVersion: parseAppVersion('3.4.3+85')!,
        installedHash: oldInstalledHash,
        onHashRead: () => reads++,
      );
      expect(outcome.verdict, UpdateVerdict.remoteOlder);
      expect(reads, 0);
    });

    test('正常版本更新走原判定（不读本机 hash）', () async {
      var reads = 0;
      final newer = await check(
        installedVersion: parseAppVersion('3.4.3+83')!,
        installedHash: oldInstalledHash,
        pluginVersion: '3.4.3',
        onHashRead: () => reads++,
      );
      expect(newer.verdict, UpdateVerdict.updateAvailable);
      expect(reads, 0);
    });
  });

  group('#236 自动静默检查 autoCheckAppUpdate', () {
    test('未配置连接 / 已销毁 / 手动检查中 → 不执行、不读 hash', () async {
      var hashReads = 0;
      final client = makeClient();
      final store = AppStore(
        apiClient: client,
        localVersion: () async => parseAppVersion('3.4.3+84'),
        installedApkSha256: () async {
          hashReads++;
          return oldInstalledHash;
        },
      );
      await store.loadPrefs();
      client.absorbUpdateState(bootstrapJson());

      // 未配置连接（baseUrl 为空）。
      client.baseUrl = '';
      await store.autoCheckAppUpdate();
      expect(hashReads, 0);
      expect(store.updateCandidate, isNull);

      // 手动检查进行中。
      client.baseUrl = hostBase;
      store.updateChecking = true;
      await store.autoCheckAppUpdate();
      expect(hashReads, 0);
      expect(store.updateCandidate, isNull);
      expect(store.updateChecking, isTrue, reason: '不得抢占/复位手动检查状态');
      store.updateChecking = false;

      // 已销毁。
      store.dispose();
      client.baseUrl = hostBase;
      await store.autoCheckAppUpdate();
      expect(hashReads, 0);
    });

    test('命中同版本内容更新 → 写 updateCandidate（首页横幅数据）；10 秒节流与并发去重', () async {
      var hashReads = 0;
      var now = DateTime.utc(2026, 12, 17, 8, 0);
      final client = makeClient();
      final store = AppStore(
        apiClient: client,
        localVersion: () async => parseAppVersion('3.4.3+84'),
        installedApkSha256: () async {
          hashReads++;
          return oldInstalledHash;
        },
        clock: () => now,
      );
      addTearDown(store.dispose);
      await store.loadPrefs();
      client.absorbUpdateState(bootstrapJson());

      await store.autoCheckAppUpdate();
      expect(store.updateCandidate?.version, '3.4.3+84');
      expect(store.updateCandidate?.sha256, remoteAppHash);
      expect(store.updateChecking, isFalse);
      expect(hashReads, 1);

      // 10 秒内重复触发（如启动 bootstrap 后立刻回前台）不重复执行。
      await store.autoCheckAppUpdate();
      expect(hashReads, 1);
      expect(store.updateCandidate?.sha256, remoteAppHash);

      // 超过节流窗口后可再次检查。
      now = now.add(const Duration(seconds: 11));
      await store.autoCheckAppUpdate();
      expect(hashReads, 2);
    });

    test('并发触发共享同一在飞任务，不重复读取/检查', () async {
      final gate = Completer<String?>();
      var hashReads = 0;
      final client = makeClient();
      final store = AppStore(
        apiClient: client,
        localVersion: () async => parseAppVersion('3.4.3+84'),
        installedApkSha256: () {
          hashReads++;
          return gate.future;
        },
      );
      addTearDown(store.dispose);
      await store.loadPrefs();
      client.absorbUpdateState(bootstrapJson());

      final first = store.autoCheckAppUpdate();
      final second = store.autoCheckAppUpdate();
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(hashReads, 1, reason: '并发调用不得启动第二次检查');
      gate.complete(oldInstalledHash);
      await Future.wait([first, second]);
      expect(store.updateCandidate?.sha256, remoteAppHash);
      expect(store.updateChecking, isFalse);
    });

    test('失败静默：无固定发布/主机清单不可用时不抛错、不残留 updateChecking；同版本不误报', () async {
      final client = makeClient();
      client.absorbUpdateState({
        'plugin': {'version': '0.0.0', 'contentSha256': ''},
      });
      final store = AppStore(
        apiClient: client,
        localVersion: () async => parseAppVersion('3.4.3+84'),
        installedApkSha256: () async => oldInstalledHash,
      );
      addTearDown(store.dispose);
      await store.loadPrefs();
      await store.autoCheckAppUpdate();
      expect(store.updateChecking, isFalse);
      expect(store.updateCandidate, isNull);

      // 稳定通道同版本不同 hash：不产生候选。
      client.absorbUpdateState(bootstrapJson(
        release: releaseJson(pluginVersion: '3.4.3'),
        pluginVersion: '3.4.3',
      ));
      await store.autoCheckAppUpdate();
      expect(store.updateCandidate, isNull);
      expect(store.updateChecking, isFalse);
    });

    testWidgets('自动检查命中同版本候选 → 首页横幅出现（不伪造版本号）', (tester) async {
      final client = makeClient();
      final store = AppStore(
        apiClient: client,
        localVersion: () async => parseAppVersion('3.4.3+84'),
        installedApkSha256: () async => oldInstalledHash,
      );
      addTearDown(store.dispose);
      await store.loadPrefs();
      client.absorbUpdateState(bootstrapJson());
      await store.autoCheckAppUpdate();
      expect(store.updateCandidate?.version, '3.4.3+84');
      expect(store.updateCandidate?.sha256, remoteAppHash);

      await tester.pumpWidget(MaterialApp(
        theme: DshTheme.light(),
        home: Scaffold(
          body: HomeScreen(store: store, visible: true, onOpenSession: () {}),
        ),
      ));
      await tester.pump(const Duration(milliseconds: 120));
      expect(find.textContaining('发现新版本 v3.4.3+84'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    });
  });

  // ── 自动检查生产接线：启动 bootstrap 就绪 + 回前台 ────────────────────

  group('#236 自动检查触发接线（RootScreen）', () {
    Future<void> pumpRoot(
      WidgetTester tester, {
      required _TriggerStore store,
      required Api api,
    }) async {
      await tester.pumpWidget(
        MaterialApp(
          home: RootScreen(key: UniqueKey(), storeOverride: store, apiOverride: api),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets('启动：bootstrap（refreshAll）成功后才自动检查；未就绪不触发', (tester) async {
      final api = makeClient();
      final store = _TriggerStore(api);
      await store.loadPrefs();
      await store.markIconMigrationTipShown();
      store.refreshOk = true;
      await pumpRoot(tester, store: store, api: api);
      expect(store.connectCalls, 1);
      expect(store.refreshCalls, 1);
      expect(store.autoChecks, 1, reason: '启动且 bootstrap 就绪后静默检查一次');

      // 未就绪（刷新失败）不触发。
      final offline = _TriggerStore(makeClient());
      await offline.loadPrefs();
      await offline.markIconMigrationTipShown();
      offline.refreshOk = false;
      await pumpRoot(tester, store: offline, api: makeClient());
      expect(offline.refreshCalls, 1);
      expect(offline.autoChecks, 0, reason: '连接/bootstrap 未就绪不得自动检查');
      addTearDown(store.dispose);
      addTearDown(offline.dispose);
    });

    testWidgets('回前台：connect 确认成功才自动检查；离线不触发；重复前台由 store 节流', (tester) async {
      final api = makeClient();
      final store = _TriggerStore(api);
      await store.loadPrefs();
      await store.markIconMigrationTipShown();
      store.refreshOk = false; // 启动未就绪，避免影响回前台计数
      await pumpRoot(tester, store: store, api: api);
      expect(store.autoChecks, 0);

      store.resumeConnected = true;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(store.resumeCalls, 1);
      expect(store.autoChecks, 1, reason: '回前台且连接确认后自动检查');

      store.resumeConnected = false;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(store.resumeCalls, 2);
      expect(store.autoChecks, 1, reason: '回前台但连接未就绪不触发');
      addTearDown(store.dispose);
    });

    testWidgets('未配置连接：启动/回前台不做自动检查', (tester) async {
      final api = Api()
        ..baseUrl = ''
        ..path = mount
        ..token = '';
      final store = _TriggerStore(api);
      await store.loadPrefs();
      await store.markIconMigrationTipShown();
      await pumpRoot(tester, store: store, api: api);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(store.connectCalls, 0);
      expect(store.refreshCalls, 0);
      expect(store.autoChecks, 0);
      addTearDown(store.dispose);
    });
  });
}


/// 仅用于验证 RootScreen 的触发接线：不触网、直接记录调用。
class _TriggerStore extends AppStore {
  _TriggerStore(Api api) : super(apiClient: api);

  int connectCalls = 0;
  int refreshCalls = 0;
  int resumeCalls = 0;
  int autoChecks = 0;
  bool refreshOk = true;
  bool resumeConnected = true;

  @override
  void connect() {
    connectCalls++;
  }

  @override
  Future<bool> refreshAll() async {
    refreshCalls++;
    return refreshOk;
  }

  @override
  Future<void> resume() async {
    resumeCalls++;
    connState = resumeConnected ? 'connected' : 'offline';
  }

  @override
  Future<void> autoCheckAppUpdate() async {
    autoChecks++;
  }
}
