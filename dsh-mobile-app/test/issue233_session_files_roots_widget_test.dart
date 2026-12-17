// GitLab #233：会话文件浏览根切换控件（widget 层）+ 图片预览根坐标/失根通知 + 选择模式映射。
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/session_files_screen.dart';
import 'package:dsh_mobile_app/resumable_download.dart';
import 'package:dsh_mobile_app/screens/session_image_preview_screen.dart';
import 'package:dsh_mobile_app/session_file_download.dart';
import 'package:dsh_mobile_app/session_files_controller.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'git_history_fake.dart';

final Uint8List _png1x1 = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC',
);

http.Response _json(Map<String, dynamic> body, [int status = 200]) =>
    http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

class _Backend {
  _Backend({List<Map<String, dynamic>>? roots, bool checkoutRoots = true})
    : roots = roots ??
          [
            {'id': 'cwd', 'name': 'work', 'kind': 'cwd', 'current': true, 'detached': false, 'branch': 'main'},
            {'id': 'r-linked', 'name': 'linked-wt', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'feat/linked'},
            {'id': 'r-detached', 'name': 'detached-wt', 'kind': 'linked', 'current': false, 'detached': true},
          ] {
    client = MockClient(_handle);
    api = Api(client: client)
      ..baseUrl = 'http://sf233w.test'
      ..path = '/m'
      ..token = ''
      ..sessionRelativeFilesSupported = true
      ..filesImagePreviewSupported = true
      ..checkoutRootsSupported = checkoutRoots;
  }

  List<Map<String, dynamic>> roots;
  late final MockClient client;
  late final Api api;
  final List<Uri> downloadRequests = [];

  final Map<String, ({List<String> dirs, List<String> files})> listings = {
    'cwd|': (dirs: ['src'], files: ['README.md', 'pic.png']),
    'cwd|src': (dirs: [], files: ['main.dart']),
    'r-linked|': (dirs: ['lib'], files: ['hello.txt', 'pic.png']),
    'r-linked|lib': (dirs: [], files: ['lib.dart']),
    'r-detached|': (dirs: [], files: ['detached.txt']),
  };
  final Map<String, List<int>> files = {
    'cwd|README.md': utf8.encode('root readme\n'),
    'cwd|src/main.dart': utf8.encode('void main() {}\n'),
    'r-linked|hello.txt': utf8.encode('linked hello\n'),
    'r-detached|detached.txt': utf8.encode('detached content\n'),
    'r-linked|lib/lib.dart': utf8.encode('lib code\n'),
  };
  final Map<String, http.Response> dirFailures = {};
  final Map<String, http.Response> fileFailures = {};
  final Map<String, http.Response> imageFailures = {};
  bool failRoots = false;
  final List<String> rootRequests = [];
  final List<String> dirRequests = [];
  final List<String> fileRequests = [];
  final List<({String rootId, String path})> imageRequests = [];

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    final q = request.url.queryParameters;
    if (path == '/m/api/file-roots') {
      rootRequests.add(q['sessionId'] ?? '');
      if (failRoots) return _json({'error': 'internal'}, 500);
      return _json({'ok': true, 'roots': roots});
    }
    if (path == '/m/api/session-directories') {
      final key = '${q['rootId']}|${q['path'] ?? ''}';
      dirRequests.add(key);
      final failure = dirFailures[key];
      if (failure != null) return failure;
      final listing = listings[key];
      if (listing == null) return _json({'error': 'directory-not-found'}, 404);
      return _json({
        'ok': true,
        'path': q['path'] ?? '',
        'parent': null,
        'dirs': listing.dirs,
        'files': listing.files,
      });
    }
    if (path == '/m/api/session-files') {
      final key = '${q['rootId']}|${q['path'] ?? ''}';
      fileRequests.add(key);
      downloadRequests.add(request.url);
      final failure = fileFailures[key];
      if (failure != null) return failure;
      final body = files[key];
      if (body == null) return _json({'error': 'file-not-found'}, 404);
      return http.Response.bytes(body, 200, headers: {
        'content-type': key.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
        'etag': '"e-$key"',
      });
    }
    if (path == '/m/api/session-image') {
      final key = '${q['rootId']}|${q['path'] ?? ''}';
      imageRequests.add((rootId: q['rootId'] ?? '', path: q['path'] ?? ''));
      final failure = imageFailures[key];
      if (failure != null) return failure;
      if (key.startsWith('cwd|') && q['path'] == 'pic.png' ||
          key == 'r-linked|pic.png') {
        return http.Response.bytes(_png1x1, 200, headers: {
          'content-type': 'image/png',
          'etag': '"img-$key"',
        });
      }
      return _json({'error': 'image-not-found'}, 404);
    }
    if (path.endsWith('/api/git/capabilities')) {
      return _json({
        'ok': true,
        'git': {'available': false},
      });
    }
    return _json({'error': 'unexpected ${request.url}'}, 500);
  }
}

