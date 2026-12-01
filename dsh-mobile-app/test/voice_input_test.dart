// GitLab #181：语音输入领域层单测——草稿插入、状态机、WAV 契约、能力 fail-closed、凭据隔离。
import 'package:flutter_test/flutter_test.dart';
import 'package:dsh_mobile_app/voice_input.dart';

/// 假识别器：记录每次调用的方式与音频长度；可设定失败次数。
/// 放在文件顶层——Dart 不允许在 group 闭包里声明局部 class。
class FakeRecognizer implements VoiceRecognizer {
  final List<VoiceMethod> calls = [];
  final List<int> audioLengths = [];
  int failTimes;

  FakeRecognizer({this.failTimes = 0});

  @override
  Future<VoiceTranscript> recognize(
    VoiceMethod method,
    List<int> wav, {
    String? language,
  }) async {
    calls.add(method);
    audioLengths.add(wav.length);
    if (failTimes > 0) {
      failTimes--;
      throw StateError('simulated failure');
    }
    return VoiceTranscript(text: '识别文字', audioSeconds: 0.2);
  }
}

void main() {
  group('草稿插入（录音结束后统一显示，保留其余草稿，不发送）', () {
    test('光标在末尾：追加识别文字', () {
      final r = applyTranscriptToDraft(
        draft: '你好',
        selectionStart: 2,
        selectionEnd: 2,
        transcript: '世界',
      );
      expect(r.text, '你好世界');
      expect(r.cursor, 4);
      expect(r.insertedLength, 2);
    });

    test('有选区：替换选区，保留选区前后', () {
      final r = applyTranscriptToDraft(
        draft: 'abcXYZdef',
        selectionStart: 3,
        selectionEnd: 6,
        transcript: '语音',
      );
      expect(r.text, 'abc语音def');
      expect(r.cursor, 5);
    });

    test('光标在中间：不覆盖后方内容', () {
      final r = applyTranscriptToDraft(
        draft: 'abcdef',
        selectionStart: 3,
        selectionEnd: 3,
        transcript: 'XX',
      );
      expect(r.text, 'abcXXdef');
      expect(r.cursor, 5);
    });

    test('空草稿 + 空识别：什么都不改（调用方据此不提示）', () {
      final r = applyTranscriptToDraft(
        draft: '',
        selectionStart: 0,
        selectionEnd: 0,
        transcript: '',
      );
      expect(r.text, '');
      expect(r.cursor, 0);
      expect(r.insertedLength, 0);
    });

    test('越界光标被夹紧，不抛异常', () {
      final r = applyTranscriptToDraft(
        draft: 'hi',
        selectionStart: 99,
        selectionEnd: 100,
        transcript: '!',
      );
      expect(r.text, 'hi!');
      expect(r.cursor, 3);
    });
  });

  group('会话状态机（失败不丢草稿、不自动切换、后台不上传）', () {
    test('正常流程 idle→recording→recognizing→idle', () {
      final s = VoiceSession();
      expect(s.phase, VoiceSessionPhase.idle);
      expect(s.start(), true);
      expect(s.phase, VoiceSessionPhase.recording);
      expect(s.stop(), true);
      expect(s.phase, VoiceSessionPhase.recognizing);
      s.succeed();
      expect(s.phase, VoiceSessionPhase.idle);
      expect(s.reason, VoiceReason.none);
    });

    test('后台中断停录并等待用户决定，不自动识别', () {
      final s = VoiceSession();
      s.start();
      expect(s.interrupt(), true);
      expect(s.phase, VoiceSessionPhase.awaitingDecision);
      expect(s.reason, VoiceReason.backgrounded);
      // 未调用 stop()，不进入 recognizing。
      expect(s.phase != VoiceSessionPhase.recognizing, true);
      expect(s.discard(), true);
      expect(s.phase, VoiceSessionPhase.idle);
    });

    test('识别失败按配置保留段落供重试/丢弃，不自动切换服务', () {
      final s = VoiceSession(retainFailedClip: true);
      s.start();
      s.stop();
      final before = s.method;
      expect(s.fail(VoiceReason.recognitionFailed), true);
      expect(s.phase, VoiceSessionPhase.awaitingDecision);
      // 失败不得自动切换识别方式。
      expect(s.method, before);
      expect(s.retry(), true);
      expect(s.phase, VoiceSessionPhase.recognizing);
    });

    test('不保留失败段落时回到 idle', () {
      final s = VoiceSession(retainFailedClip: false);
      s.start();
      s.stop();
      s.fail(VoiceReason.recognitionFailed);
      expect(s.phase, VoiceSessionPhase.idle);
      expect(s.retry(), false);
    });

    test('识别中/保留段落时禁止切换方式（避免音频送到未确认服务）', () {
      final s = VoiceSession();
      s.start();
      expect(s.selectMethod(VoiceMethod.deepSeekCloud), false);
      s.stop();
      expect(s.selectMethod(VoiceMethod.hostLocal), false);
      s.fail(VoiceReason.recognitionFailed);
      expect(s.selectMethod(VoiceMethod.hostLocal), false);
      s.discard();
      expect(s.selectMethod(VoiceMethod.hostLocal), true);
      expect(s.method, VoiceMethod.hostLocal);
    });

    test('重复 start/stop 不改变状态', () {
      final s = VoiceSession();
      s.start();
      expect(s.start(), false);
      s.stop();
      expect(s.stop(), false);
    });

    test('取消可从 recording/recognizing/awaitingDecision 回到 idle', () {
      for (final phase in [
        VoiceSessionPhase.recording,
        VoiceSessionPhase.recognizing,
        VoiceSessionPhase.awaitingDecision,
      ]) {
        final s = VoiceSession();
        if (phase != VoiceSessionPhase.idle) s.start();
        if (phase == VoiceSessionPhase.recognizing ||
            phase == VoiceSessionPhase.awaitingDecision) {
          s.stop();
        }
        if (phase == VoiceSessionPhase.awaitingDecision) s.interrupt();
        expect(s.cancel(), true);
        expect(s.phase, VoiceSessionPhase.idle);
      }
    });
  });

  group('WAV 规范（对齐 DSH validateWave：16kHz 单声道 PCM16）', () {
    test('构造 + 校验往返通过', () {
      final pcm = List<int>.generate(3200, (i) => i % 256); // 0.1 秒
      final wav = CanonicalWav.build(pcm);
      expect(CanonicalWav.validate(wav), closeTo(0.1, 0.001));
      expect(wav.length, 44 + 3200);
      expect(String.fromCharCodes(wav.sublist(0, 4)), 'RIFF');
      expect(String.fromCharCodes(wav.sublist(36, 40)), 'data');
    });

    test('奇数长度 PCM16 被拒绝', () {
      expect(() => CanonicalWav.build([1, 2, 3]), throwsArgumentError);
    });

    test('超过字节上限被拒绝', () {
      final pcm = List<int>.filled(200, 0);
      expect(
        () => CanonicalWav.build(pcm, maxBytes: 100),
        throwsArgumentError,
      );
    });

    test('头字段错误被拒绝（采样率/声道/位深）', () {
      final wav = CanonicalWav.build(List<int>.filled(100, 0));
      final bad = List<int>.from(wav);
      bad[24] = 0x80; // 44100 低位改成非 16000
      bad[25] = 0xBB;
      bad[26] = 0x00;
      bad[27] = 0x00;
      expect(() => CanonicalWav.validate(bad), throwsArgumentError);
    });

    test('长度字段不一致被拒绝（防止截断/拼接音频）', () {
      final wav = CanonicalWav.build(List<int>.filled(100, 0));
      final bad = List<int>.from(wav)..[40] = 99;
      expect(() => CanonicalWav.validate(bad), throwsArgumentError);
    });

    test('超过时长上限被拒绝', () {
      final wav = CanonicalWav.build(List<int>.filled(32000 * 121, 0));
      expect(
        () => CanonicalWav.validate(wav, maxDurationSeconds: 120),
        throwsArgumentError,
      );
    });
  });

  group('能力 fail-closed 与凭据隔离', () {
    test('缺投影/不支持 → 宿主方式不可用，但系统方式独立于宿主', () {
      final c = VoiceCapabilities.fromJson(null);
      final phone = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: true,
      );
      expect(c.supported, false);
      expect(c.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.unavailable);
      expect(c.availabilityFor(VoiceMethod.deepSeekCloud),
          VoiceAvailability.unavailable);
      // 系统方式不依赖 DSH 宿主能力；宿主缺失仍可用（但未真机验证）。
      expect(c.availabilityFor(VoiceMethod.system, system: phone),
          VoiceAvailability.unverified);
      // 未传手机侧能力时 fail-closed。
      expect(c.availabilityFor(VoiceMethod.system),
          VoiceAvailability.unavailable);
    });

    test('手机侧：平台不支持/拒权/无服务 → 各自 fail-closed 语义', () {
      const platformMissing = VoiceSystemCapability(platformAvailable: false);
      const denied = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: false,
        recognizerServiceAvailable: true,
      );
      const noService = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: false,
      );
      expect(platformMissing.availability, VoiceAvailability.unavailable);
      expect(denied.availability, VoiceAvailability.unverified);
      expect(noService.availability, VoiceAvailability.unverified);
      // 即便权限与服务齐全，同段重试未真机验证，不能标 available。
      const ready = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: true,
      );
      expect(ready.availability, VoiceAvailability.unverified);
    });

    test('supported:false 即使带 provider 也不算可用', () {
      final c = VoiceCapabilities.fromJson({
        'supported': false,
        'reason': 'service-missing',
        'providers': [
          {'id': 'sensevoice-local', 'name': 'x', 'location': 'host-local'}
        ],
      });
      expect(c.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.unavailable);
      expect(c.reason, 'service-missing');
    });

    test('本地 provider 存在才报可用；不存在不自动切换', () {
      final c = VoiceCapabilities.fromJson({
        'supported': true,
        'providers': [
          {
            'id': 'sensevoice-local',
            'name': 'SenseVoice',
            'location': 'host-local',
            'languages': ['auto', 'zh'],
            'preparation': {'phase': 'ready'}
          }
        ],
      });
      expect(c.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.available);
      expect(c.availabilityFor(VoiceMethod.deepSeekCloud),
          VoiceAvailability.unavailable);
      expect(c.providers.first.preparation, 'ready');
    });

    test('系统方式即便宿主不支持也只标 unverified，不宣称已验证', () {
      final c = VoiceCapabilities.fromJson({
        'supported': true,
        'providers': [],
      });
      const phone = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: true,
      );
      expect(c.availabilityFor(VoiceMethod.system, system: phone),
          VoiceAvailability.unverified);
      expect(VoiceAvailability.unverified.isUsable, true);
    });

    test('偏好只存储方式 key，未知值 fail-closed 回 null', () {
      expect(VoicePreference.parseStored('system'), VoiceMethod.system);
      expect(VoicePreference.parseStored('host-local'), VoiceMethod.hostLocal);
      expect(VoicePreference.parseStored('deepseek-cloud'),
          VoiceMethod.deepSeekCloud);
      expect(VoicePreference.parseStored('deepseek'), null);
      expect(VoicePreference.serialize(VoiceMethod.deepSeekCloud),
          'deepseek-cloud');
    });

    test('VoiceTranscript 只含文字/时长，无音频或凭据字段', () {
      final t = VoiceTranscript(text: '你好', audioSeconds: 1.5);
      expect(t.text, '你好');
      expect(t.audioSeconds, 1.5);
      // 编译期即无 audio/token/key 字段；这里用运行时反射式检查兜底。
      expect(t.toString().contains('audioBase64'), false);
      expect(t.toString().contains('apiKey'), false);
    });
  });

  group('VoiceController（不自动切换/不后台上传/不自动发送/音频只留内存）', () {
    VoiceCapabilities hostCaps() => VoiceCapabilities.fromJson({
          'supported': true,
          'maxAudioBytes': 4 * 1024 * 1024,
          'maxDurationSeconds': 120,
          'providers': [
            {
              'id': 'sensevoice-local',
              'name': 'SenseVoice',
              'location': 'host-local',
            },
            {
              'id': 'deepseek',
              'name': 'DeepSeek',
              'location': 'cloud',
            },
          ],
        });
    const phoneReady = VoiceSystemCapability(
      platformAvailable: true,
      microphoneGranted: true,
      recognizerServiceAvailable: true,
    );
    List<int> goodWav() => CanonicalWav.build(List<int>.filled(3200, 0));

    test('成功识别：调用选中的方式一次，清理内存段，不自动发送', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
        method: VoiceMethod.hostLocal,
      );
      c.session.start();
      final result = await c.finishRecording(goodWav());
      expect(result.ok, true);
      expect(result.transcript!.text, '识别文字');
      expect(r.calls, [VoiceMethod.hostLocal]);
      expect(c.hasRetainedClip, false);
      expect(c.session.phase, VoiceSessionPhase.idle);
    });

    test('失败后重试：仍用同一方式，不自动切换到其他服务', () async {
      final r = FakeRecognizer(failTimes: 1);
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
        method: VoiceMethod.hostLocal,
      );
      c.session.start();
      final first = await c.finishRecording(goodWav());
      expect(first.ok, false);
      expect(first.reason, VoiceReason.recognitionFailed);
      // 失败段落保留供重试/丢弃。
      expect(c.hasRetainedClip, true);
      expect(c.session.phase, VoiceSessionPhase.awaitingDecision);

      final second = await c.retryRetained();
      expect(second.ok, true);
      expect(r.calls, [VoiceMethod.hostLocal, VoiceMethod.hostLocal]);
      expect(c.hasRetainedClip, false);
    });

    test('后台中断不触发识别；回前台由用户重试或丢弃', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
      );
      c.session.start();
      c.interruptForBackground();
      // 后台绝不上送音频。
      expect(r.calls, isEmpty);
      expect(c.session.phase, VoiceSessionPhase.awaitingDecision);
      // 用户显式丢弃。
      c.discard();
      expect(r.calls, isEmpty);
      expect(c.session.phase, VoiceSessionPhase.idle);
      expect(c.hasRetainedClip, false);
    });

    test('方式不可用时直接失败，不把音频送去任何服务', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        // 宿主不支持 deepseek，系统方式未给平台能力 → 不可用。
        capabilities: VoiceCapabilities.fromJson(null),
        system: const VoiceSystemCapability(),
        method: VoiceMethod.deepSeekCloud,
      );
      c.session.start();
      final result = await c.finishRecording(goodWav());
      expect(result.ok, false);
      expect(result.reason, VoiceReason.methodUnavailable);
      expect(r.calls, isEmpty);
    });

    test('非法 WAV 被拒，音频不会进入识别器', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
      );
      c.session.start();
      final result = await c.finishRecording(List<int>.filled(10, 0));
      expect(result.reason, VoiceReason.audioInvalid);
      expect(r.calls, isEmpty);
    });
  });
}
