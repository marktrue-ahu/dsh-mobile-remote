// GitLab #181：会话输入区语音输入——领域层（纯 Dart，无 Flutter 依赖）。
//
// 设计基线来自 issue #181 评论 4237；这里是**可隔离测试**的规则实现，不宣称真机能力。
//
// 核心不变量：
// - 语音转文字，录音结束后统一显示；插入当前光标/选区，保留其余草稿；用户手动发送。
// - 三种方式：system / host-local / deepseek-cloud；失败或不可用**不自动切换**。
// - 草稿不因识别失败丢失；失败段落保留供重试或丢弃；后台/来电停录，回前台由用户决定。
// - 不在日志、会话事件、持久附件或本层的返回值里泄露音频字节与凭据。
// - 系统识别器同段音频重试依赖真实设备的 onAudioBuffer 行为 → 本层只标记 unverified，
//   不把它伪装成已支持。

/// 用户可选识别方式。顺序稳定，用于偏好持久化与 UI 展示。
enum VoiceMethod {
  /// 手机系统识别（Android SpeechRecognizer）。
  system,

  /// DSH 电脑端本地识别（SenseVoice，模型可能需准备）。
  hostLocal,

  /// DeepSeek 官方云端 ASR（复用电脑端凭据；按音频时长计费）。
  deepSeekCloud,
  ;

  /// 稳定存储键（与宿主/服务端 id 无关，避免服务端改名污染偏好）。
  String get storageKey => switch (this) {
        VoiceMethod.system => 'system',
        VoiceMethod.hostLocal => 'host-local',
        VoiceMethod.deepSeekCloud => 'deepseek-cloud',
      };

  /// 服务端 provider id 的可选映射；系统方式没有宿主 provider。
  String? get hostProviderId => switch (this) {
        VoiceMethod.system => null,
        VoiceMethod.hostLocal => 'sensevoice-local',
        VoiceMethod.deepSeekCloud => 'deepseek',
      };

  static VoiceMethod? fromStorageKey(String? key) {
    for (final m in VoiceMethod.values) {
      if (m.storageKey == key) return m;
    }
    return null;
  }
}

/// 识别方式的当前可用性（能力优先，不按宿主版本推断）。
enum VoiceAvailability {
  /// 实测可用。
  available,

  /// 明确不可用（宿主缺服务、凭据未配置、权限被拒）。
  unavailable,

  /// 依赖真实设备/宿主验证，当前未验证；允许尝试但必须如实提示用户。
  unverified,
  ;

  bool get isUsable => this != VoiceAvailability.unavailable;
}

/// 服务端/宿主投影过来的一个识别 provider（不含凭据、路径、密钥）。
class VoiceProviderInfo {
  final String id;
  final String name;

  /// `host-local` / `cloud` / `system`。
  final String location;
  final List<String> languages;

  /// 资源准备状态：unprepared/ready/...；空字符串表示未知。
  final String preparation;

  const VoiceProviderInfo({
    required this.id,
    required this.name,
    required this.location,
    this.languages = const [],
    this.preparation = '',
  });

  factory VoiceProviderInfo.fromJson(Map<String, dynamic> json) {
    return VoiceProviderInfo(
      id: json['id']?.toString() ?? '',
      name: json['name']?.toString() ?? '',
      location: json['location']?.toString() ?? '',
      languages: (json['languages'] is List)
          ? (json['languages'] as List).map((e) => e.toString()).toList()
          : const [],
      preparation: json['preparation'] is Map
          ? (json['preparation']!['phase']?.toString() ?? '')
          : json['preparation']?.toString() ?? '',
    );
  }
}

/// 手机侧系统识别能力（与 DSH 宿主无关；由平台通道/权限实测填写）。
///
/// 系统识别走 Android SpeechRecognizer，**不依赖**宿主 speech 能力：即便 DSH 没有
/// speechToText，默认的系统方式仍应可选。这里只描述手机本地事实，绝不承载音频/凭据。
class VoiceSystemCapability {
  /// 平台是否提供 SpeechRecognizer（由原生通道探测，缺省 false=fail-closed）。
  final bool platformAvailable;

  /// 麦克风权限是否已授予（未授予不等于不可用，UI 应引导申请）。
  final bool microphoneGranted;

  /// 有至少一个能处理识别的系统服务（Android 上 SpeechRecognizer 需系统服务）。
  final bool recognizerServiceAvailable;

  const VoiceSystemCapability({
    this.platformAvailable = false,
    this.microphoneGranted = false,
    this.recognizerServiceAvailable = false,
  });

