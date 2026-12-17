// GitLab #233：SessionFilesController 关联检出读链/根切换/回退/迟到响应。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/session_files_controller.dart';
import 'package:dsh_mobile_app/session_files_logic.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

http.Response _json(Map<String, dynamic> body, [int status = 200]) =>
    http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

class _Backend {
  _Backend({this.checkoutRoots = true, this.sessionRelative = true}) {
    api = Api(client: MockClient(_handle))
      ..baseUrl = 'http://sf233.test'
      ..path = '/m'
      ..token = ''
      ..sessionRelativeFilesSupported = sessionRelative
      ..filesImagePreviewSupported = true
      ..checkoutRootsSupported = checkoutRoots;
  }

  bool checkoutRoots;
  bool sessionRelative;
  late final Api api;

  List<Map<String, dynamic>> roots = [
    {'id': 'cwd', 'name': 'work', 'kind': 'cwd', 'current': true, 'detached': false, 'branch': 'main'},
    {'id': 'r-linked', 'name': 'linked-wt', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'feat/linked'},
    {'id': 'r-detached', 'name': 'detached-wt', 'kind': 'linked', 'current': false, 'detached': true},
  ];

  final Map<String, ({List<String> dirs, List<String> files})> listings = {
    'cwd|': (dirs: ['src'], files: ['README.md']),
    'cwd|src': (dirs: [], files: ['main.dart']),
    'r-linked|': (dirs: ['lib'], files: ['hello.txt']),
    'r-linked|lib': (dirs: [], files: ['lib.dart']),
    'r-detached|': (dirs: [], files: ['detached.txt']),
    '/work': (dirs: ['src'], files: ['README.md']),
    '/work/src': (dirs: [], files: ['main.dart']),
  };

  final Map<String, String> contents = {
    'cwd|README.md': 'root readme\n',
    'cwd|src/main.dart': 'void main() {}\n',
    'r-linked|hello.txt': 'linked hello\n',
    'r-linked|lib/lib.dart': 'lib code\n',
    'r-detached|detached.txt': 'detached content\n',
  };

  bool failRoots = false;
  final Map<String, http.Response> dirFailures = {};
  final Map<String, http.Response> fileFailures = {};
  final Map<String, Completer<void>> dirGates = {};
  final List<String> rootRequests = [];
  final List<String> dirRequests = [];
  final List<String> fileRequests = [];
  final List<String> legacyDirRequests = [];
  final List<String> legacyFileRequests = [];

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    final q = request.url.queryParameters;
    if (path == '/m/api/file-roots') {
      rootRequests.add(q['sessionId'] ?? '');
      if (failRoots) {
        return _json({'error': 'internal'}, 500);
      }
      return _json({'ok': true, 'roots': roots});
    }
    if (path == '/m/api/session-directories') {
      final key = '${q['rootId']}|${q['path'] ?? ''}';
      dirRequests.add(key);
      final gate = dirGates[key];
      if (gate != null) await gate.future;
      final failure = dirFailures[key];
      if (failure != null) return failure;
      final listing = listings[key];
      if (listing == null) {
        return _json({'error': 'directory-not-found'}, 404);
      }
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
      final failure = fileFailures[key];
      if (failure != null) return failure;
      final body = contents[key];
      if (body == null) return _json({'error': 'file-not-found'}, 404);
      return http.Response.bytes(utf8.encode(body), 200, headers: {
        'content-type': 'text/plain; charset=utf-8',
        'etag': '"e-$key"',
      });
    }
    if (path == '/m/api/directories') {
      final dir = q['path'] ?? '';
      legacyDirRequests.add(dir);
      final listing = listings[dir];
      if (listing == null) return _json({'error': 'directory-unreadable'}, 400);
      return _json({'ok': true, 'path': dir, 'dirs': listing.dirs, 'files': listing.files});
    }
    if (path == '/m/api/files') {
      final rel = q['path'] ?? '';
      legacyFileRequests.add(rel);
      final abs = rel.startsWith('/') ? rel : '/work/$rel';
      final body = contents['cwd|${relativePathWithinRoot('/work', abs) ?? ''}'];
      if (body == null) return http.Response('not found', 404);
      return http.Response.bytes(utf8.encode(body), 200, headers: {
        'content-type': 'text/plain; charset=utf-8',
      });
    }
    return _json({'error': 'unexpected ${request.url}'}, 500);
  }
}

