// GitLab #193：系统识别预检（四态）+ UI 禁用/指引 + 三级归因的 App 侧测试。
//
// 覆盖：
// - 原生 capability/diagnostics 四态解析（旧原生 → unknown，不猜）；
// - 四态 → 可用性（misconfigured/no-recognizer = unavailable；unset = 有用回退）；
// - 文案分叉：no-recognizer 与 recognizer-misconfigured **必须分开**；
// - 三级归因：App 缺权限 / 预检异常（不是权限问题）/ 服务自身权限 / 证据不足回退原措辞；
// - 诊断卡展示四态标签 + recognizerRegistered 原始布尔 + 包名，且**不进**宿主 v2 上报；
// - 手动「重新检测」重查（capability refresh=true）+ toast；
// - 「打开系统语音设置」：没有入口时退化为文字指引；
// - 快捷切换只在点击后改偏好、目标不可用立即展示引导；
// - 三种方式都不可用 → 设置页顶部汇总 + 语音面板同步一行。
//
// 全部用假原生平台 + 假宿主 catalog；不录音、不上传、不访问真实设备。

import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/screens/settings_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/voice_flow.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:dsh_mobile_app/voice_settings.dart';
import 'package:dsh_mobile_app/widgets/voice_input.dart' as voice_widgets;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'settings_tabs_helper.dart';

const String ttsPackage = 'com.google.android.tts';
const String googlePackage = 'com.google.android.googlequicksearchbox';

