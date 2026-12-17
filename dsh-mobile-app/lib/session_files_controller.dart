// 会话文件浏览的页面状态机。
//
// 职责：把「当前会话的工作目录 + 当前目录 + 目录内容 / 文件预览」组织成 UI
// 可渲染的状态，并把所有外部交互（列目录、取文件）收在这里，便于用假 Api 做
// widget 测试。
//
// 两种读链（GitLab #233）：
// - 旧宿主（无 `files.checkoutRoots`）：浏览根 = 会话 cwd（绝对路径），沿用旧
//   `/api/directories`、`/api/files` 协议；
// - 新宿主（`checkoutRoots && sessionRelative`）：浏览根 = 服务端发现的关联检出
//   根 `{rootId, relativePath}`（根内相对 POSIX 路径），走 `/api/file-roots`、
//   `/api/session-directories`、`/api/session-files` / `/api/session-image`；
//   客户端只透传根 id，不拼/不显示其它根的绝对路径，不回落旧端点。
//
// 作用域（见 ADR 0015）：只读文件浏览视图；不改变会话工作目录、Git 导航、全局
// 工作区筛选或本地/宿主偏好；离开页面即丢失根选择（不记忆）。
import 'package:flutter/foundation.dart';

import 'api.dart';
import 'file_info.dart';
import 'file_preview.dart';
import 'models.dart';
import 'session_file_roots.dart';
import 'session_files_logic.dart';
import 'store.dart';

/// 页面阶段。
enum BrowseStage {
  /// 正在加载目录或文件。
  loading,

  /// 显示目录内容。
  listing,

  /// 显示文件内容预览。
  preview,

  /// 无法浏览（拿不到会话工作目录，或读取失败）。
  error,
}

class SessionFilesController extends ChangeNotifier {
  /// [apiClient] 只为测试注入；生产必须走全局 [api] 单例（与 chat_screen 的
  /// `_api` 同一约定）。
  ///
  /// 不能写 `apiClient ?? Api()`：`Api` 的 `baseUrl` 默认是空串，要由启动流程从
  /// SharedPreferences 载入。新建实例会得到没有 host 的 URL，请求直接抛
  /// 「no host specified in url」——真机上表现为「无法读取目录」。
  SessionFilesController({
    required this.store,
    required this.sessionId,
    Api? apiClient,
    this.initialRelativePath,
  }) : _api = apiClient ?? api;

  final AppStore store;

  /// 本页绑定的会话；浏览根由它的工作目录决定。
  final String sessionId;

  /// issue #67：从工具卡路径进入时的初始 cwd 相对路径（可空）。
  ///
  /// `open()` 在解析出会话工作目录后消费它：先过客户端词法校验与 `isWithinRoot`，
  /// 再把 `currentPath` 设为该文件的**父目录**并复用 [openFile] 的预览链路。
  /// 不构造任意绝对路径、不新增端点；非法值 fail-closed（零请求）。
  /// GitLab #233：关联检出协议下仍只指向 cwd 根（`rootId = 当前根` + 根内相对路径）。
  final String? initialRelativePath;

  final Api _api;

  /// 本页实际使用的 Api 实例（生产是全局 [api]；测试可注入假服务端）。
  ///
  /// issue #97：预览页「下载」复用同一实例，测试注入的 MockClient 才能覆盖保存链路。
  Api get apiClient => _api;

  BrowseStage stage = BrowseStage.loading;

  /// 浏览根（会话工作目录绝对路径）；确定后不再变化。旧协议用它做路径坐标与根栏显示；
  /// 新协议只用于 cwd 根的展示/旧 cwd 断点恢复，不作为非 cwd 根的请求路径。
  String root = '';

  /// 旧协议：当前目录绝对路径；旧协议测试/兼容使用。
  String currentPath = '';

  /// 服务端路径分隔符，首次列举后确定（新协议恒为 `/`）。
  String sep = '/';

  /// 最近一次成功列举的目录内容（用于刷新失败时保留旧内容）。
  List<String> dirs = const [];
  List<String> files = const [];

  /// 因渲染上限被隐藏的条目数（0 表示全部展示）。
  int hiddenCount = 0;

  /// 目录条目总数。
  int totalEntries = 0;

  /// 预览中的文件：旧协议为绝对路径；新协议为根内相对路径。
  String previewPath = '';
  PreviewVerdict? preview;

  /// issue #97：不可预览时的文件信息（类型/大小/mtime/前 64 字节），供文件信息卡
  /// 展示；可预览（文本）时为 null。
  FileInfoData? previewInfo;

  /// 预览文件名（下载保存用）。
  String get previewName => _basename(previewPath);