AppStore _store() {
  final store = AppStore();
  store.sessions = [Session(id: 's1', title: 'S', cwd: '/work', createdAt: 1)];
  return store;
}

Future<SessionFilesController> _pump(
  WidgetTester tester,
  _Backend backend, {
  Size size = const Size(390, 844),
  double textScale = 1.0,
  ThemeData? theme,
  bool selectionMode = false,
  GitReadApi? gitReadApi,
  GlobalKey<NavigatorState>? navigatorKey,
  Widget? host,
  SessionFileDownloadController? downloader,
}) async {
  final store = _store();
  final c = SessionFilesController(
    store: store,
    sessionId: 's1',
    apiClient: backend.api,
  );
  addTearDown(c.dispose);
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final screen = MediaQuery(
    data: MediaQueryData(size: size, textScaler: TextScaler.linear(textScale)),
    child: SessionFilesScreen(
      store: store,
      sessionId: 's1',
      controller: c,
      apiClient: backend.api,
      selectionMode: selectionMode,
      gitReadApi: gitReadApi,
      downloader: downloader,
    ),
  );
  if (navigatorKey != null) {
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navigatorKey,
        theme: theme ?? DshTheme.light(),
        home: host ?? const Scaffold(body: Center(child: Text('宿主页'))),
      ),
    );
    unawaited(
      navigatorKey.currentState!.push(
        MaterialPageRoute<void>(builder: (_) => screen),
      ),
    );
  } else {
    await tester.pumpWidget(
      MaterialApp(theme: theme ?? DshTheme.light(), home: screen),
    );
  }
  await tester.pumpAndSettle();
  return c;
}

