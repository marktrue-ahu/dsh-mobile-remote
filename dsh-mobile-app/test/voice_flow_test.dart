// GitLab #181：语音流程编排单测（假原生通道 + 假宿主 HTTP + 假偏好）。
//
// 覆盖：默认系统方式、记住方式、系统失败不保留同段、宿主准备/取消准备、
// 云端首次告知与未配置凭据、后台中断保留段落并可重试、上限驱动 audioTooLong、
// 自动触顶识别、不发送消息（无 /api/send）。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/voice_flow.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:dsh_mobile_app/voice_prefs.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 假原生通道：可编程录音字节、权限、能力、系统识别结果。
class FakeVoicePlatform implements VoicePlatform {
  final StreamController<VoiceNativeEvent> controller =
      StreamController<VoiceNativeEvent>.broadcast();
  final List<String> calls = [];
  VoicePermission permission = VoicePermission.granted;
  VoiceNativeCapability? capabilityResult;
  List<int> pcm = List<int>.filled(3200, 1);
  bool stopRecordingThrows = false;

  /// 只让**下一次**原生启动抛错（验证旧轮的迟到失败不覆盖新一轮）。
  Object? startError;

  /// 原生侧真实会话状态（复审 P1：断言「phase=idle 但原生在采」不存在）。
  bool recordingActive = false;
  bool systemActive = false;
  int abortCount = 0;
  int cancelSystemCount = 0;

  /// 可控阻塞点（复审 P1：验证 start 在 catalog/权限/原生启动 await 期间被后台打断）。
  Completer<VoicePermission>? permissionGate;
  Completer<void>? systemStartGate;
  Completer<void>? recordingStartGate;

  /// 一次性阻塞点：只挂住**第一次** abortRecording（验证 interrupt 的 await 与新一轮交错）。
  Completer<void>? abortGate;
  bool _abortGateUsed = false;

  /// 调用真的进入假实现（确定性交错：用它们对齐时序，不靠 sleep）。
  Completer<void>? permissionEntered;
  Completer<void>? recordingStartEntered;
  Completer<void>? systemStartEntered;

  void _mark(Completer<void>? signal) {
    if (signal != null && !signal.isCompleted) signal.complete();
  }

  @override
  Stream<VoiceNativeEvent> get events => controller.stream;

  void emit(VoiceNativeEvent event) => controller.add(event);

  @override
  Future<VoiceNativeCapability> capability() async {
    calls.add('capability');
    return capabilityResult ??
        const VoiceNativeCapability(
          platformAvailable: true,
          recognizerServiceAvailable: true,
          microphoneGranted: true,
          sdkInt: 34,
        );
  }

  @override
  Future<VoicePermission> requestPermission() async {
    calls.add('requestPermission');
    _mark(permissionEntered);
    final gate = permissionGate;
    if (gate != null) return gate.future;
    return permission;
  }

  @override
  Future<bool> openAppSettings() async {
    calls.add('openAppSettings');
    return true;
  }

  @override
  Future<void> startRecording({int maxSeconds = 120}) async {
    calls.add('startRecording:$maxSeconds');
    _mark(recordingStartEntered);
    final gate = recordingStartGate;
    if (gate != null) await gate.future;
    final error = startError;
    if (error != null) {
      startError = null;
      throw error;
    }
    recordingActive = true;
  }

  @override
  Future<VoicePcmClip> stopRecording() async {
    calls.add('stopRecording');
    recordingActive = false;
    if (stopRecordingThrows) throw const VoicePlatformException('voice-no-audio');
    return VoicePcmClip(pcm16le: pcm, frames: pcm.length ~/ 2);
  }

  @override
  Future<void> abortRecording() async {
    calls.add('abortRecording');
    abortCount++;
    // 先按「调用当下」生效，再等闸门：避免闸门放开后误清掉新一轮的会话状态。
    recordingActive = false;
    systemActive = false;
    final gate = abortGate;
    if (gate != null && !_abortGateUsed) {
      _abortGateUsed = true;
      await gate.future;
    }
  }

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
  }) async {
    calls.add('startSystemRecognition:$maxSeconds');
    _mark(systemStartEntered);
    final gate = systemStartGate;
    if (gate != null) await gate.future;
    final error = startError;
    if (error != null) {
      startError = null;
      throw error;
    }
    systemActive = true;
  }

  @override
  Future<void> stopSystemRecognition() async {
    calls.add('stopSystemRecognition');
  }

  @override
  Future<void> cancelSystemRecognition() async {
    calls.add('cancelSystemRecognition');
    cancelSystemCount++;
    systemActive = false;
  }
}