  /// 错误原因；`stage == BrowseStage.error` 时有效。
  String errorReason = '';

  /// 最近一次成功取数的时间（刷新失败时 UI 用它标注陈旧）。
  DateTime? lastLoadedAt;

  // ── GitLab #233：关联检出根状态（仅 `checkoutMode` 生效） ──

  bool _checkoutMode = false;

  /// 是否处于关联检出读链（能力位 `checkoutRoots` 与 `sessionRelative` 同时存在）。
  bool get checkoutMode => _checkoutMode;

  /// 服务端最近一次返回的根列表（顺序即展示顺序；不回传其它根绝对路径）。
  List<FileRoot> roots = const [];
  List<String> _rootLabels = const [];

  /// 根展示名（与服务端顺序一致；同名同分支/游离按顺序追加 ` (2)` 等）。
  List<String> get rootLabels => _rootLabels;

  /// 正在查看的根 id（默认当前会话目录根）。
  String selectedRootId = cwdRootId;

  /// 当前目录在所选根内的相对 POSIX 路径（根顶层为空串）。
  String currentRelativePath = '';

  /// 根列表内联面板是否展开。
  bool rootsOpen = false;

  /// 所选根不可用回退后的错误条根名（null = 不显示）；只影响展示，不改会话 cwd。
  String? rootNoticeName;

  int _epoch = 0;
  bool _disposed = false;

  /// 当前会话目录所在根的 id（`current == true`；无则首个根；空列表回退保留字 `cwd`）。
  String get currentRootId {
    for (final r in roots) {
      if (r.current) return r.id;
    }
    return roots.isNotEmpty ? roots.first.id : cwdRootId;
  }

  /// 当前查看的根（根列表未加载或失效时为 null）。
  FileRoot? get selectedRoot => _findRoot(selectedRootId);

  /// 多根时才显示切换控件（单根/无根/旧宿主保持现有根栏）。
  bool get showRootSwitcher => _checkoutMode && roots.length > 1;

  bool get _hasCurrentRoot => roots.any((r) => r.current);

  /// 正在查看非当前会话目录根（用于只读提示）；无 `current` 根（契约违例）时不提示。
  bool get isViewingNonCurrentRoot {
    if (!_checkoutMode || !_hasCurrentRoot) return false;
    final selected = selectedRoot;
    return selected != null && !selected.current;
  }

  /// 查看中的根展示名（用于切换字段等）。
  String get selectedRootLabel => rootLabelFor(selectedRootId);

  /// 当前会话目录根的展示名（只读提示点名用）。
  String get currentRootLabel => rootLabelFor(currentRootId);

  /// 某个根 id 的展示名；未命中时回退空名防御（不回显 id/路径）。
  String rootLabelFor(String rootId) {
    final index = roots.indexWhere((r) => r.id == rootId);
    if (index >= 0 && index < _rootLabels.length) return _rootLabels[index];
    if (rootId == cwdRootId) {
      final name = _rootLabel();
      return name.isEmpty ? '—' : name;
    }
    return '—';
  }

  /// 面包屑：旧协议从会话工作目录开始；新协议首项为所选根展示名、路径为根内相对路径。
  List<({String label, String path})> get breadcrumbs {
    if (_checkoutMode) {
      final crumbs = <({String label, String path})>[
        (label: selectedRootLabel.isEmpty ? '—' : selectedRootLabel, path: ''),
      ];
      if (currentRelativePath.isNotEmpty) {
        var acc = '';
        for (final part in currentRelativePath.split('/')) {
          if (part.isEmpty) continue;
          acc = acc.isEmpty ? part : '$acc/$part';
          crumbs.add((label: part, path: acc));
        }
      }
      return crumbs;
    }
    final all = browseBreadcrumbs(currentPath, sep);
    // 裁掉根之前的部分：面包屑第一项固定是会话工作目录。
    final rootIdx = all.indexWhere((c) => _samePath(c.path, root));
    if (rootIdx < 0) {
      // 根路径与切分结果不完全一致时，退化为「根 + 相对段」
      final rel = _relativeToRoot(currentPath);
      final crumbs = <({String label, String path})>[
        (label: _rootLabel(), path: root),
      ];
      if (rel.isNotEmpty) {
        var acc = root;
        for (final part in rel.split(sep).where((e) => e.isNotEmpty)) {
          acc = joinBrowsePath(acc, part, sep);
          crumbs.add((label: part, path: acc));
        }
      }
      return crumbs;
    }
    return [(label: _rootLabel(), path: root), ...all.sublist(rootIdx + 1)];
  }

  /// 是否位于浏览根（不允许再向上）。
  bool get atRoot =>
      _checkoutMode ? currentRelativePath.isEmpty : _samePath(currentPath, root);

