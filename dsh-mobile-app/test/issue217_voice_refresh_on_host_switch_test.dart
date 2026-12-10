// GitLab #217：切换主机后语音设置状态自动刷新。
//
// 覆盖：
// - 连接身份（profileId/hostId/连接代/地址+口令）变化 → 重拉 catalog（force）+ 能力 +
//   系统识别预检，UI 文案随新主机更新；
// - 旧主机的失败退避不跨主机继承（force 立即重试）；
// - 录音进行中切主机：不打断、不把音频/识别发给新主机，结束后自动补刷新；
// - 替换 Api 实例时识别器改走新主机；
// - 旧宿主没有 voice 能力位 → fail-closed，不抛错；
// - 设置页在「准备模型」进行中切主机：只轻提示、延后刷新，取消准备后自动补上。
//
// 全部用假原生平台 + 假宿主 HTTP；不录音、不上传、不访问真实设备。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/screens/settings_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/voice_flow.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'settings_tabs_helper.dart';

const String googlePackage = 'com.google.android.googlequicksearchbox';

Future<http.Response> _json(
  Map<String, dynamic> body, [
  int code = 200,
]) async => http.Response(
  jsonEncode(body),
  code,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

/// 假原生平台：记录每次 capability 的 refresh 标记，按当前四态回投影。
class _FakeVoicePlatform implements VoicePlatform {
  final StreamController<VoiceNativeEvent> _events =
      StreamController<VoiceNativeEvent>.broadcast();

  /// 每次 capability 查询是否带 refresh=true（手动重查/换主机重算）。
  final List<bool> capabilityRefresh = [];

  VoiceSystemRecognizerStatus status = VoiceSystemRecognizerStatus.ok;
  String servicePackage = googlePackage;
  bool platformAvailable = true;
  List<int> pcm = List<int>.filled(3200, 7);

  VoiceNativeCapability _snapshot() => VoiceNativeCapability(
    platformAvailable: platformAvailable,
    recognizerServiceAvailable:
        status == VoiceSystemRecognizerStatus.ok ||
        status == VoiceSystemRecognizerStatus.unset,
    microphoneGranted: true,
    sdkInt: 36,
    recognizerService: servicePackage,
    recognizerRegistered: status == VoiceSystemRecognizerStatus.ok,
    recognizerStatus: status,
  );

  @override
  Stream<VoiceNativeEvent> get events => _events.stream;

  @override
  Future<VoiceNativeCapability> capability({bool refresh = false}) async {
    capabilityRefresh.add(refresh);
    return _snapshot();
  }

  @override
  Future<VoicePermission> requestPermission() async => VoicePermission.granted;

  @override
  Future<bool> openAppSettings() async => true;

  @override
  Future<bool> openVoiceInputSettings() async => true;

  @override
  Future<void> startRecording({
    int maxSeconds = 120,
    String? sessionId,
  }) async {}

  @override
  Future<VoicePcmClip> stopRecording({String? sessionId}) async =>
      VoicePcmClip(pcm16le: pcm, sessionId: sessionId);

  @override
  Future<void> abortRecording({String? sessionId}) async {}

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  }) async {}

  @override
  Future<void> stopSystemRecognition({String? sessionId}) async {}

  @override
  Future<void> cancelSystemRecognition({String? sessionId}) async {}
}

/// 假宿主：catalog/转写/准备都走内存；可随时改「这台电脑」的投影。
class _HostBackend {
  _HostBackend({required this.name});

  final String name;
  final List<String> paths = [];
  int catalogCalls = 0;
  int transcribeCalls = 0;

  bool supported = true;
  bool cloudConfigured = true;
  bool hostAvailable = true;
  String hostPreparation = 'ready';

  Map<String, dynamic> get catalog => {
    'ok': true,
    'supported': supported,
    'maxAudioBytes': 4 * 1024 * 1024,
    'maxDurationSeconds': 120,
    'providers': [
      {
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'preparation': hostPreparation,
        if (!hostAvailable) 'available': false,
        if (!hostAvailable) 'reason': 'voice-input-bundle-disabled',
      },
      {
        'id': 'deepseek-cloud',
        'name': 'DeepSeek ASR',
        'location': 'cloud',
        'preparation': 'ready',
        'configured': cloudConfigured,
      },
    ],
  };

  Api api() =>
      Api(
          client: MockClient((request) async {
            final path = request.url.path;
            paths.add(path);
            if (path.endsWith('/voice/catalog')) {
              catalogCalls++;
              if (!supported) {
                return _json({
                  'ok': true,
                  'supported': false,
                  'reason': 'voice-not-projected',
                });
              }
              return _json(catalog);
            }
            if (path.endsWith('/voice/transcribe')) {
              transcribeCalls++;
              return _json({
                'ok': true,
                'text': 'result-from-$name',
                'audioSeconds': 0.2,
                'inferenceSeconds': 0.05,
              });
            }
            if (path.endsWith('/voice/prepare') ||
                path.endsWith('/voice/prepare/cancel')) {
              return _json({'ok': true});
            }
            return _json({'ok': true});
          }),
        )
        ..baseUrl = 'http://host-$name.test'
        ..path = '/m'
        ..token = 'token-$name';
}