Map<String, dynamic> catalog({
  bool cloudConfigured = true,
  bool hostAvailable = true,
  String hostPreparation = 'ready',
}) => {
  'ok': true,
  'supported': true,
  'maxAudioBytes': 4 * 1024 * 1024,
  'maxDurationSeconds': 120,
  'providers': [
    {
      'id': 'sensevoice-local',
      'name': 'SenseVoice',
      'location': 'host-local',
      'preparation': hostAvailable ? hostPreparation : '',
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

Api apiWith(Map<String, dynamic> body) {
  final client = MockClient((request) async {
    final payload = request.url.path == '/m/api/voice/catalog'
        ? body
        : {'ok': true};
    return http.Response(
      jsonEncode(payload),
      200,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );
  });
  return Api(client: client)
    ..baseUrl = 'http://voice.test'
    ..path = '/m'
    ..token = 't';
}

/// 假原生平台：记录每次 `capability` 的 refresh 标记，按当前四态回投影。
class FakeVoicePlatform implements VoicePlatform {
  final StreamController<VoiceNativeEvent> controller =
      StreamController<VoiceNativeEvent>.broadcast();
  final List<String> calls = [];

  VoiceSystemRecognizerStatus status = VoiceSystemRecognizerStatus.ok;
  String servicePackage = googlePackage;
  bool? registered = true;
  bool microphoneGranted = true;
  bool platformAvailable = true;

  /// 点「重新检测」后的四态（模拟用户在系统设置里修好了）。
  VoiceSystemRecognizerStatus? statusAfterRefresh;
  String? packageAfterRefresh;

  /// 目标 ROM 是否有「语音输入设置」入口。
  bool voiceSettingsResolvable = true;

  @override
  Stream<VoiceNativeEvent> get events => controller.stream;

  void emit(VoiceNativeEvent event) => controller.add(event);

  VoiceNativeCapability _snapshot() => VoiceNativeCapability(
    platformAvailable: platformAvailable,
    recognizerServiceAvailable:
        status == VoiceSystemRecognizerStatus.ok ||
        status == VoiceSystemRecognizerStatus.unset,
    microphoneGranted: microphoneGranted,
    sdkInt: 36,
    recognizerService: servicePackage,
    recognizerRegistered: registered,
    recognizerStatus: status,
  );

  @override
  Future<VoiceNativeCapability> capability({bool refresh = false}) async {
    calls.add('capability:refresh=$refresh');
    if (refresh) {
      calls.add('capability:refresh-once');
      if (statusAfterRefresh != null) status = statusAfterRefresh!;
      if (packageAfterRefresh != null) servicePackage = packageAfterRefresh!;
    }
    return _snapshot();
  }

  @override
  Future<VoicePermission> requestPermission() async {
    calls.add('requestPermission');
    return VoicePermission.granted;
  }

  @override
  Future<bool> openAppSettings() async => true;

  @override
  Future<bool> openVoiceInputSettings() async {
    calls.add('openVoiceInputSettings');
    return voiceSettingsResolvable;
  }

  @override
  Future<void> startRecording({int maxSeconds = 120, String? sessionId}) async {
    calls.add('startRecording');
  }

  @override
  Future<VoicePcmClip> stopRecording({String? sessionId}) async =>
      VoicePcmClip(pcm16le: const [], sessionId: sessionId);

  @override
  Future<void> abortRecording({String? sessionId}) async {}

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  }) async {
    calls.add('startSystemRecognition');
  }

  @override
  Future<void> stopSystemRecognition({String? sessionId}) async {}

  @override
  Future<void> cancelSystemRecognition({String? sessionId}) async {}

  Future<void> close() => controller.close();
}

Future<VoiceFlow> flowWith(FakeVoicePlatform platform, {Api? api}) async {
  final flow = VoiceFlow(api: api ?? apiWith(catalog()), platform: platform);
  await flow.init();
  return flow;
}

Future<AppStore> makeStore(Map<String, dynamic> body) async {
  final store = AppStore(apiClient: apiWith(body));
  await store.loadPrefs();
  return store;
}

Future<void> pumpSettings(
  WidgetTester tester, {
  required AppStore store,
  required FakeVoicePlatform platform,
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

Widget panelCard(
  VoiceFlow flow, {
  VoidCallback? onRecheck,
  VoidCallback? onOpenSettings,
  VoidCallback? onUseCloud,
  VoidCallback? onUseComputer,
}) {
  return MaterialApp(
    home: Scaffold(
      body: voice_widgets.VoiceStatusCard(
        flow: flow,
        onRetry: () {},
        onStopRecording: () {},
        onCancelRecording: () {},
        onDiscard: () {},
        onCancelPrepare: () {},
        onUseComputer: onUseComputer ?? () {},
        onUseCloud: onUseCloud ?? () {},
        onRecheckRecognizer: onRecheck ?? () {},
        onOpenVoiceSettings: onOpenSettings ?? () {},
        onCopyDiagnostics: () {},
      ),
    ),
  );
}

VoiceFailureDetails permissionFailure({
  VoiceSystemRecognizerStatus status = VoiceSystemRecognizerStatus.ok,
  bool? mic = true,
  String service = googlePackage,
}) => VoiceFailureDetails(
  method: VoiceMethod.system,
  reasonCode: 'permission',
  errorCode: 9,
  diagnostics: VoiceRecognitionDiagnostics(
    recognitionAvailable: status.impliesUsable,
    recognizerService: service,
    recognizerStatus: status,
    recognizerRegistered: status == VoiceSystemRecognizerStatus.ok,
    microphoneGranted: mic,
  ),
  at: DateTime.utc(2026, 12, 8, 3, 0, 0),
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    SharedPreferences.setMockInitialValues({
      'voice_method': 'system',
      // #194 迁移已执行过：避免测试被一次性迁移改写方式。
      'voice_method_default_cloud_migrated_v1': true,
    });
  });

  group('四态解析（原生 wire → 领域）', () {
    test('新原生：四态 + 注册布尔 + 包名完整投影', () {
      final cap = VoiceNativeCapability.fromMap({
        'platformAvailable': true,
        'recognizerServiceAvailable': false,
        'onDeviceAvailable': false,
        'microphoneGranted': true,
        'sdkInt': 36,
        'recognizerService': ttsPackage,
        'recognizerRegistered': false,
        'recognizerStatus': 'recognizer-misconfigured',
      });
      expect(cap.recognizerStatus, VoiceSystemRecognizerStatus.misconfigured);
      expect(cap.recognizerRegistered, false);
      expect(cap.recognizerService, ttsPackage);
      final system = cap.toSystemCapability();
      expect(
        system.recognizerStatus,
        VoiceSystemRecognizerStatus.misconfigured,
      );
      expect(system.recognizerRegistered, false);
      expect(system.availability, VoiceAvailability.unavailable);
    });

    test('旧原生：缺四态 → unknown（回退兼容布尔，不猜）', () {
      final cap = VoiceNativeCapability.fromMap({
        'platformAvailable': true,
        'recognizerServiceAvailable': true,
        'microphoneGranted': true,
        'sdkInt': 34,
      });
      expect(cap.recognizerStatus, VoiceSystemRecognizerStatus.unknown);
      expect(cap.recognizerRegistered, null);
      final system = cap.toSystemCapability();
      expect(system.recognizerUsable, true);
      expect(system.availability, VoiceAvailability.unverified);
    });

    test('四态稳定码 ↔ enum 双向一致，未知码 → unknown', () {
      for (final status in VoiceSystemRecognizerStatus.values) {
        if (status == VoiceSystemRecognizerStatus.unknown) continue;
        expect(VoiceSystemRecognizerStatus.fromWire(status.wireName), status);
      }
      expect(
        VoiceSystemRecognizerStatus.fromWire('recognizer-misconfigured'),
        VoiceSystemRecognizerStatus.misconfigured,
      );
      expect(
        VoiceSystemRecognizerStatus.fromWire('no-recognizer'),
        VoiceSystemRecognizerStatus.noRecognizer,
      );
      expect(
        VoiceSystemRecognizerStatus.fromWire('wat'),
        VoiceSystemRecognizerStatus.unknown,
      );
      expect(
        VoiceSystemRecognizerStatus.fromWire(null),
        VoiceSystemRecognizerStatus.unknown,
      );
    });

    test('可用性：ok/unset 可选（unverified），misconfigured/no-recognizer 禁用', () {
      VoiceSystemCapability cap(VoiceSystemRecognizerStatus s) =>
          VoiceSystemCapability(
            platformAvailable: true,
            microphoneGranted: true,
            recognizerServiceAvailable: false,
            recognizerStatus: s,
          );
      expect(
        cap(VoiceSystemRecognizerStatus.ok).availability,
        VoiceAvailability.unverified,
      );
      expect(
        cap(VoiceSystemRecognizerStatus.unset).availability,
        VoiceAvailability.unverified,
      );
      expect(
        cap(VoiceSystemRecognizerStatus.misconfigured).availability,
        VoiceAvailability.unavailable,
      );
      expect(
        cap(VoiceSystemRecognizerStatus.noRecognizer).availability,
        VoiceAvailability.unavailable,
      );
      // 无可用服务时即使没有麦克风权限也只是 unavailable（先修服务）。
      expect(
        VoiceSystemCapability(
          platformAvailable: true,
          microphoneGranted: false,
          recognizerStatus: VoiceSystemRecognizerStatus.misconfigured,
        ).availability,
        VoiceAvailability.unavailable,
      );
    });
  });

  group('三级归因（#193）', () {
    test('纯函数：缺权限 / 预检异常 / 服务自身权限 / 证据不足', () {
      expect(
        voicePermissionBlame(
          appMicrophoneGranted: false,
          recognizerStatus: VoiceSystemRecognizerStatus.ok,
        ),
        VoicePermissionBlame.appPermission,
      );
      expect(
        voicePermissionBlame(
          appMicrophoneGranted: true,
          recognizerStatus: VoiceSystemRecognizerStatus.misconfigured,
        ),
        VoicePermissionBlame.recognizerConfig,
      );
      expect(
        voicePermissionBlame(
          appMicrophoneGranted: true,
          recognizerStatus: VoiceSystemRecognizerStatus.noRecognizer,
        ),
        VoicePermissionBlame.recognizerConfig,
      );
      expect(
        voicePermissionBlame(
          appMicrophoneGranted: true,
          recognizerStatus: VoiceSystemRecognizerStatus.ok,
        ),
        VoicePermissionBlame.servicePermission,
      );
      expect(
        voicePermissionBlame(
          appMicrophoneGranted: null,
          recognizerStatus: VoiceSystemRecognizerStatus.unknown,
        ),
        VoicePermissionBlame.unknown,
      );
    });

    test('code 9 文案：三级分开，且不再一律说「缺少麦克风权限」', () {
      final appMissing = voice_widgets.voiceFailureHint(
        permissionFailure(mic: false),
      );
      expect(appMissing, contains('App 还没有麦克风权限'));

      final config = voice_widgets.voiceFailureHint(
        permissionFailure(
          status: VoiceSystemRecognizerStatus.misconfigured,
          service: ttsPackage,
        ),
      );
      expect(config, contains('不是权限问题'));
      expect(config, contains('非识别包'));

      final service = voice_widgets.voiceFailureHint(
        permissionFailure(status: VoiceSystemRecognizerStatus.ok),
      );
      expect(service, contains('识别服务自身拒绝了录音权限'));

      // 旧原生（无预检证据）：保持 #190 原措辞，不硬下结论。
      final legacy = voice_widgets.voiceFailureHint(
        VoiceFailureDetails(
          method: VoiceMethod.system,
          reasonCode: 'permission',
          errorCode: 9,
          at: DateTime.utc(2026, 12, 8),
        ),
      );
      expect(legacy, contains('系统识别缺少麦克风权限'));
    });

    test('无识别服务与配置异常文案分开（指引不同）', () {
      final misconfigured = voiceRecognizerStatusLabel(
        VoiceSystemRecognizerStatus.misconfigured,
      );
      final noRecognizer = voiceRecognizerStatusLabel(
        VoiceSystemRecognizerStatus.noRecognizer,
      );
      expect(misconfigured, isNot(noRecognizer));
      expect(misconfigured, contains('配置异常'));
      expect(noRecognizer, contains('设备没有可用的识别服务'));
      expect(
        voiceRecognizerStatusGuidance(
          VoiceSystemRecognizerStatus.misconfigured,
        ),
        contains('打开系统语音设置'),
      );
      expect(
        voiceRecognizerStatusGuidance(VoiceSystemRecognizerStatus.noRecognizer),
        contains('云端或电脑端'),
      );
      // 可用性标签也按四态分叉（设置页状态行同源）。
      expect(
        voice_widgets.voiceAvailabilityLabel(
          VoiceMethod.system,
          VoiceAvailability.unavailable,
          recognizerStatus: VoiceSystemRecognizerStatus.misconfigured,
        ),
        misconfigured,
      );
      expect(
        voice_widgets.voiceAvailabilityLabel(
          VoiceMethod.system,
          VoiceAvailability.unavailable,
          recognizerStatus: VoiceSystemRecognizerStatus.noRecognizer,
        ),
        noRecognizer,
      );
    });
  });

  group('诊断展示（仅 App 本地）', () {
    test('环境摘要含四态标签 + 注册布尔 + 麦克风权限 + 包名', () {
      final text = voice_widgets.voiceDiagnosticEnvironment(
        const VoiceRecognitionDiagnostics(
          recognitionAvailable: false,
          recognizerService: ttsPackage,
          recognizerStatus: VoiceSystemRecognizerStatus.misconfigured,
          recognizerRegistered: false,
          microphoneGranted: true,
          sdkInt: 36,
        ),
      );
      expect(text, contains('识别服务配置异常'));
      expect(text, contains('registered=false'));
      expect(text, contains('mic=true'));
      expect(text, contains(ttsPackage));
      expect(text, contains('SDK 36'));
    });

    test('复制文本含四态字段；宿主 v2 上报 JSON 不新增字段', () {
      final details = permissionFailure(
        status: VoiceSystemRecognizerStatus.misconfigured,
        service: ttsPackage,
      );
      final copied = voice_widgets.voiceDiagnosticText(details);
      expect(copied, contains('recognizerStatus: recognizer-misconfigured'));
      expect(copied, contains('recognizerRegistered: false'));
      expect(copied, contains('microphoneGranted: true'));
      expect(copied, contains('recognizerService: $ttsPackage'));

      final report = details.toReportJson();
      final diagnostics = report['diagnostics'] as Map<String, dynamic>;
      expect(diagnostics.keys.toSet(), {
        'recognitionAvailable',
        'recognizerService',
        'languageTag',
        'deviceLocale',
        'sdkInt',
      });
      expect(diagnostics.containsKey('recognizerStatus'), false);
      expect(diagnostics.containsKey('recognizerRegistered'), false);
    });
  });

  group('VoiceFlow「重新检测」', () {
    test('init 只读缓存；重查带 refresh=true 并更新四态', () async {
      final platform = FakeVoicePlatform()
        ..status = VoiceSystemRecognizerStatus.misconfigured
        ..registered = false
        ..servicePackage = ttsPackage
        ..statusAfterRefresh = VoiceSystemRecognizerStatus.ok
        ..packageAfterRefresh = googlePackage;
      addTearDown(platform.close);
      final flow = await flowWith(platform);
      addTearDown(flow.dispose);

      expect(
        flow.systemCapability.recognizerStatus,
        VoiceSystemRecognizerStatus.misconfigured,
      );
      expect(
        platform.calls.where((c) => c == 'capability:refresh=true'),
        isEmpty,
      );

      final status = await flow.recheckSystemRecognizer();
      expect(status, VoiceSystemRecognizerStatus.ok);
      expect(platform.calls, contains('capability:refresh=true'));
      expect(
        flow.systemCapability.recognizerStatus,
        VoiceSystemRecognizerStatus.ok,
      );
      expect(flow.systemCapability.recognizerService, googlePackage);
    });

    test('打开系统语音设置：透传原生结果（没有入口 → false）', () async {
      final platform = FakeVoicePlatform()..voiceSettingsResolvable = false;
      addTearDown(platform.close);
      final flow = await flowWith(platform);
      addTearDown(flow.dispose);
      expect(await flow.openSystemVoiceSettings(), false);
      platform.voiceSettingsResolvable = true;
      expect(await flow.openSystemVoiceSettings(), true);
      expect(platform.calls, contains('openVoiceInputSettings'));
    });
  });

  group('设置页（#193）', () {
    testWidgets('配置异常：状态行分开、选项禁用、重新检测 toast、打开设置按钮', (tester) async {
      final platform = FakeVoicePlatform()
        ..status = VoiceSystemRecognizerStatus.misconfigured
        ..registered = false
        ..servicePackage = ttsPackage
        ..statusAfterRefresh = VoiceSystemRecognizerStatus.ok
        ..packageAfterRefresh = googlePackage;
      addTearDown(platform.close);
      final store = await makeStore(catalog(cloudConfigured: false));
      await pumpSettings(tester, store: store, platform: platform);

      // 状态行说「配置异常」，不是「设备没有识别服务」。
      expect(find.textContaining('识别服务配置异常'), findsWidgets);
      expect(find.textContaining('设备没有可用的识别服务'), findsNothing);
      // 指引与按钮可见。
      expect(find.textContaining('非识别包'), findsWidgets);
      expect(find.text('打开系统语音设置'), findsOneWidget);
      expect(find.text('重新检测'), findsOneWidget);

      // 选项禁用：点它不会切换方式（没有「已切换为」toast）。
      await tester.tap(find.byKey(const Key('voice-method-system')));
      await tester.pumpAndSettle();
      expect(find.textContaining('已切换为'), findsNothing);

      // 打开系统语音设置：这个 ROM 有入口 → 调用原生，不进文字回退。
      await tester.tap(find.text('打开系统语音设置'));
      await tester.pumpAndSettle();
      expect(platform.calls, contains('openVoiceInputSettings'));
      expect(find.textContaining('没有「语音输入设置」入口'), findsNothing);

      // 手动「重新检测」→ refresh=true + toast 结果（这里模拟已修好 → 恢复可用）。
      await tester.tap(find.byKey(const Key('voice-recheck-recognizer')));
      await tester.pumpAndSettle();
      expect(platform.calls, contains('capability:refresh=true'));
      expect(find.textContaining('已重新检测'), findsOneWidget);
      expect(find.textContaining('识别服务正常'), findsWidgets);
    });

    testWidgets('没有系统设置入口 → 退化为文字指引', (tester) async {
      final platform = FakeVoicePlatform()
        ..status = VoiceSystemRecognizerStatus.misconfigured
        ..registered = false
        ..voiceSettingsResolvable = false;
      addTearDown(platform.close);
      final store = await makeStore(catalog(cloudConfigured: false));
      await pumpSettings(tester, store: store, platform: platform);

      await tester.tap(find.text('打开系统语音设置'));
      await tester.pumpAndSettle();
      expect(find.textContaining('没有「语音输入设置」入口'), findsOneWidget);
    });

    testWidgets('三种方式都不可用 → 顶部汇总 + 快捷切换点了才改偏好', (tester) async {
      final platform = FakeVoicePlatform()
        ..status = VoiceSystemRecognizerStatus.noRecognizer
        ..registered = false
        ..servicePackage = ''
        ..microphoneGranted = true;
      addTearDown(platform.close);
      final store = await makeStore(
        catalog(cloudConfigured: false, hostAvailable: false),
      );
      await pumpSettings(tester, store: store, platform: platform);

      expect(find.byKey(const Key('voice-all-unavailable')), findsOneWidget);
      expect(find.textContaining('三种语音识别方式当前都不可用'), findsOneWidget);
      // 系统方式无服务 → 文案是「设备没有可用的识别服务」（与配置异常分开）。
      expect(find.textContaining('设备没有可用的识别服务'), findsWidgets);

      // 点「改用电脑端」之前：偏好仍是 system。
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('voice_method'), 'system');
      await tester.tap(find.byKey(const Key('voice-use-computer-from-system')));
      await tester.pumpAndSettle();
      expect(prefs.getString('voice_method'), 'host-local');
      // 目标不可用 → 立即展示它的现有引导（不是静默失败）。
      expect(find.textContaining('但该方法当前不可用'), findsOneWidget);
    });
  });

  group('语音面板（#193）', () {
    testWidgets('三方式都不可用 → 面板同步一行汇总 + 重新检测', (tester) async {
      final platform = FakeVoicePlatform()
        ..status = VoiceSystemRecognizerStatus.misconfigured
        ..registered = false
        ..servicePackage = ttsPackage
        ..statusAfterRefresh = VoiceSystemRecognizerStatus.ok;
      addTearDown(platform.close);
      final flow = await flowWith(
        platform,
        api: apiWith(catalog(cloudConfigured: false, hostAvailable: false)),
      );
      addTearDown(flow.dispose);

      var rechecks = 0;
      await tester.pumpWidget(panelCard(flow, onRecheck: () => rechecks++));
      await tester.pumpAndSettle();

      expect(find.text('三种语音识别方式都不可用'), findsOneWidget);
      expect(find.textContaining('三种语音识别方式当前都不可用'), findsOneWidget);
      await tester.tap(find.text('重新检测'));
      await tester.pumpAndSettle();
      expect(rechecks, 1);
    });

    testWidgets('code 9 失败卡：预检正常时归因为服务自身权限，并给重查/快捷切换', (tester) async {
      final platform = FakeVoicePlatform();
      addTearDown(platform.close);
      final flow = await flowWith(platform);
      addTearDown(flow.dispose);

      expect(await flow.start(), VoiceStartOutcome.started);
      // 原生 error 事件：code 9 + 预检正常 + App 有权限。
      platform.emit(
        VoiceNativeEvent(
          'error',
          reason: 'permission',
          errorCode: 9,
          diagnostics: const VoiceRecognitionDiagnostics(
            recognitionAvailable: true,
            recognizerService: googlePackage,
            recognizerStatus: VoiceSystemRecognizerStatus.ok,
            recognizerRegistered: true,
            microphoneGranted: true,
          ),
        ),
      );
      await tester.pump();
      await flow.stop();
      await tester.pumpAndSettle();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);

      await tester.pumpWidget(panelCard(flow));
      await tester.pumpAndSettle();
      expect(find.textContaining('识别服务自身拒绝了录音权限'), findsOneWidget);
      expect(
        find.textContaining('ERROR_INSUFFICIENT_PERMISSIONS'),
        findsOneWidget,
      );
      expect(find.textContaining('识别服务正常'), findsOneWidget);
      expect(find.text('重新检测'), findsOneWidget);
      expect(find.text('改用云端'), findsOneWidget);
    });

    testWidgets('失败卡：预检异常时点「打开系统语音设置」只调用回调（不自动换服务）', (tester) async {
      // 起录时缓存仍是 ok（stale），失败后才重查出配置异常（真实设备上的时序）。
      final platform = FakeVoicePlatform();
      addTearDown(platform.close);
      final flow = await flowWith(platform);
      addTearDown(flow.dispose);

      // 真实场景：起录时预检缓存是 ok（stale），随后 code 9；用户重查后才发现配置异常。
      expect(await flow.start(), VoiceStartOutcome.started);
      platform.emit(
        VoiceNativeEvent(
          'error',
          reason: 'permission',
          errorCode: 9,
          diagnostics: const VoiceRecognitionDiagnostics(
            recognitionAvailable: false,
            recognizerService: ttsPackage,
            recognizerStatus: VoiceSystemRecognizerStatus.misconfigured,
            recognizerRegistered: false,
            microphoneGranted: true,
          ),
        ),
      );
      await tester.pump();
      // 重查：现在能看出「设置指向非识别包」。
      platform.statusAfterRefresh = VoiceSystemRecognizerStatus.misconfigured;
      platform.packageAfterRefresh = ttsPackage;
      await flow.recheckSystemRecognizer();
      expect(
        flow.systemCapability.recognizerStatus,
        VoiceSystemRecognizerStatus.misconfigured,
      );
      await flow.stop();
      await tester.pumpAndSettle();

      var opened = 0;
      var switched = 0;
      await tester.pumpWidget(
        panelCard(
          flow,
          onOpenSettings: () => opened++,
          onUseCloud: () => switched++,
        ),
      );
      await tester.pumpAndSettle();
      expect(find.textContaining('不是权限问题'), findsOneWidget);
      await tester.tap(find.text('打开系统语音设置'));
      await tester.pumpAndSettle();
      expect(opened, 1);
      // 点开设置不自动切换方式。
      expect(switched, 0);
      expect(flow.method, VoiceMethod.system);
    });

    testWidgets('预检异常时点麦克风：直接判不可用（不先录一遍）', (tester) async {
      final platform = FakeVoicePlatform()
        ..status = VoiceSystemRecognizerStatus.misconfigured
        ..registered = false
        ..servicePackage = ttsPackage;
      addTearDown(platform.close);
      final flow = await flowWith(platform);
      addTearDown(flow.dispose);

      final outcome = await flow.start();
      expect(outcome, VoiceStartOutcome.unavailable);
      expect(flow.phase, VoiceUiPhase.idle);
      // 没有发起任何原生录音/识别，也没有请求权限。
      expect(platform.calls, isNot(contains('startSystemRecognition')));
      expect(platform.calls, isNot(contains('requestPermission')));
    });
  });
}