  /// 平台不支持 → unavailable；支持但未授权/无服务 → unverified（可引导用户授权/检查服务）；
  /// 三者齐备仍只是 unverified——同段音频重试依赖真实设备 onAudioBuffer，未真机验证。
  VoiceAvailability get availability {
    if (!platformAvailable) return VoiceAvailability.unavailable;
    if (!microphoneGranted || !recognizerServiceAvailable) {
      return VoiceAvailability.unverified;
    }
    return VoiceAvailability.unverified; // 同段重试未真机验证，绝不标 available。
  }
}

/// 宿主语音能力投影（fail-closed：缺字段即不可用，不猜测）。
class VoiceCapabilities {
  /// 宿主是否真的挂了 speech 能力并成功投影。
  final bool supported;

  /// 不支持时的稳定原因码（用于 UI 提示，绝不带路径/凭据）。
  final String reason;

  /// 录音限制（来自宿主 /catalog；默认保守，不冒充已验证）。
  final int maxAudioBytes;
  final int maxDurationSeconds;

  final List<VoiceProviderInfo> providers;

  const VoiceCapabilities({
    this.supported = false,
    this.reason = 'not-projected',
    this.maxAudioBytes = 0,
    this.maxDurationSeconds = 0,
    this.providers = const [],
  });

  factory VoiceCapabilities.fromJson(Map<String, dynamic>? json) {
    if (json == null || json['supported'] != true) {
      return VoiceCapabilities(
        reason: json?['reason']?.toString() ?? 'not-projected',
      );
    }
    final providers = <VoiceProviderInfo>[];
    final raw = json['providers'];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map<String, dynamic>) {
          providers.add(VoiceProviderInfo.fromJson(item));
        }
      }
    }
    return VoiceCapabilities(
      supported: true,
      maxAudioBytes: (json['maxAudioBytes'] is num)
          ? (json['maxAudioBytes'] as num).toInt()
          : 0,
      maxDurationSeconds: (json['maxDurationSeconds'] is num)
          ? (json['maxDurationSeconds'] as num).toInt()
          : 0,
      providers: providers,
    );
  }

  /// 某方式在当前投影下的可用性。
  ///
  /// [system] 是手机侧能力，必须单独传入；宿主投影不支持时 host/cloud 不可用，
  /// 但**不影响**系统方式。缺 [system] 时系统方式 fail-closed 为 unavailable。
  VoiceAvailability availabilityFor(
    VoiceMethod method, {
    VoiceSystemCapability? system,
  }) {
    switch (method) {
      case VoiceMethod.system:
        // 系统识别不依赖宿主 speech 能力；只看手机侧实测能力。
        return (system ?? const VoiceSystemCapability()).availability;
      case VoiceMethod.hostLocal:
      case VoiceMethod.deepSeekCloud:
        if (!supported) return VoiceAvailability.unavailable;
        final id = method.hostProviderId;
        if (id == null || !providers.any((p) => p.id == id)) {
          return VoiceAvailability.unavailable;
        }
        return VoiceAvailability.available;
    }
  }
}

/// 一次转写结果（只含文字与时长元数据，不含音频/凭据）。
class VoiceTranscript {
  final String text;
  final double audioSeconds;
  final double inferenceSeconds;

  const VoiceTranscript({
    required this.text,
    this.audioSeconds = 0,
    this.inferenceSeconds = 0,
  });
}

/// 语音会话状态。
enum VoiceSessionPhase {
  idle,
  recording,
  recognizing,

  /// 后台/来电中断后等待用户选择「识别已录段落」或「丢弃」。
  awaitingDecision,
  ;

  String get wireName => switch (this) {
        VoiceSessionPhase.idle => 'idle',
        VoiceSessionPhase.recording => 'recording',
        VoiceSessionPhase.recognizing => 'recognizing',
        VoiceSessionPhase.awaitingDecision => 'awaitingDecision',
      };
}

/// 失败/提示原因码（稳定、可本地化，不含敏感信息）。
enum VoiceReason {
  none,
  permissionDenied,
  recordingCancelled,
  audioTooLong,
  audioInvalid,
  recognitionFailed,
  methodUnavailable,
  backgrounded,
  serviceInterrupted,
  notVerified,
  ;