  /// 打开页面：解析本会话的工作目录并加载。
  ///
  /// 拿不到工作目录就不浏览——不退回全局选中工作区，也不让用户在这里挑一个；
  /// 那会与「看当前会话的文件」这个语义分叉（见 ADR 0015）。
  /// issue #67：只有 **open()** 会消费构造时的 [initialRelativePath]；
  /// [openRelativeFile] 复用同一条 root 解析，但只打开显式传入的 relative。
  Future<void> open() async {
    if (!await _ensureRoot()) return;
    if (_checkoutMode) {
      await _openCheckout();
      return;
    }
    // issue #67：从工具卡深链进入时直接定位到文件预览，不先列 root（少一次请求）；
    // 非法 relative 由 _openResolvedRelative fail-closed（零请求）。
    final initial = initialRelativePath;
    if (initial != null && initial.isNotEmpty) {
      await _openResolvedRelative(initial);
      return;
    }
    await loadDir(root);
  }

  /// 解析会话工作目录（幂等；**只解析 root**，不加载目录、不消费 [initialRelativePath]）。
  ///
  /// reviewer P2：把「root 解析」与「initial 消费」分开，[openRelativeFile] 显式入口
  /// 才不会间接触发构造参数的目录/文件请求（只请求点击目标）。成功返回 true；
  /// 拿不到 cwd 时保持既有错误态并返回 false（不退回全局工作区）。
  Future<bool> _ensureRoot() async {
    if (root.isNotEmpty) {
      _checkoutMode = _api.checkoutRootsSupported && _api.sessionRelativeFilesSupported;
      if (_checkoutMode) sep = '/';
      return true;
    }
    var cwd = _sessionCwd();
    if (cwd == null || cwd.isEmpty) {
      // 会话列表可能尚未拉取（冷启动直达会话页）：补拉一次再判断。
      await store.refreshSessions(notify: false);
      cwd = _sessionCwd();
    }
    if (cwd == null || cwd.isEmpty) {
      stage = BrowseStage.error;
      errorReason = '这个会话没有工作目录，无法浏览文件';
      notifyListeners();
      return false;
    }
    root = cwd;
    currentPath = cwd;
    _checkoutMode = _api.checkoutRootsSupported && _api.sessionRelativeFilesSupported;
    if (_checkoutMode) sep = '/';
    return true;
  }

  /// 关联检出模式的首次加载：先校验词法相对路径（不合法零请求），再取根列表，
  /// 默认选中当前会话目录根；有初始相对路径时只打开 cwd 根内该文件。
  Future<void> _openCheckout() async {
    final initial = initialRelativePath;
    final normalizedInitial = (initial != null && initial.isNotEmpty)
        ? normalizeSessionRelativePath(initial)
        : null;
    if (initial != null && initial.isNotEmpty && normalizedInitial == null) {
      stage = BrowseStage.error;
      errorReason = '无法打开文件：路径不在文件浏览根内';
      notifyListeners();
      return;
    }
    final epoch = ++_epoch;
    await _fetchRootsIntoState(epoch);
    if (!_isActiveEpoch(epoch)) return;
    selectedRootId = currentRootId;
    if (normalizedInitial != null) {
      final parent = parentRelativePath(normalizedInitial);
      await _loadRelativeDir(parent, rootId: selectedRootId, epoch: epoch);
      if (!_isActiveEpoch(epoch)) return;
      if (stage == BrowseStage.listing) {
        await _openRelativeFileAt(selectedRootId, normalizedInitial);
      }
      return;
    }
    await _loadRelativeDir('', rootId: selectedRootId, epoch: epoch);
  }

  /// 拉取根列表（best effort）：失败保留旧根列表（首次为空 → 单根现状）、不加错误条。
  Future<void> _fetchRootsIntoState(int epoch) async {
    try {
      final list = await _api.fileRoots(sessionId);
      if (!_isActiveEpoch(epoch)) return;
      roots = list;
      _rootLabels = fileRootDisplayLabels(list);
    } catch (_) {
      // 旧宿主能力位缺失时不会走到这里；新宿主失败不阻塞文件浏览。
    }
  }

  FileRoot? _findRoot(String id) {
    for (final r in roots) {
      if (r.id == id) return r;
    }
    return null;
  }

  String _labelFrom(List<FileRoot> list, List<String> labels, String id) {
    final index = list.indexWhere((r) => r.id == id);
    if (index >= 0 && index < labels.length) return labels[index];
    return '—';
  }

  bool _isActiveEpoch(int epoch) => !_disposed && epoch == _epoch;

