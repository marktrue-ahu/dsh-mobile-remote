// GitLab #181：语音输入的平台缝——原生录音 / 系统识别的唯一通道封装。
//
// 契约 §3.3：命令走 `MethodChannel('dsh/voice')`，事件走 `EventChannel('dsh/voice_events')`。
// 关键边界：
// - 原生**只回裸 PCM16LE 单声道 16 kHz**；WAV 头只在 Dart 用 `CanonicalWav.build` 生成
//   （单一真相，避免 Kotlin/Dart 两套头）。
// - 本文件不决定业务状态、不构造 WAV、不写日志、不落盘；音频只在内存里过一手。
// - 错误只用稳定短码（`voice-permission` / `voice-recorder-busy` / …），不透传原生原文。
import 'dart:async';

import 'package:flutter/services.dart';

import 'voice_input.dart';

/// 原生侧探测到的系统识别能力（对应 `capability` 命令）。
class VoiceNativeCapability {
  final bool platformAvailable;
  final bool recognizerServiceAvailable;
  final bool onDeviceAvailable;

  /// 当前是否已授予 RECORD_AUDIO（只读探测，不触发系统弹窗）。
  final bool microphoneGranted;
  final int sdkInt;

  const VoiceNativeCapability({
    this.platformAvailable = false,
    this.recognizerServiceAvailable = false,
    this.onDeviceAvailable = false,
    this.microphoneGranted = false,
    this.sdkInt = 0,
  });

  factory VoiceNativeCapability.fromMap(Map<Object?, Object?> map) {
    bool flag(Object? v) => v == true;
    final sdk = map['sdkInt'];
    return VoiceNativeCapability(
      platformAvailable: flag(map['platformAvailable']),
      recognizerServiceAvailable: flag(map['recognizerServiceAvailable']),
      onDeviceAvailable: flag(map['onDeviceAvailable']),
      microphoneGranted: flag(map['microphoneGranted']),
      sdkInt: sdk is int ? sdk : 0,
    );
  }

  /// 转成领域层的手机侧能力。
  VoiceSystemCapability toSystemCapability() => VoiceSystemCapability(
        platformAvailable: platformAvailable,
        microphoneGranted: microphoneGranted,
        recognizerServiceAvailable: recognizerServiceAvailable,
      );
}

/// 麦克风权限三态（契约 §3.1）。
enum VoicePermission {
  granted,
  denied,

  /// 系统不再弹窗（用户勾了「不再询问」）：只能去系统设置。
  permanentlyDenied;

  bool get isGranted => this == VoicePermission.granted;
}

/// 一段裸 PCM16LE 录音（**没有** WAV 头；头由 `CanonicalWav.build` 生成）。
class VoicePcmClip {
  final List<int> pcm16le;
  final int sampleRate;
  final int channels;
  final int frames;
  final int durationMs;

  const VoicePcmClip({
    required this.pcm16le,
    this.sampleRate = 16000,
    this.channels = 1,
    this.frames = 0,
    this.durationMs = 0,
  });
}

/// 原生事件（`dsh/voice_events` 的稳定投影）。
class VoiceNativeEvent {
  /// level | interrupted | autoStopped | partial | final | error
  final String type;
  final double? rms;
  final String? cause;
  final String? reason;
  final String? text;
  final String? code;

  /// 事件发生那一刻的原生会话 id（`<instance>:<generation>`）。
  ///
  /// 旧原生不带该字段（null）→ 按原语义接受；带了就只认当前轮（#181 P1）。
  final String? sessionId;

  const VoiceNativeEvent(
    this.type, {
    this.rms,
    this.cause,
    this.reason,
    this.text,
    this.code,
    this.sessionId,
  });

  static VoiceNativeEvent? fromMap(Object? raw) {
    if (raw is! Map) return null;
    final type = raw['type']?.toString() ?? '';
    if (type.isEmpty) return null;
    final rms = raw['rms'];
    return VoiceNativeEvent(
      type,
      rms: rms is num ? rms.toDouble() : null,
      cause: raw['cause']?.toString(),
      reason: raw['reason']?.toString(),
      text: raw['text']?.toString(),
      code: raw['code']?.toString(),
      sessionId: raw['sessionId']?.toString(),
    );
  }
}

/// 平台调用失败（稳定短码；不含原生 message/路径）。
class VoicePlatformException implements Exception {
  final String code;

  const VoicePlatformException(this.code);

  @override
  String toString() => 'VoicePlatformException($code)';
}

/// 平台缝接口（测试注入假实现；生产用 [MethodChannelVoicePlatform]）。
abstract class VoicePlatform {
  /// 原生事件流（单订阅语义由实现保证；不要在上层再缓存音频）。
  Stream<VoiceNativeEvent> get events;

  Future<VoiceNativeCapability> capability();

  Future<VoicePermission> requestPermission();

  Future<bool> openAppSettings();

