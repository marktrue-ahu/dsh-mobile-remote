import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;

import 'api.dart';
import 'download.dart';
import 'session_files_logic.dart';

class PendingDownload {
  const PendingDownload(
    this.remotePath,
    this.bytes, {
    this.sessionId,
    this.rootId,
    this.relativePath,
    this.hostId,
    this.isRootCoordinate = false,
    this.legacyStorageKey = false,
  });

  /// 旧记录：绝对远端路径（同时是本地断点键）；关联检出记录：不透明坐标键
  /// （`session-root\0[...]`，或升级旧断点沿用的绝对路径存储键）。
  final String remotePath;
  final int bytes;

  /// 关联检出协议（GitLab #233）捕获的任务坐标；旧记录为 null。
  final String? sessionId;
  final String? rootId;
  final String? relativePath;
  final String? hostId;

  /// 是否为 v2 根坐标记录。
  final bool isRootCoordinate;

  /// v2 记录沿用旧绝对路径作为存储键（旧断点升级恢复：请求仍走根坐标端点）。
  final bool legacyStorageKey;

  String get name {
    final parts = (relativePath ?? remotePath)
        .split(RegExp(r'[\\/]'))
        .where((part) => part.isNotEmpty)
        .toList();
    return parts.isEmpty ? 'file' : parts.last;
  }
}

/// 私有断点按认证宿主隔离；磁盘上只写作用域摘要，不保存地址或口令。
/// 记录先于正文落盘，恢复时以实际文件长度为准。
///
/// 记录格式：
/// - v1（旧）：`{version:1, remotePath, etag, total, contentType, complete}`，键=remotePath；
/// - v2（GitLab #233）：`{version:2, coordinate:'root', hostId, sessionId, rootId,
///   relativePath, remotePath, legacyStorageKey, ...}`，键=根坐标或沿用的旧存储键。
///   根坐标键含 hostId/sessionId/rootId/relativePath，不同根/会话/宿主的断点互不拼接。
class ResumableDownloads {
  ResumableDownloads(this.root, this.api) : _scope = _scopeOf(api);

  final Directory root;
  final Api api;
  final String _scope;
  static final Set<String> _active = {};

  /// 根坐标存储键前缀（含 NUL，不可能与真实路径冲突）。
  static const String _rootKeyPrefix = 'session-root\u0000';

  static String _hash(String text) =>
      sha256.convert(utf8.encode(text)).toString();
  static String _scopeOf(Api api) =>
      _hash(jsonEncode([api.baseUrl, api.path, api.token]));
  Directory get _directory => Directory('${root.path}/$_scope');
  String _key(String path) => _hash(path);
  File _record(String path) => File('${_directory.path}/${_key(path)}.json');
  File _target(String path) => File('${_directory.path}/${_key(path)}.part');

  /// 关联检出任务坐标键（hostId/sessionId/rootId/relativePath 同一元组）。
  static String rootCoordinateKey({
    required String hostId,
    required String sessionId,
    required String rootId,
    required String relativePath,
  }) =>
      '$_rootKeyPrefix${jsonEncode([hostId, sessionId, rootId, relativePath])}';

  /// 根坐标任务应使用的本地存储键：升级旧断点时沿用旧绝对路径键以复用已落盘字节。
  String sessionFileStorageKey({
    required String sessionId,
    required String rootId,
    required String relativePath,
    String? legacyResumePath,
  }) =>
      legacyResumePath ??
      rootCoordinateKey(
        hostId: api.hostIdentity,
        sessionId: sessionId,
        rootId: rootId,
        relativePath: relativePath,
      );

  Future<Map<String, dynamic>?> _readRecord(String key) async {
    try {
      final value = jsonDecode(await _record(key).readAsString());
      if (value is! Map<String, dynamic>) return null;
      if (value['version'] == 1 && value['remotePath'] == key) return value;
      if (value['version'] == 2 && value['coordinate'] == 'root') {
        final hostId = value['hostId'];
        final sessionId = value['sessionId'];
        final rootId = value['rootId'];
        final relativePath = value['relativePath'];
        if (hostId is! String ||
            sessionId is! String ||
            rootId is! String ||
            relativePath is! String ||
            normalizeSessionRelativePath(relativePath) == null) {
          return null;
        }
        final coordinateKey = rootCoordinateKey(
          hostId: hostId,
          sessionId: sessionId,
          rootId: rootId,
          relativePath: relativePath,
        );
        final legacy = value['legacyStorageKey'] == true;
        final storageKey = legacy ? value['remotePath'] : coordinateKey;
        if (storageKey is! String || storageKey != key) return null;
        if (legacy && !storageKey.startsWith('/') && !RegExp(r'^[A-Za-z]:[\\/]').hasMatch(storageKey)) {
          return null;
        }
        return value;
      }
    } on FileSystemException {
      return null;
    } on FormatException {
      return null;
    }
    return null;
  }

