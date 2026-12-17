// 自动更新原生桥：签名读取（自身/下载 APK）与触发系统安装器。
import 'package:flutter/services.dart';

class NativeUpdate {
  static const _channel = MethodChannel('dsh/update');

  /// 本机已装 APK 签名证书 SHA-256（十六进制小写）；读取失败返回 null（保守取消更新）。
  static Future<String?> ownSignatureSha256() async =>
      await _channel.invokeMethod<String>('ownSignatureSha256');

  /// 本机已安装 base APK 的文件 SHA-256（十六进制小写，GitLab #236）。
  /// 非 Android / 原生读取失败（文件不存在、IO 异常、旧原生实现未提供该方法）返回 null，
  /// 调用方保守按 upToDate / 安装未确认处理，不误报更新、不误判安装成功。
  static Future<String?> installedApkSha256() async {
    try {
      return await _channel.invokeMethod<String>('installedApkSha256');
    } on MissingPluginException {
      return null;
    } on PlatformException {
      return null;
    } catch (_) {
      return null;
    }
  }

  /// 下载到本地的 APK 文件签名证书 SHA-256；读取失败返回 null（不可信，取消）。
  static Future<String?> apkSignatureSha256(String path) async =>
      await _channel.invokeMethod<String>('apkSignatureSha256', {'path': path});

  /// 校验通过后拉起系统安装器。异常时抛出（由调用方给出提示）。
  static Future<void> installApk(String path) =>
      _channel.invokeMethod('installApk', {'path': path});
}