  String get wireName => switch (this) {
        VoiceReason.none => 'none',
        VoiceReason.permissionDenied => 'permissionDenied',
        VoiceReason.recordingCancelled => 'recordingCancelled',
        VoiceReason.audioTooLong => 'audioTooLong',
        VoiceReason.audioInvalid => 'audioInvalid',
        VoiceReason.recognitionFailed => 'recognitionFailed',
        VoiceReason.methodUnavailable => 'methodUnavailable',
        VoiceReason.backgrounded => 'backgrounded',
        VoiceReason.serviceInterrupted => 'serviceInterrupted',
        VoiceReason.notVerified => 'notVerified',
      };
}

/// 语音会话状态机（同步、无 I/O；I/O 由调用方注入）。
///
/// 不在本类持有音频字节：调用方只在内存里短暂持有，失败段落的保留由调用方按
/// [retainFailedClip] 决定，本类只给状态与原因。
class VoiceSession {
  VoiceSessionPhase _phase = VoiceSessionPhase.idle;
  VoiceReason _reason = VoiceReason.none;
  VoiceMethod method;
  final bool retainFailedClip;

  VoiceSession({
    this.method = VoiceMethod.system,
    this.retainFailedClip = true,
  });

  VoiceSessionPhase get phase => _phase;
  VoiceReason get reason => _reason;

  /// 开始录音：只在 idle/awaitingDecision 时可开始（后者视为用户丢弃旧段后重来）。
  bool start() {
    if (_phase != VoiceSessionPhase.idle &&
        _phase != VoiceSessionPhase.awaitingDecision) {
      return false;
    }
    _phase = VoiceSessionPhase.recording;
    _reason = VoiceReason.none;
    return true;
  }

  /// 录音结束 → 进入识别。
  bool stop() {
    if (_phase != VoiceSessionPhase.recording) return false;
    _phase = VoiceSessionPhase.recognizing;
    _reason = VoiceReason.none;
    return true;
  }

  /// 用户取消：回到 idle，销毁当前段落语义。
  bool cancel() {
    if (_phase == VoiceSessionPhase.idle) return false;
    _phase = VoiceSessionPhase.idle;
    _reason = VoiceReason.recordingCancelled;
    return true;
  }

  /// 后台/来电/服务中断：停录并等待用户决定，绝不自动上传。
  bool interrupt() {
    if (_phase == VoiceSessionPhase.idle) return false;
    _phase = VoiceSessionPhase.awaitingDecision;
    _reason = VoiceReason.backgrounded;
    return true;
  }

  /// 成功：回到 idle。
  void succeed() {
    _phase = VoiceSessionPhase.idle;
    _reason = VoiceReason.none;
  }

  /// 失败：按配置保留段落回到 awaitingDecision，否则回 idle。
  bool fail(VoiceReason reason) {
    if (_phase == VoiceSessionPhase.idle) return false;
    _reason = reason;
    _phase = retainFailedClip
        ? VoiceSessionPhase.awaitingDecision
        : VoiceSessionPhase.idle;
    return true;
  }

  /// 用户选择「重试」当前保留段落 → 进入识别。
  bool retry() {
    if (_phase != VoiceSessionPhase.awaitingDecision) return false;
    _phase = VoiceSessionPhase.recognizing;
    _reason = VoiceReason.none;
    return true;
  }

  /// 用户选择「丢弃」当前保留段落 → 回到 idle。
  bool discard() {
    if (_phase != VoiceSessionPhase.awaitingDecision) return false;
    _phase = VoiceSessionPhase.idle;
    _reason = VoiceReason.recordingCancelled;
    return true;
  }

  /// 用户切换方式：识别中/保留段落时不允许切换（避免把音频送到未确认的服务）。
  bool selectMethod(VoiceMethod next) {
    if (_phase == VoiceSessionPhase.recording ||
        _phase == VoiceSessionPhase.recognizing ||
        _phase == VoiceSessionPhase.awaitingDecision) {
      return false;
    }
    method = next;
    return true;
  }
}

/// 草稿编辑结果。
class DraftEdit {
  final String text;
  final int cursor;
  final int insertedLength;

  const DraftEdit({
    required this.text,
    required this.cursor,
    this.insertedLength = 0,
  });
}

/// 把识别文字插入草稿的当前光标位置（有选区则替换选区），保留其余内容。
///
/// 不做 trim / 不加空格 / 不发送；发送始终是用户显式动作。
DraftEdit applyTranscriptToDraft({
  required String draft,
  required int selectionStart,
  required int selectionEnd,
  required String transcript,
}) {
  final start = selectionStart.clamp(0, draft.length).toInt();
  final end = selectionEnd.clamp(start, draft.length).toInt();
  final updated = draft.replaceRange(start, end, transcript);
  return DraftEdit(
    text: updated,
    cursor: start + transcript.length,
    insertedLength: transcript.length,
  );
}

