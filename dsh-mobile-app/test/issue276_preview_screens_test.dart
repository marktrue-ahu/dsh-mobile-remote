// issue #276 A：两个文件预览页的本地 Markdown 图片接入。
//
// 覆盖：
// - session_files_screen：legacy `/workspace-image` 与 #233 根 `/session-image`
//   （rootId + 根内相对路径）、consent 取消→「授权读取」→再授权；
// - turn_file_preview_screen：轮末坐标模式显示本地图片、consent-required /
//   consent-invalid 交互；absolutePath 模式无 session/root 坐标不加载本地图片；
// - 两个页面英文 / 320dp / 2.0x / 深色无溢出。

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/session_files_screen.dart';
import 'package:dsh_mobile_app/screens/turn_file_preview_screen.dart';
import 'package:dsh_mobile_app/session_files_controller.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:dsh_mobile_app/turn_tail.dart';
import 'package:dsh_mobile_app/widgets/git_file_viewer.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _rootPath = '/work';
const _coordinate = TurnFileCoordinate(
  sessionId: 's1',
  kind: TurnFileKind.presented,
  seq: 3,
  index: 0,
);

final Uint8List _png = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAF9Z2ZkAAAAASUVORK5CYII=',
);

http.Response _json(Object body, [int status = 200]) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

http.Response _markdownResponse(String markdown) => http.Response.bytes(
  utf8.encode(markdown),
  200,
  headers: {'content-type': 'text/markdown; charset=utf-8'},
);

class _TurnBackend {
  _TurnBackend({
    this.requireConsent = false,
    this.consentInvalid = false,
    this.imageErrorStatus = 200,
    this.markdown = '# 文档\n\n![图](pics/a.png)\n',
  });

  final bool requireConsent;
  final bool consentInvalid;
  final int imageErrorStatus;
  final String markdown;
  final List<Uri> imageRequests = [];
  final List<Map<String, dynamic>> consentBodies = [];
  final List<String> allPaths = [];
  final Set<String> _issuedConsents = {};
  final Set<String> _revokedConsents = {};
  int _consentSeq = 0;

  void revokeAllConsents() => _revokedConsents.addAll(_issuedConsents);

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://preview276.test'
    ..path = '/m'
    ..token = '';

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    allPaths.add(path);
    if (path == '/m/api/turn-file' || path == '/m/api/files') {
      return _markdownResponse(markdown);
    }
    if (path == '/m/api/workspace-image/consent') {
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      consentBodies.add(body);
      final consentId = 'consent-${++_consentSeq}';
      _issuedConsents.add(consentId);
      return _json({
        'ok': true,
        'consentId': consentId,
        'scope': body['scope'],
        'expiresAt': '2099-01-01T00:00:00Z',
      });
    }
    if (path == '/m/api/workspace-image') {
      imageRequests.add(request.url);
      if (imageErrorStatus != 200) {
        return _json({
          'ok': false,
          'error': imageErrorStatus == 415
              ? 'unsupported-image-type'
              : 'image-not-found',
        }, imageErrorStatus);
      }
      final consentId = request.url.queryParameters['consentId'];
      if (requireConsent) {
        if (consentId == null || consentId.isEmpty) {
          return _json({
            'ok': false,
            'error': consentInvalid ? 'consent-invalid' : 'consent-required',
          }, 403);
        }
        if (!_issuedConsents.contains(consentId) ||
            _revokedConsents.contains(consentId)) {
          return _json({'ok': false, 'error': 'consent-invalid'}, 403);
        }
      }
      return http.Response.bytes(
        _png,
        200,
        headers: {'content-type': 'image/png'},
      );
    }
    return _json({'ok': false, 'error': 'unexpected'}, 500);
  }
}

class _FilesBackend {
  _FilesBackend({
    this.checkout = false,
    this.requireConsent = false,
    List<String>? files,
    Map<String, String>? markdownFiles,
  }) : files = files ?? const ['README.md', 'pic.png'],
       markdownFiles =
           markdownFiles ?? const {'README.md': '# 文档\n\n![图](pic.png)\n'};

