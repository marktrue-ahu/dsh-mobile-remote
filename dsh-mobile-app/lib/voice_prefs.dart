// GitLab #181：语音输入的本机偏好（只存「方式 key」与「云端一次性同意」布尔）。
//
// 契约 §6.1/§7.3/§5.4：
// - `voice_method` = storageKey（system / host-local / deepseek-cloud），未知值回默认 system；
// - `voice_cloud_consent_v1` = 是否已同意「音频发送到 DeepSeek 云端并按秒计费」；
// - 绝不存音频、转写文字、Key、宿主地址或任何凭据。
import 'package:shared_preferences/shared_preferences.dart';

import 'voice_input.dart';

class VoicePrefs {
  static const String methodKey = 'voice_method';
  static const String cloudConsentKey = 'voice_cloud_consent_v1';

  const VoicePrefs();

  /// 读取记住的方式；缺失/未知值 → null（调用方保持默认 system，不猜）。
  Future<VoiceMethod?> loadMethod() async {
    final prefs = await SharedPreferences.getInstance();
    return VoicePreference.parseStored(prefs.getString(methodKey));
  }

  Future<void> saveMethod(VoiceMethod method) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(methodKey, VoicePreference.serialize(method));
  }

  /// 云端首次启用告知是否已被接受（只存布尔）。
  Future<bool> cloudConsentGiven() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(cloudConsentKey) ?? false;
  }

  Future<void> setCloudConsent(bool given) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(cloudConsentKey, given);
  }
}
