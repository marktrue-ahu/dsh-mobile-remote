// GitLab #204：预览下载 fallback 的会话边界。
//
// 能力存在（`files.sessionRelative`）时，会话文件下载必须带 sessionId + 会话
// cwd 相对路径；绝不能退回「无 sessionId 绝对路径」（宿主按所有已登记
// workspace 放行 → 可能跨会话读取）。只有用户确认过的绝对路径（#83 行内路径）
// 才带 `x-mobile-files-absolute` 显式 opt-in 头。
import 'dart:io';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/session_files_logic.dart';
import 'package:dsh_mobile_app/turn_file_actions.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _filesChannel = MethodChannel('dsh/files');

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  late List<http.Request> requests;

  setUp(() {
    requests = <http.Request>[];
    messenger.setMockMethodCallHandler(_filesChannel, (call) async {
      if (call.method != 'saveFileFromPath') return null;
      return 'content://saved';
    });
  });

  tearDown(() => messenger.setMockMethodCallHandler(_filesChannel, null));

  Api api() => Api()
    ..baseUrl = 'http://download.test'
    ..path = '/m'
    ..token = ''
    ..appVersion = '3.5.0+42';

  http.Client client() => MockClient((request) async {
    requests.add(request);
    return http.Response.bytes(
      const [0x41],
      200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': '1',
      },
    );
  });

  Future<Directory> tempDir() async {
    final dir = await Directory.systemTemp.createTemp('dsh-issue204-');
    addTearDown(() async {
      if (await dir.exists()) await dir.delete(recursive: true);
    });
    return dir;
  }

  test('能力存在：会话文件下载带 sessionId + cwd 相对路径', () async {
    final dir = await tempDir();
    final saved = await downloadPreviewFileToPhone(
      api(),
      relativePath: 'sub/a.png',
      sessionId: 's1',
      name: 'a.png',
      tempDir: dir,
      downloadClient: client(),
    );

    expect(saved, 'content://saved');
    final request = requests.single;
    expect(request.url.path, '/m/api/files');
    expect(request.url.queryParameters['path'], 'sub/a.png');
    expect(request.url.queryParameters['sessionId'], 's1');
    // 会话级请求不带绝对路径 opt-in 头（宿主只对旧 App 或显式 opt-in 放行），
    // 但必须声明会话契约，让宿主对「省略 sessionId」fail-closed。
    expect(request.headers.containsKey(Api.absolutePathHeader), isFalse);
    expect(request.headers[Api.filesContractHeader], Api.filesContractSession);
    expect(request.headers['x-mobile-app-version'], '3.5.0+42');
  });

  test('旧宿主/用户确认路径：绝对路径下载带显式 opt-in 头', () async {
    final dir = await tempDir();
    await downloadPreviewFileToPhone(
      api(),
      absolutePath: '/work/report.pdf',
      name: 'report.pdf',
      tempDir: dir,
      downloadClient: client(),
    );

    final request = requests.single;
    expect(request.url.queryParameters['path'], '/work/report.pdf');
    expect(request.url.queryParameters.containsKey('sessionId'), isFalse);
    expect(request.headers[Api.absolutePathHeader], '1');
    // 契约声明仍随请求发出：绝对路径预览是契约的唯一例外，靠 opt-in 放行。
    expect(request.headers[Api.filesContractHeader], Api.filesContractSession);
  });

  test('相对路径缺 sessionId：fail-closed，直接拒绝且不发请求', () async {
    final dir = await tempDir();
    await expectLater(
      downloadPreviewFileToPhone(
        api(),
        relativePath: 'a.png',
        name: 'a.png',
        tempDir: dir,
        downloadClient: client(),
      ),
      throwsArgumentError,
    );
    expect(requests, isEmpty);
  });

  test('来源参数互斥：相对与绝对路径同时给出直接拒绝', () async {
    final dir = await tempDir();
    await expectLater(
      downloadPreviewFileToPhone(
        api(),
        relativePath: 'a.png',
        absolutePath: '/work/a.png',
        sessionId: 's1',
        name: 'a.png',
        tempDir: dir,
        downloadClient: client(),
      ),
      // debug 下 assert 先触发（AssertionError），release 下是 ArgumentError。
      throwsA(anyOf(isA<AssertionError>(), isA<ArgumentError>())),
    );
    expect(requests, isEmpty);
  });

  test('前缀读取：会话相对路径带 sessionId；绝对路径带 opt-in 头', () async {
    final apiClient = api();
    await apiClient.downloadFilePrefix(
      'sub/a.png',
      8,
      sessionId: 's1',
      downloadClient: client(),
    );
    expect(requests.last.url.queryParameters['sessionId'], 's1');
    expect(requests.last.url.queryParameters['path'], 'sub/a.png');
    expect(requests.last.headers.containsKey(Api.absolutePathHeader), isFalse);

    await apiClient.downloadFilePrefix(
      '/work/a.png',
      8,
      absolutePathCompat: true,
      downloadClient: client(),
    );
    expect(requests.last.url.queryParameters.containsKey('sessionId'), isFalse);
    expect(requests.last.headers[Api.absolutePathHeader], '1');
  });

  group('previewDownloadTarget（预览页降级 fallback 的请求形态）', () {
    test('能力存在：只产出 sessionId + cwd 相对路径', () {
      final target = previewDownloadTarget(
        sessionRelative: true,
        sessionId: 's1',
        root: '/work',
        path: '/work/sub/a.png',
      );
      expect(target, isNotNull);
      expect(target!.sessionId, 's1');
      expect(target.relativePath, 'sub/a.png');
      expect(target.absolutePath, isNull);
    });

    test('能力存在但路径越界：fail-closed，不退回绝对路径', () {
      expect(
        previewDownloadTarget(
          sessionRelative: true,
          sessionId: 's1',
          root: '/work',
          path: '/other/a.png',
        ),
        isNull,
      );
    });

    test('能力存在但 sessionId 为空：fail-closed', () {
      expect(
        previewDownloadTarget(
          sessionRelative: true,
          sessionId: '',
          root: '/work',
          path: '/work/a.png',
        ),
        isNull,
      );
    });

    test('旧宿主（无能力位）：维持绝对路径契约', () {
      final target = previewDownloadTarget(
        sessionRelative: false,
        sessionId: 's1',
        root: '/work',
        path: '/work/a.png',
      );
      expect(target, isNotNull);
      expect(target!.absolutePath, '/work/a.png');
      expect(target.relativePath, isNull);
      expect(target.sessionId, isNull);
    });
  });
}