  final bool checkout;
  final bool requireConsent;
  final List<String> files;
  final Map<String, String> markdownFiles;
  Completer<http.Response>? imageGate;
  String? imageGatePath;
  final List<String> dirRequests = [];
  final List<String> fileRequests = [];
  final List<Uri> imageRequests = [];
  final List<Map<String, dynamic>> consentBodies = [];
  final List<String> allPaths = [];

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://files276.test'
    ..path = '/m'
    ..token = ''
    ..checkoutRootsSupported = checkout
    ..sessionRelativeFilesSupported = true
    ..filesImagePreviewSupported = true;

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    final q = request.url.queryParameters;
    allPaths.add(path);
    if (path == '/m/api/file-roots') {
      return _json({
        'ok': true,
        'roots': [
          {
            'id': 'root-r1',
            'name': 'work',
            'kind': 'cwd',
            'current': true,
            'detached': false,
            'branch': 'main',
          },
        ],
      });
    }
    if (path == '/m/api/session-directories') {
      final rootId = q['rootId'] ?? '';
      final rel = q['path'] ?? '';
      dirRequests.add('$rootId|$rel');
      if (rootId != 'root-r1') {
        return _json({'error': 'file-root-unavailable'}, 404);
      }
      return _json({
        'ok': true,
        'path': rel,
        'parent': null,
        'dirs': <String>[],
        'files': files,
      });
    }
    if (path == '/m/api/directories') {
      final dir = q['path'] ?? '';
      dirRequests.add(dir);
      return _json({
        'ok': true,
        'path': dir,
        'dirs': <String>[],
        'files': files,
        'sep': '/',
      });
    }
    if (path == '/m/api/session-files') {
      final rootId = q['rootId'] ?? '';
      final rel = q['path'] ?? '';
      fileRequests.add('$rootId|$rel');
      final markdown = markdownFiles[rel];
      if (rootId != 'root-r1' || markdown == null) {
        return _json({'error': 'file-not-found'}, 404);
      }
      return _markdownResponse(markdown);
    }
    if (path == '/m/api/files') {
      final rawRel = q['path'] ?? '';
      final rel = rawRel.startsWith('$_rootPath/')
          ? rawRel.substring(_rootPath.length + 1)
          : rawRel;
      fileRequests.add(rel);
      final markdown = markdownFiles[rel];
      if (markdown == null) {
        return _json({'error': 'file-not-found'}, 404);
      }
      return _markdownResponse(markdown);
    }
    if (path == '/m/api/workspace-image/consent') {
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      consentBodies.add(body);
      return _json({
        'ok': true,
        'consentId': 'consent-1',
        'scope': body['scope'],
        'expiresAt': '2099-01-01T00:00:00Z',
      });
    }
    if (path == '/m/api/session-image') {
      imageRequests.add(request.url);
      final rootId = q['rootId'] ?? '';
      final rel = q['path'] ?? '';
      if (rootId == 'root-r1' && rel == 'pic.png') {
        return http.Response.bytes(
          _png,
          200,
          headers: {'content-type': 'image/png'},
        );
      }
      return _json({'error': 'image-not-found'}, 404);
    }
    if (path == '/m/api/workspace-image') {
      imageRequests.add(request.url);
      final gate = imageGate;
      if (gate != null &&
          (imageGatePath == null || imageGatePath == q['path'])) {
        return gate.future;
      }
      final consentId = q['consentId'];
      if (requireConsent && consentId != 'consent-1') {
        return _json({'error': 'consent-required'}, 403);
      }
      if (q['path'] == 'pic.png') {
        return http.Response.bytes(
          _png,
          200,
          headers: {'content-type': 'image/png'},
        );
      }
      return _json({'error': 'image-not-found'}, 404);
    }
    if (path.endsWith('/api/git/capabilities')) {
      return _json({
        'ok': true,
        'git': {'available': false},
      });
    }
    return _json({'ok': false, 'error': 'unexpected'}, 500);
  }
}

AppStore _store() {
  final store = AppStore();
  store.sessions = [
    Session(id: 's1', title: 'S', cwd: _rootPath, createdAt: 1),
  ];
  return store;
}

Future<void> _settle(WidgetTester tester, {int frames = 10}) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _pumpTurn(
  WidgetTester tester,
  _TurnBackend backend, {
  String display = 'docs/README.md',
  String name = 'README.md',
  Size size = const Size(390, 844),
  double textScale = 1.0,
  ThemeData? theme,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(
          size: size,
          textScaler: TextScaler.linear(textScale),
        ),
        child: TurnFilePreviewScreen(
          api: backend.api,
          coordinate: _coordinate,
          display: display,
          name: name,
        ),
      ),
    ),
  );
  await _settle(tester);
}

