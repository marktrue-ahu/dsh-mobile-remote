// issue #276 A：文件预览中的本地 Markdown 图片。
//
// 只补文件预览缺口，不迁移上游内联图片文件浏览/PDF；复用 md.dart 的
// MarkdownImageLoader/MarkdownImageData 与 WorkspaceImageCache，不新建第二套
// Markdown 渲染或缓存。legacy 走 /workspace-image（沿用 #98 consent 授权交互）；
// #233 关联检出根走 /session-image（rootId + 根内相对路径，不支持 consent）。
//
// 安全口径：
// - 图片引用解码一次后拒绝绝对路径、盘符/冒号、NUL、`?`、`#` 等；
// - 相对文档目录解析；legacy 允许 `..` 越过 cwd，由宿主按现有 consent 流程授权；
//   根模式归一化并拒绝跳出根（不把 `..` 交给根端点）；
// - 捕获连接代次并在代次变化/销毁后使迟到请求失效；
// - 响应字节二次校验 8 MiB 上限（与宿主一致）。

import 'dart:typed_data';

import 'package:flutter/material.dart';

import 'api.dart';
import 'l10n.dart';
import 'md.dart';
import 'profile_namespace.dart';
import 'session_files_logic.dart';
import 'toast.dart';
import 'workspace_image_cache.dart';

/// 文件预览 Markdown 本地图片的单图上限（与宿主 /workspace-image、/session-image 一致）。
const int kPreviewMarkdownImageLimit = 8 * 1024 * 1024;

const String _invalidImageReference = 'Invalid local image reference';

String _decodePreviewImageSource(String source) {
  String decoded;
  try {
    decoded = Uri.decodeComponent(source);
  } catch (_) {
    throw const FormatException(_invalidImageReference);
  }
  final normalized = decoded.replaceAll('\\', '/');
  if (normalized.isEmpty ||
      normalized.startsWith('/') ||
      normalized.contains(':') ||
      normalized.contains('\x00') ||
      normalized.contains('?') ||
      normalized.contains('#')) {
    throw const FormatException(_invalidImageReference);
  }
  return normalized;
}

String _resolveRootImageTarget(String documentPath, String imagePath) {
  final document = normalizeSessionRelativePath(documentPath);
  if (document == null) {
    throw const FormatException(_invalidImageReference);
  }
  // 文档路径已由根协议校验；去掉文件名得到文档目录。
  final segments = document.split('/')..removeLast();
  for (final segment in imagePath.split('/')) {
    if (segment.isEmpty || segment == '.') continue;
    if (segment == '..') {
      if (segments.isEmpty) {
        throw const FormatException(_invalidImageReference);
      }
      segments.removeLast();
      continue;
    }
    segments.add(segment);
  }
  if (segments.isEmpty) {
    throw const FormatException(_invalidImageReference);
  }
  final target = normalizeSessionRelativePath(segments.join('/'));
  if (target == null) {
    throw const FormatException(_invalidImageReference);
  }
  return target;
}

String _resolveLegacyImageTarget(String documentPath, String imagePath) {
  final document = documentPath.replaceAll('\\', '/');
  if (document.contains('\x00') ||
      document.contains('?') ||
      document.contains('#')) {
    throw const FormatException(_invalidImageReference);
  }
  final prefixMatch = RegExp(r'^(?:[A-Za-z]:/|/)').firstMatch(document);
  final prefix = prefixMatch?.group(0) ?? '';
  final rest = prefix.isEmpty ? document : document.substring(prefix.length);
  if (rest.contains(':')) {
    throw const FormatException(_invalidImageReference);
  }
  final segments = <String>[];
  void addSegment(String segment) {
    if (segment.isEmpty || segment == '.') return;
    if (segment == '..') {
      if (segments.isNotEmpty && segments.last != '..') {
        segments.removeLast();
      } else if (prefix.isEmpty) {
        // legacy 允许越过 cwd；保留前导 `..` 交宿主判定是否走 consent。
        segments.add('..');
      }
      return;
    }
    segments.add(segment);
  }

  final parts = rest.split('/');
  if (parts.isNotEmpty) parts.removeLast(); // 去掉文档文件名，保留文档目录。
  for (final part in parts) {
    addSegment(part);
  }
  for (final part in imagePath.split('/')) {
    addSegment(part);
  }
  if (segments.isEmpty) {
    throw const FormatException(_invalidImageReference);
  }
  return '$prefix${segments.join('/')}';
}

