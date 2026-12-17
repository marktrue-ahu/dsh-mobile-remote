// GitLab #233：关联检出根坐标下载（/api/session-files、断点按坐标隔离、续传同元组、旧断点升级）。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/resumable_download.dart';
import 'package:dsh_mobile_app/screens/download_resume_picker.dart';
import 'package:dsh_mobile_app/session_file_download.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

http.StreamedResponse _resp(
  String body, {
  int status = 200,
  String? range,
  String? etag = '"etag-1"',
  int? length,
}) => http.StreamedResponse(
  Stream.value(utf8.encode(body)),
  status,
  contentLength: length ?? body.length,
  headers: {
    'content-range': ?range,
    'etag': ?etag,
    'content-type': 'application/octet-stream',
  },
);

Future<void> _waitFor(bool Function() condition) async {
  for (var i = 0; i < 300; i++) {
    if (condition()) return;
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  fail('等待超时');
}

void main() {
  late Directory temp;
  setUp(() => temp = Directory.systemTemp.createTempSync('issue233-dl-'));
  tearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });

  Api apiWith(http.Client client) => Api(client: client)
    ..baseUrl = 'http://rootdl.test'
    ..path = '/m'
    ..token = 'tk';

  test('startRoot：只请求 /api/session-files（sessionId+rootId+根相对路径），完成后清断点', () async {
    final requests = <http.Request>[];
    final client = MockClient((request) async {
      requests.add(request);
      return http.Response.bytes(
        utf8.encode('linked-ok'),
        200,
        headers: {'etag': '"e-root"', 'content-type': 'application/octet-stream'},
      );
    });
    final api = apiWith(client);
    final downloads = ResumableDownloads(Directory('${temp.path}/dl'), api);
    final controller = SessionFileDownloadController(
      api: api,
      sessionId: 's1',
      root: '/work',
      downloads: downloads,
      saveFile: (file, name) async => '/saved/$name',
      downloadClient: client,
    );
    addTearDown(controller.dispose);

    expect(
      await controller.startRoot(rootId: 'r-linked', relativePath: 'lib/a.bin'),
      isTrue,
    );
    expect(controller.phase, SessionFileDownloadPhase.done);
    expect(controller.savedPath, '/saved/a.bin');
    expect(controller.isCurrentRoot('r-linked', 'lib/a.bin'), isTrue);
    expect(controller.isCurrentRoot('cwd', 'lib/a.bin'), isFalse);
    expect(controller.taskKey, 'r-linked\u0000lib/a.bin');
    expect(requests, hasLength(1));
    expect(requests.single.url.path, '/m/api/session-files');
    expect(requests.single.url.queryParameters, {
      'sessionId': 's1',
      'rootId': 'r-linked',
      'path': 'lib/a.bin',
    });
    expect(requests.single.headers.containsKey('x-mobile-files-absolute'), isFalse);
    expect(await downloads.pending(), isEmpty);

    // 非法根相对路径：零请求、明确失败（不猜绝对路径）。
    final before = requests.length;
    await controller.startRoot(rootId: 'r-linked', relativePath: '../escape.bin');
    expect(controller.phase, SessionFileDownloadPhase.failed);
    expect(controller.failure, isNotNull);
    expect(requests.length, before);
  });

  test('暂停/继续沿用同一 {rootId, relativePath} 坐标与 Range/If-Range，切根不改写在途任务', () async {
    final bytes = List<int>.generate(64, (i) => i);
    final client = _PauseResumeClient(bytes);
    final api = apiWith(client);
    final downloads = ResumableDownloads(Directory('${temp.path}/dl'), api);
    final controller = SessionFileDownloadController(
      api: api,
      sessionId: 's1',
      root: '/work',
      downloads: downloads,
      saveFile: (file, name) async => '/saved/$name',
      downloadClient: client,
    );
    addTearDown(controller.dispose);

    final running = controller.startRoot(
      rootId: 'r-linked',
      relativePath: 'deep/file.bin',
    );
    await _waitFor(() => controller.progress.received > 0);
    controller.pause();
    await running;
    expect(controller.phase, SessionFileDownloadPhase.paused);
    final pending = await downloads.pending();
    expect(pending, hasLength(1));
    expect(pending.single.isRootCoordinate, isTrue);
    expect(pending.single.sessionId, 's1');
    expect(pending.single.rootId, 'r-linked');
    expect(pending.single.relativePath, 'deep/file.bin');
    expect(pending.single.name, 'file.bin');
    expect(pending.single.bytes, greaterThan(0));

    // 切根（当前浏览上下文）后重试：仍按原根坐标续传，不重定向到 cwd/其它根。
    controller.root = '/somewhere/else';
    await controller.retry();
    expect(controller.phase, SessionFileDownloadPhase.done);
    expect(client.requests, hasLength(2));
    for (final request in client.requests) {
      expect(request.url.path, '/m/api/session-files');
      expect(request.url.queryParameters['rootId'], 'r-linked');
      expect(request.url.queryParameters['path'], 'deep/file.bin');
      expect(request.url.queryParameters['sessionId'], 's1');
    }
    expect(client.requests[1].headers['range'], startsWith('bytes='));
    expect(client.requests[1].headers['if-range'], '"abc"');
    expect(controller.savedPath, '/saved/file.bin');
    expect(await downloads.pending(), isEmpty);
  });

  test('两根同相对路径断点完全隔离；各自续传不跨根拼接', () async {
    final api = apiWith(MockClient((_) async => http.Response('unused', 500)));
    final downloads = ResumableDownloads(Directory('${temp.path}/dl'), api);
    Future<void> interrupt(String rootId) async {
      final client = MockClient.streaming((request, _) async {
        expect(request.url.queryParameters['rootId'], rootId);
        expect(request.url.queryParameters['path'], 'a.bin');
        return http.StreamedResponse(
          Stream<List<int>>.multi((sink) {
            sink.add(utf8.encode(rootId == 'rA' ? 'aaa' : 'bbb'));
            sink.addError(http.ClientException('network lost'));
            sink.close();
          }),
          200,
          contentLength: 6,
          headers: {'etag': '"etag-$rootId"'},
        );
      });
      await expectLater(
        downloads.downloadSessionFile(
          sessionId: 's1',
          rootId: rootId,
          relativePath: 'a.bin',
          downloadClient: client,
        ),
        throwsA(isA<http.ClientException>()),
      );
    }

    await interrupt('rA');
    await interrupt('rB');
    final pending = await downloads.pending();
    expect(pending, hasLength(2));
    expect(pending.map((p) => p.rootId).toSet(), {'rA', 'rB'});
    expect(pending.map((p) => p.remotePath).toSet(), hasLength(2));
    for (final item in pending) {
      expect(item.relativePath, 'a.bin');
      expect(item.bytes, 3);
      expect(item.isRootCoordinate, isTrue);
    }

    Future<void> resume(String rootId) async {
      final client = MockClient.streaming((request, _) async {
        expect(request.url.path, '/m/api/session-files');
        expect(request.url.queryParameters['rootId'], rootId);
        expect(request.headers['range'], 'bytes=3-');
        // 各根自己的 ETag：rA 的 etag 不会用于 rB（否则这里会断言失败）。
        expect(request.headers['if-range'], '"etag-$rootId"');
        return _resp(
          rootId == 'rA' ? 'AAA' : 'BBB',
          status: 206,
          range: 'bytes 3-5/6',
          etag: '"etag-$rootId"',
        );
      });
      final result = await downloads.downloadSessionFile(
        sessionId: 's1',
        rootId: rootId,
        relativePath: 'a.bin',
        downloadClient: client,
      );
      expect(
        await result.file.readAsString(),
        rootId == 'rA' ? 'aaaAAA' : 'bbbBBB',
        reason: '不得把另一根的字节拼进来',
      );
    }

    await resume('rA');
    await resume('rB');
    final completed = await downloads.pending();
    expect(completed, hasLength(2));
    expect(completed.map((p) => p.rootId).toSet(), {'rA', 'rB'});
    for (final item in completed) {
      await downloads.discard(item.remotePath);
    }
    expect(await downloads.pending(), isEmpty);
  });

  test('根坐标 ETag 失配（If-Range 不匹配）→ 服务端 200 全量重置，不拼接旧字节', () async {
    final api = apiWith(MockClient((_) async => http.Response('unused', 500)));
    final downloads = ResumableDownloads(Directory('${temp.path}/dl'), api);
    final interrupted = MockClient.streaming((request, _) async => http.StreamedResponse(
      Stream<List<int>>.multi((sink) {
        sink.add(utf8.encode('old'));
        sink.addError(http.ClientException('lost'));
        sink.close();
      }),
      200,
      contentLength: 6,
      headers: {'etag': '"old-etag"'},
    ));
    await expectLater(
      downloads.downloadSessionFile(
        sessionId: 's1',
        rootId: 'rA',
        relativePath: 'changed.txt',
        downloadClient: interrupted,
      ),
      throwsA(isA<http.ClientException>()),
    );
    final client = MockClient.streaming((request, _) async {
      expect(request.headers['if-range'], '"old-etag"');
      // 文件已变更：服务端忽略 Range 回 200 完整新内容。
      return _resp('new-content', status: 200, etag: '"new-etag"');
    });
    final result = await downloads.downloadSessionFile(
      sessionId: 's1',
      rootId: 'rA',
      relativePath: 'changed.txt',
      downloadClient: client,
    );
    expect(await result.file.readAsString(), 'new-content');
    final done = await downloads.pending();
    expect(done, hasLength(1));
    await downloads.discard(done.single.remotePath);
    expect(await downloads.pending(), isEmpty);
  });

  test('旧 v1 无根断点：仅由调用方按 cwd 包含规则传 legacyResumePath 时才复用字节，请求仍走新端点', () async {
    final api = apiWith(MockClient((_) async => http.Response('unused', 500)));
    final downloads = ResumableDownloads(Directory('${temp.path}/dl'), api);
    final interrupted = MockClient.streaming((request, _) async {
      expect(request.url.path, '/m/api/files');
      expect(request.url.queryParameters['sessionId'], 's1');
      expect(request.url.queryParameters['path'], 'legacy.bin');
      return http.StreamedResponse(
        Stream<List<int>>.multi((sink) {
          sink.add(utf8.encode('leg'));
          sink.addError(http.ClientException('lost'));
          sink.close();
        }),
        200,
        contentLength: 6,
        headers: {'etag': '"legacy-etag"'},
      );
    });
    await expectLater(
      downloads.download(
        '/work/legacy.bin',
        requestPath: 'legacy.bin',
        sessionId: 's1',
        downloadClient: interrupted,
      ),
      throwsA(isA<http.ClientException>()),
    );
    final pending = await downloads.pending();
    expect(pending.single.isRootCoordinate, isFalse);
    expect(pending.single.remotePath, '/work/legacy.bin');

    final resume = MockClient.streaming((request, _) async {
      expect(request.url.path, '/m/api/session-files');
      expect(request.url.queryParameters, {
        'sessionId': 's1',
        'rootId': 'cwd',
        'path': 'legacy.bin',
      });
      expect(request.headers['range'], 'bytes=3-');
      expect(request.headers['if-range'], '"legacy-etag"');
      return _resp('acy', status: 206, range: 'bytes 3-5/6', etag: '"legacy-etag"');
    });
    final result = await downloads.downloadSessionFile(
      sessionId: 's1',
      rootId: 'cwd',
      relativePath: 'legacy.bin',
      legacyResumePath: '/work/legacy.bin',
      downloadClient: resume,
    );
    expect(await result.file.readAsString(), 'legacy');
    final done = await downloads.pending();
    expect(done, hasLength(1));
    await downloads.discard(done.single.remotePath);
    expect(await downloads.pending(), isEmpty);
  });

  testWidgets('恢复选择器：根坐标断点显示根内文件名并返回坐标键（丢弃按同一键）', (tester) async {
    final downloads = _Downloads();
    final key = ResumableDownloads.rootCoordinateKey(
      hostId: 'h',
      sessionId: 's1',
      rootId: 'r-linked',
      relativePath: 'lib/a.bin',
    );
    final item = PendingDownload(
      key,
      2048,
      sessionId: 's1',
      rootId: 'r-linked',
      relativePath: 'lib/a.bin',
      hostId: 'h',
      isRootCoordinate: true,
    );
    String? selected;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              child: const Text('open'),
              onPressed: () async => selected = await showDownloadResumePicker(
                context,
                downloads,
                [item],
              ),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('a.bin'), findsOneWidget);
    expect(find.text('已保留 2 KB'), findsOneWidget);
    await tester.tap(find.text('a.bin'));
    await tester.pumpAndSettle();
    expect(selected, key);

    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('删除断点'));
    await tester.pumpAndSettle();
    expect(downloads.discarded, [key]);
  });
}

class _Downloads extends ResumableDownloads {
  _Downloads() : super(Directory.systemTemp, Api());
  final discarded = <String>[];
  @override
  Future<void> discard(String path) async => discarded.add(path);
}

class _PauseResumeClient extends http.BaseClient {
  _PauseResumeClient(this.bytes);

  final List<int> bytes;
  final List<http.Request> requests = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final req = request as http.Request;
    requests.add(req);
    final range = req.headers['range'];
    if (range == null) {
      final controller = StreamController<List<int>>();
      controller.add(bytes.take(10).toList());
      // 不关闭流：模拟慢网络，等用户暂停。
      return http.StreamedResponse(
        controller.stream,
        200,
        contentLength: bytes.length,
        headers: {'etag': '"abc"', 'content-type': 'application/octet-stream'},
      );
    }
    final start = int.parse(
      RegExp(r'bytes=(\d+)-').firstMatch(range)!.group(1)!,
    );
    return http.StreamedResponse(
      Stream<List<int>>.value(bytes.sublist(start)),
      206,
      contentLength: bytes.length - start,
      headers: {
        'etag': '"abc"',
        'content-type': 'application/octet-stream',
        'content-range': 'bytes $start-${bytes.length - 1}/${bytes.length}',
      },
    );
  }
}