/// 连接身份变化与生产一致：ConnectionManager 原地 mutate 同一个 Api 后 store 通知。
void _switchIdentity(Api api, String name) {
  api.applyConnection(
    base: 'http://host-$name.test',
    connectionPath: '/m',
    connectionToken: 'token-$name',
    profile: 'profile-$name',
    hostIdentity: 'host-$name',
  );
}

class _SwitchableStore extends AppStore {
  _SwitchableStore(Api api) : super(apiClient: api);

  /// 生产由 AppStore._finishActivation 在提交切换后通知；这里显式触发。
  void notifyHostSwitch() => notifyListeners();
}

Future<void> _pumpSettings(
  WidgetTester tester, {
  required AppStore store,
  required _FakeVoicePlatform platform,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SettingsScreen(
          store: store,
          onReconfigure: () async {},
          voicePlatform: platform,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  await selectSettingsTab(tester, '对话');
  await tester.pumpAndSettle();
  await tester.scrollUntilVisible(
    find.text('语音识别方式'),
    240,
    scrollable: find.byType(Scrollable).first,
  );
  await tester.pumpAndSettle();
}

/// 等到 flow 真的重绑到 [api]（重绑刷新是异步的）。
Future<void> _waitBound(VoiceFlow flow, Api api) async {
  for (var i = 0; i < 300 && !flow.isBoundTo(api); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 2));
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    SharedPreferences.setMockInitialValues({
      'voice_method': 'deepseek-cloud',
      'voice_method_default_cloud_migrated_v1': true,
      // 云端首次告知已接受（start 用例需要走到录音，而不是停在同意框）。
      'voice_cloud_consent_v1': true,
    });
  });

  group('VoiceFlow 重绑（#217）', () {
    test('同实例连接身份变化 → force 重拉 catalog + 重算系统预检', () async {
      final platform = _FakeVoicePlatform();
      final backend = _HostBackend(name: 'a');
      final api = backend.api();
      final flow = VoiceFlow(api: api, platform: platform);
      await flow.init();
      expect(
        flow.capsFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.available,
      );
      final catalogBefore = backend.catalogCalls;

      // 旧主机 catalog 失败过、退避窗口还没过：换主机必须 force 现取，不吃旧退避。
      backend.supported = false;
      await flow.refreshCatalog();
      expect(flow.catalogBackoffActive, isTrue);
      expect(
        flow.capsFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.unavailable,
      );

      // B 主机：凭据未配置；手机系统识别服务也变成了「被指向非识别包」。
      backend.supported = true;
      backend.cloudConfigured = false;
      platform.status = VoiceSystemRecognizerStatus.misconfigured;
      _switchIdentity(api, 'b');
      expect(flow.isBoundTo(api), isFalse);

      expect(await flow.rebindApi(api), isTrue);
      expect(backend.catalogCalls, greaterThan(catalogBefore + 1));
      expect(
        flow.capabilities.providerOf(VoiceMethod.deepSeekCloud)?.configured,
        isFalse,
      );
      expect(
        flow.capsFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.unavailable,
      );
      expect(
        flow.systemCapability.recognizerStatus,
        VoiceSystemRecognizerStatus.misconfigured,
      );
      expect(platform.capabilityRefresh.last, isTrue);
      expect(flow.isBoundTo(api), isTrue);
      flow.dispose();
    });

    test('替换 Api 实例 → 识别器改走新主机，不把音频发回旧主机', () async {
      final platform = _FakeVoicePlatform();
      final a = _HostBackend(name: 'a');
      final b = _HostBackend(name: 'b');
      final bApi = b.api();
      final flow = VoiceFlow(api: a.api(), platform: platform);
      await flow.init();

      expect(await flow.rebindApi(bApi), isTrue);
      expect(flow.isBoundTo(bApi), isTrue);

      expect(await flow.start(), VoiceStartOutcome.started);
      await flow.stop();
      expect(flow.phase, VoiceUiPhase.idle);
      expect(b.transcribeCalls, 1);
      expect(a.transcribeCalls, 0);
      flow.dispose();
    });

    test('录音中切主机：不打断、不串新主机，结束后自动补刷新', () async {
      final platform = _FakeVoicePlatform();
      final a = _HostBackend(name: 'a');
      final b = _HostBackend(name: 'b');
      final flow = VoiceFlow(api: a.api(), platform: platform);
      await flow.init();

      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);

      final bApi = b.api();
      // 录音中：只登记待刷新，不打断本轮、不请求新主机。
      expect(await flow.rebindApi(bApi), isFalse);
      expect(flow.hasPendingRebind, isTrue);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(b.catalogCalls, 0);

      // 本轮仍用旧主机识别（音频绝不串到新主机）。
      await flow.stop();
      expect(flow.phase, VoiceUiPhase.idle);
      expect(a.transcribeCalls, 1);
      expect(b.transcribeCalls, 0);

      // 回到 idle 后自动补刷新：绑定新主机并重拉 catalog。
      await _waitBound(flow, bApi);
      for (var i = 0; i < 300 && b.catalogCalls == 0; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 2));
      }
      expect(flow.isBoundTo(bApi), isTrue);
      expect(flow.hasPendingRebind, isFalse);
      expect(b.catalogCalls, greaterThanOrEqualTo(1));
      flow.dispose();
    });

    test('旧宿主没有 voice 能力位 → fail-closed 不报错，系统方式不受影响', () async {
      final platform = _FakeVoicePlatform();
      final old = _HostBackend(name: 'old')..supported = false;
      final oldApi = old.api();
      final flow = VoiceFlow(
        api: _HostBackend(name: 'a').api(),
        platform: platform,
      );
      await flow.init();

      expect(await flow.rebindApi(oldApi), isTrue);
      expect(flow.capabilities.supported, isFalse);
      expect(
        flow.capsFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.unavailable,
      );
      expect(
        flow.capsFor(VoiceMethod.hostLocal),
        VoiceAvailability.unavailable,
      );
      // 系统识别是设备本地属性，不因旧宿主缺能力位变成不可用。
      expect(
        flow.capsFor(VoiceMethod.system),
        isNot(VoiceAvailability.unavailable),
      );
      flow.dispose();
    });
  });

  group('设置页自动刷新（#217）', () {
    testWidgets('切主机后无需手动刷新：catalog/能力重拉，UI 文案更新', (tester) async {
      final platform = _FakeVoicePlatform();
      final backend = _HostBackend(name: 'a');
      final api = backend.api();
      final store = _SwitchableStore(api);
      await store.loadPrefs();

      await _pumpSettings(tester, store: store, platform: platform);
      expect(find.textContaining('已配置 DEEPSEEK_API_KEY'), findsWidgets);
      expect(find.textContaining('系统语音识别服务'), findsWidgets);
      final catalogBefore = backend.catalogCalls;
      expect(catalogBefore, greaterThanOrEqualTo(1));

      // A → B：新主机未配置云端 Key，手机系统识别也变为配置异常。
      backend.cloudConfigured = false;
      platform.status = VoiceSystemRecognizerStatus.misconfigured;
      _switchIdentity(api, 'b');
      store.notifyHostSwitch();
      await tester.pumpAndSettle();

      expect(backend.catalogCalls, greaterThan(catalogBefore));
      expect(platform.capabilityRefresh, contains(true));
      expect(find.textContaining('已配置 DEEPSEEK_API_KEY'), findsNothing);
      expect(find.textContaining('电脑端未配置 DEEPSEEK_API_KEY'), findsWidgets);
      expect(find.textContaining('识别服务配置异常'), findsWidgets);
    });

    testWidgets('准备模型进行中切主机：只轻提示，取消准备后自动补刷新', (tester) async {
      final platform = _FakeVoicePlatform();
      final backend = _HostBackend(name: 'a')..hostPreparation = 'unprepared';
      final api = backend.api();
      final store = _SwitchableStore(api);
      await store.loadPrefs();

      await _pumpSettings(tester, store: store, platform: platform);
      final prepareButton = find.text('准备模型');
      await tester.scrollUntilVisible(
        prepareButton,
        240,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.tap(prepareButton);
      // 只推进到「开始准备」；不跨过 1s 轮询，避免 pumpAndSettle 卡在准备循环。
      await tester.pump();
      await tester.pump();
      expect(find.text('取消准备'), findsOneWidget);
      final catalogBefore = backend.catalogCalls;

      // 准备进行中换主机：不打断准备，只提示结束后自动刷新。
      backend.cloudConfigured = false;
      _switchIdentity(api, 'b');
      store.notifyHostSwitch();
      await tester.pump();
      expect(find.textContaining('结束后会自动刷新语音状态'), findsOneWidget);
      expect(
        backend.catalogCalls,
        catalogBefore,
        reason: '准备中不得并发重拉 catalog（刷新延后）',
      );
      expect(find.text('取消准备'), findsOneWidget);

      // 结束准备 → 回到 idle → 自动补刷新到新主机状态。
      await tester.tap(find.text('取消准备'));
      await tester.pumpAndSettle();
      expect(backend.catalogCalls, greaterThan(catalogBefore));
      expect(find.textContaining('电脑端未配置 DEEPSEEK_API_KEY'), findsWidgets);
    });
  });
}