Future<void> _pumpTurnAbsolute(
  WidgetTester tester,
  _TurnBackend backend,
) async {
  await tester.pumpWidget(
    MaterialApp(
      home: TurnFilePreviewScreen.path(
        api: backend.api,
        path: '/tmp/docs/README.md',
        display: 'README.md',
        name: 'README.md',
      ),
    ),
  );
  await _settle(tester);
}

Future<SessionFilesController> _pumpFiles(
  WidgetTester tester,
  _FilesBackend backend, {
  Size size = const Size(390, 844),
  double textScale = 1.0,
  ThemeData? theme,
}) async {
  final store = _store();
  final c = SessionFilesController(
    store: store,
    sessionId: 's1',
    apiClient: backend.api,
  );
  addTearDown(c.dispose);
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(
          size: size,
          textScaler: TextScaler.linear(textScale),
        ),
        child: SessionFilesScreen(
          store: store,
          sessionId: 's1',
          controller: c,
          apiClient: backend.api,
        ),
      ),
    ),
  );
  await _settle(tester);
  return c;
}

Future<void> _openFile(WidgetTester tester, String name) async {
  final tile = find.byKey(Key('sf-file-$name'));
  await tester.ensureVisible(tile);
  await _settle(tester);
  await tester.tap(tile);
  await _settle(tester);
}

GitFileViewer _viewer(WidgetTester tester, String key) =>
    tester.widget<GitFileViewer>(find.byKey(Key(key)));

String _tallMarkdown({
  required String top,
  required String bottom,
  int paragraphs = 160,
}) {
  final filler = List.generate(
    paragraphs,
    (i) => '段落 ${i.toString().padLeft(3, '0')}：${'填充文本内容 ' * 20}',
  ).join('\n\n');
  return '$top\n\n$filler\n\n$bottom\n';
}

ScrollableState _markdownScrollable(WidgetTester tester, String listKey) {
  final list = find.byKey(Key(listKey));
  expect(list, findsOneWidget);
  final scrollable = find
      .descendant(of: list, matching: find.byType(Scrollable))
      .first;
  return tester.state<ScrollableState>(scrollable);
}

