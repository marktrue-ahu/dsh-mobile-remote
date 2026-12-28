// App 自身更新门禁（#272 去事务化）：只看固定发布（currentRelease）、已加载插件内容与
// currentReleaseHealth；不再读取 pluginUpdate/journal/transaction。下载前重新读取当前状态并重判。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/update_core.dart';
import 'package:dsh_mobile_app/updater.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const pluginHash =
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const apkHash =
    'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const oldHash =
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const hostBase = 'http://192.168.1.5:3080';
const mount = '/m';

Map<String, dynamic> releaseJson({String version = '3.3.0+55'}) => {
  'schema': 1,
  'manifestUrl': '$hostBase$mount/api/update/manifest',
  'app': {
    'version': version,
    'file': 'app.apk',
    'size': 4096,
    'sha256': apkHash,
    'url': '$hostBase$mount/api/update/apk?release=r1&sha256=$apkHash',
  },
  'plugin': {
    'version': '3.3.0',
    'file': 'plugin.tgz',
    'size': 2048,
    'sha256': oldHash,
    'contentSha256': pluginHash,
    'url': '$hostBase$mount/api/update/plugin',
  },
};

Map<String, dynamic> healthJson({
  String state = 'confirmed',
  String running = pluginHash,
  String instanceId = 'inst-1',
}) => {
  'state': state,
  'runningContentSha256': running,
  'instanceId': instanceId,
};

Map<String, dynamic> bootstrapJson({
  Map<String, dynamic>? currentRelease,
  Map<String, dynamic>? health,
  bool includeHealth = true,
  bool includeRelease = true,
  Map<String, dynamic>? legacyPluginUpdate,
  String loaded = pluginHash,
  String instanceId = 'inst-1',
}) => {
  'plugin': {
    'version': '3.3.0',
    'contentSha256': loaded,
    'instanceId': instanceId,
  },
  'pluginUpdate': ?legacyPluginUpdate,
  if (includeRelease)
    'currentRelease': currentRelease ?? {'releaseId': 'r1', 'release': releaseJson()},
  if (includeHealth) 'currentReleaseHealth': health ?? healthJson(),
};

AppStore storeFor(Api client, {void Function()? onInstall}) => AppStore(
  apiClient: client,
  localVersion: () async => parseAppVersion('3.2.0+44'),
  installer: (candidate, {onProgress, onStage, cancel}) async {
    onInstall?.call();
    return null;
  },
);

Future<Api> absorb(Api client) async {
  client.absorbBootstrap(await client.getJson('/api/bootstrap'));
  return client;
}

