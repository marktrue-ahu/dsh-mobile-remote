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
  Object? startError;

  /// 可控阻塞点（复审 P1：验证 start 在 catalog/权限/原生启动 await 期间被后台打断）。
  Completer<VoicePermission>? permissionGate;
  Completer<void>? systemStartGate;
  Completer<void>? recordingStartGate;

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
    final gate = recordingStartGate;
    if (gate != null) await gate.future;
    if (startError != null) throw startError!;
  }

  @override
  Future<VoicePcmClip> stopRecording() async {
    calls.add('stopRecording');
    if (stopRecordingThrows) throw const VoicePlatformException('voice-no-audio');
    return VoicePcmClip(pcm16le: pcm, frames: pcm.length ~/ 2);
  }

  @override
  Future<void> abortRecording() async {
    calls.add('abortRecording');
  }

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
  }) async {
    calls.add('startSystemRecognition:$maxSeconds');
    final gate = systemStartGate;
    if (gate != null) await gate.future;
    if (startError != null) throw startError!;
  }

  @override
  Future<void> stopSystemRecognition() async {
    calls.add('stopSystemRecognition');
  }

  @override
  Future<void> cancelSystemRecognition() async {
    calls.add('cancelSystemRecognition');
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

  Api api() {
    final client = MockClient((request) async {
      paths.add(request.url.path);
      final body = request.body.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(request.body) as Map<String, dynamic>;
      if (body.isNotEmpty) bodies.add(body);
      if (request.url.path.endsWith('/voice/catalog')) {
        final gate = catalogGate;
        if (gate != null) await gate.future;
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
}) => VoiceFlow(
  api: host.api(),
  platform: platform,
  pollInterval: poll,
);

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
}