/// 解析文件预览中 Markdown 相对图片的目标路径。
///
/// - [rootId] 非 null：返回 #233 关联检出根内的相对路径；`..` 被归一化，
///   跳出根时抛 [FormatException]。
/// - [rootId] 为 null：返回 legacy `/workspace-image` 的 cwd 相对路径；
///   允许 `..` 越过 cwd，交宿主按现有 consent 流程处理。
String resolvePreviewMarkdownImageTarget({
  required String documentPath,
  required String source,
  String? rootId,
}) {
  final imagePath = _decodePreviewImageSource(source);
  if (rootId != null) {
    if (rootId.isEmpty) {
      throw const FormatException(_invalidImageReference);
    }
    return _resolveRootImageTarget(documentPath, imagePath);
  }
  return _resolveLegacyImageTarget(documentPath, imagePath);
}

class _PreviewImageConsent {
  const _PreviewImageConsent({
    required this.consentId,
    required this.scope,
    required this.requestPath,
    required this.requestDir,
    required this.expiresAt,
  });

  final String consentId;
  final String scope;
  final String requestPath;
  final String requestDir;
  final DateTime? expiresAt;

  bool get expired => expiresAt != null && !DateTime.now().isBefore(expiresAt!);
}

/// 文件预览的 Markdown 本地图片 loader 与 consent 交互。
///
/// 一个页面实例持有一个实例；loader 闭包按当前预览文档的 documentPath/rootId
/// 生成。缓存与 consent 状态随页面存活，dispose 后迟到请求失效。
class PreviewMarkdownImages {
  PreviewMarkdownImages({
    required this.api,
    required this.sessionId,
    required int connectionEpoch,
    BuildContext Function()? contextProvider,
    bool Function()? stillWanted,
    WorkspaceImageCache? cache,
  }) : _contextProvider = contextProvider,
       _stillWanted = stillWanted ?? (() => true),
       _cache = cache ?? WorkspaceImageCache() {
    _connectionEpoch = connectionEpoch;
  }

  final Api api;
  final String sessionId;

  /// 初始连接代次；每次请求发起时重新捕获当前 `api.connectionEpoch`，换连接后
  /// 清理旧缓存/授权并允许新请求，同时使旧代在途响应失效。
  late int _connectionEpoch;
  final BuildContext Function()? _contextProvider;
  final bool Function() _stillWanted;
  final WorkspaceImageCache _cache;
  final List<_PreviewImageConsent> _consents = [];
  final Map<String, Future<String?>> _consentPrompts = {};
  final Set<String> _consentDeclined = {};
  bool _consentDialogOpen = false;
  bool _disposed = false;

  bool _isAliveFor(int epoch, bool Function()? requestGuard) =>
      !_disposed &&
      _connectionEpoch == epoch &&
      api.connectionEpoch == epoch &&
      _stillWanted() &&
      (requestGuard == null || requestGuard());

  MarkdownImageLoader loaderFor({
    required String documentPath,
    String? rootId,
    bool Function()? requestGuard,
  }) =>
      (source) => load(
        source,
        documentPath: documentPath,
        rootId: rootId,
        requestGuard: requestGuard,
      );

  MarkdownImageUserAction userActionFor({
    required String documentPath,
    String? rootId,
    bool Function()? requestGuard,
  }) =>
      (source) => load(
        source,
        documentPath: documentPath,
        rootId: rootId,
        userInitiated: true,
        requestGuard: requestGuard,
      );