Future<AppStore> storeWith(
  Map<String, dynamic> data, {
  void Function()? onInstall,
}) async {
  final client = Api(
    client: MockClient((_) async => http.Response(jsonEncode(data), 200)),
  )..baseUrl = hostBase;
  final store = storeFor(client, onInstall: onInstall);
  addTearDown(store.dispose);
  await store.loadPrefs();
  await absorb(client);
  return store;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('缺少固定发布 → 拒绝 plugin-release-unconfirmed', () async {
    final store = await storeWith(bootstrapJson(includeRelease: false));
    final gate = store.appUpdateGate();
    expect(gate.allowed, isFalse);
    expect(gate.reason, 'plugin-release-unconfirmed');
  });

  test('候选与固定发布不匹配 → 拒绝 plugin-release-unconfirmed', () async {
    final store = await storeWith(bootstrapJson());
    final release = ReleaseSnapshot.fromJson(releaseJson())!;
    final candidate = UpdateCandidate(
      version: '3.4.0+60',
      downloadUrl: release.app.url,
      sizeBytes: release.app.size,
      sha256: release.app.sha256,
      source: 'host',
      release: release,
    );
    final gate = store.appUpdateGate(candidate);
    expect(gate.allowed, isFalse);
    expect(gate.reason, 'plugin-release-unconfirmed');
  });

  test('已加载插件内容与固定发布不一致 → 拒绝 plugin-content-mismatch', () async {
    final store = await storeWith(bootstrapJson(loaded: oldHash));
    final candidate = ReleaseSnapshot.fromJson(releaseJson())!.candidate;
    final gate = store.appUpdateGate(candidate);
    expect(gate.allowed, isFalse);
    expect(gate.reason, 'plugin-content-mismatch');
  });

  test('健康 confirmed 或旧宿主无 health → 允许；waiting/运行内容/实例不符 → health-unconfirmed', () async {
    final candidate = ReleaseSnapshot.fromJson(releaseJson())!.candidate;

    final confirmed = await storeWith(bootstrapJson());
    expect(confirmed.appUpdateGate(candidate).allowed, isTrue);

    final legacy = await storeWith(bootstrapJson(includeHealth: false));
    expect(legacy.appUpdateGate(candidate).allowed, isTrue);

    for (final data in [
      bootstrapJson(health: healthJson(state: 'waiting')),
      bootstrapJson(health: healthJson(state: 'failed')),
      bootstrapJson(health: healthJson(running: oldHash)),
      bootstrapJson(instanceId: 'inst-2', health: healthJson(instanceId: 'inst-1')),
      // 宿主给出 health 实例身份、但客户端没有插件实例身份时也不得放行。
      bootstrapJson(instanceId: '', health: healthJson(instanceId: 'inst-1')),
    ]) {
      final store = await storeWith(data);
      final gate = store.appUpdateGate(candidate);
      expect(gate.allowed, isFalse);
      expect(gate.reason, 'plugin-health-unconfirmed');
    }
  });

  test('旧宿主 pluginUpdate 的 update-available 被忽略：只消费 currentRelease 与健康', () async {
    final data = bootstrapJson(
      legacyPluginUpdate: {
        'state': 'update-available',
        'canSelfUpdate': true,
        'release': releaseJson(version: '3.9.0+99'),
        'transaction': {'opId': 'old-op', 'phase': 'staging'},
      },
    );
    final client = Api(
      client: MockClient((_) async => http.Response(jsonEncode(data), 200)),
    )..baseUrl = hostBase;
    final store = storeFor(client);
    addTearDown(store.dispose);
    await store.loadPrefs();
    await absorb(client);

    final outcome = await Updater.check(store);
    expect(outcome.verdict, UpdateVerdict.updateAvailable);
    expect(outcome.candidate?.version, '3.3.0+55');
    expect(store.appUpdateGate(outcome.candidate).allowed, isTrue);
  });

  test('下载前刷新失败 → 拒绝安装，不调用 installer', () async {
    var calls = 0;
    var installs = 0;
    final data = bootstrapJson();
    final client = Api(
      client: MockClient((_) async {
        calls++;
        if (calls == 1) return http.Response(jsonEncode(data), 200);
        return http.Response(
          jsonEncode({'error': 'internal', 'detail': 'boom'}),
          500,
        );
      }),
    )..baseUrl = hostBase;
    final store = storeFor(client, onInstall: () => installs++);
    addTearDown(store.dispose);
    await store.loadPrefs();
    await absorb(client);

    final candidate = (await Updater.check(store)).candidate!;
    final result = await store.installAppUpdate(candidate);
    expect(result, contains('无法复核'));
    expect(installs, 0);
  });

  test('下载前刷新发现内容已变 → 重跑门禁并拒绝安装', () async {
    var calls = 0;
    var installs = 0;
    final healthy = bootstrapJson();
    final changed = bootstrapJson(loaded: oldHash);
    final client = Api(
      client: MockClient((_) async {
        calls++;
        return http.Response(
          jsonEncode(calls == 1 ? healthy : changed),
          200,
        );
      }),
    )..baseUrl = hostBase;
    final store = storeFor(client, onInstall: () => installs++);
    addTearDown(store.dispose);
    await store.loadPrefs();
    await absorb(client);

    final candidate = (await Updater.check(store)).candidate!;
    final result = await store.installAppUpdate(candidate);
    expect(result, contains('不一致'));
    expect(installs, 0);
  });

  test('旧宿主无 health 且内容匹配 → 允许安装', () async {
    var installs = 0;
    final store = await storeWith(
      bootstrapJson(includeHealth: false),
      onInstall: () => installs++,
    );
    final candidate = (await Updater.check(store)).candidate!;
    expect(await store.installAppUpdate(candidate), isNull);
    expect(installs, 1);
  });

  test('候选无内嵌 release 时门禁与安装共用 currentRelease（不会在安装阶段丢目标）', () async {
    var installs = 0;
    final store = await storeWith(
      bootstrapJson(),
      onInstall: () => installs++,
    );
    final release = ReleaseSnapshot.fromJson(releaseJson())!;
    final candidate = UpdateCandidate(
      version: release.app.version,
      downloadUrl: release.app.url,
      sizeBytes: release.app.size,
      sha256: release.app.sha256,
      source: 'host',
      release: null,
    );
    final gate = store.appUpdateGate(candidate);
    expect(gate.allowed, isTrue);
    expect(await store.installAppUpdate(candidate), isNull);
    expect(installs, 1);
  });

  test('门禁拒绝与缺少固定发布文案在英文界面走 L10n（不显示中文）', () async {
    addTearDown(() => L10n.lang = 'zh');
    final store = await storeWith(bootstrapJson(loaded: oldHash));
    L10n.lang = 'en';
    final candidate = ReleaseSnapshot.fromJson(releaseJson())!.candidate;
    final blocked = await store.installAppUpdate(candidate);
    expect(blocked, contains('desktop DSH Plugins page'));
    expect(blocked, isNot(contains('电脑端')));
    final missing = await store.checkFixedAppUpdate(null);
    expect(missing.error, contains('desktop DSH Plugins page'));
    expect(missing.error, isNot(contains('电脑端')));
  });
}