/// 假宿主：catalog / prepare / prepare/cancel / transcribe + 请求记录。
class FakeHostBackend {
  final List<String> paths = [];
  final List<Map<String, dynamic>> bodies = [];
  Map<String, dynamic> catalog = {
    'ok': true,
    'supported': true,
    'maxAudioBytes': 4 * 1024 * 1024,
    'maxDurationSeconds': 120,
    'providers': [
      {
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'preparation': 'ready',
      },
      {
        'id': 'deepseek-cloud',
        'name': 'DeepSeek ASR',
        'location': 'cloud',
        'preparation': 'ready',
        'configured': true,
      },
    ],
  };
  Map<String, dynamic> transcript = {
    'ok': true,
    'text': '宿主识别结果',
    'audioSeconds': 0.2,
    'inferenceSeconds': 0.05,
  };
  String? transcribeError;

  /// 给转写加人为延迟（验证「识别中离开 → 迟到结果被丢弃」）。
  Duration transcribeDelay = Duration.zero;

  /// 阻塞 catalog 返回（验证「start 在 catalog await 期间切后台」）。
  Completer<void>? catalogGate;

  /// catalog 返回失败（验证「旧轮迟到的失败不得覆盖新一轮能力」）。
  bool catalogError = false;

  /// catalog 请求真的进入假宿主（确定性交错）。
  Completer<void>? catalogEntered;

  Api api() {
    final client = MockClient((request) async {
      paths.add(request.url.path);
      final body = request.body.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(request.body) as Map<String, dynamic>;
      if (body.isNotEmpty) bodies.add(body);
      if (request.url.path.endsWith('/voice/catalog')) {
        final entered = catalogEntered;
        if (entered != null && !entered.isCompleted) entered.complete();
        final gate = catalogGate;
        if (gate != null) await gate.future;
        if (catalogError) {
          return http.Response(
              jsonEncode({'error': 'voice-unavailable'}), 503,
              headers: {'content-type': 'application/json'});
        }
        return http.Response(jsonEncode(catalog), 200,
            headers: {'content-type': 'application/json'});
      }
      if (request.url.path.endsWith('/voice/prepare') ||
          request.url.path.endsWith('/voice/prepare/cancel')) {
        return http.Response(jsonEncode({'ok': true}), 200,
            headers: {'content-type': 'application/json'});
      }
      if (request.url.path.endsWith('/voice/transcribe')) {
        if (transcribeDelay > Duration.zero) {
          await Future<void>.delayed(transcribeDelay);
        }
        if (transcribeError != null) {
          return http.Response(jsonEncode({'error': transcribeError}), 409,
              headers: {'content-type': 'application/json'});
        }
        return http.Response(jsonEncode(transcript), 200,
            headers: {'content-type': 'application/json'});
      }
      return http.Response(jsonEncode({'error': 'not-found'}), 404,
          headers: {'content-type': 'application/json'});
    });
    return Api(client: client)
      ..baseUrl = 'http://voice.test'
      ..path = '/m'
      ..token = 't';
  }
}

VoiceFlow makeFlow(
  FakeVoicePlatform platform,
  FakeHostBackend host, {
  Duration poll = const Duration(milliseconds: 5),
  VoicePrefs? prefs,
}) => VoiceFlow(
  api: host.api(),
  platform: platform,
  pollInterval: poll,
  prefs: prefs ?? const VoicePrefs(),
);

/// 只把云端的「首次告知」读取换成可控 Future（验证迟到的同意检查不得覆盖新一轮）。
class GatedConsentPrefs extends VoicePrefs {
  GatedConsentPrefs(this._firstCheck);

  final Future<bool> _firstCheck;
  final Completer<void> entered = Completer<void>();
  int cloudConsentCalls = 0;