  Future<MarkdownImageData> load(
    String source, {
    required String documentPath,
    String? rootId,
    bool userInitiated = false,
    bool Function()? requestGuard,
  }) async {
    _ensureNotDisposed();
    if (sessionId.isEmpty) {
      throw ApiException('no-session', code: 'session-not-found');
    }
    final target = resolvePreviewMarkdownImageTarget(
      documentPath: documentPath,
      source: source,
      rootId: rootId,
    );
    final requestEpoch = _beginRequestEpoch();
    _ensureEpochForRequest(requestEpoch, requestGuard);
    final key = ProfileNamespace.key(
      'preview-md-image|$sessionId|${rootId ?? ''}|$requestEpoch|$target',
    );
    final declineKey = _declineKey(requestEpoch, target);
    var consentId = rootId == null ? _consentIdFor(target) : '';

    Future<Uint8List> fetch() async {
      _ensureEpochForRequest(requestEpoch, requestGuard);
      final WorkspaceImageData data;
      if (rootId != null) {
        data = await api.sessionImage(
          sessionId: sessionId,
          rootId: rootId,
          path: target,
        );
      } else {
        data = await api.workspaceImage(
          sessionId,
          target,
          consentId: consentId.isEmpty ? null : consentId,
        );
      }
      if (data.bytes.length > kPreviewMarkdownImageLimit) {
        throw ApiException(
          'image too large',
          code: 'image-too-large',
          status: 413,
        );
      }
      return data.bytes;
    }

    if (userInitiated) _consentDeclined.remove(declineKey);
    try {
      final bytes = await _cache.load(
        key,
        fetch,
        stillWanted: () => _isAliveFor(requestEpoch, requestGuard),
      );
      _ensureEpochForRequest(requestEpoch, requestGuard);
      _consentDeclined.remove(declineKey);
      return MarkdownImageData(bytes: bytes);
    } on ApiException catch (error) {
      // 预览已关闭/切换、连接代次已变或 helper 已销毁：迟到错误不再触发授权。
      if (!_isAliveFor(requestEpoch, requestGuard)) rethrow;
      if (rootId != null ||
          (error.code != 'consent-required' &&
              error.code != 'consent-invalid')) {
        rethrow;
      }
      if (consentId.isNotEmpty) _removeConsent(consentId);
      // 服务端持续 invalid：自动路径先标记 declined，避免组件重建时循环弹窗；
      // 只有用户主动点「授权读取」才清除并重新弹窗（与 ChatScreen 一致）。
      if (!userInitiated && error.code == 'consent-invalid') {
        _consentDeclined.add(declineKey);
      }
      if (!userInitiated && _consentDeclined.contains(declineKey)) rethrow;
      final issued = await _ensureConsent(target, requestEpoch, requestGuard);
      if (issued == null || !_isAliveFor(requestEpoch, requestGuard)) {
        _consentDeclined.add(declineKey);
        rethrow;
      }
      consentId = issued;
      final bytes = await _cache.load(
        key,
        fetch,
        stillWanted: () => _isAliveFor(requestEpoch, requestGuard),
      );
      _ensureEpochForRequest(requestEpoch, requestGuard);
      _consentDeclined.remove(declineKey);
      return MarkdownImageData(bytes: bytes);
    }
  }

  void _ensureNotDisposed() {
    if (_disposed) {
      throw StateError('preview-markdown-images-disposed');
    }
  }

  /// 连接代次在每次请求发起时捕获；若已换连接，清空旧连接的缓存与授权状态。
  int _beginRequestEpoch() {
    final current = api.connectionEpoch;
    if (current != _connectionEpoch) {
      _connectionEpoch = current;
      _consents.clear();
      _consentPrompts.clear();
      _consentDeclined.clear();
      _cache.clear();
    }
    return current;
  }

  void _ensureEpochForRequest(int epoch, bool Function()? requestGuard) {
    _ensureNotDisposed();
    if (!_stillWanted() || (requestGuard != null && !requestGuard())) {
      throw StateError('preview-markdown-images-stale');
    }
    if (api.connectionEpoch != epoch || _connectionEpoch != epoch) {
      // 旧连接代次的在途响应不再发出/返回图片。
      throw const FormatException(_invalidImageReference);
    }
  }

  String _declineKey(int epoch, String target) =>
      '$epoch\u0000$sessionId\u0000$target';

  String _consentKey(int epoch, String target) => '$epoch\u0000$target';

  String _requestDir(String target) {
    final normalized = target.replaceAll('\\', '/');
    final index = normalized.lastIndexOf('/');
    return index <= 0 ? '' : normalized.substring(0, index);
  }

  String _imageDisplayPath(String source) {
    final normalized = source.replaceAll('\\', '/');
    final segments = normalized
        .split('/')
        .where((part) => part.isNotEmpty)
        .toList();
    if (segments.isEmpty) return source;
    if (segments.length == 1) return segments.single;
    return '…/${segments[segments.length - 2]}/${segments.last}';
  }