  /// 连接可切换：能力位被重置（旧连接/旧宿主）后，迟到的关联检出响应一律作废。
  bool get _capabilityActive =>
      _api.checkoutRootsSupported && _api.sessionRelativeFilesSupported;

  bool _isActiveLoad(int epoch, String rootId, String path) =>
      _isActiveEpoch(epoch) &&
      _capabilityActive &&
      selectedRootId == rootId &&
      currentRelativePath == path;

  bool _isActivePreview(int epoch, String rootId, String path) =>
      _isActiveEpoch(epoch) &&
      _capabilityActive &&
      selectedRootId == rootId &&
      previewPath == path;

  bool _isRootUnavailable(Object error) {
    if (error is! ApiException || error.status != 404) return false;
    return error.code == 'file-root-unavailable' ||
        error.code == 'workspace-not-found';
  }

  /// issue #67：按 **cwd 相对路径**直接打开文件预览（工具卡点击入口）。
  ///
  /// 这是 App 侧的唯一拼接点：路径必须通过 [resolveSessionRelativePath]（词法校验 +
  /// `isWithinRoot` 兜底）。非法值不发任何请求。
  ///
  /// reviewer P2：**显式传入的 [relative] 优先，且只请求它**。root 尚未解析时只走
  /// [_ensureRoot] 解析 root（不消费构造时的 [initialRelativePath]），随后直接打开
  /// 本次参数；绝不先读取构造参数指向的文件。
  Future<void> openRelativeFile(String relative) async {
    // 先做纯词法校验：非法值在发任何请求（包括 root 解析的根目录列举）之前 fail-closed。
    if (normalizeSessionRelativePath(relative) == null) {
      stage = BrowseStage.error;
      errorReason = '无法打开文件：路径不在会话工作目录内';
      notifyListeners();
      return;
    }
    // 只解析 root；不消费 initialRelativePath，也不读取它的目标。
    if (!await _ensureRoot()) return;
    if (_checkoutMode) {
      final normalized = normalizeSessionRelativePath(relative)!;
      final epoch = ++_epoch;
      await _fetchRootsIntoState(epoch);
      if (!_isActiveEpoch(epoch)) return;
      selectedRootId = currentRootId;
      final parent = parentRelativePath(normalized);
      await _loadRelativeDir(parent, rootId: selectedRootId, epoch: epoch);
      if (!_isActiveEpoch(epoch)) return;
      if (stage == BrowseStage.listing) {
        await _openRelativeFileAt(selectedRootId, normalized);
      }
      return;
    }
    await _openResolvedRelative(relative);
  }

  /// 已解析 root 后的相对路径预览（旧协议）：父目录 → `/files`（preview 路径的父目录必须
  /// 成为 `currentPath`，否则 [refresh] 用 `currentPath + basename` 重取会取错嵌套文件）。
  Future<void> _openResolvedRelative(String relative) async {
    final pathSep = _inferredSep();
    final path = resolveSessionRelativePath(root, relative, sep: pathSep);
    if (path == null) {
      stage = BrowseStage.error;
      errorReason = '无法打开文件：路径不在会话工作目录内';
      notifyListeners();
      return;
    }
    sep = pathSep;
    final parent = parentBrowsePath(path, sep);
    await loadDir(isWithinRoot(root, parent) ? parent : root);
    // 目录加载失败时不发 /files（避免在错误页上再做一次无意义的文件请求）。
    if (stage == BrowseStage.listing) {
      await openFile(_basename(path));
    }
  }

  /// 首列目录前 `sep` 还是默认 `/`；root 是 Windows 形状时按既有启发式推断（对齐 loadDir）。
  String _inferredSep() {
    if (sep == '/' && root.contains('\\') && !root.contains('/')) return '\\';
    return sep;
  }

  /// 旧协议：加载某个目录（绝对路径，夹在会话 cwd 内）。新协议请走根内相对坐标。
  Future<void> loadDir(String path) async {
    // 夹在浏览根内：越界的请求直接拒绝，不发给服务端。
    if (root.isNotEmpty && !isWithinRoot(root, path)) {
      stage = BrowseStage.error;
      errorReason = '已到达会话工作目录，无法向上浏览';
      notifyListeners();
      return;
    }
    stage = BrowseStage.loading;
    notifyListeners();
    try {
      // 设置只影响会话文件浏览；目录选择器仍用默认（不显示隐藏条目）。
      final listing = await _api.directories(
        path,
        includeHidden: store.showHiddenFiles,
      );
      // 服务端只在「根视图」响应里带 sep，普通目录响应没有这个字段，
      // 因此不能靠它判断分隔符（目录选择器的 dirSepOf 也是同样思路）。
      if (listing.sep != null && listing.sep!.isNotEmpty) {
        sep = listing.sep!;
      } else if (sep == '/' && path.contains('\\')) {
        sep = '\\';
      }
      // 即使宿主返回 `.git`（旧 host / 第三方实现），客户端也绝不展示。
      final limited = limitDirEntries(
        withoutGitEntries(listing.dirs),
        withoutGitEntries(listing.files),
      );
      dirs = limited.dirs;
      files = limited.files;
      hiddenCount = limited.hiddenCount;
      totalEntries = limited.total;
      currentPath = path;
      preview = null;
      previewPath = '';
      previewInfo = null;
      lastLoadedAt = DateTime.now();
      stage = BrowseStage.listing;
    } catch (e) {
      // 保留旧内容：只改阶段与原因，不清空 dirs/files。
      stage = BrowseStage.error;
      errorReason = '无法读取目录：${_short(e)}';
    }
    notifyListeners();
  }