  Future<void> _writeRecord(String key, Map<String, dynamic> record) async {
    await _directory.create(recursive: true);
    final file = _record(key);
    final temp = File('${file.path}.tmp');
    await temp.writeAsString(jsonEncode(record), flush: true);
    await temp.rename(file.path);
  }

  /// 同一宿主的恢复入口；自动清除超过七天的断点，最多保留最近八项。
  Future<List<PendingDownload>> pending() async {
    if (!await _directory.exists()) return const [];
    final records = <({PendingDownload item, DateTime modified})>[];
    await for (final entry in _directory.list(followLinks: false)) {
      if (entry is! File || !entry.path.endsWith('.json')) continue;
      try {
        final value = jsonDecode(await entry.readAsString());
        if (value is! Map) continue;
        PendingDownload? item;
        if (value['version'] == 1 && value['remotePath'] is String) {
          final path = value['remotePath'] as String;
          if (path.isEmpty || path.startsWith(_rootKeyPrefix)) continue;
          if (File(entry.path).absolute.uri != _record(path).absolute.uri) {
            continue;
          }
          item = PendingDownload(path, 0);
        } else if (value['version'] == 2 && value['coordinate'] == 'root') {
          final hostId = value['hostId'];
          final sessionId = value['sessionId'];
          final rootId = value['rootId'];
          final relativePath = value['relativePath'];
          if (hostId is! String ||
              sessionId is! String ||
              rootId is! String ||
              relativePath is! String ||
              normalizeSessionRelativePath(relativePath) == null) {
            continue;
          }
          final legacy = value['legacyStorageKey'] == true;
          final coordinateKey = rootCoordinateKey(
            hostId: hostId,
            sessionId: sessionId,
            rootId: rootId,
            relativePath: relativePath,
          );
          final storageKey = legacy ? value['remotePath'] : coordinateKey;
          if (storageKey is! String) continue;
          if (legacy &&
              !storageKey.startsWith('/') &&
              !RegExp(r'^[A-Za-z]:[\\/]').hasMatch(storageKey)) {
            continue;
          }
          if (File(entry.path).absolute.uri !=
              _record(storageKey).absolute.uri) {
            continue;
          }
          item = PendingDownload(
            storageKey,
            0,
            sessionId: sessionId,
            rootId: rootId,
            relativePath: relativePath,
            hostId: hostId,
            isRootCoordinate: true,
            legacyStorageKey: legacy,
          );
        }
        if (item == null) continue;
        final target = _target(item.remotePath);
        final stat = await entry.stat();
        if (DateTime.now().difference(stat.modified).inDays >= 7 ||
            !await target.exists()) {
          if (!_active.contains(target.path)) await discard(item.remotePath);
          continue;
        }
        records.add((
          item: PendingDownload(
            item.remotePath,
            await target.length(),
            sessionId: item.sessionId,
            rootId: item.rootId,
            relativePath: item.relativePath,
            hostId: item.hostId,
            isRootCoordinate: item.isRootCoordinate,
            legacyStorageKey: item.legacyStorageKey,
          ),
          modified: stat.modified,
        ));
      } on FileSystemException {
        continue;
      } on FormatException {
        continue;
      }
    }
    records.sort((a, b) => b.modified.compareTo(a.modified));
    for (final record in records.skip(8)) {
      if (!_active.contains(_target(record.item.remotePath).path)) {
        await discard(record.item.remotePath);
      }
    }
    return [for (final r in records.take(8)) r.item];
  }

  Future<void> discard(String path) async {
    if (_active.contains(_target(path).path)) {
      throw StateError('download is active');
    }
    for (final file in [
      _record(path),
      _target(path),
      File('${_record(path).path}.tmp'),
    ]) {
      if (await file.exists()) await file.delete();
    }
  }

  /// 旧协议下载（`/api/files`）：[path] 同时作为本地断点存储键；[requestPath]/[sessionId]
  /// 只用于构造请求（#138：存绝对路径、传会话 cwd 相对路径 + sessionId）。
  Future<DownloadResult> download(
    String path, {
    String? requestPath,
    String? sessionId,
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    http.Client? downloadClient,
    Duration idleTimeout = const Duration(seconds: 30),
  }) => _downloadCore(
    path,
    baseRecord: {'version': 1, 'remotePath': path},
    cancel: cancel,
    onProgress: onProgress,
    send: (target, cancel, onProgress, onMetadata, startOffset, expectedEtag) =>
        api.downloadFileToFile(
          requestPath ?? path,
          target,
          sessionId: sessionId,
          cancel: cancel,
          onProgress: onProgress,
          onMetadata: onMetadata,
          startOffset: startOffset,
          expectedEtag: expectedEtag,
          keepPartialOnCancel: true,
          downloadClient: downloadClient,
          idleTimeout: idleTimeout,
        ),
  );

