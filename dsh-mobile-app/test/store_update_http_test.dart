// App APK 更新 HTTP/状态回归（#272 去自更新后）：固定发布 → 自动检查候选 → 安装前复核。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/update_core.dart';
import 'package:dsh_mobile_app/updater.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:package_info_plus/package_info_plus.dart';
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

Map<String, dynamic> bootstrapJson() => {
  'plugin': {
    'version': '3.3.0',
    'contentSha256': pluginHash,
    'instanceId': 'inst-1',
  },
  'currentRelease': {'releaseId': 'r1', 'release': releaseJson()},
  'currentReleaseHealth': {
    'state': 'confirmed',
    'runningContentSha256': pluginHash,
    'instanceId': 'inst-1',
  },
};

void localVersion() => PackageInfo.setMockInitialValues(
  appName: 'DSH',
  packageName: 'com.dsh.remote',
  version: '3.2.0',
  buildNumber: '44',
  buildSignature: '',
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    localVersion();
  });

  test('自动检查命中固定发布并写入候选；10 秒内不重复请求', () async {
    var bootstrapCalls = 0;
    final client = Api(
      client: MockClient((request) async {
        if (request.url.path.endsWith('/api/bootstrap')) {
          bootstrapCalls++;
          return http.Response(jsonEncode(bootstrapJson()), 200);
        }
        return http.Response(jsonEncode({'error': 'not-found'}), 404);
      }),
    )..baseUrl = hostBase
      ..token = 'test-token';
    final store = AppStore(apiClient: client);
    addTearDown(store.dispose);
    await store.loadPrefs();
    client.absorbBootstrap(await client.getJson('/api/bootstrap'));

    await store.autoCheckAppUpdate();
    expect(store.updateCandidate?.version, '3.3.0+55');
    expect(store.updateCandidate?.downloadUrl, contains('/api/update/apk'));
    expect(bootstrapCalls, 1);
    await store.autoCheckAppUpdate();
    expect(bootstrapCalls, 1, reason: '10 秒节流窗口内不重复自动检查');

    store.clearUpdateCandidate();
    expect(store.updateCandidate, isNull);
  });

  test('安装前复核：重新读取 bootstrap 后门禁仍通过才调用 installer', () async {
    var bootstrapCalls = 0;
    var installs = 0;
    final client = Api(
      client: MockClient((request) async {
        if (request.url.path.endsWith('/api/bootstrap')) {
          bootstrapCalls++;
          return http.Response(jsonEncode(bootstrapJson()), 200);
        }
        return http.Response(jsonEncode({'error': 'not-found'}), 404);
      }),
    )..baseUrl = hostBase
      ..token = 'test-token';
    final store = AppStore(
      apiClient: client,
      localVersion: () async => parseAppVersion('3.2.0+44'),
      installer: (candidate, {onProgress, onStage, cancel}) async {
        installs++;
        return null;
      },
    );
    addTearDown(store.dispose);
    await store.loadPrefs();
    client.absorbBootstrap(await client.getJson('/api/bootstrap'));
    final outcome = await store.checkFixedAppUpdate(
      ReleaseSnapshot.fromJson(releaseJson()),
    );
    final candidate = outcome.candidate!;
    expect(await store.installAppUpdate(candidate), isNull);
    expect(installs, 1);
    expect(bootstrapCalls, 2, reason: '吸收 bootstrap 一次 + 安装前 refresh 一次');
  });

  test('安装前复核遇到 401 → 返回认证提示且不调用 installer', () async {
    var calls = 0;
    var installs = 0;
    final client = Api(
      client: MockClient((_) async {
        calls++;
        if (calls == 1) {
          return http.Response(jsonEncode(bootstrapJson()), 200);
        }
        return http.Response(
          jsonEncode({'error': 'auth-not-configured', 'detail': '认证未配置'}),
          401,
          headers: {'content-type': 'application/json; charset=utf-8'},
        );
      }),
    )..baseUrl = hostBase
      ..token = 'test-token';
    final store = AppStore(
      apiClient: client,
      localVersion: () async => parseAppVersion('3.2.0+44'),
      installer: (candidate, {onProgress, onStage, cancel}) async {
        installs++;
        return null;
      },
    );
    addTearDown(store.dispose);
    await store.loadPrefs();
    client.absorbBootstrap(await client.getJson('/api/bootstrap'));
    final candidate = ReleaseSnapshot.fromJson(releaseJson())!.candidate;
    final result = await store.installAppUpdate(candidate);
    expect(result, contains('状态目录'));
    expect(installs, 0);
  });

  test('旧宿主没有 currentRelease 时回退 /update/manifest 固定目标', () async {
    final client = Api(
      client: MockClient((request) async {
        if (request.url.path.endsWith('/api/bootstrap')) {
          return http.Response(
            jsonEncode({
              'plugin': {
                'version': '3.3.0',
                'contentSha256': pluginHash,
                'instanceId': 'inst-1',
              },
              'pluginUpdate': {
                'state': 'update-available',
                'canSelfUpdate': true,
                'release': releaseJson(version: '3.9.0+99'),
              },
            }),
            200,
          );
        }
        if (request.url.path.endsWith('/api/update/manifest')) {
          return http.Response(
            jsonEncode({'ok': true, 'manifest': releaseJson()}),
            200,
          );
        }
        return http.Response(jsonEncode({'error': 'not-found'}), 404);
      }),
    )..baseUrl = hostBase
      ..token = 'test-token';
    final store = AppStore(apiClient: client);
    addTearDown(store.dispose);
    await store.loadPrefs();
    client.absorbBootstrap(await client.getJson('/api/bootstrap'));

    final outcome = await Updater.check(store);
    expect(outcome.error, isNull);
    expect(outcome.candidate?.version, '3.3.0+55',
        reason: '忽略旧 pluginUpdate.release，走主机清单兜底');
  });

  test('自动检查发现本机已到目标版本后清除过期候选（不残留横幅）', () async {
    var local = '3.2.0+44';
    var now = DateTime.utc(2026, 12, 28, 8, 0);
    final client = Api(
      client: MockClient((request) async {
        if (request.url.path.endsWith('/api/bootstrap')) {
          return http.Response(jsonEncode(bootstrapJson()), 200);
        }
        return http.Response(jsonEncode({'error': 'not-found'}), 404);
      }),
    )..baseUrl = hostBase
      ..token = 'test-token';
    final store = AppStore(
      apiClient: client,
      localVersion: () async => parseAppVersion(local),
      clock: () => now,
    );
    addTearDown(store.dispose);
    await store.loadPrefs();
    client.absorbBootstrap(await client.getJson('/api/bootstrap'));
    await store.autoCheckAppUpdate();
    expect(store.updateCandidate?.version, '3.3.0+55');

    local = '3.3.0+55';
    now = now.add(const Duration(seconds: 11));
    await store.autoCheckAppUpdate();
    expect(store.updateCandidate, isNull);
  });
}