  /// 新协议：加载根内相对目录（`rootId` 默认当前所选根；顶层 `path == ''`）。
  ///
  /// 请求开始即写入「预期 root/path」并携带请求代号；响应返回后按
  /// `收敛代 + 当前选中根 + 当前相对路径` 比对，迟到的旧响应一律忽略。
  Future<void> _loadRelativeDir(
    String path, {
    String? rootId,
    int? epoch,
    String? fallbackNoticeName,
  }) async {
    final requestRoot = rootId ?? selectedRootId;
    final requestPath = path;
    final useEpoch = epoch ?? ++_epoch;
    if (requestPath.isNotEmpty &&
        normalizeSessionRelativePath(requestPath) == null) {
      stage = BrowseStage.error;
      errorReason = '无法读取目录：路径不在文件浏览根内';
      notifyListeners();
      return;
    }
    selectedRootId = requestRoot;
    currentRelativePath = requestPath;
    preview = null;
    previewPath = '';
    previewInfo = null;
    stage = BrowseStage.loading;
    notifyListeners();
    try {
      final listing = await _api.sessionDirectories(
        sessionId: sessionId,
        rootId: requestRoot,
        path: requestPath,
        includeHidden: store.showHiddenFiles,
      );
      if (!_isActiveLoad(useEpoch, requestRoot, requestPath)) return;
      final limited = limitDirEntries(
        withoutGitEntries(listing.dirs),
        withoutGitEntries(listing.files),
      );
      dirs = limited.dirs;
      files = limited.files;
      hiddenCount = limited.hiddenCount;
      totalEntries = limited.total;
      lastLoadedAt = DateTime.now();
      rootNoticeName = fallbackNoticeName;
      stage = BrowseStage.listing;
    } catch (e) {
      if (!_isActiveLoad(useEpoch, requestRoot, requestPath)) return;
      if (_isRootUnavailable(e) && requestRoot != currentRootId) {
        final failedLabel = rootLabelFor(requestRoot);
        await _fallbackToCwd(
          failedRootId: requestRoot,
          noticeLabel: failedLabel,
          epoch: useEpoch,
        );
        return;
      }
      // 非根失效（网络/5xx/普通错误）：保留已选根与已有内容，仅切错误阶段。
      stage = BrowseStage.error;
      errorReason = '无法读取目录：${_short(e)}';
      if (fallbackNoticeName != null) rootNoticeName = null;
    }
    notifyListeners();
  }

  /// 所选非 cwd 根不可用：清状态 → 刷新根列表（让失效根消失）→ 回退会话目录顶层并提示一次。
  /// 绝不重放失败根上的原文件；会话目录自身失败时走既有错误语义（不叠加回退提示条）。
  Future<void> _fallbackToCwd({
    required String failedRootId,
    required String noticeLabel,
    required int epoch,
  }) async {
    if (!_isActiveEpoch(epoch)) return;
    rootsOpen = false;
    selectedRootId = currentRootId;
    currentRelativePath = '';
    dirs = const [];
    files = const [];
    hiddenCount = 0;
    totalEntries = 0;
    preview = null;
    previewPath = '';
    previewInfo = null;
    await _fetchRootsIntoState(epoch);
    if (!_isActiveEpoch(epoch)) return;
    selectedRootId = currentRootId;
    await _loadRelativeDir(
      '',
      rootId: selectedRootId,
      epoch: epoch,
      fallbackNoticeName: noticeLabel,
    );
  }

  /// 进入子目录。
  Future<void> openDir(String name) async {
    if (!_checkoutMode) {
      await loadDir(joinBrowsePath(currentPath, name, sep));
      return;
    }
    final rel = joinRelativePath(currentRelativePath, name);
    if (normalizeSessionRelativePath(rel) == null) {
      stage = BrowseStage.error;
      errorReason = '无法读取目录：名称不合法';
      notifyListeners();
      return;
    }
    await _loadRelativeDir(rel);
  }