  @override
  Future<bool> cloudConsentGiven() {
    cloudConsentCalls++;
    if (cloudConsentCalls == 1) {
      if (!entered.isCompleted) entered.complete();
      return _firstCheck;
    }
    return Future<bool>.value(true);
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('初始化与方式记忆', () {
    test('没有偏好 → 默认系统方式（4237 明确）', () async {
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(flow.method, VoiceMethod.system);
      expect(platform.calls, contains('capability'));
      flow.dispose();
    });

    test('记住了 host-local → 恢复该方式；未知值回系统', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final flow = makeFlow(FakeVoicePlatform(), FakeHostBackend());
      await flow.init();
      expect(flow.method, VoiceMethod.hostLocal);
      flow.dispose();

      SharedPreferences.setMockInitialValues({'voice_method': 'bogus'});
      final flow2 = makeFlow(FakeVoicePlatform(), FakeHostBackend());
      await flow2.init();
      expect(flow2.method, VoiceMethod.system);
      flow2.dispose();
    });

    test('切换方式会持久化；录音中不允许切换', () async {
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(await flow.chooseMethod(VoiceMethod.hostLocal), true);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('voice_method'), 'host-local');

      await flow.start();
      expect(flow.phase, VoiceUiPhase.recording);
      expect(await flow.chooseMethod(VoiceMethod.system), false);
      await flow.cancel();
      flow.dispose();
    });
  });

  group('系统方式：识别结果只回调，不发送、不保留同段', () {
    test('开始→结束→最终结果', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;

      expect(await flow.start(languageTag: 'zh-CN'), VoiceStartOutcome.started);
      expect(platform.calls, contains('startSystemRecognition:120'));
      expect(flow.phase, VoiceUiPhase.recording);

      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      expect(flow.phase, VoiceUiPhase.recognizing);
      platform.emit(const VoiceNativeEvent('final', text: '系统识别文字'));
      await stopping;

      expect(got!.text, '系统识别文字');
      expect(flow.phase, VoiceUiPhase.idle);
      // 系统方式不上送音频、不发送消息；只读 catalog 取上限。
      expect(
        host.paths.where((p) => p.contains('/voice/transcribe') || p.contains('/api/send')),
        isEmpty,
      );
      expect(flow.hasRetainedClip, false);
      flow.dispose();
    });

    test('失败 → 等待决定但没有可重试段落（只能重新录音）', () async {
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;

      await flow.start();
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      platform.emit(const VoiceNativeEvent('error', code: 'no-match'));
      await stopping;

      expect(reasons, [VoiceReason.recognitionFailed]);
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, false);
      // 没有段落可重试：retryRetained 不会发起任何请求。
      await flow.retryRetained();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      flow.dispose();
    });

    test('错误码映射：permission / busy / audio', () async {
      for (final pair in {
        'permission': VoiceReason.permissionDenied,
        'busy': VoiceReason.busy,
        'audio': VoiceReason.audioInvalid,
      }.entries) {
        final platform = FakeVoicePlatform();
        final flow = makeFlow(platform, FakeHostBackend());
        await flow.init();
        final reasons = <VoiceReason>[];
        flow.onFailure = reasons.add;
        await flow.start();
        final stopping = flow.stop();
        await Future<void>.delayed(Duration.zero);
        platform.emit(VoiceNativeEvent('error', code: pair.key));
        await stopping;
        expect(reasons, [pair.value]);
        flow.dispose();
      }
    });

    test('权限被拒：不开始录音，也不影响文字输入', () async {
      final platform = FakeVoicePlatform()
        ..permission = VoicePermission.denied;
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(await flow.start(), VoiceStartOutcome.permissionDenied);
      expect(platform.calls, isNot(contains('startSystemRecognition:120')));
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('永久拒绝 → 去系统设置入口可调用', () async {
      final platform = FakeVoicePlatform()
        ..permission = VoicePermission.permanentlyDenied;
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(
        await flow.start(),
        VoiceStartOutcome.permissionPermanentlyDenied,
      );
      expect(await platform.openAppSettings(), true);
      flow.dispose();
    });
  });

  group('宿主本地方式', () {
    test('录音 → 规范 WAV → 转写；成功后清空内存段', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(flow.availability, VoiceAvailability.available);
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;

      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.calls, contains('startRecording:120'));
      await flow.stop();

      expect(got!.text, '宿主识别结果');
      expect(host.paths.last, '/m/api/voice/transcribe');
      final sent = host.bodies.last;
      expect(sent['providerId'], 'sensevoice-local');
      // 原生只回裸 PCM；WAV 头是 Dart 用 CanonicalWav.build 生成的。
      final audio = base64Decode(sent['audioBase64'] as String);
      expect(audio.length, 44 + platform.pcm.length);
      expect(CanonicalWav.validate(audio), closeTo(0.1, 0.01));
      expect(flow.hasRetainedClip, false);
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('未准备 → needsPreparation，不发起录音', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      (host.catalog['providers'] as List)[0] = {
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'preparation': 'unprepared',
        'setupEstimate': {
          'diskBytes': 250000000,
          'memoryBytes': 400000000,
          'minutesMin': 1,
          'minutesMax': 10,
        },
      };
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(flow.capsFor(VoiceMethod.hostLocal),
          VoiceAvailability.needsPreparation);
      expect(await flow.start(), VoiceStartOutcome.needsPreparation);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(flow.provider!.setupEstimate!.diskBytes, 250000000);
      flow.dispose();
    });

    test('用户确认后准备：POST prepare → 轮询到 ready；取消走 prepare/cancel', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      (host.catalog['providers'] as List)[0] = {
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'preparation': 'unprepared',
      };
      final flow = makeFlow(platform, host);
      await flow.init();

      var polls = 0;
      // 第一次轮询仍 unprepared，第二次 ready（模拟下载完成）。
      final originalApi = flow.api;
      final prepared = Future<void>.delayed(const Duration(milliseconds: 30), () {
        (host.catalog['providers'] as List)[0] = {
          'id': 'sensevoice-local',
          'name': 'SenseVoice',
          'location': 'host-local',
          'preparation': 'ready',
        };
      });
      final preparing = flow.prepareHostLocal();
      await prepared;
      await preparing;
      polls++;
      expect(polls, 1);
      expect(host.paths, contains('/m/api/voice/prepare'));
      expect(flow.phase, VoiceUiPhase.idle);
      expect(flow.capsFor(VoiceMethod.hostLocal), VoiceAvailability.available);
      expect(identical(flow.api, originalApi), true);

      // 取消准备：显式 POST prepare/cancel（轮询停止 ≠ 取消）。
      await flow.cancelPrepare();
      expect(host.paths, contains('/m/api/voice/prepare/cancel'));
      flow.dispose();
    });

    test('宿主报 provider-unprepared → 等待决定，不自动换方式', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'provider-unprepared';
      final flow = makeFlow(platform, host);
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;
      await flow.start();
      await flow.stop();
      expect(reasons, [VoiceReason.providerUnprepared]);
      expect(flow.method, VoiceMethod.hostLocal);
      // 段落保留（宿主方式可以重试同一段）。
      expect(flow.hasRetainedClip, true);
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      flow.dispose();
    });

    test('失败后重试仍用同一方式（不切换）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'busy';
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.stop();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      final before = host.paths.length;
      host.transcribeError = null;
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.retryRetained();
      expect(host.paths.length, before + 1);
      expect(host.bodies.last['providerId'], 'sensevoice-local');
      expect(got!.text, '宿主识别结果');
      flow.dispose();
    });

    test('超过 catalog 时长上限 → audioTooLong，且不发请求', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform()
        ..pcm = List<int>.filled(32000 * 2, 0); // 2 秒
      final host = FakeHostBackend();
      host.catalog['maxDurationSeconds'] = 1;
      final flow = makeFlow(platform, host);
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;
      await flow.start();
      await flow.stop();
      expect(reasons, [VoiceReason.audioTooLong]);
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      flow.dispose();
    });

    test('自动触顶（autoStopped 事件）→ 自动识别已录内容，不丢弃', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.start();
      platform.emit(const VoiceNativeEvent('autoStopped', reason: 'maxDuration'));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(got!.text, '宿主识别结果');
      expect(platform.calls, contains('stopRecording'));
      flow.dispose();
    });
  });

  group('云端方式', () {
    test('未配置凭据 → cloudNotConfigured，不录音不请求', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'deepseek-cloud'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      (host.catalog['providers'] as List)[1] = {
        'id': 'deepseek-cloud',
        'name': 'DeepSeek ASR',
        'location': 'cloud',
        'preparation': 'ready',
        'configured': false,
      };
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(await flow.start(), VoiceStartOutcome.cloudNotConfigured);
      expect(flow.reason, VoiceReason.credentialsMissing);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      flow.dispose();
    });

    test('首次启用必须先告知（同意后才录音），之后记住同意', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'deepseek-cloud'});
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(await flow.cloudConsentGiven(), false);
      expect(await flow.start(), VoiceStartOutcome.needsCloudConsent);
      expect(platform.calls, isNot(contains('startRecording:120')));

      await flow.acceptCloudConsent();
      expect(await flow.cloudConsentGiven(), true);
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.calls, contains('startRecording:120'));
      await flow.cancel();
      flow.dispose();
    });

    test('云端转写仍走同一 provider id，失败不自动切到本地', () async {
      SharedPreferences.setMockInitialValues({
        'voice_method': 'deepseek-cloud',
        'voice_cloud_consent_v1': true,
      });
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'upstream-timeout';
      final flow = makeFlow(platform, host);
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;
      await flow.start();
      await flow.stop();
      expect(reasons, [VoiceReason.recognitionFailed]);
      expect(host.bodies.last['providerId'], 'deepseek-cloud');
      expect(flow.method, VoiceMethod.deepSeekCloud);
      flow.dispose();
    });
  });

  group('后台 / 来电中断', () {
    test('宿主方式中断：保留已录段落，回前台可识别（不自动上传）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.interrupt();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, true);
      // 中断本身绝不上送。
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));

      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.retryRetained();
      expect(got!.text, '宿主识别结果');
      expect(host.paths, contains('/m/api/voice/transcribe'));
      flow.dispose();
    });

    test('系统方式中断：进入等待决定，无保留段落', () async {
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.start();
      await flow.interrupt();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, false);
      expect(got, isNull);
      expect(platform.calls, contains('cancelSystemRecognition'));
      flow.dispose();
    });

    test('录音中收到 interrupted 事件 → 等待决定', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      await flow.start();
      platform.emit(const VoiceNativeEvent('interrupted', cause: 'audio-focus'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, true);
      flow.dispose();
    });

    test('识别中离开（interrupt）→ 迟到结果被丢弃，不插入', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()
        ..transcribeDelay = const Duration(milliseconds: 40);
      final flow = makeFlow(platform, host);
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.start();
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      await flow.interrupt();
      await stopping;
      expect(got, isNull);
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });
  });

  group('隐私：不上送非必要字段、不发送消息', () {
    test('转写请求只含 providerId + audioBase64；全程无 /api/send', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.stop();
      final sent = host.bodies.last;
      expect(sent.keys.toSet(), {'providerId', 'audioBase64'});
      expect(host.paths.any((p) => p.contains('/api/send')), false);
      flow.dispose();
    });

    test('取消后立即释放保留段；dispose 不再回调', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'busy';
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.stop();
      expect(flow.hasRetainedClip, true);
      await flow.cancel();
      expect(flow.hasRetainedClip, false);
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      flow.dispose();
      expect(got, isNull);
    });
  });

  group('复审 P1：start 的 await 期间被后台打断（绝不在后台开麦/上传）', () {
    test('阻塞 catalog 时切后台：不启动原生、不识别、状态回 idle', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..catalogGate = Completer<void>();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final starting = flow.start();
      await Future<void>.delayed(Duration.zero);
      expect(flow.phase, VoiceUiPhase.starting);
      await flow.handleAppLifecycle(false);
      host.catalogGate!.complete();
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(platform.calls, isNot(contains('startSystemRecognition:120')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('阻塞权限申请时切后台：拿到权限也不再启动原生', () async {
      final platform = FakeVoicePlatform()
        ..permissionGate = Completer<VoicePermission>();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final starting = flow.start();
      await Future<void>.delayed(Duration.zero);
      expect(platform.calls, contains('requestPermission'));
      await flow.handleAppLifecycle(false);
      platform.permissionGate!.complete(VoicePermission.granted);
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(platform.calls, isNot(contains('startSystemRecognition:120')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('宿主方式：原生 start 已发起时切后台 → 立即 abort，不进入 recording/不识别', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform()
        ..recordingStartGate = Completer<void>();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final starting = flow.start();
      await Future<void>.delayed(Duration.zero);
      expect(platform.calls, contains('startRecording:120'));
      await flow.handleAppLifecycle(false);
      platform.recordingStartGate!.complete();
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(flow.isRecording, false);
      // 原生被真正停掉（abortRecording），且绝不上送音频。
      expect(platform.calls, contains('abortRecording'));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('系统方式：原生识别已发起时切后台 → cancel，不进入 recording', () async {
      final platform = FakeVoicePlatform()
        ..systemStartGate = Completer<void>();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final starting = flow.start();
      await Future<void>.delayed(Duration.zero);
      expect(platform.calls, contains('startSystemRecognition:120'));
      await flow.handleAppLifecycle(false);
      platform.systemStartGate!.complete();
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(flow.isRecording, false);
      expect(platform.calls, contains('cancelSystemRecognition'));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('前台正常路径不受影响（含 resumed 后再次启动）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform()
        ..recordingStartGate = Completer<void>();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.handleAppLifecycle(true);

      final starting = flow.start();
      await Future<void>.delayed(Duration.zero);
      platform.recordingStartGate!.complete();
      expect(await starting, VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.calls, contains('startRecording:120'));
      await flow.cancel();
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });
  });

  // 复审 P1（并发）：旧 start 的 stale 清理绝不能取消/覆盖新一轮录音。
  //
  // 时序骨架：轮1 卡在 catalog/权限/原生启动 → 切后台（interrupt 作废轮1）→
  // 回前台轮2 正常 recording → 轮1 的 await 这才返回（stale）→ 必须只清理轮1自己。
  group('并发 P1：旧 start 的 stale 清理不得取消新一轮', () {
    /// 不变量：UI 回 idle 时原生不得还在采音（否则用户没有任何入口停）。
    void expectNoHiddenCapture(FakeVoicePlatform platform, VoiceFlow flow) {
      if (flow.phase == VoiceUiPhase.idle) {
        expect(platform.recordingActive, false, reason: 'phase=idle 但原生仍在采音');
        expect(platform.systemActive, false, reason: 'phase=idle 但系统识别仍在采音');
      }
    }

    test('a) 轮1 卡 catalog（成功迟到）→ 轮2 录音不受影响、能正常 stop', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final catalogGate = Completer<void>();
      final catalogEntered = Completer<void>();
      host.catalogGate = catalogGate;
      host.catalogEntered = catalogEntered;
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await catalogEntered.future;
      expect(flow.phase, VoiceUiPhase.starting);
      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.idle);
      await flow.handleAppLifecycle(true);

      // 轮2 的 catalog 直通（轮1 的请求还挂在旧闸门上）。
      host.catalogGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      final abortsBefore = platform.abortCount;

      catalogGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      // 关键：旧轮不得把新一轮置 idle、不得 cancel 新一轮的 controller。
      expect(flow.phase, VoiceUiPhase.recording);
      expect(flow.isRecording, true);
      expect(platform.recordingActive, true);
      expect(platform.abortCount, abortsBefore);
      expectNoHiddenCapture(platform, flow);

      // 轮2 controller 未被 cancel：stop 不早退、能拿到结果、且不自动发送消息。
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      expect(host.paths.where((p) => p.contains('/api/send')), isEmpty);
      flow.dispose();
    });

    test('a2) 轮1 卡 catalog（失败迟到）→ 不覆盖轮2 能力快照与状态', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final catalogGate = Completer<void>();
      final catalogEntered = Completer<void>();
      host.catalogGate = catalogGate;
      host.catalogEntered = catalogEntered;
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await catalogEntered.future;
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      host.catalogGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);

      host.catalogError = true; // 轮1 的 catalog 迟到且失败
      catalogGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);
      // 旧轮的失败不得把新一轮的可用性打成不可用。
      expect(flow.availability, VoiceAvailability.available);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      flow.dispose();
    });

    test('轮1 卡权限申请 → 权限迟到：不改 phase、轮2 不早退', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final permissionGate = Completer<VoicePermission>();
      final permissionEntered = Completer<void>();
      platform.permissionGate = permissionGate;
      platform.permissionEntered = permissionEntered;
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await permissionEntered.future;
      expect(platform.calls, contains('requestPermission'));
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      platform.permissionGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.recordingActive, true);
      final abortsBefore = platform.abortCount;

      permissionGate.complete(VoicePermission.granted);
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.abortCount, abortsBefore);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      flow.dispose();
    });

    test('b) 轮1 原生启动悬挂 → 后台 → 轮2 开始 → 轮1 迟到成功：只停轮1', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final recordingGate = Completer<void>();
      final recordingEntered = Completer<void>();
      platform.recordingStartGate = recordingGate;
      platform.recordingStartEntered = recordingEntered;
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await recordingEntered.future;
      expect(platform.calls, contains('startRecording:120'));
      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.abortCount, 1);
      await flow.handleAppLifecycle(true);

      platform.recordingStartGate = null;
      final second = flow.start(); // 轮2 等轮1 的原生启动 settle 后才占用原生
      recordingGate.complete(); // 轮1 原生迟到「成功开麦」
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(await second, VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      // 轮1 迟到的会话被自己停掉；两次 abort 都在轮2 占用原生之前，未误停轮2。
      expect(platform.abortCount, 2);
      expectNoHiddenCapture(platform, flow);

      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      flow.dispose();
    });

    test('轮1 原生启动迟到抛错：不改轮2 的 phase/reason', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final recordingGate = Completer<void>();
      final recordingEntered = Completer<void>();
      platform.recordingStartGate = recordingGate;
      platform.recordingStartEntered = recordingEntered;
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await recordingEntered.future;
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      platform.recordingStartGate = null;
      final second = flow.start();
      platform.startError = const VoicePlatformException('voice-recorder-busy');
      recordingGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(await second, VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(flow.reason, VoiceReason.none);
      expect(platform.abortCount, 1);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      flow.dispose();
    });

    test('云端同意检查迟到（未同意）：不覆盖轮2、不弹同意框', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'deepseek-cloud'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final consentGate = Completer<bool>();
      final prefs = GatedConsentPrefs(consentGate.future);
      final flow = makeFlow(platform, host, prefs: prefs);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start(); // 轮1 卡在「首次告知」读取
      await prefs.entered.future;
      expect(flow.phase, VoiceUiPhase.starting);
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      expect(await flow.start(), VoiceStartOutcome.started); // 轮2：用户已同意
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);

      consentGate.complete(false); // 轮1 的检查迟到且为「未同意」
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(flow.reason, VoiceReason.none);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(host.bodies.last['providerId'], 'deepseek-cloud');
      flow.dispose();
    });

    test('c) interrupt 等待原生取消期间新一轮起步：返回后不覆盖新一轮', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final recordingGate = Completer<void>();
      final recordingEntered = Completer<void>();
      final abortGate = Completer<void>();
      platform.recordingStartGate = recordingGate;
      platform.recordingStartEntered = recordingEntered;
      platform.abortGate = abortGate;
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await recordingEntered.future;
      expect(platform.calls, contains('startRecording:120'));

      final interrupting = flow.interrupt(); // 第一次 abort 被闸门挂住
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.abortCount, 1);

      platform.recordingStartGate = null;
      recordingGate.complete(); // 轮1 原生 settle → stale 清理 → 释放原生闸门
      final second = flow.start();
      expect(await second, VoiceStartOutcome.started);
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);

      abortGate.complete(); // 放开 interrupt 还在等的 abort
      await interrupting;
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      expect(platform.abortCount, 2);

      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      flow.dispose();
    });

    test('d) 轮1 stale 返回后轮2 录音中切后台：等待决定、无重叠采集', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final catalogGate = Completer<void>();
      final catalogEntered = Completer<void>();
      host.catalogGate = catalogGate;
      host.catalogEntered = catalogEntered;
      final flow = makeFlow(platform, host);
      await flow.init();

      final first = flow.start();
      await catalogEntered.future;
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      host.catalogGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      catalogGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);

      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.isRecording, false);
      expect(platform.recordingActive, false); // 采集已停，不是「idle 但还在采」
      expect(flow.hasRetainedClip, true);
      expect(host.paths, isNot(contains('/m/api/voice/transcribe'))); // 不自动上传
      expectNoHiddenCapture(platform, flow);
      flow.dispose();
    });

    test('系统方式：轮1 原生识别启动迟到 → 只取消轮1，轮2 能 stop 拿到结果', () async {
      final platform = FakeVoicePlatform();
      final systemGate = Completer<void>();
      final systemEntered = Completer<void>();
      platform.systemStartGate = systemGate;
      platform.systemStartEntered = systemEntered;
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await systemEntered.future;
      expect(platform.calls, contains('startSystemRecognition:120'));
      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.cancelSystemCount, 1);
      await flow.handleAppLifecycle(true);

      platform.systemStartGate = null;
      final second = flow.start();
      systemGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(await second, VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.systemActive, true);
      expect(platform.cancelSystemCount, 2);

      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      platform.emit(const VoiceNativeEvent('final', text: '轮2 系统结果'));
      await stopping;
      expect(transcripts.single.text, '轮2 系统结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(host.paths.where((p) => p.contains('/voice/transcribe')), isEmpty);
      flow.dispose();
    });

    test('对照：正常单轮 start→stop 不受影响', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      expect(platform.abortCount, 0);
      flow.dispose();
    });
  });
}