/// 构造规范 16kHz 单声道 PCM16 WAV（录音结束后才调用）。
///
/// 只接受偶数长度的 PCM16 样本；长度上限按字节数换算并显式拒绝。
/// 返回的字节可直接交给宿主 speechToText 的 transcribe；本函数不做网络与持久化。
class CanonicalWav {
  static const int headerBytes = 44;
  static const int sampleRate = 16000;
  static const int bytesPerSample = 2;
  static const int channels = 1;

  /// 构造 WAV；[pcm16le] 必须是小端 PCM16 单声道、16kHz 采样。
  static List<int> build(List<int> pcm16le, {int maxBytes = 4 * 1024 * 1024}) {
    if (pcm16le.length.isOdd) {
      throw ArgumentError('PCM16 samples must have even byte length');
    }
    final dataLen = pcm16le.length;
    final total = headerBytes + dataLen;
    if (total > maxBytes) {
      throw ArgumentError('Audio exceeds configured byte limit');
    }
    final byteRate = sampleRate * channels * bytesPerSample; // 32000
    final out = <int>[
      0x52, 0x49, 0x46, 0x46, // RIFF
      ..._u32(total - 8),
      0x57, 0x41, 0x56, 0x45, // WAVE
      0x66, 0x6D, 0x74, 0x20, // fmt 
      ..._u32(16), // PCM chunk size
      0x01, 0x00, // PCM format
      0x01, 0x00, // mono
      ..._u32(sampleRate),
      ..._u32(byteRate),
      0x02, 0x00, // block align
      0x10, 0x00, // bits per sample
      0x64, 0x61, 0x74, 0x61, // data
      ..._u32(dataLen),
      ...pcm16le,
    ];
    return out;
  }

  /// 校验宿主契约要求的规范 WAV（与 DSH validateWave 同规则）。
  static double validate(List<int> wav, {int maxDurationSeconds = 120}) {
    if (wav.length < 46 || _ascii(wav, 0, 4) != 'RIFF' ||
        _ascii(wav, 8, 12) != 'WAVE' || _ascii(wav, 12, 16) != 'fmt ') {
      throw ArgumentError('Audio must be a canonical 16 kHz mono PCM16 WAV recording');
    }
    if (_u32At(wav, 16) != 16 ||
        _u16At(wav, 20) != 1 || _u16At(wav, 22) != 1 ||
        _u32At(wav, 24) != 16000 || _u32At(wav, 28) != 32000 ||
        _u16At(wav, 32) != 2 || _u16At(wav, 34) != 16 ||
        _ascii(wav, 36, 40) != 'data' ||
        _u32At(wav, 4) != wav.length - 8 ||
        _u32At(wav, 40) != wav.length - 44 ||
        (wav.length - 44).isOdd) {
      throw ArgumentError('Audio must be a canonical 16 kHz mono PCM16 WAV recording');
    }
    final seconds = (wav.length - 44) / 32000;
    if (seconds > maxDurationSeconds) {
      throw ArgumentError('Audio exceeds $maxDurationSeconds seconds');
    }
    return seconds;
  }

  static List<int> _u32(int v) => [
        v & 0xff,
        (v >> 8) & 0xff,
        (v >> 16) & 0xff,
        (v >> 24) & 0xff,
      ];

  static int _u16At(List<int> b, int i) => b[i] | (b[i + 1] << 8);

  static int _u32At(List<int> b, int i) =>
      b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);

  static String _ascii(List<int> b, int from, int to) => String.fromCharCodes(
        b.sublist(from, to),
      );
}

/// 识别持久化偏好（只存选中的方式 key，不存凭据/音频）。
class VoicePreference {
  static const String defaultKey = 'system';

  /// 解析未知值为 null，调用方据此保持默认，不猜测。
  static VoiceMethod? parseStored(String? raw) => VoiceMethod.fromStorageKey(raw);

  static String serialize(VoiceMethod method) => method.storageKey;
}

/// 识别传输的抽象接口（由具体 UI 注入系统通道 / 宿主桥实现）。
///
/// 关键：本接口**只**返回文字与时长，不接受/返回凭据；[wav] 是内存中的临时字节，
/// 实现方不得持久化，也不得自动发送。
abstract class VoiceRecognizer {
  Future<VoiceTranscript> recognize(
    VoiceMethod method,
    List<int> wav, {
    String? language,
  });
}