  String _consentIdFor(String target) {
    final dir = _requestDir(target);
    for (final consent in _consents.reversed) {
      if (consent.expired) continue;
      if (consent.scope == 'once' && consent.requestPath == target) {
        return consent.consentId;
      }
      if (consent.scope == 'session-directory' &&
          consent.requestDir.isNotEmpty &&
          consent.requestDir == dir) {
        return consent.consentId;
      }
    }
    return '';
  }

  void _removeConsent(String consentId) {
    _consents.removeWhere((consent) => consent.consentId == consentId);
  }

  Future<String?> _ensureConsent(
    String target,
    int requestEpoch,
    bool Function()? requestGuard,
  ) {
    final key = _consentKey(requestEpoch, target);
    return _consentPrompts.putIfAbsent(key, () async {
      try {
        return await _promptConsent(target, requestEpoch, requestGuard);
      } finally {
        _consentPrompts.remove(key);
      }
    });
  }

  Future<String?> _promptConsent(
    String target,
    int requestEpoch,
    bool Function()? requestGuard,
  ) async {
    final provider = _contextProvider;
    if (provider == null ||
        !_isAliveFor(requestEpoch, requestGuard) ||
        _consentDialogOpen) {
      return null;
    }
    final ctx = provider();
    if (!ctx.mounted) return null;
    _consentDialogOpen = true;
    try {
      final file = _imageDisplayPath(target);
      final choice = await showDialog<String>(
        context: ctx,
        builder: (dialogContext) => AlertDialog(
          key: const Key('image-consent-dialog'),
          title: Text(L10n.t('授权读取图片', 'Authorize image access')),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(file),
              const SizedBox(height: 6),
              Text(
                L10n.t(
                  '该图片在工作区外。授权后本次读取仍受类型/大小/路径校验限制。',
                  'This image is outside the workspace. Authorization still keeps type/size/path checks.',
                ),
                style: const TextStyle(fontSize: 12.5),
              ),
            ],
          ),
          actions: [
            TextButton(
              key: const Key('image-consent-cancel'),
              onPressed: () => Navigator.of(dialogContext).pop('cancel'),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
            TextButton(
              key: const Key('image-consent-once'),
              onPressed: () => Navigator.of(dialogContext).pop('once'),
              child: Text(L10n.t('仅此次', 'This time')),
            ),
            FilledButton(
              key: const Key('image-consent-directory'),
              onPressed: () =>
                  Navigator.of(dialogContext).pop('session-directory'),
              child: Text(L10n.t('本会话允许此目录', 'Allow this directory')),
            ),
          ],
        ),
      );
      if (!_isAliveFor(requestEpoch, requestGuard) ||
          !ctx.mounted ||
          choice == null ||
          choice == 'cancel') {
        return null;
      }
      try {
        final issued = await api.createWorkspaceImageConsent(
          sessionId: sessionId,
          path: target,
          scope: choice,
        );
        if (!_isAliveFor(requestEpoch, requestGuard) || !ctx.mounted) {
          return null;
        }
        final consentId = (issued['consentId'] ?? '').toString();
        if (consentId.isEmpty) return null;
        final expiresAt = DateTime.tryParse(
          (issued['expiresAt'] ?? '').toString(),
        );
        _consentDeclined.remove(_declineKey(requestEpoch, target));
        _consents.add(
          _PreviewImageConsent(
            consentId: consentId,
            scope: (issued['scope'] ?? choice).toString(),
            requestPath: target,
            requestDir: _requestDir(target),
            expiresAt: expiresAt,
          ),
        );
        return consentId;
      } on ApiException catch (error) {
        if (_isAliveFor(requestEpoch, requestGuard) && ctx.mounted) {
          showToast(
            ctx,
            '${L10n.t('无法授权读取图片：', 'Could not authorize image: ')}${error.code ?? error.message}',
          );
        }
        return null;
      }
    } finally {
      _consentDialogOpen = false;
    }
  }

  /// 预览关闭/切换时清空当前图片字节缓存（保留本页会话内已获授权，供后续预览复用）。
  void clearCache() {
    if (_disposed) return;
    _cache.clear();
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _consents.clear();
    _consentPrompts.clear();
    _consentDeclined.clear();
    _cache.clear();
  }
}