  /// 开始录音（`maxSeconds` 是原生侧的硬上限；Dart 侧另有计时器双保险）。
  ///
  /// [sessionId] 是本次录音的会话归属（`<VoiceFlow 实例>:<轮次>`）：旧原生忽略它；
  /// 新原生据此拒绝别的实例/旧轮次的 abort，并给事件打上归属（#181 P1）。
  Future<void> startRecording({int maxSeconds = 120, String? sessionId});

  /// 结束录音并取回裸 PCM16LE（只在 recording 有效）。
  Future<VoicePcmClip> stopRecording();

  /// 放弃当前录音（丢弃字节，不返回）；只作用于 [sessionId] 指定的会话。
  Future<void> abortRecording({String? sessionId});

  /// 开始系统识别（SpeechRecognizer 自己开麦；音频不出手机由系统处理）。
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  });

  /// 停止系统识别（等系统回调 onResults）。
  Future<void> stopSystemRecognition();

  /// 取消系统识别（不等结果，立即 destroy）；只作用于 [sessionId] 指定的会话。
  Future<void> cancelSystemRecognition({String? sessionId});
}

/// 生产实现：`MethodChannel('dsh/voice')` + `EventChannel('dsh/voice_events')`。
class MethodChannelVoicePlatform implements VoicePlatform {
  static const MethodChannel _channel = MethodChannel('dsh/voice');
  static const EventChannel _eventChannel = EventChannel('dsh/voice_events');

  const MethodChannelVoicePlatform();

  @override
  Stream<VoiceNativeEvent> get events => _eventChannel
      .receiveBroadcastStream()
      .map(VoiceNativeEvent.fromMap)
      .where((e) => e != null)
      .cast<VoiceNativeEvent>();

  @override
  Future<VoiceNativeCapability> capability() async {
    try {
      final map = await _channel.invokeMapMethod<Object?, Object?>('capability');
      if (map == null) return const VoiceNativeCapability();
      return VoiceNativeCapability.fromMap(map);
    } on PlatformException {
      // 通道报错 → fail-closed，不猜能力。
      return const VoiceNativeCapability();
    } on MissingPluginException {
      // 通道不存在（旧包/非 Android）→ fail-closed。
      return const VoiceNativeCapability();
    }
  }

  @override
  Future<VoicePermission> requestPermission() async {
    try {
      final raw = await _channel.invokeMethod<String>('requestPermission');
      return switch (raw) {
        'granted' => VoicePermission.granted,
        'permanentlyDenied' => VoicePermission.permanentlyDenied,
        _ => VoicePermission.denied,
      };
    } on PlatformException {
      return VoicePermission.denied;
    } on MissingPluginException {
      return VoicePermission.denied;
    }
  }

  @override
  Future<bool> openAppSettings() async {
    try {
      return await _channel.invokeMethod<bool>('openAppSettings') ?? false;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    }
  }

  @override
  Future<void> startRecording({int maxSeconds = 120, String? sessionId}) async {
    await _invoke('startRecording', {
      'sampleRate': 16000,
      'channels': 1,
      'maxSeconds': maxSeconds,
      if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
    });
  }

  @override
  Future<VoicePcmClip> stopRecording() async {
    final map = await _channel.invokeMapMethod<Object?, Object?>('stopRecording');
    if (map == null) throw const VoicePlatformException('voice-no-audio');
    final bytes = map['pcm16le'];
    if (bytes is! Uint8List) throw const VoicePlatformException('voice-no-audio');
    int asInt(Object? v, int fallback) => v is int ? v : fallback;
    return VoicePcmClip(
      pcm16le: bytes,
      sampleRate: asInt(map['sampleRate'], 16000),
      channels: asInt(map['channels'], 1),
      frames: asInt(map['frames'], bytes.length ~/ 2),
      durationMs: asInt(map['durationMs'], 0),
    );
  }

  @override
  Future<void> abortRecording({String? sessionId}) => _invoke(
        'abortRecording',
        sessionId == null || sessionId.isEmpty ? null : {'sessionId': sessionId},
      );

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  }) =>
      _invoke('startSystemRecognition', {
        if (languageTag != null && languageTag.isNotEmpty) 'languageTag': languageTag,
        'maxSeconds': maxSeconds,
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
      });

  @override
  Future<void> stopSystemRecognition() => _invoke('stopSystemRecognition', null);

  @override
  Future<void> cancelSystemRecognition({String? sessionId}) => _invoke(
        'cancelSystemRecognition',
        sessionId == null || sessionId.isEmpty ? null : {'sessionId': sessionId},
      );

  Future<void> _invoke(String method, Object? args) async {
    try {
      await _channel.invokeMethod<Object?>(method, args);
    } on PlatformException catch (e) {
      throw VoicePlatformException(e.code);
    } on MissingPluginException {
      throw const VoicePlatformException('voice-unavailable');
    }
  }
}