  /// 返回上一级；已在根则不动。
  Future<void> goUp() async {
    if (!_checkoutMode) {
      if (atRoot) return;
      final parent = parentBrowsePath(currentPath, sep);
      await loadDir(isWithinRoot(root, parent) ? parent : root);
      return;
    }
    if (atRoot) return;
    await _loadRelativeDir(parentRelativePath(currentRelativePath));
  }

  /// 跳到面包屑上的某一级（新协议路径为根内相对路径）。
  Future<void> jumpTo(String path) async {
    if (_checkoutMode) {
      await _loadRelativeDir(path);
      return;
    }
    await loadDir(path);
  }

  /// 打开文件预览。
  ///
  /// issue #97：预览判定统一走 [resolvePreviewVerdict]（与轮末文件预览页同一入口）；
  /// 不可预览时用同一份前缀响应构造 [previewInfo]，页面渲染文件信息卡。
  Future<void> openFile(String name) async {
    if (_checkoutMode) {
      final rel = joinRelativePath(currentRelativePath, name);
      if (normalizeSessionRelativePath(rel) == null) {
        stage = BrowseStage.error;
        errorReason = '无法打开文件：路径不在文件浏览根内';
        notifyListeners();
        return;
      }
      await _openRelativeFileAt(selectedRootId, rel);
      return;
    }
    final path = joinBrowsePath(currentPath, name, sep);
    // GitLab #16 能力协商：新服务端声明 files.sessionRelative 时用
    // sessionId + cwd 相对路径；旧服务端不认 sessionId，必须回退旧绝对路径契约，
    // 否则旧实现会从宿主 cwd 解析相对路径 → 404 或错文件。
    final sessionRelative = _api.sessionRelativeFilesSupported;
    final relative = sessionRelative ? relativePathWithinRoot(root, path) : null;
    if (sessionRelative && relative == null) {
      stage = BrowseStage.error;
      errorReason = '无法打开文件：路径不在会话工作目录内';
      notifyListeners();
      return;
    }
    stage = BrowseStage.loading;
    // 先发布 previewPath：加载态也要能显示 in-content 返回按钮与历史入口。
    previewPath = path;
    previewInfo = null;
    notifyListeners();
    try {
      final prefix = await _api.downloadFilePrefix(
        sessionRelative ? relative! : path,
        kPreviewByteLimit,
        sessionId: sessionRelative ? sessionId : null,
      );
      final verdict = await resolvePreviewVerdict(
        prefix.bytes,
        truncated: prefix.truncated,
      );
      preview = verdict;
      previewInfo = verdict is PreviewUnavailable
          ? FileInfoData.fromPrefix(
              name: _basename(path),
              displayPath: path,
              prefix: prefix,
              notice: previewUnavailableReason(verdict),
            )
          : null;
      previewPath = path;
      lastLoadedAt = DateTime.now();
      stage = BrowseStage.preview;
    } catch (e) {
      stage = BrowseStage.error;
      errorReason = '无法读取文件：${_short(e)}';
    }
    notifyListeners();
  }

  /// 新协议：打开 `rootId` 根内 `relative` 文件（坐标已由调用方限定在当前根）。
  Future<void> _openRelativeFileAt(
    String rootId,
    String relative, {
    int? epoch,
  }) async {
    final rel = normalizeSessionRelativePath(relative);
    if (rel == null) {
      stage = BrowseStage.error;
      errorReason = '无法打开文件：路径不在文件浏览根内';
      notifyListeners();
      return;
    }
    final useEpoch = epoch ?? ++_epoch;
    final requestRoot = rootId;
    selectedRootId = requestRoot;
    previewPath = rel;
    previewInfo = null;
    preview = null;
    stage = BrowseStage.loading;
    notifyListeners();
    try {
      final prefix = await _api.downloadFilePrefix(
        rel,
        kPreviewByteLimit,
        sessionId: sessionId,
        rootId: requestRoot,
      );
      if (!_isActivePreview(useEpoch, requestRoot, rel)) return;
      final verdict = await resolvePreviewVerdict(
        prefix.bytes,
        truncated: prefix.truncated,
      );
      if (!_isActivePreview(useEpoch, requestRoot, rel)) return;
      preview = verdict;
      previewInfo = verdict is PreviewUnavailable
          ? FileInfoData.fromPrefix(
              name: _basename(rel),
              displayPath: rel,
              prefix: prefix,
              notice: previewUnavailableReason(verdict),
            )
          : null;
      previewPath = rel;
      lastLoadedAt = DateTime.now();
      rootNoticeName = null;
      stage = BrowseStage.preview;
    } catch (e) {
      if (!_isActivePreview(useEpoch, requestRoot, rel)) return;
      if (_isRootUnavailable(e) && requestRoot != currentRootId) {
        final failedLabel = rootLabelFor(requestRoot);
        await _fallbackToCwd(
          failedRootId: requestRoot,
          noticeLabel: failedLabel,
          epoch: useEpoch,
        );
        return;
      }
      stage = BrowseStage.error;
      errorReason = '无法读取文件：${_short(e)}';
    }
    notifyListeners();
  }

