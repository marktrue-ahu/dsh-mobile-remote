// #163 P2：addProfile 是写 Keystore + 内存 profiles + prefs 的复合事务；
// write/readback/_saveProfiles 任一失败都必须回滚，重启后无档案、无凭据。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/connection_manager.dart';
import 'package:dsh_mobile_app/connection_profile.dart';
import 'package:dsh_mobile_app/credential_store.dart';
import 'package:dsh_mobile_app/profile_namespace.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _FaultCredentialStore implements CredentialStore {
  final Map<String, String> tokens = {};
  String active = '';
  bool failWrite = false;
  bool failRead = false;
  bool failDelete = false;
  int writeCalls = 0;

  @override
  Future<String?> readToken(String profileId) async {
    if (failRead) throw StateError('credential-read-failed');
    return tokens[profileId];
  }

  @override
  Future<String?> readActiveToken() async => tokens[active];

  @override
  Future<String?> activeProfileId() async => active.isEmpty ? null : active;

  @override
  Future<void> writeToken(String profileId, String token) async {
    writeCalls++;
    if (failWrite) throw StateError('credential-write-failed');
    tokens[profileId] = token;
  }

  @override
  Future<void> deleteToken(String profileId) async {
    if (failDelete) throw StateError('credential-delete-failed');
    tokens.remove(profileId);
    if (active == profileId) active = '';
  }

  @override
  Future<void> activate(String profileId) async {
    if (!tokens.containsKey(profileId)) throw StateError('credential-missing');
    active = profileId;
  }

  @override
  Future<void> deactivate() async => active = '';

  @override
  Future<void> refreshNative() async {}

  @override
  Future<CredentialStatus> status() async => CredentialStatus(
    activeProfileId: active,
    hasToken: tokens.containsKey(active),
  );
}

Future<ConnectionManager> _manager(_FaultCredentialStore creds) async =>
    ConnectionManager(api: Api()..baseUrl = '', credentials: creds);

