// issue #276 A：文件预览本地 Markdown 图片 helper 单测。
//
// 覆盖：legacy /workspace-image 与 #233 根 /session-image 的目标解析及请求形状、
// 路径安全拒绝（绝对路径/盘符/UNC/NUL/?/#/scheme/编码分隔符/跳出根）、
// 连接代次与 dispose 使请求/缓存失效、8 MiB 上限、非图/HTTP 错误透传。

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/preview_markdown_images.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

final Uint8List _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAF9Z2ZkAAAAASUVORK5CYII=',
);

Api _api(MockClient client) => Api(client: client)
  ..baseUrl = 'http://preview.test'
  ..path = '/m'
  ..token = 'tkn';

PreviewMarkdownImages _images(
  Api api, {
  String sessionId = 's1',
  int? connectionEpoch,
}) => PreviewMarkdownImages(
  api: api,
  sessionId: sessionId,
  connectionEpoch: connectionEpoch ?? api.connectionEpoch,
);

void main() {
  group('路径解析（纯函数）', () {
    test('legacy：文档目录 + 相对图，保留越界 .. 交宿主 consent', () {
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: 'img.png',
        ),
        'docs/img.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: 'assets/img%202.png',
        ),
        'docs/assets/img 2.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: '../img.png',
        ),
        'img.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'README.md',
          source: '../outside.png',
        ),
        '../outside.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: '../../outside.png',
        ),
        '../outside.png',
      );
      // 绝对文档坐标（旧协议允许）保持绝对目标，`..` 归一化但不越过根。
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: '/work/docs/guide.md',
          source: '../img.png',
        ),
        '/work/img.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: '/work/README.md',
          source: '../outside.png',
        ),
        '/outside.png',
      );
    });

    test('根模式：归一化 . / .. 并拒绝跳出根或绝对文档坐标', () {
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: './assets/../img%202.png',
          rootId: 'root-1',
        ),
        'docs/img 2.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: '../img.png',
          rootId: 'root-1',
        ),
        'img.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'README.md',
          source: 'img.png',
          rootId: 'root-1',
        ),
        'img.png',
      );
      for (final (doc, source) in [
        ('README.md', '../outside.png'),
        ('docs/guide.md', '../../outside.png'),
        ('README.md', '%2e%2e/outside.png'),
      ]) {
        expect(
          () => resolvePreviewMarkdownImageTarget(
            documentPath: doc,
            source: source,
            rootId: 'root-1',
          ),
          throwsFormatException,
          reason: '$doc + $source 必须拒绝跳出根',
        );
      }
      expect(
        () => resolvePreviewMarkdownImageTarget(
          documentPath: '/docs/guide.md',
          source: 'img.png',
          rootId: 'root-1',
        ),
        throwsFormatException,
      );
      expect(
        () => resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: 'img.png',
          rootId: '',
        ),
        throwsFormatException,
      );
    });

    test('路径安全拒绝：绝对/盘符/UNC/控制符/?/#/scheme/编码分隔符', () {
      const rejected = [
        '',
        '/etc/passwd.png',
        'C:/secret/x.png',
        r'C:\secret\x.png',
        '//host/share/x.png',
        r'\\host\share\x.png',
        'file:///etc/passwd',
        'https://example.test/a.png',
        'img%3F1.png',
        'img.png?x=1',
        'img.png#frag',
        'img%00.png',
        '%2Fimg.png',
        '%5Cimg.png',
        '%2Fetc%2Fpasswd.png',
        'a%3Ab.png',
        'a:b.png',
        '%zz.png',
        '%E0%A4%A',
      ];
      for (final rootId in [null, 'root-1']) {
        for (final source in rejected) {
          expect(
            () => resolvePreviewMarkdownImageTarget(
              documentPath: 'docs/guide.md',
              source: source,
              rootId: rootId,
            ),
            throwsFormatException,
            reason: 'rootId=$rootId source=$source',
          );
        }
      }
    });

    test('内部编码分隔符只解码一次为普通相对路径（不构成绝对路径）', () {
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: 'img%2Fa.png',
        ),
        'docs/img/a.png',
      );
      expect(
        resolvePreviewMarkdownImageTarget(
          documentPath: 'docs/guide.md',
          source: 'img%5Ca.png',
          rootId: 'root-1',
        ),
        'docs/img/a.png',
      );
    });
  });

  group('API 协议', () {
    test('legacy：/workspace-image 只传 sessionId/path，目标相对文档目录', () async {
      final requests = <http.Request>[];
      final api = _api(
        MockClient((request) async {
          requests.add(request);
          return http.Response.bytes(
            _png,
            200,
            headers: {'content-type': 'image/png'},
          );
        }),
      );
      final images = _images(api);
      addTearDown(images.dispose);

      final data = await images.load(
        'assets/img%202.png',
        documentPath: 'docs/guide.md',
      );
      expect(data.bytes, _png);
      expect(requests, hasLength(1));
      expect(requests.single.url.path, '/m/api/workspace-image');
      expect(requests.single.url.queryParameters, {
        'sessionId': 's1',
        'path': 'docs/assets/img 2.png',
      });
      expect(requests.single.headers['x-mobile-token'], 'tkn');
      expect(requests.single.url.queryParameters.containsKey('rootId'), false);
      expect(
        requests.single.url.queryParameters.containsKey('consentId'),
        false,
      );
    });

    test('根模式：/session-image 带 sessionId/rootId/根内相对路径，不传 consentId', () async {
      final requests = <http.Request>[];
      final api = _api(
        MockClient((request) async {
          requests.add(request);
          return http.Response.bytes(
            _png,
            200,
            headers: {'content-type': 'image/png'},
          );
        }),
      );
      final images = _images(api);
      addTearDown(images.dispose);

      final data = await images.load(
        '../assets/pic.png',
        documentPath: 'docs/guide.md',
        rootId: 'root-1',
      );
      expect(data.bytes, _png);
      expect(requests, hasLength(1));
      expect(requests.single.url.path, '/m/api/session-image');
      expect(requests.single.url.queryParameters, {
        'sessionId': 's1',
        'rootId': 'root-1',
        'path': 'assets/pic.png',
      });
      expect(
        requests.single.url.queryParameters.containsKey('consentId'),
        false,
      );
    });

    test('路径拒绝发生在请求前（legacy 与根模式均零 HTTP）', () async {
      final requests = <http.Request>[];
      final api = _api(
        MockClient((request) async {
          requests.add(request);
          return http.Response.bytes(_png, 200);
        }),
      );
      final images = _images(api);
      addTearDown(images.dispose);

      for (final rootId in [null, 'root-1']) {
        await expectLater(
          images.load(
            rootId == null ? '/etc/passwd.png' : '../../outside.png',
            documentPath: 'docs/guide.md',
            rootId: rootId,
          ),
          throwsFormatException,
        );
      }
      expect(requests, isEmpty);
    });

    test('8 MiB 上限：客户端二次校验并拒绝，不进入缓存', () async {
      var calls = 0;
      final api = _api(
        MockClient((request) async {
          calls += 1;
          return http.Response.bytes(
            Uint8List(8 * 1024 * 1024 + 1),
            200,
            headers: {'content-type': 'image/png'},
          );
        }),
      );
      final images = _images(api);
      addTearDown(images.dispose);

      await expectLater(
        images.load('big.png', documentPath: 'docs/guide.md'),
        throwsA(
          isA<ApiException>()
              .having((e) => e.code, 'code', 'image-too-large')
              .having((e) => e.status, 'status', 413),
        ),
      );
      // 未缓存：再次读取仍会请求（并再次被上限拒绝）。
      await expectLater(
        images.load('big.png', documentPath: 'docs/guide.md'),
        throwsA(isA<ApiException>()),
      );
      expect(calls, 2);
    });

    test('非图/HTTP 错误原样抛出（415/404），由 md 映射为可读占位', () async {
      for (final (status, code) in [
        (415, 'unsupported-image-type'),
        (404, 'image-not-found'),
        (403, 'path-outside-workspace'),
      ]) {
        final api = _api(
          MockClient((request) async {
            return http.Response(
              jsonEncode({'ok': false, 'error': code}),
              status,
              headers: {'content-type': 'application/json'},
            );
          }),
        );
        final images = _images(api);
        addTearDown(images.dispose);
        await expectLater(
          images.load('bad.png', documentPath: 'docs/guide.md'),
          throwsA(
            isA<ApiException>()
                .having((e) => e.code, 'code', code)
                .having((e) => e.status, 'status', status),
          ),
        );
      }
    });
  });

  group('生命周期', () {
    test('连接代次变化：在途响应失效；换连接后新请求用新代次正常加载', () async {
      final requests = <Uri>[];
      final started = Completer<void>();
      final gate = Completer<http.Response>();
      final api = _api(
        MockClient((request) async {
          requests.add(request.url);
          if (requests.length == 1) {
            started.complete();
            return gate.future;
          }
          return http.Response.bytes(
            _png,
            200,
            headers: {'content-type': 'image/png'},
          );
        }),
      );
      final images = _images(api, connectionEpoch: api.connectionEpoch);
      addTearDown(images.dispose);
      final pending = images.load('a.png', documentPath: 'docs/guide.md');
      await started.future;
      api.invalidateConnection();
      gate.complete(http.Response.bytes(_png, 200));
      await expectLater(pending, throwsA(isA<StateError>()));

      // 换连接后同一 helper 的新请求捕获当前 epoch 并可正常加载；旧代结果不缓存。
      final fresh = await images.load('a.png', documentPath: 'docs/guide.md');
      expect(fresh.bytes, _png);
      expect(requests, hasLength(2));
      await images.load('a.png', documentPath: 'docs/guide.md');
      expect(requests, hasLength(2), reason: '新代命中缓存，不重复请求');
    });

    test('dispose：在途响应失效，后续调用抛 disposed，不残留缓存', () async {
      final started = Completer<void>();
      final gate = Completer<http.Response>();
      final api = _api(
        MockClient((request) async {
          started.complete();
          return gate.future;
        }),
      );
      final images = _images(api);
      final pending = images.load('a.png', documentPath: 'docs/guide.md');
      await started.future;
      images.dispose();
      gate.complete(http.Response.bytes(_png, 200));
      await expectLater(pending, throwsA(isA<StateError>()));
      await expectLater(
        images.load('a.png', documentPath: 'docs/guide.md'),
        throwsA(
          isA<StateError>().having(
            (e) => e.message,
            'message',
            'preview-markdown-images-disposed',
          ),
        ),
      );
      expect(images.dispose, returnsNormally, reason: 'dispose 幂等');
    });
  });
}