AppStore _store({String sessionId = 's1', String cwd = '/work'}) {
  final store = AppStore();
  store.sessions = [Session(id: sessionId, title: 'S', cwd: cwd, createdAt: 1)];
  return store;
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('多根打开：默认当前根 cwd，走新端点，不探测旧端点', () async {
    final b = _Backend();
    final store = _store();
    final c = SessionFilesController(store: store, sessionId: 's1', apiClient: b.api);
    await c.open();

    expect(c.checkoutMode, isTrue);
    expect(b.rootRequests, ['s1']);
    expect(b.dirRequests, ['cwd|']);
    expect(b.legacyDirRequests, isEmpty);
    expect(c.selectedRootId, 'cwd');
    expect(c.showRootSwitcher, isTrue);
    expect(c.selectedRootLabel, 'work');
    expect(c.isViewingNonCurrentRoot, isFalse);
    expect(c.currentRelativePath, '');
    expect(c.atRoot, isTrue);
    expect(c.files, ['README.md']);
    expect(c.dirs, ['src']);
    expect(c.breadcrumbs.first.label, 'work');
    expect(c.breadcrumbs.first.path, '');
  });

  test('切换非当前根：回到所选根顶层；只读提示与历史/选择路径映射', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();

    await c.selectRoot('r-linked');
    expect(b.dirRequests.last, 'r-linked|');
    expect(c.selectedRootId, 'r-linked');
    expect(c.currentRelativePath, '');
    expect(c.selectedRootLabel, 'linked-wt');
    expect(c.isViewingNonCurrentRoot, isTrue);
    expect(c.currentRootLabel, 'work');
    expect(c.files, ['hello.txt']);
    expect(c.breadcrumbs.first.label, 'linked-wt');
    expect(c.breadcrumbs.first.path, '');

    await c.openFile('hello.txt');
    expect(b.fileRequests.last, 'r-linked|hello.txt');
    expect(b.legacyFileRequests, isEmpty);
    expect(c.stage, BrowseStage.preview);
    expect(c.previewPath, 'hello.txt');
    expect((c.preview! as PreviewText).text, 'linked hello\n');
    // main/linked 根：返回检出相对路径（不返回绝对路径）。
    expect(c.historyPathForPreview(), 'hello.txt');
    expect(c.selectionTargetForRelative('hello.txt')!.historyPath, 'hello.txt');

    await c.closePreview();
    expect(c.stage, BrowseStage.listing);
    expect(c.currentRelativePath, '');

    // 切回 cwd：恢复当前态与原有 cwd 绝对路径转换。
    await c.selectRoot('cwd');
    expect(c.isViewingNonCurrentRoot, isFalse);
    expect(c.selectedRootId, 'cwd');
    await c.openFile('README.md');
    expect(b.fileRequests.last, 'cwd|README.md');
    expect(c.historyPathForPreview(), '/work/README.md');
    expect(c.selectionTargetForRelative('README.md')!.historyPath, '/work/README.md');
  });

  test('根内下钻/上级/面包屑跳转全部使用根相对坐标', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    await c.selectRoot('r-linked');

    await c.openDir('lib');
    expect(b.dirRequests.last, 'r-linked|lib');
    expect(c.currentRelativePath, 'lib');
    expect(c.atRoot, isFalse);
    expect(c.files, ['lib.dart']);
    expect(c.breadcrumbs.map((e) => e.label).toList(), ['linked-wt', 'lib']);
    expect(c.breadcrumbs.map((e) => e.path).toList(), ['', 'lib']);

    await c.openFile('lib.dart');
    expect(b.fileRequests.last, 'r-linked|lib/lib.dart');
    expect(c.previewPath, 'lib/lib.dart');
    expect(c.currentRelativePath, 'lib', reason: '预览时父目录坐标保持');

    await c.closePreview();
    expect(c.currentRelativePath, 'lib');
    expect(c.stage, BrowseStage.listing);

    await c.jumpTo('');
    expect(b.dirRequests.last, 'r-linked|');
    await c.openDir('lib');
    await c.goUp();
    expect(c.currentRelativePath, '');
    final before = b.dirRequests.length;
    await c.goUp();
    expect(b.dirRequests.length, before, reason: '根顶层不再上钻');
  });

  test('刷新保持所选根与相对目录；预览刷新绑定原根；根列表失败保留旧列表', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    await c.selectRoot('r-linked');
    await c.openDir('lib');
    await c.refresh();
    expect(b.dirRequests.last, 'r-linked|lib');
    expect(c.selectedRootId, 'r-linked');
    expect(c.currentRelativePath, 'lib');
    expect(c.stage, BrowseStage.listing);

    // 预览中刷新：仍向原根重取同一文件。
    await c.openFile('lib.dart');
    expect(c.stage, BrowseStage.preview);
    await c.refresh();
    expect(b.fileRequests.last, 'r-linked|lib/lib.dart');
    expect(b.dirRequests.last, 'r-linked|lib');
    expect(c.stage, BrowseStage.preview);
    expect(c.selectedRootId, 'r-linked');
    expect(c.previewPath, 'lib/lib.dart');

    // 根列表获取失败：保留旧根列表与选择，刷新当前目录成功、不新增错误条。
    b.failRoots = true;
    await c.refresh();
    expect(c.roots.length, 3);
    expect(c.selectedRootId, 'r-linked');
    expect(c.rootNoticeName, isNull);
    expect(c.stage, BrowseStage.preview);
    expect(b.legacyDirRequests, isEmpty);
  });

  test('刷新时所选根消失：回退 cwd 顶层 + 提示一次 + 不自动跳回 + 重试清除', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    await c.selectRoot('r-linked');
    await c.openDir('lib');
    b.roots = b.roots.where((r) => r['id'] != 'r-linked').toList();
    b.listings.remove('r-linked|');
    await c.refresh();

    expect(c.selectedRootId, 'cwd');
    expect(c.currentRelativePath, '');
    expect(c.stage, BrowseStage.listing);
    expect(c.files, ['README.md']);
    expect(c.rootNoticeName, 'linked-wt');
    expect(c.roots.any((r) => r.id == 'r-linked'), isFalse);
    // 绝不把原文件重放到 cwd。
    expect(b.fileRequests.where((k) => k.startsWith('cwd|lib')).isEmpty, isTrue);

    // 重试：重拉根列表 + 重载 cwd；成功后清除错误条，不跳回失败根。
    final dirsBefore = b.dirRequests.length;
    await c.retryRootNotice();
    expect(b.dirRequests.sublist(dirsBefore), contains('cwd|'));
    expect(b.dirRequests.last, 'cwd|');
    expect(c.selectedRootId, 'cwd');
    expect(c.rootNoticeName, isNull);
    expect(c.isViewingNonCurrentRoot, isFalse);
  });

  test('切换时根已不可用：回退 cwd 顶层 + 错误条点名所选根；根列表移除失效根', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    // 控制器缓存里仍有 r-linked；服务端已移除该根。
    b.roots = b.roots.where((r) => r['id'] != 'r-linked').toList();
    b.dirFailures['r-linked|'] = _json({'error': 'file-root-unavailable'}, 404);
    await c.selectRoot('r-linked');

    expect(c.selectedRootId, 'cwd');
    expect(c.currentRelativePath, '');
    expect(c.rootNoticeName, 'linked-wt');
    expect(c.files, ['README.md']);
    expect(b.dirRequests.last, 'cwd|');
    expect(c.roots.any((r) => r.id == 'r-linked'), isFalse);
    expect(c.isViewingNonCurrentRoot, isFalse);
  });

  test('网络/5xx 切换失败：保留所选根与可重试错误，不回落 cwd', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    b.dirFailures['r-linked|'] = _json({'error': 'internal'}, 500);
    await c.selectRoot('r-linked');

    expect(c.selectedRootId, 'r-linked');
    expect(c.stage, BrowseStage.error);
    expect(c.errorReason, contains('无法读取目录'));
    expect(c.rootNoticeName, isNull);
    expect(c.dirs, isEmpty);
    expect(b.dirRequests.where((k) => k == 'cwd|').length, 1, reason: '只有初始 cwd 列表');

    b.dirFailures.clear();
    await c.retry();
    expect(c.selectedRootId, 'r-linked');
    expect(c.stage, BrowseStage.listing);
    expect(c.files, ['hello.txt']);
    expect(c.rootNoticeName, isNull);
  });

  test('预览中根失（404 file-root-unavailable）：清状态 → 回 cwd 顶层 + 提示，绝不重放文件', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    await c.selectRoot('r-linked');
    await c.openFile('hello.txt');
    expect(c.stage, BrowseStage.preview);

    b.roots = b.roots.where((r) => r['id'] != 'r-linked').toList();
    b.fileFailures['r-linked|hello.txt'] = _json({'error': 'file-root-unavailable'}, 404);
    final filesBefore = b.fileRequests.length;
    await c.refresh();

    expect(c.selectedRootId, 'cwd');
    expect(c.currentRelativePath, '');
    expect(c.stage, BrowseStage.listing);
    expect(c.files, ['README.md']);
    expect(c.rootNoticeName, 'linked-wt');
    expect(b.fileRequests.length, filesBefore, reason: '失根后绝不重放原文件');
    expect(b.fileRequests.any((k) => k.startsWith('cwd|hello.txt')), isFalse);
  });

  test('迟到响应被忽略（请求代号 + root/path 比对）', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    final gate = Completer<void>();
    b.dirGates['r-linked|'] = gate;
    final stale = c.selectRoot('r-linked');
    await pumpEventQueue();
    expect(c.selectedRootId, 'r-linked');
    expect(c.stage, BrowseStage.loading);

    await c.selectRoot('r-detached');
    expect(c.selectedRootId, 'r-detached');
    expect(c.files, ['detached.txt']);

    gate.complete();
    await stale;
    expect(c.selectedRootId, 'r-detached', reason: '迟到响应不得覆盖新选择');
    expect(c.files, ['detached.txt']);
    expect(c.currentRelativePath, '');
  });

  test('深链：只指向 cwd 根并先校验相对路径；非法值零请求', () async {
    final b = _Backend();
    final c = SessionFilesController(
      store: _store(),
      sessionId: 's1',
      apiClient: b.api,
      initialRelativePath: 'src/main.dart',
    );
    await c.open();
    expect(c.selectedRootId, 'cwd');
    expect(c.previewPath, 'src/main.dart');
    expect(c.currentRelativePath, 'src');
    expect(c.stage, BrowseStage.preview);
    expect(b.dirRequests, ['cwd|src']);
    expect(b.fileRequests, ['cwd|src/main.dart']);
    expect(b.legacyDirRequests, isEmpty);

    final b2 = _Backend();
    final c2 = SessionFilesController(
      store: _store(),
      sessionId: 's1',
      apiClient: b2.api,
      initialRelativePath: '../etc/passwd',
    );
    await c2.open();
    expect(c2.stage, BrowseStage.error);
    expect(b2.rootRequests, isEmpty);
    expect(b2.dirRequests, isEmpty);
    expect(b2.fileRequests, isEmpty);
  });

  test('根数 1↔>1：切换控件显隐随根列表变化', () async {
    final b = _Backend();
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    expect(c.showRootSwitcher, isTrue);
    b.roots = [b.roots.first];
    await c.refresh();
    expect(c.roots.length, 1);
    expect(c.showRootSwitcher, isFalse);
    expect(c.selectedRootId, 'cwd');
    // 根数回到 >1：再次刷新出现（并保持当前根）。
    b.roots = [
      b.roots.first,
      {'id': 'r-linked', 'name': 'linked-wt', 'kind': 'linked', 'current': false, 'detached': false, 'branch': 'feat/linked'},
    ];
    await c.refresh();
    expect(c.showRootSwitcher, isTrue);
    expect(c.selectedRootId, 'cwd');
  });

  test('能力位不完整（缺 sessionRelative）：不进入关联检出模式，保持旧协议', () async {
    final b = _Backend(checkoutRoots: true, sessionRelative: false);
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    expect(c.checkoutMode, isFalse);
    expect(b.rootRequests, isEmpty);
    expect(b.dirRequests, isEmpty);
    expect(b.legacyDirRequests, ['/work']);
    await c.openFile('README.md');
    expect(c.previewPath, '/work/README.md');
    expect(b.fileRequests, isEmpty);
    expect(b.legacyFileRequests, ['/work/README.md']);
  });

  test('旧宿主（无 checkoutRoots 能力位）：不请求 /file-roots，保持旧协议', () async {
    final b = _Backend(checkoutRoots: false);
    final c = SessionFilesController(store: _store(), sessionId: 's1', apiClient: b.api);
    await c.open();
    expect(c.checkoutMode, isFalse);
    expect(b.rootRequests, isEmpty);
    expect(b.dirRequests, isEmpty);
    expect(b.fileRequests, isEmpty);
    expect(b.legacyDirRequests, ['/work']);
    expect(c.selectedRootId, 'cwd');
    expect(c.showRootSwitcher, isFalse);
    expect(c.root, '/work');
    expect(c.currentPath, '/work');

    await c.openFile('README.md');
    expect(b.legacyFileRequests, ['README.md']);
    expect(c.previewPath, '/work/README.md');
    expect(c.historyPathForPreview(), '/work/README.md');
  });

  test('连接切换（能力位重置）后迟到响应作废；dispose 清空状态且不写 store/偏好', () async {
    final b = _Backend();
    final store = _store()..workspaces = [{'path': '/other', 'title': 'Other'}];
    await store.setWorkspace('/other');
    final beforeWorkspace = store.workspacePath;
    final beforeLang = store.language;
    final c = SessionFilesController(store: store, sessionId: 's1', apiClient: b.api);
    await c.open();

    final gate = Completer<void>();
    b.dirGates['r-linked|'] = gate;
    final pending = c.selectRoot('r-linked');
    await pumpEventQueue();
    // 连接重置：能力位清零（旧连接/旧宿主），迟到响应应被丢弃。
    b.api.resetCapabilities();
    gate.complete();
    await pending;
    expect(c.stage, BrowseStage.loading, reason: '能力位失效后旧响应不得落地');

    c.dispose();
    expect(c.roots, isEmpty);
    expect(c.rootsOpen, isFalse);
    expect(c.rootNoticeName, isNull);
    expect(c.previewPath, isEmpty);
    expect(c.dirs, isEmpty);
    expect(store.workspacePath, beforeWorkspace);
    expect(store.language, beforeLang);
  });
}