Future<void> _jumpMarkdown(
  WidgetTester tester,
  String listKey, {
  required bool bottom,
}) async {
  var state = _markdownScrollable(tester, listKey);
  state.position.jumpTo(bottom ? state.position.maxScrollExtent : 0);
  await _settle(tester);
  if (bottom) {
    state = _markdownScrollable(tester, listKey);
    state.position.jumpTo(state.position.maxScrollExtent);
    await _settle(tester);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });
  tearDown(() => L10n.lang = 'zh');

  group('turn_file_preview_screen', () {
    testWidgets(
      '轮末坐标 Markdown 本地图：legacy /workspace-image + loader/action 注入',
      (tester) async {
        final backend = _TurnBackend();
        await _pumpTurn(tester, backend);
        expect(backend.imageRequests, hasLength(1));
        final req = backend.imageRequests.single;
        expect(req.path, '/m/api/workspace-image');
        expect(req.queryParameters, {
          'sessionId': 's1',
          'path': 'docs/pics/a.png',
        });
        expect(find.byType(Image), findsOneWidget);
        final viewer = _viewer(tester, 'turn-file-preview');
        expect(viewer.imageLoader, isNotNull);
        expect(viewer.imageUserAction, isNotNull);
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets('consent-required：取消后真实滚动重建不自动重弹，手动「授权读取」再授权并加载', (
      tester,
    ) async {
      final backend = _TurnBackend(
        requireConsent: true,
        markdown: _tallMarkdown(top: '# 文档', bottom: '![图](pics/a.png)'),
      );
      await _pumpTurn(tester, backend);
      await _jumpMarkdown(tester, 'turn-file-preview-md', bottom: true);
      expect(find.byKey(const Key('image-consent-dialog')), findsOneWidget);
      expect(backend.imageRequests, hasLength(1));
      await tester.tap(find.byKey(const Key('image-consent-cancel')));
      await _settle(tester);
      expect(find.byKey(const Key('image-consent-dialog')), findsNothing);
      expect(find.byKey(const Key('markdown-image-retry')), findsOneWidget);
      expect(find.byType(Image), findsNothing);

      // 真正滚离再滚回：md 的图片 State 被重建并重新自动加载；先前取消必须仍然生效。
      await _jumpMarkdown(tester, 'turn-file-preview-md', bottom: false);
      await _jumpMarkdown(tester, 'turn-file-preview-md', bottom: true);
      expect(
        backend.imageRequests.length,
        greaterThan(1),
        reason: '必须真实重建并重跑图片加载',
      );
      expect(
        find.byKey(const Key('image-consent-dialog')),
        findsNothing,
        reason: '取消后重建不得自动再弹窗',
      );
      expect(find.byKey(const Key('markdown-image-retry')), findsOneWidget);

      await tester.tap(find.byKey(const Key('markdown-image-retry')));
      await _settle(tester);
      expect(
        find.byKey(const Key('image-consent-dialog')),
        findsOneWidget,
        reason: '「授权读取」必须通过 imageUserAction 触发授权流程',
      );
      await tester.tap(find.byKey(const Key('image-consent-once')));
      await _settle(tester);
      expect(backend.consentBodies, hasLength(1));
      expect(backend.consentBodies.single['path'], 'docs/pics/a.png');
      expect(backend.consentBodies.single['scope'], 'once');
      expect(
        backend.imageRequests.last.queryParameters['consentId'],
        'consent-1',
      );
      expect(find.byType(Image), findsOneWidget);
    });

    testWidgets('consent-invalid：自动路径不弹窗，手动点「授权读取」才弹并成功', (tester) async {
      L10n.lang = 'en';
      final backend = _TurnBackend(requireConsent: true, consentInvalid: true);
      await _pumpTurn(tester, backend);
      expect(find.byKey(const Key('image-consent-dialog')), findsNothing);
      expect(find.byKey(const Key('markdown-image-retry')), findsOneWidget);
      expect(find.textContaining('authorization expired'), findsOneWidget);

      await tester.tap(find.byKey(const Key('markdown-image-retry')));
      await _settle(tester);
      expect(find.byKey(const Key('image-consent-dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('image-consent-once')));
      await _settle(tester);
      expect(backend.consentBodies.single['path'], 'docs/pics/a.png');
      expect(find.byType(Image), findsOneWidget);
    });

    testWidgets('session-directory 授权：同目录后续图片复用 consent 不重复弹窗', (tester) async {
      final backend = _TurnBackend(
        requireConsent: true,
        markdown: _tallMarkdown(
          top: '![A](pics/a.png)',
          bottom: '![B](pics/b.png)',
        ),
      );
      await _pumpTurn(tester, backend);
      expect(find.byKey(const Key('image-consent-dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('image-consent-directory')));
      await _settle(tester);
      expect(backend.consentBodies, hasLength(1));
      expect(backend.consentBodies.single['scope'], 'session-directory');
      expect(backend.consentBodies.single['path'], 'docs/pics/a.png');
      expect(find.byKey(const Key('image-consent-dialog')), findsNothing);
      expect(find.byType(Image), findsOneWidget);

      await _jumpMarkdown(tester, 'turn-file-preview-md', bottom: true);
      expect(find.byKey(const Key('image-consent-dialog')), findsNothing);
      final bRequests = backend.imageRequests
          .where((u) => u.queryParameters['path'] == 'docs/pics/b.png')
          .toList();
      expect(bRequests, hasLength(1));
      expect(bRequests.single.queryParameters['consentId'], 'consent-1');
      expect(backend.consentBodies, hasLength(1), reason: '同目录后续图片不重复授权');
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('已有 consent 失效：自动路径不弹窗，移除后手动重新授权成功', (tester) async {
      L10n.lang = 'en';
      final backend = _TurnBackend(
        requireConsent: true,
        markdown: _tallMarkdown(
          top: '![A](pics/a.png)',
          bottom: '![B](pics/b.png)',
        ),
      );
      await _pumpTurn(tester, backend);
      expect(find.byKey(const Key('image-consent-dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('image-consent-directory')));
      await _settle(tester);
      expect(backend.consentBodies, hasLength(1));
      expect(find.byType(Image), findsOneWidget);
      backend.revokeAllConsents();

      await _jumpMarkdown(tester, 'turn-file-preview-md', bottom: true);
      final bRequests = backend.imageRequests
          .where((u) => u.queryParameters['path'] == 'docs/pics/b.png')
          .toList();
      expect(bRequests, hasLength(1));
      expect(bRequests.single.queryParameters['consentId'], 'consent-1');
      expect(
        find.byKey(const Key('image-consent-dialog')),
        findsNothing,
        reason: '已有 consent 失效后自动路径不弹窗',
      );
      expect(find.textContaining('authorization expired'), findsOneWidget);
      expect(find.byKey(const Key('markdown-image-retry')), findsOneWidget);
      expect(find.byType(Image), findsNothing);

      await tester.tap(find.byKey(const Key('markdown-image-retry')));
      await _settle(tester);
      expect(find.byKey(const Key('image-consent-dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('image-consent-once')));
      await _settle(tester);
      expect(backend.consentBodies, hasLength(2));
      expect(backend.consentBodies.last['path'], 'docs/pics/b.png');
      expect(backend.consentBodies.last['scope'], 'once');
      final bAfter = backend.imageRequests
          .where((u) => u.queryParameters['path'] == 'docs/pics/b.png')
          .toList();
      expect(bAfter.last.queryParameters['consentId'], 'consent-2');
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('非图 HTTP 错误：md 显示可读原因与重试占位', (tester) async {
      L10n.lang = 'en';
      final backend = _TurnBackend(imageErrorStatus: 415);
      await _pumpTurn(tester, backend);
      expect(find.byType(Image), findsNothing);
      expect(
        find.byKey(const Key('markdown-image-placeholder')),
        findsOneWidget,
      );
      expect(find.textContaining('Unsupported image type'), findsOneWidget);
      expect(find.byKey(const Key('markdown-image-retry')), findsOneWidget);
    });

    testWidgets('absolutePath 模式：无 session/root 坐标，不加载本地图片', (tester) async {
      L10n.lang = 'en';
      final backend = _TurnBackend();
      await _pumpTurnAbsolute(tester, backend);
      expect(backend.imageRequests, isEmpty);
      expect(backend.allPaths, contains('/m/api/files'));
      expect(backend.allPaths, isNot(contains('/m/api/workspace-image')));
      expect(
        find.textContaining('Local image is not available here'),
        findsOneWidget,
      );
      expect(find.byType(Image), findsNothing);
      final viewer = _viewer(tester, 'turn-file-preview');
      expect(viewer.imageLoader, isNull);
      expect(viewer.imageUserAction, isNull);
    });

    testWidgets('英文 / 320dp / 2.0x / 深色：图片与占位无溢出', (tester) async {
      L10n.lang = 'en';
      final backend = _TurnBackend(
        markdown: '# Doc\n\n![Long screenshot alt](pics/a.png)\n',
      );
      await _pumpTurn(
        tester,
        backend,
        display: 'docs/README.md',
        name: 'README.md',
        size: const Size(320, 640),
        textScale: 2.0,
        theme: DshTheme.dark(),
      );
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });

  group('session_files_screen', () {
    testWidgets(
      'legacy Markdown 预览：/workspace-image + 文档目录解析 + loader/action',
      (tester) async {
        final backend = _FilesBackend();
        await _pumpFiles(tester, backend);
        await _openFile(tester, 'README.md');
        expect(backend.imageRequests, hasLength(1));
        final req = backend.imageRequests.single;
        expect(req.path, '/m/api/workspace-image');
        expect(req.queryParameters, {'sessionId': 's1', 'path': 'pic.png'});
        expect(find.byType(Image), findsOneWidget);
        final viewer = _viewer(tester, 'sf-preview');
        expect(viewer.imageLoader, isNotNull);
        expect(viewer.imageUserAction, isNotNull);
        expect(backend.allPaths, isNot(contains('/m/api/session-image')));
        expect(tester.takeException(), isNull);
      },
    );

    testWidgets('#233 根模式 Markdown 预览：/session-image（rootId + 根内相对路径）', (
      tester,
    ) async {
      final backend = _FilesBackend(checkout: true);
      final controller = await _pumpFiles(tester, backend);
      expect(controller.checkoutMode, true);
      expect(controller.selectedRootId, 'root-r1');
      await _openFile(tester, 'README.md');
      expect(backend.imageRequests, hasLength(1));
      final req = backend.imageRequests.single;
      expect(req.path, '/m/api/session-image');
      expect(req.queryParameters, {
        'sessionId': 's1',
        'rootId': 'root-r1',
        'path': 'pic.png',
      });
      expect(req.queryParameters.containsKey('consentId'), false);
      expect(find.byType(Image), findsOneWidget);
      final viewer = _viewer(tester, 'sf-preview');
      expect(viewer.imageLoader, isNotNull);
      expect(viewer.imageUserAction, isNotNull);
      expect(backend.allPaths, isNot(contains('/m/api/workspace-image')));
      expect(tester.takeException(), isNull);
    });

    testWidgets('consent 交互：取消后「授权读取」按钮可触发授权并加载', (tester) async {
      final backend = _FilesBackend(requireConsent: true);
      await _pumpFiles(tester, backend);
      await _openFile(tester, 'README.md');
      expect(find.byKey(const Key('image-consent-dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('image-consent-cancel')));
      await _settle(tester);
      expect(find.byKey(const Key('markdown-image-retry')), findsOneWidget);
      expect(find.byType(Image), findsNothing);

      await tester.tap(find.byKey(const Key('markdown-image-retry')));
      await _settle(tester);
      expect(find.byKey(const Key('image-consent-dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('image-consent-once')));
      await _settle(tester);
      expect(backend.consentBodies.single['path'], 'pic.png');
      expect(backend.consentBodies.single['scope'], 'once');
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('英文 / 320dp / 2.0x / 深色：Markdown 图片预览无溢出', (tester) async {
      L10n.lang = 'en';
      final backend = _FilesBackend();
      await _pumpFiles(
        tester,
        backend,
        size: const Size(320, 640),
        textScale: 2.0,
        theme: DshTheme.dark(),
      );
      await _openFile(tester, 'README.md');
      expect(find.byType(Image), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('退出预览后迟到 consent-required 不弹窗', (tester) async {
      final gate = Completer<http.Response>();
      final backend = _FilesBackend()
        ..imageGate = gate
        ..imageGatePath = 'pic.png';
      await _pumpFiles(tester, backend);
      await _openFile(tester, 'README.md');
      expect(backend.imageRequests, hasLength(1));
      expect(find.byKey(const Key('sf-preview')), findsOneWidget);

      await tester.tap(find.byKey(const Key('sf-preview-back')));
      await _settle(tester);
      expect(find.byKey(const Key('sf-listing')), findsOneWidget);
      expect(find.byKey(const Key('sf-preview')), findsNothing);

      gate.complete(_json({'ok': false, 'error': 'consent-required'}, 403));
      await _settle(tester);
      expect(find.byKey(const Key('image-consent-dialog')), findsNothing);
      expect(find.byKey(const Key('sf-listing')), findsOneWidget);
      expect(find.byKey(const Key('sf-preview')), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('切换文件后旧预览迟到响应不干扰', (tester) async {
      final gate = Completer<http.Response>();
      final backend =
          _FilesBackend(
              files: ['README.md', 'notes.md', 'pic.png'],
              markdownFiles: {
                'README.md': '# A\n\n![A](pic.png)\n',
                'notes.md': '# B\n\n没有图片\n',
              },
            )
            ..imageGate = gate
            ..imageGatePath = 'pic.png';
      await _pumpFiles(tester, backend);
      await _openFile(tester, 'README.md');
      expect(backend.imageRequests, hasLength(1));

      await tester.tap(find.byKey(const Key('sf-preview-back')));
      await _settle(tester);
      await _openFile(tester, 'notes.md');
      expect(find.textContaining('没有图片'), findsOneWidget);

      gate.complete(_json({'ok': false, 'error': 'consent-required'}, 403));
      await _settle(tester);
      expect(find.byKey(const Key('image-consent-dialog')), findsNothing);
      expect(find.textContaining('没有图片'), findsOneWidget);
      expect(find.byKey(const Key('sf-preview')), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('换连接 epoch 后新预览正常加载', (tester) async {
      final backend = _FilesBackend();
      await _pumpFiles(tester, backend);
      await _openFile(tester, 'README.md');
      expect(backend.imageRequests, hasLength(1));
      expect(find.byType(Image), findsOneWidget);

      await tester.tap(find.byKey(const Key('sf-preview-back')));
      await _settle(tester);
      backend.api.invalidateConnection();
      backend.api
        ..checkoutRootsSupported = false
        ..sessionRelativeFilesSupported = true
        ..filesImagePreviewSupported = true;

      await _openFile(tester, 'README.md');
      expect(backend.imageRequests, hasLength(2));
      expect(find.byType(Image), findsOneWidget);
      expect(find.textContaining('图片加载失败'), findsNothing);
      expect(find.textContaining('Failed to load image'), findsNothing);
      expect(tester.takeException(), isNull);
    });
  });
}
