// GitLab #233：关联检出根 DTO/展示名/选择转换 + Api 增量协议请求形状。
import 'dart:convert';
import 'dart:io';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/session_file_roots.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

FileRoot _root({
  String id = 'r1',
  String name = 'repo',
  String kind = 'linked',
  bool current = false,
  bool detached = false,
  String? branch,
}) => FileRoot(
  id: id,
  name: name,
  kind: kind,
  current: current,
  detached: detached,
  branch: branch,
);

void main() {
  group('FileRoot 解析与展示名', () {
    test('严格解析 DTO；缺字段/未知 kind/重复 id 整表失败', () {
      final parsed = FileRoot.tryParseList([
        {
          'id': 'cwd',
          'name': 'main',
          'kind': 'cwd',
          'current': true,
          'detached': false,
          'branch': 'main',
        },
        {
          'id': 'abc',
          'name': 'wt',
          'kind': 'linked',
          'current': false,
          'detached': true,
        },
      ]);
      expect(parsed, isNotNull);
      expect(parsed!.length, 2);
      expect(parsed[0].branch, 'main');
      expect(parsed[1].detached, isTrue);
      expect(parsed[1].branch, isNull);

      expect(FileRoot.tryParseList('nope'), isNull);
      expect(FileRoot.tryParseList([{'id': '', 'name': 'a', 'kind': 'cwd'}]), isNull);
      expect(FileRoot.tryParseList([{'id': 'x', 'name': 'a', 'kind': 'other'}]), isNull);
      expect(
        FileRoot.tryParseList([
          {'id': 'x', 'name': 'a', 'kind': 'cwd'},
          {'id': 'x', 'name': 'b', 'kind': 'linked'},
        ]),
        isNull,
        reason: '重复 id 整表失败',
      );
    });

    test('同名同分支/detached 按服务端顺序追加 (2)/(3)；不同分支不追加', () {
      final labels = fileRootDisplayLabels([
        _root(id: 'cwd', kind: 'cwd', current: true, name: 'app', branch: 'main'),
        _root(id: 'a', name: 'app', branch: 'main'),
        _root(id: 'b', name: 'app', branch: 'dev'),
        _root(id: 'c', name: 'app', branch: 'main'),
        _root(id: 'd', name: 'app', detached: true),
        _root(id: 'e', name: 'app', detached: true),
        _root(id: 'f', name: '', branch: 'x'),
      ]);
      expect(labels, ['app', 'app (2)', 'app', 'app (3)', 'app', 'app (2)', '—']);
    });

    test('选择目标转换：cwd → 绝对路径（宿主转仓库相对）；main/linked → 检出相对路径', () {
      final cwd = _root(id: 'cwd', kind: 'cwd', current: true, name: 'main', branch: 'main');
      final main = _root(id: 'm', kind: 'main', name: 'repo', branch: 'main');
      final linked = _root(id: 'l', kind: 'linked', name: 'wt', branch: 'feat');

      final cwdPick = resolveSelectionTarget(
        root: cwd,
        cwdAbsoluteRoot: '/work/sub',
        relativePath: 'src/a.dart',
      );
      expect(cwdPick, isA<CwdAbsolutePickTarget>());
      expect(cwdPick!.historyPath, '/work/sub/src/a.dart');

      final mainPick = resolveSelectionTarget(
        root: main,
        cwdAbsoluteRoot: '/work/sub',
        relativePath: 'src/a.dart',
      );
      expect(mainPick, isA<CheckoutRelativePickTarget>());
      expect(mainPick!.historyPath, 'src/a.dart');

      final linkedPick = resolveSelectionTarget(
        root: linked,
        cwdAbsoluteRoot: '/work/sub',
        relativePath: 'docs/b.md',
      );
      expect(linkedPick, isA<CheckoutRelativePickTarget>());
      expect(linkedPick!.historyPath, 'docs/b.md');

      // 非法相对路径/未知根类型：禁确认，不猜路径。
      expect(
        resolveSelectionTarget(root: linked, cwdAbsoluteRoot: '/work', relativePath: '../x'),
        isNull,
      );
      expect(
        resolveSelectionTarget(root: _root(kind: 'other'), cwdAbsoluteRoot: '/work', relativePath: 'a'),
        isNull,
      );
    });

    test('相对路径拼接/BrowseTarget 命名', () {
      expect(joinRelativePath('', 'a.txt'), 'a.txt');
      expect(joinRelativePath('src', 'a.txt'), 'src/a.txt');
      expect(parentRelativePath('src/deep/a.txt'), 'src/deep');
      expect(parentRelativePath('a.txt'), '');
      expect(basenameRelativePath('src/deep/a.txt'), 'a.txt');
      expect(const BrowseTarget.root(rootId: 'cwd', relativePath: 'x/y.md').name, 'y.md');
      expect(const BrowseTarget.legacy('/work/x/y.md').name, 'y.md');
    });
  });

  group('Api 增量协议', () {
    test('applyCapabilities 解析 checkoutRoots=1；reset 清空', () {
      final api = Api();
      expect(api.checkoutRootsSupported, isFalse);
      api.applyCapabilities({
        'files': {'version': 1, 'sessionRelative': true, 'imagePreview': true, 'checkoutRoots': 1},
      });
      expect(api.checkoutRootsSupported, isTrue);
      expect(api.sessionRelativeFilesSupported, isTrue);
      expect(api.filesImagePreviewSupported, isTrue);
      // 仅 1 才算（true / 2 不认）。
      api.applyCapabilities({
        'files': {'sessionRelative': true, 'checkoutRoots': true},
      });
      expect(api.checkoutRootsSupported, isFalse);
      api.applyCapabilities({
        'files': {'sessionRelative': true, 'checkoutRoots': 1},
      });
      api.resetCapabilities();
      expect(api.checkoutRootsSupported, isFalse);
    });

    test('fileRoots/sessionDirectories 请求 URI 与解析', () async {
      final requests = <Uri>[];
      final api = Api(client: MockClient((req) async {
        requests.add(req.url);
        if (req.url.path == '/m/api/file-roots') {
          return http.Response(
            jsonEncode({
              'ok': true,
              'roots': [
                {'id': 'cwd', 'name': 'work', 'kind': 'cwd', 'current': true, 'detached': false, 'branch': 'main'},
                {'id': 'r2', 'name': 'wt', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'feat'},
              ],
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        if (req.url.path == '/m/api/session-directories') {
          return http.Response(
            jsonEncode({
              'ok': true,
              'path': req.url.queryParameters['path'],
              'parent': null,
              'dirs': ['src'],
              'files': ['a b.txt'],
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        return http.Response('unexpected', 500);
      }))
        ..baseUrl = 'http://x.test'
        ..path = '/m'
        ..token = 'tk';

      final roots = await api.fileRoots('s 1');
      expect(roots.length, 2);
      expect(roots[0].current, isTrue);
      expect(roots[1].branch, 'feat');
      expect(requests.last.path, '/m/api/file-roots');
      expect(requests.last.queryParameters, {'sessionId': 's 1'});

      final listing = await api.sessionDirectories(
        sessionId: 's1',
        rootId: 'r2',
        path: 'src/deep',
        includeHidden: true,
      );
      expect(listing.dirs, ['src']);
      expect(listing.files, ['a b.txt']);
      expect(requests.last.path, '/m/api/session-directories');
      expect(requests.last.queryParameters, {
        'sessionId': 's1',
        'rootId': 'r2',
        'path': 'src/deep',
        'includeHidden': '1',
      });
      final noHidden = await api.sessionDirectories(
        sessionId: 's1',
        rootId: 'cwd',
        path: '',
      );
      expect(noHidden.sep, '/');
      expect(requests.last.queryParameters.containsKey('includeHidden'), isFalse);
    });

    test('fileRoots 形状异常抛 ApiException（不伪造空列表）', () async {
      final api = Api(client: MockClient((req) async => http.Response(
        jsonEncode({'ok': true, 'roots': 'bad'}),
        200,
      )))
        ..baseUrl = 'http://x.test'
        ..path = '/m';
      await expectLater(
        api.fileRoots('s1'),
        throwsA(isA<ApiException>().having((e) => e.code, 'code', 'bad-root-list')),
      );
    });

    test('downloadFilePrefix/downloadFileToFile：带 rootId 只走 /api/session-files', () async {
      final requests = <http.Request>[];
      final mockClient = MockClient((req) async {
        requests.add(req);
        if (req.url.path == '/m/api/session-files') {
          if (req.headers['range'] == 'bytes=0-255') {
            return http.Response.bytes(
              utf8.encode('ell'),
              206,
              headers: {
                'content-range': 'bytes 0-2/5',
                'content-type': 'text/plain',
                'etag': '"e1"',
              },
            );
          }
          return http.Response.bytes(
            utf8.encode('hello'),
            200,
            headers: {'content-type': 'text/plain', 'etag': '"e1"'},
          );
        }
        if (req.url.path == '/m/api/files') {
          return http.Response.bytes(
            utf8.encode('legacy'),
            200,
            headers: {'content-type': 'text/plain'},
          );
        }
        return http.Response('unexpected', 500);
      });
      final api = Api(client: mockClient)
        ..baseUrl = 'http://x.test'
        ..path = '/m'
        ..token = 'tk'
        ..fileRangeSupported = true;

      final prefix = await api.downloadFilePrefix(
        'src/a b.md',
        256,
        sessionId: 's1',
        rootId: 'r2',
      );
      expect(utf8.decode(prefix.bytes), 'ell');
      expect(prefix.total, 5);
      expect(requests.single.url.path, '/m/api/session-files');
      expect(requests.single.url.queryParameters, {
        'sessionId': 's1',
        'rootId': 'r2',
        'path': 'src/a b.md',
      });
      expect(requests.single.headers.containsKey('x-mobile-files-absolute'), isFalse);

      final temp = await Directory.systemTemp.createTemp('issue233-api-');
      addTearDown(() => temp.delete(recursive: true));
      final target = File('${temp.path}/f.bin');
      await target.writeAsBytes([1, 2]);
      final result = await api.downloadFileToFile(
        'src/a b.md',
        target,
        sessionId: 's1',
        rootId: 'r2',
        downloadClient: mockClient,
        startOffset: 2,
        expectedEtag: '"e1"',
      );
      expect(result.bytes, 5);
      expect(await target.readAsString(), 'hello');
      expect(requests.last.url.path, '/m/api/session-files');
      expect(requests.last.headers['range'], 'bytes=2-');
      expect(requests.last.headers['if-range'], '"e1"');

      // 旧协议（无 rootId）仍走 /api/files。
      await api.downloadFilePrefix('README.md', 64, sessionId: 's1');
      expect(requests.last.url.path, '/m/api/files');

      // rootId 与 absolutePathCompat 互斥；rootId 必须带 sessionId。
      expect(
        () => api.downloadFilePrefix('a.md', 64, rootId: 'r2'),
        throwsArgumentError,
      );
      expect(
        () => api.downloadFileToFile('a.md', target, rootId: 'r2', absolutePathCompat: true),
        throwsArgumentError,
      );
    });

    test('sessionImage：请求 /api/session-image 无 consentId，304/200/错误码', () async {
      final requests = <http.Request>[];
      var mode = 200;
      final png = [0x89, 0x50, 0x4E, 0x47];
      final api = Api(client: MockClient((req) async {
        requests.add(req);
        if (mode == 304) {
          return http.Response('', 304, headers: {'etag': '"img1"'});
        }
        if (mode == 404) {
          return http.Response(
            jsonEncode({'error': 'file-root-unavailable'}),
            404,
            headers: {'content-type': 'application/json'},
          );
        }
        return http.Response.bytes(
          png,
          200,
          headers: {'content-type': 'image/png', 'etag': '"img1"'},
        );
      }))
        ..baseUrl = 'http://x.test'
        ..path = '/m'
        ..token = 'tk';

      final ok = await api.sessionImage(
        sessionId: 's1',
        rootId: 'r2',
        path: 'pics/a b.png',
        ifNoneMatch: '"old"',
      );
      expect(ok.notModified, isFalse);
      expect(ok.bytes, png);
      expect(requests.single.url.path, '/m/api/session-image');
      expect(requests.single.url.queryParameters, {
        'sessionId': 's1',
        'rootId': 'r2',
        'path': 'pics/a b.png',
      });
      expect(requests.single.url.queryParameters.containsKey('consentId'), isFalse);

      mode = 304;
      final notModified = await api.sessionImage(
        sessionId: 's1',
        rootId: 'r2',
        path: 'pics/a b.png',
        ifNoneMatch: '"img1"',
      );
      expect(notModified.notModified, isTrue);
      expect(notModified.etag, '"img1"');

      mode = 404;
      await expectLater(
        api.sessionImage(sessionId: 's1', rootId: 'r2', path: 'pics/a.png'),
        throwsA(isA<ApiException>()
            .having((e) => e.status, 'status', 404)
            .having((e) => e.code, 'code', 'file-root-unavailable')),
      );
    });
  });
}