/// 一次会话的结果（供 UI 决定如何提示；不含音频）。
class VoiceAttemptResult {
  final bool ok;
  final VoiceReason reason;
  final VoiceTranscript? transcript;

  const VoiceAttemptResult._(this.ok, this.reason, this.transcript);

  factory VoiceAttemptResult.success(VoiceTranscript t) =>
      VoiceAttemptResult._(true, VoiceReason.none, t);
  factory VoiceAttemptResult.failure(VoiceReason r) =>
      VoiceAttemptResult._(false, r, null);
}

/// 语音会话控制器：协调状态机 + 临时音频段 + 注入的识别器。
///
/// 强制不变量（评论 4237）：
/// - 失败不自动切换服务：始终用会话选中的 method 重试；
/// - 后台/来电停录、不后台上传；回前台仅由用户 trigger 重试或丢弃；
/// - 音频段只在内存保留，从不写日志/事件/附件；不自动发送识别结果。
class VoiceController {
  final VoiceRecognizer recognizer;
  final VoiceSession session;
  final VoiceCapabilities capabilities;
  final VoiceSystemCapability system;

  /// 当前保留的 WAV 段（只在内存，失败/中断供用户决定）。
  List<int>? _retainedWav;
  String? _retainedLanguage;

  VoiceController({
    required this.recognizer,
    required this.capabilities,
    required this.system,
    VoiceMethod method = VoiceMethod.system,
    bool retainFailedClip = true,
  }) : session = VoiceSession(
          method: method,
          retainFailedClip: retainFailedClip,
        );

  /// 当前是否仍保留一段音频（供 UI 显示「重试/丢弃」）。
  bool get hasRetainedClip => _retainedWav != null;

  /// 当前方式是否可用（fail-closed）。
  VoiceAvailability get availability =>
      capabilities.availabilityFor(session.method, system: system);

  /// 录音结束：缓存规范 WAV 并进入识别。
  ///
  /// [wav] 必须是 16kHz 单声道 PCM16 WAV；调用方负责用 [CanonicalWav] 构造。
  /// 不在本类写盘或发消息。
  Future<VoiceAttemptResult> finishRecording(
    List<int> wav, {
    String? language,
  }) async {
    if (!session.stop()) {
      return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
    }
    try {
      CanonicalWav.validate(
        wav,
        maxDurationSeconds: capabilities.maxDurationSeconds > 0
            ? capabilities.maxDurationSeconds
            : 120,
      );
    } on ArgumentError {
      session.fail(VoiceReason.audioInvalid);
      return VoiceAttemptResult.failure(VoiceReason.audioInvalid);
    }
    _retainedWav = wav;
    _retainedLanguage = language;
    return _recognizeRetained();
  }

  /// 识别当前保留段（仅用户显式触发；失败/中断后使用）。
  Future<VoiceAttemptResult> retryRetained() async {
    if (_retainedWav == null || !session.retry()) {
      return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
    }
    return _recognizeRetained();
  }

  Future<VoiceAttemptResult> _recognizeRetained() async {
    final wav = _retainedWav;
    if (wav == null) {
      return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
    }
    if (availability == VoiceAvailability.unavailable) {
      session.fail(VoiceReason.methodUnavailable);
      return VoiceAttemptResult.failure(VoiceReason.methodUnavailable);
    }
    // 捕获选中方式；重试不会换成其他服务（即使当前方式失败）。
    final pinned = session.method;
    try {
      final t = await recognizer.recognize(
        pinned,
        wav,
        language: _retainedLanguage,
      );
      session.succeed();
      _clearClip();
      return VoiceAttemptResult.success(t);
    } catch (_) {
      // 不记录异常详情（可能含凭据/音频）；只给稳定原因码。
      session.fail(VoiceReason.recognitionFailed);
      return VoiceAttemptResult.failure(VoiceReason.recognitionFailed);
    }
  }

  /// 后台/来电中断：停录进入等待决定；绝不自动上传/识别。
  void interruptForBackground() {
    if (session.interrupt()) {
      // 保留录音中的段（若已缓存），等待用户回前台选择识别或丢弃。
    }
  }

  /// 用户取消：清空保留段，回 idle。
  void cancel() {
    session.cancel();
    _clearClip();
  }

  /// 用户丢弃保留段：清空，回 idle。
  void discard() {
    session.discard();
    _clearClip();
  }

  void _clearClip() {
    _retainedWav = null;
    _retainedLanguage = null;
  }
}