  /// 从预览返回所在目录。
  Future<void> closePreview() async {
    preview = null;
    previewPath = '';
    previewInfo = null;
    if (_checkoutMode) {
      await _loadRelativeDir(currentRelativePath, rootId: selectedRootId);
      return;
    }
    await loadDir(currentPath);
  }

  /// 显式刷新当前视图（目录或预览）。
  Future<void> refresh() async {
    if (!_checkoutMode) {
      if (stage == BrowseStage.preview && previewPath.isNotEmpty) {
        final dir = currentPath;
        await openFile(_basename(previewPath));
        currentPath = dir;
        return;
      }
      await loadDir(currentPath);
      return;
    }
    // 新协议：刷新根列表；保留仍在的根 id + 相对目录；预览刷新绑定原根。
    final epoch = ++_epoch;
    final selectedId = selectedRootId;
    final wasPreview = stage == BrowseStage.preview && previewPath.isNotEmpty;
    final previewRel = previewPath;
    final refreshDir = currentRelativePath;
    final previousRoots = roots;
    final previousLabels = _rootLabels;
    await _fetchRootsIntoState(epoch);
    if (!_isActiveEpoch(epoch)) return;
    final currentId = currentRootId;
    if (selectedId != currentId && _findRoot(selectedId) == null) {
      final failedLabel = _labelFrom(previousRoots, previousLabels, selectedId);
      selectedRootId = selectedId;
      await _fallbackToCwd(
        failedRootId: selectedId,
        noticeLabel: failedLabel,
        epoch: epoch,
      );
      return;
    }
    selectedRootId = selectedId;
    currentRelativePath = refreshDir;
    if (wasPreview) {
      await _openRelativeFileAt(selectedId, previewRel, epoch: epoch);
    } else {
      await _loadRelativeDir(refreshDir, rootId: selectedId, epoch: epoch);
    }
  }

  /// 重试：清掉错误后重新加载。
  Future<void> retry() async {
    if (!_checkoutMode) {
      if (root.isEmpty) {
        await open();
        return;
      }
      await loadDir(currentPath.isEmpty ? root : currentPath);
      return;
    }
    if (root.isEmpty) {
      await open();
      return;
    }
    if (rootNoticeName != null) {
      await retryRootNotice();
      return;
    }
    if (stage == BrowseStage.error) {
      await _loadRelativeDir(
        currentRelativePath,
        rootId: selectedRootId,
        epoch: ++_epoch,
      );
      return;
    }
    await refresh();
  }

  /// 回退错误条的「重试」：重新拉根列表并重载当前（回退后=会话目录）目录；
  /// 成功后清除错误条，不自动跳回之前失败的根。
  Future<void> retryRootNotice() async {
    if (!_checkoutMode) return;
    final epoch = ++_epoch;
    final keepNotice = rootNoticeName;
    rootsOpen = false;
    await _fetchRootsIntoState(epoch);
    if (!_isActiveEpoch(epoch)) return;
    selectedRootId = currentRootId;
    rootNoticeName = keepNotice;
    await _loadRelativeDir(
      '',
      rootId: selectedRootId,
      epoch: epoch,
    );
  }

  // ── 根切换控件交互（只改文件浏览视图；不写偏好/会话 cwd/Git 导航） ──

  void toggleRootsOpen() {
    if (!_checkoutMode) return;
    rootsOpen = !rootsOpen;
    notifyListeners();
  }

  void closeRoots() {
    if (!rootsOpen) return;
    rootsOpen = false;
    notifyListeners();
  }

  /// 选择某个根：相同根仅收起面板（不请求）；其它根回到其顶层并收起面板。
  Future<void> selectRoot(String rootId) async {
    if (!_checkoutMode) return;
    rootsOpen = false;
    if (rootId == selectedRootId) {
      notifyListeners();
      return;
    }
    final target = _findRoot(rootId);
    if (target == null) {
      notifyListeners();
      return;
    }
    rootNoticeName = null;
    dirs = const [];
    files = const [];
    hiddenCount = 0;
    totalEntries = 0;
    preview = null;
    previewPath = '';
    previewInfo = null;
    selectedRootId = rootId;
    currentRelativePath = '';
    stage = BrowseStage.loading;
    notifyListeners();
    final epoch = ++_epoch;
    await _loadRelativeDir('', rootId: rootId, epoch: epoch);
  }