Future<void> _expectNoPersistedProfile(
  ConnectionManager manager,
  _FaultCredentialStore creds,
) async {
  expect(manager.profiles, isEmpty);
  expect(manager.activeProfileId, isEmpty);
  expect(creds.tokens, isEmpty, reason: '失败不得留下孤儿 Keystore 凭据');
  final prefs = await SharedPreferences.getInstance();
  final raw = prefs.getString('dsh_mr_connection_profiles');
  expect(raw == null || raw == '[]', isTrue, reason: 'prefs 不得留半成品档案');

  // 模拟重启：同一 prefs/凭据重新 load，应仍是空档案。
  final restarted = ConnectionManager(
    api: Api()..baseUrl = '',
    credentials: creds,
  );
  await restarted.load();
  expect(restarted.profiles, isEmpty);
  expect(restarted.active, isNull);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('Keystore write 失败：回滚内存/prefs，重启无档案无凭据', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore()..failWrite = true;
    final manager = await _manager(creds);
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
      ),
      throwsA(anything),
    );
    await _expectNoPersistedProfile(manager, creds);
  });

  test('write 后 readback 失败：删除已写 token 并回滚档案', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore()..failRead = true;
    final manager = await _manager(creds);
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
      ),
      throwsA(anything),
    );
    await _expectNoPersistedProfile(manager, creds);
  });

  test('profiles 持久化部分写入后失败：恢复旧快照并删 token', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final manager = await _manager(creds);
    manager.persistOverride = () async {
      // 模拟 setString 写入了半成品后抛错；外层必须恢复旧快照。
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(
        'dsh_mr_connection_profiles',
        jsonEncode([
          {
            'id': 'orphan',
            'displayName': 'orphan',
            'baseUrls': ['https://orphan.example.com/m'],
          },
        ]),
      );
      throw StateError('partial-prefs-write');
    };
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
      ),
      throwsA(anything),
    );
    await _expectNoPersistedProfile(manager, creds);
  });
  test('回滚持久化也失败：marker 保留，重启后修复半成品', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final manager = await _manager(creds);
    manager.persistOverride = () async {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(
        'dsh_mr_connection_profiles',
        jsonEncode([
          {
            'id': 'orphan',
            'displayName': 'orphan',
            'baseUrls': ['https://orphan.example.com/m'],
          },
        ]),
      );
      throw StateError('forward-partial');
    };
    manager.restoreOverride = () async => throw StateError('rollback-failed');
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
      ),
      throwsA(anything),
    );
    final prefs = await SharedPreferences.getInstance();
    expect(
      prefs.getString('dsh_mr_add_txn'),
      isNotNull,
      reason: '回滚失败必须留 marker',
    );
    expect(creds.tokens, isEmpty, reason: 'token 清理仍应成功');

    // 模拟重启：load 通过 marker 修复 profiles，不留半成品。
    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.profiles, isEmpty);
    expect(restarted.connectionStateError, isEmpty);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
    final raw = prefs.getString('dsh_mr_connection_profiles');
    expect(raw == null || raw == '[]', isTrue);
  });

  test('回滚与凭据删除都失败：marker 保留并明确标记 cleanup-incomplete', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore()..failDelete = true;
    final manager = await _manager(creds);
    manager.persistOverride = () async {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString('dsh_mr_connection_profiles', '[{"id":"orphan"}]');
      throw StateError('forward-partial');
    };
    manager.restoreOverride = () async => throw StateError('rollback-failed');
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
      ),
      throwsA(anything),
    );
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('dsh_mr_add_txn'), isNotNull);
    expect(creds.tokens, isNotEmpty, reason: '删除失败时 token 仍在，不能假装清理完成');

    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.connectionStateError, contains('清理未完成'));
    expect(prefs.getString('dsh_mr_add_txn'), isNotNull);
    expect(restarted.profiles, isEmpty, reason: '内存不得展示半成品');

    // 存储/凭据恢复后再次 load 应完成修复。
    creds.failDelete = false;
    await restarted.load();
    expect(restarted.connectionStateError, isEmpty);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
    expect(restarted.profiles, isEmpty);
    expect(creds.tokens, isEmpty);
  });

  test('add 失败 gate 期间 A2 提交成功：串行队列不得用过时快照覆盖 A2', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final manager = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    final a = ConnectionProfile(
      id: ConnectionProfile.newId(),
      displayName: 'A',
      baseUrls: ['https://a.example.com/m'],
      hostId: 'host-a',
    );
    manager.profiles.add(a);
    manager.activeProfileId = a.id;
    manager.generation = 1;
    await creds.writeToken(a.id, 'a-token');
    await creds.activate(a.id);

    final entered = Completer<void>();
    final release = Completer<void>();
    manager.addProfileGate = () async {
      entered.complete();
      await release.future;
    };
    manager.persistOverride = () async {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(
        'dsh_mr_connection_profiles',
        jsonEncode([a.toJson()]),
      );
      throw StateError('forward-partial');
    };
    manager.restoreOverride = () async => throw StateError('rollback-failed');

    final addFuture = manager.addProfile(
      displayName: 'new',
      baseUrl: 'https://new.example.com/m',
      token: 'new-token',
    );
    await entered.future;
    final a2Future = manager.commitActiveBase('https://a2.example.com');
    release.complete();
    await expectLater(addFuture, throwsA(anything));
    expect(await a2Future, isTrue);
    expect(manager.active!.primaryBase, 'https://a2.example.com');
    expect(manager.generation, 2);
    expect(manager.profiles.map((p) => p.id), [a.id]);

    // 重启：marker 看到 A2 已推进 generation，只清失败新增，不覆盖 A2。
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('dsh_mr_add_txn'), isNotNull);
    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.connectionStateError, isEmpty);
    expect(restarted.active!.primaryBase, 'https://a2.example.com');
    expect(restarted.generation, 2);
    expect(restarted.profiles.map((p) => p.id), [a.id]);
    expect(creds.tokens.keys, [a.id]);
    final descriptor =
        jsonDecode(prefs.getString('dsh_native_connection')!) as Map;
    expect(descriptor['baseUrl'], 'https://a2.example.com');
    expect(descriptor['generation'], 2);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
  });
  test('marker 写入返回 false：不写 token/档案，重启干净', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final manager = await _manager(creds);
    manager.setStringOverride = (key, value) async {
      if (key == 'dsh_mr_add_txn') return false;
      return SharedPreferences.getInstance().then(
        (p) => p.setString(key, value),
      );
    };
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
      ),
      throwsA(anything),
    );
    expect(creds.writeCalls, 0, reason: 'marker 失败后不得继续写 token');
    expect(manager.profiles, isEmpty);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
    expect(prefs.getString('dsh_mr_connection_profiles'), isNull);
    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.profiles, isEmpty);
    expect(creds.tokens, isEmpty);
  });

  test('回滚/清 marker 返回 false：保留 marker，重启修复或明确告警', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final manager = await _manager(creds);
    final prefs = await SharedPreferences.getInstance();
    manager.setStringOverride = (key, value) async {
      if (key == 'dsh_mr_add_txn') return prefs.setString(key, value);
      if (key == 'dsh_mr_connection_profiles') {
        // 前向写半成品；若这是回滚写入（已存在 marker 且已有值），直接返回 false。
        await prefs.setString(
          key,
          jsonEncode([
            {
              'id': 'orphan',
              'displayName': 'orphan',
              'baseUrls': ['https://orphan.example.com/m'],
            },
          ]),
        );
        return true;
      }
      // active/generation 前向或回滚写返回 false。
      return false;
    };
    manager.removeOverride = (key) async => false;
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
      ),
      throwsA(anything),
    );
    expect(prefs.getString('dsh_mr_add_txn'), isNotNull);
    expect(creds.tokens, isEmpty);

    // 首次重启：恢复写也被注入 false，应保留 marker 并明确告警。
    final blocked = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    blocked.setStringOverride = (key, value) async => false;
    await blocked.load();
    expect(blocked.connectionStateError, contains('清理未完成'));
    expect(prefs.getString('dsh_mr_add_txn'), isNotNull);
    expect(blocked.profiles, isEmpty);

    // 存储恢复：再次 load 应修复并清除 marker。
    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.profiles, isEmpty);
    expect(restarted.connectionStateError, isEmpty);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
    expect(creds.tokens, isEmpty);
  });

  test('成功提交后 marker remove 返回 false：档案保留，重启清 marker', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final manager = await _manager(creds);
    final prefs = await SharedPreferences.getInstance();
    manager.removeOverride = (key) async => false;
    final created = await manager.addProfile(
      displayName: '测试电脑',
      baseUrl: 'https://home.example.com/m',
      token: 'token',
    );
    expect(manager.profiles.map((p) => p.id), [created.id]);
    expect(prefs.getString('dsh_mr_add_txn'), isNotNull);
    expect(creds.tokens.values, ['token']);

    // 重启看到 commit marker：只清 marker，不删除成功档案。
    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.profiles.map((p) => p.id), [created.id]);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
    expect(creds.tokens.values, ['token']);
  });
  test('commit marker 成功后 remove 抛错：保持新档案与凭据，重启保留', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final manager = await _manager(creds);
    final prefs = await SharedPreferences.getInstance();
    manager.removeOverride = (key) async => throw StateError('remove-throw');
    final created = await manager.addProfile(
      displayName: '测试电脑',
      baseUrl: 'https://home.example.com/m',
      token: 'token',
    );
    expect(manager.profiles.map((p) => p.id), [created.id]);
    expect(creds.tokens.values, ['token']);
    expect(prefs.getString('dsh_mr_add_txn'), isNotNull);
    expect(
      (jsonDecode(prefs.getString('dsh_mr_add_txn')!) as Map)['phase'],
      'commit',
    );

    // 重启：commit marker 只清理 marker，不能回滚已成功添加的档案/凭据。
    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.profiles.map((p) => p.id), [created.id]);
    expect(creds.tokens.values, ['token']);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
  });

  test('#275 切换提交后 commit marker 前崩溃：重启识别已提交，保留档案/token/descriptor 并清 marker', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final profile = ConnectionProfile(
      id: 'first-profile',
      displayName: 'home.example.com',
      baseUrls: ['https://home.example.com'],
      path: '/m',
      tlsPolicy: ProfileTlsPolicy.https,
      hostId: 'host-a',
      lastSeen: 1000,
    );
    final descriptor = jsonEncode(nativeConnectionDescriptor(
      profile: profile,
      hostId: 'host-a',
      generation: 1,
    ));
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(
      'dsh_mr_connection_profiles',
      jsonEncode([profile.toJson()]),
    );
    await prefs.setString('dsh_mr_active_profile', profile.id);
    await prefs.setInt('dsh_mr_connection_generation', 1);
    await prefs.setString('dsh_native_connection', descriptor);
    // 崩溃窗口：switchNow 的 _commitSwitchUnlocked 已持久化 active/gen=1，
    // 但 begin marker 尚未改写为 commit。
    await prefs.setString(
      'dsh_mr_add_txn',
      jsonEncode({
        'phase': 'begin',
        'newProfileId': profile.id,
        'profiles': <Object>[],
        'active': '',
        'generation': 0,
      }),
    );
    await creds.writeToken(profile.id, 'token');
    await creds.activate(profile.id);

    final manager = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await manager.load();
    expect(manager.connectionStateError, isEmpty);
    expect(manager.migrationState, 'complete');
    expect(manager.profiles.map((p) => p.id), [profile.id]);
    expect(manager.activeProfileId, profile.id);
    expect(manager.active!.hostId, 'host-a');
    expect(manager.active!.primaryBase, 'https://home.example.com');
    expect(manager.generation, 1);
    expect(await creds.readToken(profile.id), 'token', reason: '已提交连接不得删 token');
    expect(await creds.readActiveToken(), 'token');
    expect(manager.api.token, 'token');
    expect(manager.api.baseUrl, 'https://home.example.com');
    expect(prefs.getString('dsh_native_connection'), descriptor);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);

    // 再次 load 幂等：marker 已清且不出现 add-cleanup-incomplete。
    final again = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await again.load();
    expect(again.connectionStateError, isEmpty);
    expect(again.profiles.map((p) => p.id), [profile.id]);
    expect(await creds.readToken(profile.id), 'token');
  });

  test('#275 switchNow commit marker 写失败：回滚档案/token/marker 与 descriptor/Keystore/Api 一致，重启无残留', () async {
    SharedPreferences.setMockInitialValues({});
    final creds = _FaultCredentialStore();
    final api = Api()..baseUrl = '';
    final manager = ConnectionManager(
      api: api,
      credentials: creds,
      probeBootstrap: (_) async => {
        'plugin': {'hostId': 'host-a'},
      },
    );
    await manager.load();
    final oldScope = ProfileNamespace.scope;
    var markerWrites = 0;
    manager.setStringOverride = (key, value) async {
      if (key == 'dsh_mr_add_txn') {
        markerWrites++;
        if (markerWrites == 2) return false; // commit marker 写失败
      }
      final prefs = await SharedPreferences.getInstance();
      return prefs.setString(key, value);
    };
    await expectLater(
      manager.addProfile(
        displayName: '测试电脑',
        baseUrl: 'https://home.example.com/m',
        token: 'token',
        switchNow: true,
      ),
      throwsA(isA<ConnectionSwitchException>().having(
        (e) => e.code,
        'code',
        'add-txn-commit-failed',
      )),
    );
    expect(markerWrites, 2);
    // 外层事务（档案/token/active/generation/marker）回滚。
    expect(manager.profiles, isEmpty);
    expect(manager.activeProfileId, isEmpty);
    expect(manager.active, isNull);
    expect(manager.generation, 0);
    expect(creds.tokens, isEmpty);
    expect(creds.active, isEmpty);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
    final rawProfiles = prefs.getString('dsh_mr_connection_profiles');
    expect(rawProfiles == null || rawProfiles == '[]', isTrue);
    expect(prefs.getString('dsh_mr_active_profile') ?? '', isEmpty);
    expect(prefs.getString('dsh_native_connection'), isNull);
    // switch 层（descriptor/Keystore/Api/ProfileNamespace）同步回滚。
    expect(api.token, isEmpty);
    expect(api.baseUrl, isEmpty);
    expect(api.path, '/m');
    expect(api.profileId, isEmpty);
    expect(api.hostIdentity, isEmpty);
    expect(api.baseUrls, isEmpty);
    expect(api.connectionGeneration, 0);
    expect(ProfileNamespace.scope, oldScope);

    // 重启：无 marker/descriptor/档案/token 残留。
    final restarted = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
    );
    await restarted.load();
    expect(restarted.connectionStateError, isEmpty);
    expect(restarted.profiles, isEmpty);
    expect(restarted.active, isNull);
    expect(restarted.api.token, isEmpty);
    expect(prefs.getString('dsh_native_connection'), isNull);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);

    // 回滚后重试首连仍可成功，状态一致。
    final retry = ConnectionManager(
      api: Api()..baseUrl = '',
      credentials: creds,
      probeBootstrap: (_) async => {
        'plugin': {'hostId': 'host-a'},
      },
    );
    await retry.load();
    await retry.connectManual(
      baseUrl: 'https://home.example.com/m',
      token: 'token-2',
    );
    expect(retry.profiles, hasLength(1));
    expect(retry.active, isNotNull);
    expect(await creds.readToken(retry.active!.id), 'token-2');
    expect(retry.api.token, 'token-2');
    expect(retry.api.baseUrl, 'https://home.example.com');
    expect(prefs.getString('dsh_native_connection'), isNotNull);
    expect(prefs.getString('dsh_mr_add_txn'), isNull);
  });
}