Future<void> _systemBack(WidgetTester tester) async {
  await tester.binding.handlePopRoute();
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });
  tearDown(() => L10n.lang = 'zh');

  testWidgets('多根默认：切换字段显示当前根+分支+当前徽标；面板内联展开/收起不请求', (tester) async {
    final b = _Backend();
    await _pump(tester, b);
    expect(find.byKey(const Key('sf-root-switcher')), findsOneWidget);
    expect(find.byKey(const Key('sf-root')), findsNothing);
    expect(
      find.descendant(
        of: find.byKey(const Key('sf-root-switcher')),
        matching: find.text('work'),
      ),
      findsOneWidget,
    );
    expect(find.text('main'), findsOneWidget);
    expect(find.text('当前'), findsOneWidget);
    expect(find.byKey(const Key('sf-root-panel')), findsNothing);
    expect(find.byKey(const Key('sf-root-hint')), findsNothing);
    expect(b.dirRequests, ['cwd|']);

    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-panel')), findsOneWidget);
    expect(find.byKey(const ValueKey('sf-root-option-cwd')), findsOneWidget);
    expect(find.byKey(const ValueKey('sf-root-option-r-linked')), findsOneWidget);
    expect(find.byKey(const ValueKey('sf-root-option-r-detached')), findsOneWidget);
    expect(find.text('linked-wt'), findsOneWidget);
    expect(find.text('feat/linked'), findsOneWidget);
    expect(find.text('游离 HEAD'), findsOneWidget);
    expect(find.byKey(const Key('sf-root-hint')), findsNothing);
    // 展开/收起不改变浏览内容、不发请求。
    expect(b.dirRequests, ['cwd|']);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-panel')), findsNothing);
    expect(b.dirRequests, ['cwd|']);
  });

  testWidgets('切换非当前根：回顶层、只读提示点名会话目录、无当前徽标、面包屑/列表来自新根', (tester) async {
    final b = _Backend();
    final c = await _pump(tester, b);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();

    expect(b.dirRequests.last, 'r-linked|');
    expect(c.selectedRootId, 'r-linked');
    expect(find.byKey(const Key('sf-root-panel')), findsNothing);
    expect(
      find.descendant(
        of: find.byKey(const Key('sf-root-switcher')),
        matching: find.text('linked-wt'),
      ),
      findsOneWidget,
    );
    expect(find.text('linked-wt'), findsNWidgets(2), reason: '字段 + 面包屑首项');
    expect(find.text('feat/linked'), findsOneWidget);
    expect(find.text('当前'), findsNothing, reason: '查看非当前根时字段不带当前徽标');
    expect(find.byKey(const Key('sf-root-hint')), findsOneWidget);
    expect(
      find.text('仅查看此关联检出，会话工作目录仍为 work。'),
      findsOneWidget,
    );
    expect(find.text('/work'), findsNothing, reason: '多根控件不显示绝对路径');
    expect(find.byKey(const Key('sf-crumb-')), findsOneWidget);
    expect(find.text('hello.txt'), findsOneWidget);
    expect(find.text('README.md'), findsNothing);

    // 展开：只读提示移到面板底部（仍只有一处）；当前会话目录行仍带「当前」。
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-hint')), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const Key('sf-root-panel')),
        matching: find.byKey(const Key('sf-root-hint')),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('sf-root-option-cwd')),
        matching: find.text('当前'),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('sf-root-option-r-linked')),
        matching: find.byIcon(Icons.check),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('sf-root-option-cwd')),
        matching: find.byIcon(Icons.check),
      ),
      findsNothing,
    );
    // 点已选中行：仅收起面板、不请求。
    final dirCount = b.dirRequests.length;
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-panel')), findsNothing);
    expect(b.dirRequests.length, dirCount);

    // 切回会话目录：恢复默认态（有「当前」，无只读提示）。
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-cwd')));
    await tester.pumpAndSettle();
    expect(find.text('当前'), findsOneWidget);
    expect(find.byKey(const Key('sf-root-hint')), findsNothing);
    expect(find.text('README.md'), findsOneWidget);
  });

  testWidgets('系统返回先收起面板；未展开时按既有返回语义', (tester) async {
    final b = _Backend();
    final nav = GlobalKey<NavigatorState>();
    await _pump(tester, b, navigatorKey: nav);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-panel')), findsOneWidget);

    await _systemBack(tester);
    expect(find.byKey(const Key('sf-root-panel')), findsNothing);
    expect(find.byKey(const Key('sf-root-switcher')), findsOneWidget);
    expect(find.text('宿主页'), findsNothing, reason: '第一次返回只收面板不退出页面');

    await _systemBack(tester);
    expect(find.text('宿主页'), findsOneWidget, reason: '根顶层再返回才退出页面');
  });

  testWidgets('切换/刷新时根失效：回退会话目录顶层 + 错误条 + 重试清除；根数降到 1 控件消失仍显示错误条', (tester) async {
    final b = _Backend();
    final c = await _pump(tester, b);
    // 服务端已移除 r-linked，且还剩 cwd + r-detached 两个根。
    b.roots = b.roots.where((r) => r['id'] != 'r-linked').toList();
    b.dirFailures['r-linked|'] = _json({'error': 'file-root-unavailable'}, 404);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();

    expect(c.selectedRootId, 'cwd');
    expect(find.byKey(const Key('sf-root-panel')), findsNothing);
    expect(find.byKey(const Key('sf-root-fallback')), findsOneWidget);
    expect(
      find.text('“linked-wt”已不可用，已回到会话目录'),
      findsOneWidget,
    );
    expect(find.byKey(const Key('sf-root-retry')), findsOneWidget);
    expect(find.text('README.md'), findsOneWidget);
    expect(find.text('当前'), findsOneWidget);
    expect(find.byKey(const Key('sf-root-hint')), findsNothing);
    expect(c.roots.any((r) => r.id == 'r-linked'), isFalse);

    // 重试：重新拉根列表并重载会话目录，成功后清除错误条，不跳回失败根。
    final before = b.dirRequests.length;
    await tester.tap(find.byKey(const Key('sf-root-retry')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-fallback')), findsNothing);
    expect(c.selectedRootId, 'cwd');
    expect(b.dirRequests.sublist(before), contains('cwd|'));
    expect(find.text('README.md'), findsOneWidget);

    // 根数降到 1：切换控件消失、现有根栏恢复，错误条仍显示在原位置直至下一次刷新清除。
    b.roots = [b.roots.first];
    b.dirFailures['r-detached|'] = _json({'error': 'file-root-unavailable'}, 404);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-detached')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-switcher')), findsNothing);
    expect(find.byKey(const Key('sf-root')), findsOneWidget);
    expect(find.text('/work'), findsOneWidget);
    expect(find.byKey(const Key('sf-root-fallback')), findsOneWidget);
    expect(find.textContaining('“detached-wt”已不可用'), findsOneWidget);

    // 下一次成功的手动刷新清除错误条。
    await tester.tap(find.byKey(const Key('sf-refresh')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-fallback')), findsNothing);
    expect(find.byKey(const Key('sf-root')), findsOneWidget);
  });

  testWidgets('切换遇 5xx/网络：保留所选根 + 错误页可重试，不回落会话目录', (tester) async {
    final b = _Backend();
    final c = await _pump(tester, b);
    b.dirFailures['r-linked|'] = _json({'error': 'internal'}, 500);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();

    expect(c.selectedRootId, 'r-linked');
    expect(c.stage, BrowseStage.error);
    expect(find.byKey(const Key('sf-error')), findsOneWidget);
    expect(find.byKey(const Key('sf-root-fallback')), findsNothing);
    expect(find.textContaining('无法读取目录'), findsOneWidget);

    b.dirFailures.clear();
    await tester.tap(find.byKey(const Key('sf-retry')));
    await tester.pumpAndSettle();
    expect(c.selectedRootId, 'r-linked');
    expect(find.text('hello.txt'), findsOneWidget);
    expect(find.byKey(const Key('sf-root-hint')), findsOneWidget);
  });

  testWidgets('单根新宿主：不显示切换控件，保持现有根栏（sf-root）', (tester) async {
    final b = _Backend(roots: [
      {'id': 'cwd', 'name': 'work', 'kind': 'cwd', 'current': true, 'detached': false, 'branch': 'main'},
    ]);
    await _pump(tester, b);
    expect(find.byKey(const Key('sf-root-switcher')), findsNothing);
    expect(find.byKey(const Key('sf-root')), findsOneWidget);
    expect(find.text('/work'), findsOneWidget);
    expect(b.rootRequests, ['s1']);
    expect(b.dirRequests, ['cwd|']);
  });

  testWidgets('同名同分支顺序号：字段/列表/面包屑统一展示名（不双后缀）', (tester) async {
    final b = _Backend(roots: [
      {'id': 'cwd', 'name': 'dup', 'kind': 'cwd', 'current': true, 'detached': false, 'branch': 'main'},
      {'id': 'r-dup2', 'name': 'dup', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'main'},
      {'id': 'r-dup3', 'name': 'dup', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'dev'},
      {'id': 'r-det', 'name': 'dup', 'kind': 'linked', 'current': false, 'detached': true},
    ]);
    b.listings['r-dup2|'] = (dirs: [], files: ['two.txt']);
    b.listings['r-det|'] = (dirs: [], files: ['det.txt']);
    await _pump(tester, b);
    expect(
      find.descendant(
        of: find.byKey(const Key('sf-root-switcher')),
        matching: find.text('dup'),
      ),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    final panel = find.byKey(const Key('sf-root-panel'));
    expect(find.descendant(of: panel, matching: find.text('dup (2)')), findsOneWidget);
    // 首个根 dup + 不同分支的第三个根 dup + 游离同名 dup（均不编号）。
    expect(find.descendant(of: panel, matching: find.text('dup')), findsNWidgets(3), reason: '同名不同分支/游离不追加后缀');
    expect(find.text('dup (2) (2)'), findsNothing, reason: '不得双后缀');

    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-dup2')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-panel')), findsNothing);
    expect(find.text('dup (2)'), findsNWidgets(2), reason: '字段 + 面包屑首项均显示所选根展示名');
    expect(
      find.descendant(
        of: find.byKey(const Key('sf-crumb-')),
        matching: find.text('dup (2)'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('320px + 1.5×/2.0× + 多根展开/长名：无溢出；深色/英文文案正确', (tester) async {
    final longName = 'very-long-worktree-name-for-mobile-checkout-root';
    final b = _Backend(roots: [
      {'id': 'cwd', 'name': 'work', 'kind': 'cwd', 'current': true, 'detached': false, 'branch': 'main'},
      {'id': 'r-1', 'name': longName, 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'feature/a-very-long-branch-name'},
      {'id': 'r-2', 'name': 'wt2', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'b2'},
      {'id': 'r-3', 'name': 'wt3', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'b3'},
      {'id': 'r-4', 'name': 'wt4', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'b4'},
      {'id': 'r-5', 'name': 'wt5', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'b5'},
      {'id': 'r-6', 'name': 'wt6', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'b6'},
    ]);
    b.listings['r-1|'] = (dirs: [], files: ['x.txt']);
    await _pump(
      tester,
      b,
      size: const Size(320, 640),
      textScale: 1.5,
      theme: DshTheme.light(),
    );
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-panel')), findsOneWidget);
    expect(tester.takeException(), isNull, reason: '320 + 1.5x 展开无 RenderFlex 溢出');
    // 面板限高约屏高 50%，内部可滚动。
    final panelSize = tester.getSize(find.byKey(const Key('sf-root-panel')));
    expect(panelSize.height, lessThanOrEqualTo(640 * 0.5 + 64));

    await tester.pumpWidget(const SizedBox());
    await _pump(
      tester,
      b,
      size: const Size(320, 640),
      textScale: 2.0,
      theme: DshTheme.dark(),
    );
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-panel')), findsOneWidget);
    expect(find.text('当前'), findsWidgets);
    expect(tester.takeException(), isNull, reason: '320 + 2.0x + 深色 展开无溢出');

    // 切到非当前根：只读提示 + 深色下英文文案。
    L10n.lang = 'en';
    await tester.pumpWidget(const SizedBox());
    await _pump(
      tester,
      b,
      size: const Size(320, 640),
      textScale: 1.5,
      theme: DshTheme.dark(),
    );
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.text('Current'), findsWidgets);
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-1')));
    await tester.pumpAndSettle();
    expect(
      find.text(
        'Viewing this checkout only; the session working directory is still work.',
      ),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('英文回退错误条 + 重试 + Detached HEAD，320 无溢出', (tester) async {
    L10n.lang = 'en';
    final b = _Backend();
    await _pump(
      tester,
      b,
      size: const Size(320, 640),
      textScale: 1.5,
    );
    b.roots = b.roots.where((r) => r['id'] != 'r-linked').toList();
    b.dirFailures['r-linked|'] = _json({'error': 'file-root-unavailable'}, 404);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    expect(find.text('Detached HEAD'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();
    expect(
      find.text(
        'The checkout "linked-wt" is no longer available; back to the session directory',
      ),
      findsOneWidget,
    );
    expect(find.text('Retry'), findsOneWidget);
    expect(find.text('Current'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('刷新保持所选根；离开再打开不记忆（默认回到会话目录）', (tester) async {
    final b = _Backend();
    final c = await _pump(tester, b);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();
    expect(c.selectedRootId, 'r-linked');

    final rootsBefore = b.rootRequests.length;
    await tester.tap(find.byKey(const Key('sf-refresh')));
    await tester.pumpAndSettle();
    expect(b.rootRequests.length, rootsBefore + 1);
    expect(c.selectedRootId, 'r-linked');
    expect(find.text('linked-wt'), findsNWidgets(2));
    expect(find.byKey(const Key('sf-root-hint')), findsOneWidget);

    // 离开页面再进入（新控制器）：默认回到当前会话目录根，不记忆选择。
    await tester.pumpWidget(const SizedBox());
    final c2 = await _pump(tester, b);
    expect(c2.selectedRootId, 'cwd');
    expect(find.text('当前'), findsOneWidget);
    expect(find.byKey(const Key('sf-root-hint')), findsNothing);
  });

  testWidgets('选择模式：非当前根返回检出相对路径（文字+图片）；cwd 根保留绝对路径', (tester) async {
    final b = _Backend();
    final nav = GlobalKey<NavigatorState>();
    String? picked;
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: nav,
        theme: DshTheme.light(),
        home: const Scaffold(body: Center(child: Text('宿主页'))),
      ),
    );
    final store = _store();
    final c = SessionFilesController(store: store, sessionId: 's1', apiClient: b.api);
    addTearDown(c.dispose);
    final gitApi = HistoryGitApi();
    unawaited(
      nav.currentState!
          .push<String?>(
            MaterialPageRoute<String?>(
              builder: (_) => SessionFilesScreen(
                store: store,
                sessionId: 's1',
                controller: c,
                apiClient: b.api,
                selectionMode: true,
                gitReadApi: gitApi,
              ),
            ),
          )
          .then((value) => picked = value),
    );
    await tester.pumpAndSettle();

    // 切到关联检出根，选择文字文件 → 返回检出相对路径。
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('sf-file-hello.txt')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('sf-history')));
    await tester.pumpAndSettle();
    expect(picked, 'hello.txt');
    expect(find.text('宿主页'), findsOneWidget);
    expect(b.fileRequests.last, 'r-linked|hello.txt');

    // 再次进入：cwd 根选择文字文件 → 保留 cwd 绝对路径（宿主转仓库相对）。
    picked = null;
    final c2 = SessionFilesController(store: store, sessionId: 's1', apiClient: b.api);
    addTearDown(c2.dispose);
    unawaited(
      nav.currentState!
          .push<String?>(
            MaterialPageRoute<String?>(
              builder: (_) => SessionFilesScreen(
                store: store,
                sessionId: 's1',
                controller: c2,
                apiClient: b.api,
                selectionMode: true,
                gitReadApi: gitApi,
              ),
            ),
          )
          .then((value) => picked = value),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('sf-file-README.md')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('sf-history')));
    await tester.pumpAndSettle();
    expect(picked, '/work/README.md');

    // 第三次：切到 r-linked 选图片 → 返回根内相对路径（图片查看器 selectResult 同规则）。
    picked = null;
    final c3 = SessionFilesController(store: store, sessionId: 's1', apiClient: b.api);
    addTearDown(c3.dispose);
    unawaited(
      nav.currentState!
          .push<String?>(
            MaterialPageRoute<String?>(
              builder: (_) => SessionFilesScreen(
                store: store,
                sessionId: 's1',
                controller: c3,
                apiClient: b.api,
                selectionMode: true,
                gitReadApi: gitApi,
              ),
            ),
          )
          .then((value) => picked = value),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('sf-file-pic.png')));
    await tester.pumpAndSettle();
    expect(find.byType(SessionImagePreviewScreen), findsOneWidget);
    expect(b.imageRequests.last, (rootId: 'r-linked', path: 'pic.png'));
    expect(b.imageRequests.any((r) => r.rootId == '' && r.path == ''), isFalse);
    await tester.tap(find.byKey(const Key('sf-image-select')));
    await tester.pumpAndSettle();
    expect(picked, 'pic.png');
  });

  testWidgets('图片预览页根失：通知父页回退会话目录顶层 + 提示，绝不重放图片', (tester) async {
    final b = _Backend();
    final c = await _pump(tester, b);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();

    // 服务端移除根：图片请求返回 file-root-unavailable。
    b.roots = b.roots.where((r) => r['id'] != 'r-linked').toList();
    b.imageFailures['r-linked|pic.png'] =
        _json({'error': 'file-root-unavailable'}, 404);
    await tester.tap(find.byKey(const Key('sf-file-pic.png')));
    await tester.pumpAndSettle();
    expect(find.byType(SessionImagePreviewScreen), findsOneWidget);
    expect(b.imageRequests.last, (rootId: 'r-linked', path: 'pic.png'));
    expect(c.selectedRootId, 'cwd');
    expect(c.rootNoticeName, 'linked-wt');
    expect(c.currentRelativePath, '');
    // 返回父页：显示会话目录顶层 + 错误条；未把图片重放到 cwd。
    expect(b.imageRequests.where((r) => r.rootId == 'cwd').isEmpty, isTrue);
    await tester.tap(find.byKey(const Key('sf-image-close')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-root-fallback')), findsOneWidget);
    expect(find.text('README.md'), findsOneWidget);
    expect(find.text('“linked-wt”已不可用，已回到会话目录'), findsOneWidget);
  });

  testWidgets('下载：列表与预览下载按所选根坐标请求 /api/session-files（不回落旧端点/绝对路径）', (tester) async {
    final b = _Backend();
    final temp = Directory.systemTemp.createTempSync('issue233-wdl-');
    addTearDown(() => temp.deleteSync(recursive: true));
    final downloads = ResumableDownloads(Directory('${temp.path}/dl'), b.api);
    final downloader = SessionFileDownloadController(
      api: b.api,
      sessionId: 's1',
      root: '/work',
      downloads: downloads,
      saveFile: (file, name) async => '/saved/$name',
      downloadClient: b.client,
    );
    addTearDown(downloader.dispose);
    await _pump(tester, b, downloader: downloader);
    await tester.tap(find.byKey(const Key('sf-root-switcher')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sf-root-option-r-linked')));
    await tester.pumpAndSettle();

    await tester.runAsync(() async {
      await tester.tap(find.byKey(const ValueKey('sf-download-hello.txt')));
      await Future<void>.delayed(const Duration(milliseconds: 250));
    });
    for (var i = 0; i < 20; i++) {
      await tester.pump(const Duration(milliseconds: 40));
    }
    expect(b.downloadRequests, isNotEmpty);
    expect(b.downloadRequests.last.path, '/m/api/session-files');
    expect(b.downloadRequests.last.queryParameters, {
      'sessionId': 's1',
      'rootId': 'r-linked',
      'path': 'hello.txt',
    });
    expect(b.downloadRequests.any((u) => u.path == '/m/api/files'), isFalse);
    expect(downloader.phase, SessionFileDownloadPhase.done);
    expect(downloader.isCurrentRoot('r-linked', 'hello.txt'), isTrue);
    expect(find.text('下载完成'), findsOneWidget);
    await tester.tap(find.text('关闭'));
    await tester.pumpAndSettle();

    // 预览页下载同样按所选根坐标（previewTarget 冻结 rootId+相对路径）。
    await tester.tap(find.byKey(const Key('sf-file-hello.txt')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sf-preview')), findsOneWidget);
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('sf-download')));
      await Future<void>.delayed(const Duration(milliseconds: 250));
    });
    for (var i = 0; i < 20; i++) {
      await tester.pump(const Duration(milliseconds: 40));
    }
    expect(b.downloadRequests.last.path, '/m/api/session-files');
    expect(b.downloadRequests.last.queryParameters, {
      'sessionId': 's1',
      'rootId': 'r-linked',
      'path': 'hello.txt',
    });
    expect(b.downloadRequests.any((u) => u.path == '/m/api/files'), isFalse);
    if (find.text('关闭').evaluate().isNotEmpty) {
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
    }
  });
}