  /// 关联检出根坐标下载（GitLab #233）：任务坐标 = hostId/sessionId/rootId/relativePath。
  ///
  /// - 本地存储键由同一元组派生（[legacyResumePath] 非空时沿用旧绝对路径键，仅用于
  ///   恢复旧 cwd 断点；请求仍走 `/api/session-files`，绝不回落旧绝对路径端点）；
  /// - ETag 绑定该元组下的文件版本：If-Range 不匹配时服务端回 200 完整内容并重置；
  /// - 不同根/会话/宿主的断点互不拼接。
  Future<DownloadResult> downloadSessionFile({
    required String sessionId,
    required String rootId,
    required String relativePath,
    String? legacyResumePath,
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    http.Client? downloadClient,
    Duration idleTimeout = const Duration(seconds: 30),
  }) {
    if (sessionId.isEmpty || rootId.isEmpty) {
      throw ArgumentError('sessionId/rootId 不能为空');
    }
    if (normalizeSessionRelativePath(relativePath) == null) {
      throw ArgumentError.value(relativePath, 'relativePath', 'invalid root-relative path');
    }
    final hostId = api.hostIdentity;
    final coordinateKey = rootCoordinateKey(
      hostId: hostId,
      sessionId: sessionId,
      rootId: rootId,
      relativePath: relativePath,
    );
    final storageKey = legacyResumePath ?? coordinateKey;
    final baseRecord = <String, dynamic>{
      'version': 2,
      'coordinate': 'root',
      'hostId': hostId,
      'sessionId': sessionId,
      'rootId': rootId,
      'relativePath': relativePath,
      'remotePath': storageKey,
      'legacyStorageKey': legacyResumePath != null,
    };
    return _downloadCore(
      storageKey,
      baseRecord: baseRecord,
      cancel: cancel,
      onProgress: onProgress,
      send: (target, cancel, onProgress, onMetadata, startOffset, expectedEtag) =>
          api.downloadFileToFile(
            relativePath,
            target,
            sessionId: sessionId,
            rootId: rootId,
            cancel: cancel,
            onProgress: onProgress,
            onMetadata: onMetadata,
            startOffset: startOffset,
            expectedEtag: expectedEtag,
            keepPartialOnCancel: true,
            downloadClient: downloadClient,
            idleTimeout: idleTimeout,
          ),
    );
  }

  Future<DownloadResult> _downloadCore(
    String storageKey, {
    required Map<String, dynamic> baseRecord,
    required Future<DownloadResult> Function(
      File target,
      DownloadCancelToken? cancel,
      void Function(DownloadProgress)? onProgress,
      Future<void> Function(DownloadMetadata)? onMetadata,
      int startOffset,
      String? expectedEtag,
    ) send,
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
  }) async {
    if (_scopeOf(api) != _scope) throw StateError('connection changed');
    final target = _target(storageKey);
    if (!_active.add(target.path)) throw StateError('download is active');
    try {
      await _directory.create(recursive: true);
      var record = await _readRecord(storageKey) ?? <String, dynamic>{};
      Future<void> write(Map<String, dynamic> values) =>
          _writeRecord(storageKey, {...baseRecord, ...values});
      if (record.isEmpty) {
        // 请求尚未收到响应就断网/被暂停时，也保留恢复入口。
        await target.writeAsBytes(const []);
        record = {'complete': false};
        await write(record);
      }
      var bytes = await target.exists() ? await target.length() : 0;
      if (await target.exists() &&
          record['complete'] == true &&
          record['total'] == bytes) {
        return DownloadResult(
          file: target,
          bytes: bytes,
          contentType: record['contentType'] as String?,
        );
      }
      final etag = record['etag'];
      // 无强校验标记的旧宿主仍可下载，但不能可靠地拼接已有字节。
      final canResume =
          etag is String && etag.startsWith('"') && etag.endsWith('"');
      if (!canResume) bytes = 0;
      for (var attempt = 0; attempt < 2; attempt++) {
        try {
          final result = await send(
            target,
            cancel,
            onProgress,
            (metadata) async {
              record = {
                'etag': metadata.etag,
                'total': metadata.total,
                'contentType': metadata.contentType,
                'complete': false,
              };
              await write(record);
            },
            bytes,
            bytes > 0 ? etag as String? : null,
          );
          await write({
            ...record,
            'total': result.bytes,
            'complete': true,
          });
          return result;
        } on DownloadChanged {
          if (attempt > 0) rethrow;
          bytes = 0;
        }
      }
      throw StateError('download retry exhausted');
    } finally {
      _active.remove(target.path);
    }
  }
}