  /// 图片预览页等独立页面发现所选根已失：通知父页回退会话目录顶层并提示一次。
  Future<void> handleRootUnavailable(String rootId) async {
    if (!_checkoutMode) return;
    if (selectedRootId != rootId) return;
    if (rootId == currentRootId) return;
    final epoch = ++_epoch;
    final label = rootLabelFor(rootId);
    await _fallbackToCwd(failedRootId: rootId, noticeLabel: label, epoch: epoch);
  }

  /// 当前目录内文件的下一次操作目标（下载/图片预览等）。
  BrowseTarget? targetForFile(String name) {
    if (_checkoutMode) {
      final rel = joinRelativePath(currentRelativePath, name);
      if (normalizeSessionRelativePath(rel) == null) return null;
      return BrowseTarget.root(rootId: selectedRootId, relativePath: rel);
    }
    return BrowseTarget.legacy(joinBrowsePath(currentPath, name, sep));
  }

  /// 预览中文件的操作目标。
  BrowseTarget? get previewTarget {
    if (_checkoutMode) {
      if (previewPath.isEmpty ||
          normalizeSessionRelativePath(previewPath) == null) {
        return null;
      }
      return BrowseTarget.root(
        rootId: selectedRootId,
        relativePath: previewPath,
      );
    }
    if (previewPath.isEmpty) return null;
    return BrowseTarget.legacy(previewPath);
  }

  /// 当前目录内文件的根内相对路径（新协议；非法返回 null）。
  String? relativeForFile(String name) {
    final rel = joinRelativePath(currentRelativePath, name);
    return normalizeSessionRelativePath(rel);
  }

  FileRoot? get _effectiveSelectedRoot {
    final found = _findRoot(selectedRootId);
    if (found != null) return found;
    if (selectedRootId == cwdRootId || selectedRootId.isEmpty) {
      final name = _rootLabel();
      return FileRoot(
        id: cwdRootId,
        name: name.isEmpty ? '—' : name,
        kind: 'cwd',
        current: true,
        detached: false,
      );
    }
    return null;
  }

  /// 选择模式：把根内相对路径映射为返回给调用方的结果类型；
  /// 无法映射返回 null（调用方禁确认并提示，不猜绝对路径/不改 Git 导航）。
  SessionFilePickTarget? selectionTargetForRelative(String relativePath) {
    final selected = _effectiveSelectedRoot;
    if (selected == null) return null;
    return resolveSelectionTarget(
      root: selected,
      cwdAbsoluteRoot: root,
      relativePath: relativePath,
    );
  }

  /// 预览文件的「提交历史/选择结果」路径：cwd 根保留 cwd 绝对路径转换；
  /// main/linked 根返回检出相对路径；无法映射返回 null。
  String? historyPathForPreview() {
    if (!_checkoutMode) {
      return previewPath.isEmpty ? null : previewPath;
    }
    if (previewPath.isEmpty) return null;
    return selectionTargetForRelative(previewPath)?.historyPath;
  }

  /// 本会话的工作目录；会话不在列表里时为 null。
  String? _sessionCwd() {
    for (final Session s in store.sessions) {
      if (s.id == sessionId) return s.cwd;
    }
    return null;
  }

  bool _samePath(String a, String b) =>
      a == b || AppStore.normPath(a) == AppStore.normPath(b);

  String _relativeToRoot(String path) {
    if (!isWithinRoot(root, path) || _samePath(root, path)) return '';
    var rel = path.substring(root.length);
    while (rel.startsWith(sep)) {
      rel = rel.substring(sep.length);
    }
    return rel;
  }

  String _rootLabel() {
    final n = _basename(root);
    return n.isEmpty ? root : n;
  }

  String _basename(String path) {
    final parts = path.split(sep).where((e) => e.isNotEmpty).toList();
    return parts.isEmpty ? '' : parts.last;
  }

  /// 错误信息只保留简短原因，不把服务端长文本铺到 UI 上。
  String _short(Object e) {
    final s = e.toString();
    return s.length <= 160 ? s : '${s.substring(0, 160)}…';
  }

  @override
  void dispose() {
    // 离开页面清空根选择/面板/提示：不写偏好、不记忆、不改变会话 cwd。
    _disposed = true;
    _epoch++;
    roots = const [];
    _rootLabels = const [];
    rootsOpen = false;
    rootNoticeName = null;
    preview = null;
    previewPath = '';
    previewInfo = null;
    dirs = const [];
    files = const [];
    super.dispose();
  }
}
