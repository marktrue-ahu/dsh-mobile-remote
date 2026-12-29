// 会话文件浏览页（issue #15）：只读浏览当前会话工作目录的目录与文件内容。
//
// 设计约束（见 ADR 0015）：
// - 纯只读；不复用新建文件夹等写操作。
// - 路径夹在会话工作目录内，不提供向上越出。
// - 隐藏 `.git/` 由服务端过滤点开头条目实现（服务端只回非点开头项）。
// - 浏览根就是会话工作目录：不提供工作区选择，也不写回全局工作区筛选状态。
import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

import '../api.dart';
import '../download_foreground.dart';
import '../git_browser_controller.dart';
import '../image_preview_logic.dart';
import '../l10n.dart';
import '../logger.dart';
import '../preview_markdown_images.dart';
import '../resumable_download.dart';
import '../session_file_download.dart';
import '../session_file_roots.dart';
import '../session_files_controller.dart';
import '../session_files_logic.dart';
import '../store.dart';
import '../theme.dart';
import '../toast.dart';
import '../turn_file_actions.dart';
import '../widgets/file_info_card.dart';
import '../widgets/git_file_viewer.dart';
import 'download_resume_picker.dart';
import 'git_browser_sheet.dart';
import 'session_image_preview_screen.dart';

/// 打开「会话文件浏览」全屏只读页。
///
/// [sessionId] 决定浏览根（该会话的工作目录）；[apiClient] 仅供测试注入。
void openSessionFiles(
  BuildContext context,
  AppStore store,
  String sessionId, {
  SessionFilesController? controller,
  GitReadApi? gitReadApi,
  bool selectionMode = false,
  String? initialRelativePath,
  Api? apiClient,
}) {
  Navigator.of(context).push(
    MaterialPageRoute<String?>(
      builder: (_) => SessionFilesScreen(
        store: store,
        sessionId: sessionId,
        controller: controller,
        gitReadApi: gitReadApi,
        selectionMode: selectionMode,
        initialRelativePath: initialRelativePath,
        apiClient: apiClient,
      ),
    ),
  );
}

class SessionFilesScreen extends StatefulWidget {
  const SessionFilesScreen({
    super.key,
    required this.store,
    required this.sessionId,
    this.controller,
    this.gitReadApi,
    this.selectionMode = false,
    this.initialRelativePath,
    this.apiClient,
    this.downloader,
    this.initialPendingDownloads,
  });

  final AppStore store;
  final String sessionId;

  /// 测试可注入；为 null 时页面自己建一个。
  final SessionFilesController? controller;

  /// 只读 Git API（文件提交历史入口用）；为 null 时走全局 [api] 单例。
  final GitReadApi? gitReadApi;

  /// 选择模式：预览页的「提交历史」按钮改为确认选择，`Navigator.pop(previewPath)`
  /// 返回给调用方（文件历史页用），不打开第二个 GitBrowserSheet。
  final bool selectionMode;

  /// issue #67：从工具卡路径进入时的初始 cwd 相对路径；仅在页面自建控制器时生效
  /// （注入 `controller` 的测试自行构造，页面不覆盖其状态）。
  final String? initialRelativePath;

  /// 页面自建控制器时注入的 Api（测试用；生产为 null → 全局 [api] 单例）。
  final Api? apiClient;

  /// 测试注入的下载控制器；生产为 null → 页面异步创建（私有断点目录）。
  final SessionFileDownloadController? downloader;

  /// 测试用：直接注入断点列表，避免 widget 测试 fake async 中等待文件 I/O。
  final List<PendingDownload>? initialPendingDownloads;

  @override
  State<SessionFilesScreen> createState() => _SessionFilesScreenState();
}

class _SessionFilesScreenState extends State<SessionFilesScreen> {
  static const MethodChannel _filesChannel = MethodChannel('dsh/files');

  late final SessionFilesController _c;
  late final bool _ownsController;
  late final GitReadApi _gitApi;
  late final PreviewMarkdownImages _previewMarkdownImages;
  String? _previewMarkdownKey;
  int _previewMarkdownGeneration = 0;

  /// 宿主是否支持文件提交历史（capability `fileHistory` 且会话在仓库内）。
  bool _fileHistoryAvailable = false;

  Api get _api => widget.apiClient ?? api;
  ResumableDownloads? _downloads;
  SessionFileDownloadController? _downloader;
  bool _ownsDownloader = false;
  late List<PendingDownload> _pendingDownloads =
      widget.initialPendingDownloads ?? const [];
  String? _doneDialogFor;
  String? _failureDialogFor;

  /// issue #97：预览页直接保存进行中（断点续传组件不可用时的兜底入口）。
  bool _downloading = false;

  @override
  void initState() {
    super.initState();
    _c =
        widget.controller ??
        SessionFilesController(
          store: widget.store,
          sessionId: widget.sessionId,
          apiClient: widget.apiClient,
          initialRelativePath: widget.initialRelativePath,
        );
    _ownsController = widget.controller == null;
    _gitApi = widget.gitReadApi ?? api;
    _previewMarkdownImages = PreviewMarkdownImages(
      api: _c.apiClient,
      sessionId: widget.sessionId,
      connectionEpoch: _c.apiClient.connectionEpoch,
      contextProvider: () => context,
      stillWanted: () => mounted,
    );
    _c.addListener(_onChange);
    _c.open();
    unawaited(_probeFileHistory());
    if (widget.downloader != null) {
      _downloader = widget.downloader;
      _downloader!.addListener(_onDownloadChanged);
      _downloader!.root = _c.root;
      _downloads = _downloader!.downloads;
      unawaited(_refreshPending());
    } else {
      unawaited(_initDownloader());
    }
  }

  Future<void> _initDownloader() async {
    try {
      final support = await getApplicationSupportDirectory();
      final downloads = ResumableDownloads(
        Directory('${support.path}/downloads'),
        _api,
      );
      final controller = SessionFileDownloadController(
        api: _api,
        sessionId: widget.sessionId,
        root: _c.root,
        downloads: downloads,
        saveFile: _saveFile,
        foreground: DownloadForeground.instance,
      )..addListener(_onDownloadChanged);
      if (!mounted) {
        controller.dispose();
        return;
      }
      _ownsDownloader = true;
      setState(() {
        _downloads = downloads;
        _downloader = controller;
      });
      await _refreshPending();
    } catch (e) {
      // 私有目录不可用时仍可浏览；下载入口点击时提示，不阻塞页面。
      AppLog.instance.log('文件下载初始化失败：$e');
    }
  }

  Future<String?> _saveFile(File file, String name) =>
      _filesChannel.invokeMethod<String>('saveFileFromPath', {
        'path': file.path,
        'name': name,
      });

  Future<void> _refreshPending() async {
    final downloads = _downloads;
    if (downloads == null) return;
    try {
      final pending = await downloads.pending();
      if (mounted) setState(() => _pendingDownloads = pending);
    } catch (_) {
      // 断点目录不可读时不显示 banner；不影响浏览。
    }
  }

  void _onDownloadChanged() {
    if (!mounted) return;
    final controller = _downloader;
    if (controller == null) return;
    setState(() {});
    if (controller.phase == SessionFileDownloadPhase.paused ||
        controller.phase == SessionFileDownloadPhase.failed) {
      unawaited(_refreshPending());
    }
    final taskKey = controller.taskKey;
    if (controller.phase == SessionFileDownloadPhase.done &&
        taskKey != null &&
        _doneDialogFor != taskKey) {
      _doneDialogFor = taskKey;
      unawaited(_showDoneDialog(controller));
    } else if (controller.phase == SessionFileDownloadPhase.failed &&
        controller.failure != null &&
        taskKey != null) {
      final key = '$taskKey|${controller.failure!.detail}';
      if (_failureDialogFor != key) {
        _failureDialogFor = key;
        unawaited(_showFailureDialog(controller));
      }
    }
  }

  Future<void> _showDoneDialog(SessionFileDownloadController controller) async {
    final saved = controller.savedPath;
    final name = controller.name ?? 'file';
    final view = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(L10n.t('下载完成', 'Download complete')),
        content: Text(
          saved == null
              ? L10n.t(
                  '已保存到手机：$name',
                  'Saved to phone: $name',
                )
              : L10n.t(
                  '已保存到手机：$saved',
                  'Saved to phone: $saved',
                ),
        ),
        actions: [
          if (saved != null && saved.startsWith('content://'))
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(true),
              child: Text(L10n.t('查看', 'View')),
            ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: Text(L10n.t('关闭', 'Close')),
          ),
        ],
      ),
    );
    if (view == true && saved != null) {
      try {
        await _filesChannel.invokeMethod<dynamic>('openFile', {
          'uri': saved,
          'mime': mimeOfTurnFileName(name),
        });
      } catch (_) {}
    }
    if (!mounted) return;
    controller.dismissDone();
    _doneDialogFor = null;
    await _refreshPending();
  }

  Future<void> _showFailureDialog(SessionFileDownloadController controller) async {
    final failure = controller.failure;
    if (failure == null) return;
    final retry = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(L10n.t('下载失败', 'Download failed')),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(failure.summary),
              if (failure.hint != null) ...[
                const SizedBox(height: 8),
                Text(failure.hint!, style: const TextStyle(fontSize: 12.5)),
              ],
              const SizedBox(height: 8),
              Text(
                failure.detail,
                style: const TextStyle(fontSize: 11.5, color: Colors.grey),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: Text(L10n.t('继续下载', 'Resume')),
          ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: Text(L10n.t('关闭', 'Close')),
          ),
        ],
      ),
    );
    _failureDialogFor = null;
    if (retry == true && mounted) unawaited(controller.retry());
  }

  /// 探测 Git 能力：旧宿主 / 非仓库 / 读取失败一律隐藏历史入口。
  Future<void> _probeFileHistory() async {
    try {
      final capabilities = await _gitApi.capabilities(widget.sessionId);
      if (!capabilities.available || !capabilities.fileHistory) return;
      final repository = await _gitApi.repository(widget.sessionId);
      if (repository.repositoryId.isEmpty) return;
      if (mounted) setState(() => _fileHistoryAvailable = true);
    } catch (_) {
      // 非 Git 仓库 / 旧宿主：不显示入口，不影响文件浏览。
    }
  }

  /// 从文件预览深链到「文件历史」。
  ///
  /// 复用 Git 浏览器：history tab 已启用则打开该 tab，否则显示无 TabBar 的独立
  /// 历史视图；返回时回到当前文件预览（本页面未被替换）。
  Future<void> _openFileHistory() async {
    if (!_fileHistoryAvailable) return;
    final historyPath = _c.historyPathForPreview();
    if (historyPath == null || historyPath.isEmpty) {
      // 无法映射为仓库相对路径：禁确认并提示，不猜绝对路径、不切分支。
      showToast(
        context,
        L10n.t(
          '无法映射到仓库相对路径，无法使用提交历史',
          'Cannot map this file to a repository-relative path for commit history',
        ),
      );
      return;
    }
    final path = historyPath;
    if (widget.selectionMode) {
      // 选择模式：cwd 根返回 cwd 绝对路径（宿主转仓库相对）；main/linked 根返回
      // 检出相对路径（与 Git 历史入口统一转换）。
      Navigator.of(context).pop(path);
      return;
    }
    final controller = GitBrowserController(
      _gitApi,
      graphPageSize: 16,
      branchLimit: widget.store.gitGraphBranchLimit,
    );
    unawaited(controller.open(widget.sessionId));
    final graphScrollController = ScrollController();
    try {
      await Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => GitBrowserSheet(
            controller: controller,
            scrollController: graphScrollController,
            tabs: widget.store.gitTabs,
            store: widget.store,
            initialFileHistoryPath: path,
          ),
        ),
      );
    } finally {
      graphScrollController.dispose();
      controller.dispose();
    }
  }

  /// 文件查看器顶部的「提交历史」入口；能力缺失时隐藏。
  List<Widget> _historyActions() {
    if (!_fileHistoryAvailable) return const [];
    return [
      IconButton(
        key: const Key('sf-history'),
        tooltip: widget.selectionMode
            ? L10n.t('选择此文件', 'Choose this file')
            : L10n.t('提交历史', 'Commit history'),
        icon: Icon(widget.selectionMode ? Icons.check : Icons.history),
        onPressed: _openFileHistory,
      ),
    ];
  }

  @override
  void dispose() {
    _c.removeListener(_onChange);
    _previewMarkdownImages.dispose();
    if (_ownsDownloader) _downloader?.dispose();
    if (_ownsController) _c.dispose();
    super.dispose();
  }

  void _onChange() {
    if (!mounted) return;
    _syncPreviewMarkdownImages();
    setState(() {});
  }

  /// issue #276 A：预览 generation 与缓存生命周期。
  ///
  /// helper 随页面存活（保留本页会话内的目录授权）；关闭预览/切换文件时递增
  /// generation 并清空图片缓存，使旧预览的迟到响应与授权弹窗失效。每个 loader
  /// 闭包携带自己的 generation/当前预览坐标，授权前 helper 会再次校验。
  void _syncPreviewMarkdownImages() {
    final coordinates =
        _c.stage == BrowseStage.preview && _c.preview is PreviewText
            ? _markdownImageCoordinates()
            : null;
    if (coordinates == null) {
      if (_previewMarkdownKey != null) {
        _previewMarkdownKey = null;
        _previewMarkdownGeneration += 1;
        _previewMarkdownImages.clearCache();
      }
      return;
    }
    final key = '${coordinates.rootId ?? ''}\u0000${coordinates.documentPath}';
    if (_previewMarkdownKey == key) return;
    _previewMarkdownKey = key;
    _previewMarkdownGeneration += 1;
    _previewMarkdownImages.clearCache();
  }

  /// 页面内部还有"上一层"可回吗（预览中，或已下钻到子目录）。
  ///
  /// 与同栏的 Git 页面（git_browser_sheet.dart 的 PopScope/_back）保持一致的
  /// 「返回是往回走一层，而不是直接离开」范式；此前没有这层拦截，右滑会在
  /// 任意深度直接退出整个页面，用户丢掉已下钻的层级。
  bool get _hasInnerLevel =>
      _c.rootsOpen ||
      _c.stage == BrowseStage.preview ||
      (_c.root.isNotEmpty && !_c.atRoot);

  /// 系统返回（手势/返回键）触发的"往回走一层"。
  ///
  /// 只在 [_hasInnerLevel] 为真时被调用：退出预览 → 逐级返回上级目录。
  /// 已经在浏览根时 canPop 为真，交给系统正常退出，不会走到这里。
  void _handleBack() {
    if (_c.rootsOpen) {
      // 根列表面板展开时：先收起面板（不返回上级、不离开页面）。
      _c.closeRoots();
    } else if (_c.stage == BrowseStage.preview) {
      _c.closePreview();
    } else if (_c.root.isNotEmpty && !_c.atRoot) {
      _c.goUp();
    }
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: !_hasInnerLevel,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && mounted) _handleBack();
      },
      child: Scaffold(
        appBar: AppBar(
          title: Text(
            widget.selectionMode
                ? L10n.t('选择文件', 'Choose file')
                : L10n.t('文件', 'Files'),
          ),
          actions: [
            IconButton(
              key: const Key('sf-refresh'),
              icon: const Icon(Icons.refresh),
              tooltip: L10n.t('刷新', 'Refresh'),
              onPressed: () => _c.refresh(),
            ),
          ],
        ),
        body: SafeArea(child: _body()),
        bottomNavigationBar: _downloadBar(),
      ),
    );
  }

  Widget _body() {
    switch (_c.stage) {
      case BrowseStage.error:
        // 已加载过内容时保留它（只提示原因），避免刷新失败让页面变空。
        if (_c.dirs.isNotEmpty || _c.files.isNotEmpty) {
          return Column(
            children: [
              _errorBanner(),
              Expanded(child: _listing()),
            ],
          );
        }
        return _errorPane();
      case BrowseStage.loading:
        // 文件预览加载态：保留 in-content 返回按钮（目录加载仍用整页 spinner）。
        if (_c.previewPath.isNotEmpty) {
          return GitFileViewer(
            key: const Key('sf-preview'),
            mode: GitFileViewerMode.content,
            path: _c.previewPath,
            loading: true,
            leading: _previewBackButton(),
            topActions: [..._historyActions(), ..._previewDownloadActions()],
            keys: const GitFileViewerKeys(
              prefix: 'sf-preview',
              modePrefix: 'sf',
            ),
          );
        }
        return const Center(child: CircularProgressIndicator());
      case BrowseStage.listing:
        return _listing();
      case BrowseStage.preview:
        return _preview();
    }
  }

  // ── 目录列表 ──
  Widget _listing() {
    return Column(
      key: const Key('sf-listing'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _rootArea(),
        _breadcrumbBar(),
        if (_pendingDownloads.isNotEmpty &&
            !widget.selectionMode &&
            _api.sessionRelativeFilesSupported)
          _pendingDownloadsBanner(),
        if (_c.hiddenCount > 0) _truncationNotice(),
        const Divider(height: 1),
        Expanded(
          child: ListView(
            children: [
              for (final d in _c.dirs)
                ListTile(
                  key: Key('sf-dir-$d'),
                  leading: const Icon(Icons.folder, size: 20),
                  title: Text(d),
                  onTap: () => _c.openDir(d),
                ),
              for (final f in _c.files)
                ListTile(
                  key: Key('sf-file-$f'),
                  leading: Icon(_fileIcon(f), size: 20),
                  title: Text(f),
                  trailing: _fileDownloadAction(f),
                  onTap: () => _openFile(f),
                ),
              if (_c.dirs.isEmpty && _c.files.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(24),
                  child: Text(
                    L10n.t('这个目录是空的', 'This directory is empty'),
                    style: TextStyle(color: DshColors.ink3(context)),
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }

  // ── 浏览根区域（GitLab #233）：多根切换控件 / 单根与旧宿主现有根栏 ──

  /// 顶部根区域：仅关联检出根数 >1 时显示切换字段+内联列表；
  /// 单根/无根/旧宿主保留现有根栏（`sf-root`）；回退错误条在根数降到 1 时仍显示。
  Widget _rootArea() {
    final notice = _c.rootNoticeName;
    if (!_c.showRootSwitcher) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _rootBar(),
          if (notice != null) _rootFallbackNotice(notice),
        ],
      );
    }
    final selected = _c.selectedRoot;
    final viewingCurrent = selected?.current ?? true;
    final label = _c.selectedRootLabel;
    final branchText = _rootBranchText(selected);
    final expanded = _c.rootsOpen;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 2),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Semantics(
            button: true,
            expanded: expanded,
            label: L10n.t(
              '文件浏览根：${_rootSemantics(label, branchText, viewingCurrent)}。双击展开或收起关联检出列表。',
              'Browsing root: ${_rootSemantics(label, branchText, viewingCurrent)}. Double-tap to expand or collapse the checkout list.',
            ),
            excludeSemantics: true,
            child: Material(
              color: DshColors.surface(context),
              borderRadius: BorderRadius.circular(DshTheme.radiusSm),
              child: InkWell(
                key: const Key('sf-root-switcher'),
                borderRadius: BorderRadius.circular(DshTheme.radiusSm),
                onTap: _c.toggleRootsOpen,
                child: Container(
                  constraints: const BoxConstraints(minHeight: 48),
                  padding: const EdgeInsets.fromLTRB(10, 8, 8, 8),
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(DshTheme.radiusSm),
                    border: Border.all(
                      color: expanded
                          ? DshColors.brand(context)
                          : DshColors.line(context),
                      width: expanded ? 1.5 : 1,
                    ),
                  ),
                  child: Row(
                    children: [
                      Icon(
                        Icons.work_outline,
                        size: 16,
                        color: DshColors.ink3(context),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              label.isEmpty ? '—' : label,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 13.5,
                                fontWeight: FontWeight.w600,
                                color: DshColors.ink(context),
                                height: 1.25,
                              ),
                            ),
                            if (branchText != null)
                              Padding(
                                padding: const EdgeInsets.only(top: 2),
                                child: _rootBranchLine(
                                  branchText,
                                  selected?.detached == true,
                                ),
                              ),
                          ],
                        ),
                      ),
                      if (viewingCurrent) _currentRootBadge(context),
                      const SizedBox(width: 2),
                      Icon(
                        expanded ? Icons.expand_less : Icons.expand_more,
                        size: 20,
                        color: DshColors.ink2(context),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
          if (expanded) ...[
            const SizedBox(height: 8),
            _rootPanel(context),
          ] else if (!viewingCurrent) ...[
            const SizedBox(height: 6),
            _rootHint(context),
          ],
          if (notice != null) ...[
            const SizedBox(height: 6),
            _rootFallbackNotice(notice),
          ],
        ],
      ),
    );
  }

  Widget _rootPanel(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      key: const Key('sf-root-panel'),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusSm),
        border: Border.all(color: DshColors.line(context)),
        boxShadow: [
          BoxShadow(
            color: dark ? const Color(0x40000000) : const Color(0x141F2329),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      padding: const EdgeInsets.all(4),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ConstrainedBox(
            constraints: BoxConstraints(
              maxHeight: MediaQuery.sizeOf(context).height * 0.5,
            ),
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  for (var i = 0; i < _c.roots.length; i++)
                    _rootRow(context, _c.roots[i], _c.rootLabels[i]),
                ],
              ),
            ),
          ),
          if (_c.isViewingNonCurrentRoot) ...[
            Divider(height: 1, color: DshColors.line(context)),
            Padding(
              padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
              child: _rootHintRow(context, key: const Key('sf-root-hint')),
            ),
          ],
        ],
      ),
    );
  }

  Widget _rootRow(BuildContext context, FileRoot root, String label) {
    final selected = root.id == _c.selectedRootId;
    final largeText = MediaQuery.textScalerOf(context).scale(1.0) >= 1.3;
    final branchText = _rootBranchText(root);
    final nameText = label.isEmpty ? '—' : label;
    final nameWidget = Text(
      nameText,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        fontSize: 13.5,
        fontWeight: FontWeight.w600,
        color: DshColors.ink(context),
        height: 1.25,
      ),
    );
    return Semantics(
      button: true,
      selected: selected,
      label:
          '${_rootSemantics(nameText, branchText, root.current)}，${L10n.t('切换文件浏览根', 'Switch browsing root')}',
      excludeSemantics: true,
      child: Material(
        color: selected ? DshColors.brandSoft(context) : Colors.transparent,
        borderRadius: BorderRadius.circular(8),
        child: InkWell(
          key: ValueKey('sf-root-option-${root.id}'),
          borderRadius: BorderRadius.circular(8),
          onTap: () => unawaited(_c.selectRoot(root.id)),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 56),
            child: Padding(
              padding: const EdgeInsets.all(8),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 22,
                    child: selected
                        ? Icon(
                            Icons.check,
                            size: 18,
                            color: DshColors.brand(context),
                          )
                        : null,
                  ),
                  const SizedBox(width: 2),
                  Expanded(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        if (largeText && root.current) ...[
                          nameWidget,
                          if (branchText != null)
                            Padding(
                              padding: const EdgeInsets.only(top: 2),
                              child: _rootBranchLine(
                                branchText,
                                root.detached,
                              ),
                            ),
                          Padding(
                            padding: const EdgeInsets.only(top: 4),
                            child: _currentRootBadge(context),
                          ),
                        ] else ...[
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Expanded(child: nameWidget),
                              if (root.current)
                                Padding(
                                  padding: const EdgeInsets.only(left: 6),
                                  child: _currentRootBadge(context),
                                ),
                            ],
                          ),
                          if (branchText != null)
                            Padding(
                              padding: const EdgeInsets.only(top: 2),
                              child: _rootBranchLine(
                                branchText,
                                root.detached,
                              ),
                            ),
                        ],
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  String? _rootBranchText(FileRoot? root) {
    if (root == null) return null;
    if (root.detached) return L10n.t('游离 HEAD', 'Detached HEAD');
    final branch = root.branch;
    if (branch == null || branch.isEmpty) return null;
    return branch;
  }

  String _rootSemantics(String label, String? branch, bool current) {
    final parts = <String>[label];
    if (branch != null && branch.isNotEmpty) parts.add(branch);
    if (current) parts.add(L10n.t('当前会话目录', 'current session directory'));
    return parts.join('，');
  }

  Widget _rootBranchLine(String text, bool detached) {
    return Row(
      children: [
        Icon(
          Icons.call_split,
          size: 13,
          color: DshColors.ink3(context),
        ),
        const SizedBox(width: 3),
        Expanded(
          child: Text(
            text,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 11.5,
              color: DshColors.ink2(context),
              height: 1.3,
            ),
          ),
        ),
      ],
    );
  }

  Widget _currentRootBadge(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: DshColors.ok(context).withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(99),
      ),
      child: Text(
        L10n.t('当前', 'Current'),
        style: TextStyle(
          fontSize: 10.5,
          fontWeight: FontWeight.w600,
          color: DshColors.ok(context),
        ),
      ),
    );
  }

  Widget _rootHint(BuildContext context) => _rootHintRow(
    context,
    key: const Key('sf-root-hint'),
  );

  Widget _rootHintRow(BuildContext context, {Key? key}) {
    return Row(
      key: key,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(
          Icons.info_outline,
          size: 14,
          color: DshColors.ink2(context),
        ),
        const SizedBox(width: 5),
        Expanded(
          child: Text(
            L10n.t(
              '仅查看此关联检出，会话工作目录仍为 ${_c.currentRootLabel}。',
              'Viewing this checkout only; the session working directory is still ${_c.currentRootLabel}.',
            ),
            style: TextStyle(
              fontSize: 11.5,
              color: DshColors.ink2(context),
              height: 1.35,
            ),
          ),
        ),
      ],
    );
  }

  /// 回退/切换失败错误条：沿用现有错误条视觉（全宽 brandSoft + 右侧「重试」），
  /// 重试重新拉取根列表并重载会话目录（不自动跳回失败根）。
  Widget _rootFallbackNotice(String name) {
    return Semantics(
      liveRegion: true,
      child: Container(
        key: const Key('sf-root-fallback'),
        width: double.infinity,
        color: DshColors.brandSoft(context),
        padding: const EdgeInsets.fromLTRB(12, 4, 4, 4),
        child: Row(
          children: [
            Expanded(
              child: Text(
                L10n.t(
                  '“$name”已不可用，已回到会话目录',
                  'The checkout "$name" is no longer available; back to the session directory',
                ),
                style: TextStyle(
                  fontSize: 12.5,
                  color: DshColors.ink2(context),
                  height: 1.35,
                ),
              ),
            ),
            TextButton(
              key: const Key('sf-root-retry'),
              style: TextButton.styleFrom(minimumSize: const Size(48, 48)),
              onPressed: () => unawaited(_c.retryRootNotice()),
              child: Text(L10n.t('重试', 'Retry')),
            ),
          ],
        ),
      ),
    );
  }

  /// 浏览根提示（单根/旧宿主）：会话工作目录。只读展示——保持现有根栏样式与行为。
  Widget _rootBar() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 2),
      child: Row(
        key: const Key('sf-root'),
        children: [
          Icon(Icons.work_outline, size: 16, color: DshColors.ink3(context)),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              _c.root,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _breadcrumbBar() {
    final crumbs = _c.breadcrumbs;
    return SizedBox(
      height: 40,
      child: ListView(
        key: const Key('sf-breadcrumb'),
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 12),
        children: [
          for (var i = 0; i < crumbs.length; i++) ...[
            if (i > 0)
              Icon(
                Icons.chevron_right,
                size: 16,
                color: DshColors.ink3(context),
              ),
            TextButton(
              key: Key('sf-crumb-${crumbs[i].path}'),
              onPressed: i == crumbs.length - 1
                  ? null
                  : () => _c.jumpTo(crumbs[i].path),
              child: Text(crumbs[i].label),
            ),
          ],
        ],
      ),
    );
  }

  Widget _truncationNotice() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
      child: Text(
        L10n.t(
          '条目较多，仅显示前 ${_c.dirs.length + _c.files.length} 项，共 ${_c.totalEntries} 项',
          'Many entries: showing first ${_c.dirs.length + _c.files.length} of ${_c.totalEntries}',
        ),
        key: const Key('sf-truncated-dir'),
        style: TextStyle(fontSize: 12, color: DshColors.warn(context)),
      ),
    );
  }

  // ── 文件行图标 / 打开（issue #157） ──

  /// 列表行图标：图片（支持或已知不支持预览的格式）统一用图片图标，
  /// 其余沿用文本文件图标（设计稿 §7.3：不新增缩略图/大小/类型，行高不变）。
  IconData _fileIcon(String name) {
    if (isSupportedImagePreviewName(name) ||
        isUnsupportedImagePreviewName(name)) {
      return Icons.image_outlined;
    }
    return Icons.description_outlined;
  }

  /// 点按文件行：能力位就绪的图片走全屏图片预览；其余（含旧宿主）走原有文本预览。
  ///
  /// 门控口径（设计稿 §7.3「旧宿主/无文件端点」）：
  /// - `files.imagePreview`（新宿主）**且** `files.sessionRelative`（`/workspace-image`
  ///   需要 sessionId + cwd 相对路径）同时为真才走新路径；
  /// - 否则一律回退旧的文本/二进制预览（#16 契约），不请求 `/workspace-image`。
  Future<void> _openFile(String name) async {
    if (!_imagePreviewAvailableFor(name)) {
      await _c.openFile(name);
      return;
    }
    final unsupported = isSupportedImagePreviewName(name)
        ? null
        : L10n.t(
            '此格式暂不支持预览',
            'This format is not previewable yet',
          );
    if (!_c.checkoutMode) {
      final path = joinBrowsePath(_c.currentPath, name, _c.sep);
      final relative = relativePathWithinRoot(_c.root, path);
      if (relative == null) {
        // 词法上不在会话 cwd 内：不进图片预览（也不请求宿主）。
        await _c.openFile(name);
        return;
      }
      final pick = widget.selectionMode
          ? _c.selectionTargetForRelative(relative)
          : null;
      final selected = await Navigator.of(context).push<String?>(
        MaterialPageRoute<String?>(
          builder: (_) => SessionImagePreviewScreen(
            api: _api,
            sessionId: widget.sessionId,
            name: name,
            relativePath: relative,
            unsupportedReason: unsupported,
            onDownload: _imageDownloadActionFor(BrowseTarget.legacy(path)),
            selectResult: widget.selectionMode ? pick?.historyPath : null,
          ),
        ),
      );
      if (!mounted || selected == null || selected.isEmpty) return;
      if (widget.selectionMode) Navigator.of(context).pop(selected);
      return;
    }
    // 关联检出协议：图片坐标 = 所选根 id + 根内相对路径（/api/session-image）。
    final rootId = _c.selectedRootId;
    final relative = _c.relativeForFile(name);
    if (relative == null) {
      await _c.openFile(name);
      return;
    }
    final target = BrowseTarget.root(rootId: rootId, relativePath: relative);
    final pick = widget.selectionMode
        ? _c.selectionTargetForRelative(relative)
        : null;
    if (widget.selectionMode && pick == null) {
      showToast(
        context,
        L10n.t(
          '无法选择此文件：不在同一仓库或无法映射为仓库相对路径',
          'Cannot choose this file: not in the same repository or cannot be mapped to a repository-relative path',
        ),
      );
    }
    final currentRootId = _c.currentRootId;
    final selected = await Navigator.of(context).push<String?>(
      MaterialPageRoute<String?>(
        builder: (_) => SessionImagePreviewScreen(
          api: _api,
          sessionId: widget.sessionId,
          name: name,
          rootId: rootId,
          relativePath: relative,
          unsupportedReason: unsupported,
          onDownload: _imageDownloadActionFor(target),
          selectResult: widget.selectionMode ? pick?.historyPath : null,
          onRootUnavailable: rootId != currentRootId
              ? () => unawaited(_c.handleRootUnavailable(rootId))
              : null,
        ),
      ),
    );
    if (!mounted || selected == null || selected.isEmpty) return;
    if (widget.selectionMode) Navigator.of(context).pop(selected);
  }

  /// 该文件是否走会话图片预览（能力位 + 扩展名双向门控）。
  bool _imagePreviewAvailableFor(String name) {
    if (!_api.filesImagePreviewSupported) return false;
    // `/workspace-image` / `/session-image` 的 path 是相对路径；旧宿主只有绝对路径契约。
    if (!_api.sessionRelativeFilesSupported) return false;
    return isSupportedImagePreviewName(name) ||
        isUnsupportedImagePreviewName(name);
  }

  /// 查看器内的下载回调：复用 #138 的下载控制器（同一控制器/进度条）。
  ///
  /// 不做「控制器还没就绪就隐藏按钮」的时序判断——那会让先进查看器的用户永远
  /// 看不到下载入口。未就绪时抛错，由查看器统一提示「下载失败：…」，避免
  /// 外层再叠一句「已开始下载原图」的错误成功提示。
  Future<void> Function()? _imageDownloadActionFor(BrowseTarget target) {
    if (widget.selectionMode) return null;
    if (!_api.sessionRelativeFilesSupported) return null;
    return () async {
      if (_downloader == null) {
        throw StateError(L10n.t('下载组件尚未就绪', 'Download is not ready yet'));
      }
      await _startTargetDownload(target);
    };
  }

  // ── 下载（#138 + GitLab #233 根坐标） ──

  Widget? _fileDownloadAction(String name) {
    if (widget.selectionMode || !_api.sessionRelativeFilesSupported) return null;
    final downloader = _downloader;
    if (downloader == null) return null;
    final target = _c.targetForFile(name);
    if (target == null) return null;
    return _downloadActionButton(target, keyName: name);
  }

  List<Widget> _previewDownloadActions() {
    if (widget.selectionMode || _c.previewPath.isEmpty) return const [];
    final downloader = _downloader;
    if (downloader == null || !_api.sessionRelativeFilesSupported) {
      // issue #97：断点续传组件未就绪（私有目录不可用）或旧宿主没有
      // session-relative 能力时，仍给一个「直接保存到手机」入口，避免预览页
      // 完全没有下载动作。
      return [
        IconButton(
          key: const Key('sf-download'),
          tooltip: L10n.t('下载', 'Download'),
          icon: _downloading
              ? const SizedBox(
                  width: 20,
                  height: 20,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : const Icon(Icons.download_outlined),
          onPressed: _downloading ? null : () => unawaited(_downloadPreview()),
        ),
      ];
    }
    final target = _c.previewTarget;
    if (target == null) return const [];
    final button = _downloadActionButton(
      target,
      keyName: 'preview',
    );
    return button == null ? const [] : [button];
  }

  /// issue #97：预览页下载（按钮与文件信息卡共用）。
  ///
  /// 新宿主且断点续传控制器就绪时走 #138 的下载链路（可暂停/续传）。否则退回
  /// `savePreviewFileToPhone` 的流式下载 → 原生 `saveFileFromPath`：
  /// - 关联检出协议：只带 `sessionId + rootId + 根内相对路径`（`/api/session-files`），
  ///   绝不退回绝对路径；
  /// - 旧宿主/旧协议：维持既有 sessionId + cwd 相对路径 / 绝对路径契约（GitLab #204）。
  Future<void> _downloadPreview() async {
    final target = _c.previewTarget;
    if (target == null) {
      showToast(
        context,
        L10n.t(
          '无法下载：文件不在当前文件浏览根内',
          'Cannot download: file is outside the current browsing root',
        ),
      );
      return;
    }
    final downloader = _downloader;
    if (downloader != null && _api.sessionRelativeFilesSupported) {
      await _startTargetDownload(target);
      return;
    }
    if (_downloading) return;
    setState(() => _downloading = true);
    try {
      if (target.isRoot) {
        await savePreviewFileToPhone(
          context,
          api: _c.apiClient,
          relativePath: target.relativePath,
          sessionId: widget.sessionId,
          rootId: target.rootId,
          name: _c.previewName,
        );
        return;
      }
      // GitLab #204：旧协议下能力存在 → sessionId + cwd 相对路径；路径越界 → fail-closed。
      final legacyPath = target.absolutePath ?? '';
      final legacy = previewDownloadTarget(
        sessionRelative: _api.sessionRelativeFilesSupported,
        sessionId: widget.sessionId,
        root: _c.root,
        path: legacyPath,
      );
      if (legacy == null) {
        showToast(
          context,
          L10n.t(
            '无法下载：文件不在当前会话工作目录内',
            'Cannot download: file is outside this session workspace',
          ),
        );
        return;
      }
      await savePreviewFileToPhone(
        context,
        api: _c.apiClient,
        absolutePath: legacy.absolutePath,
        relativePath: legacy.relativePath,
        sessionId: legacy.sessionId,
        name: _c.previewName,
      );
    } finally {
      if (mounted) setState(() => _downloading = false);
    }
  }

  /// 预览页是否正在下载（文件信息卡按钮据此转圈并禁用）。
  bool get _previewDownloading {
    final downloader = _downloader;
    final target = _c.previewTarget;
    if (downloader == null ||
        !_api.sessionRelativeFilesSupported ||
        target == null) {
      return _downloading;
    }
    if (!_downloaderCurrent(downloader, target)) return false;
    return downloader.phase == SessionFileDownloadPhase.downloading ||
        downloader.phase == SessionFileDownloadPhase.saving;
  }

  bool _downloaderCurrent(
    SessionFileDownloadController downloader,
    BrowseTarget target,
  ) => target.isRoot
      ? downloader.isCurrentRoot(target.rootId!, target.relativePath!)
      : downloader.isCurrent(target.absolutePath!);

  Widget? _downloadActionButton(BrowseTarget target, {required String keyName}) {
    final downloader = _downloader;
    if (downloader == null) return null;
    final current = _downloaderCurrent(downloader, target);
    final phase = current ? downloader.phase : SessionFileDownloadPhase.idle;
    final Widget icon;
    VoidCallback? onPressed;
    switch (phase) {
      case SessionFileDownloadPhase.downloading:
      case SessionFileDownloadPhase.saving:
        icon = const SizedBox(
          width: 16,
          height: 16,
          child: CircularProgressIndicator(strokeWidth: 2),
        );
        onPressed = null;
      case SessionFileDownloadPhase.paused:
        icon = const Icon(Icons.play_arrow, size: 20);
        onPressed = () => unawaited(_startTargetDownload(target));
      case SessionFileDownloadPhase.failed:
        icon = Icon(Icons.error_outline, size: 20, color: DshColors.warn(context));
        onPressed = () => unawaited(_startTargetDownload(target));
      case SessionFileDownloadPhase.done:
        icon = Icon(Icons.check, size: 20, color: DshColors.ok(context));
        onPressed = null;
      case SessionFileDownloadPhase.idle:
        icon = const Icon(Icons.download_outlined, size: 20);
        onPressed = () => unawaited(_startTargetDownload(target));
    }
    final isPreview = keyName == 'preview';
    return IconButton(
      key: isPreview
          ? const Key('sf-download')
          : ValueKey('sf-download-$keyName'),
      tooltip: isPreview
          ? L10n.t('下载', 'Download')
          : L10n.t('下载文件', 'Download file'),
      onPressed: onPressed,
      icon: icon,
    );
  }

  Future<void> _startTargetDownload(
    BrowseTarget target, {
    String? legacyResumePath,
  }) async {
    final downloader = _downloader;
    if (downloader == null) {
      showToast(context, L10n.t('下载组件尚未就绪', 'Download is not ready yet'));
      return;
    }
    final current = _downloaderCurrent(downloader, target);
    if (downloader.busy && !current) {
      showToast(
        context,
        L10n.t(
          '正在下载 ${downloader.name ?? '另一个文件'}，完成或暂停后可继续',
          'Downloading ${downloader.name ?? 'another file'}; finish or pause it first',
        ),
      );
      return;
    }
    if (current &&
        (downloader.phase == SessionFileDownloadPhase.downloading ||
            downloader.phase == SessionFileDownloadPhase.saving)) {
      return;
    }
    void onBackgroundUnavailable(String message) {
      if (mounted) showToast(context, message);
    }

    if (target.isRoot) {
      await downloader.startRoot(
        rootId: target.rootId!,
        relativePath: target.relativePath!,
        legacyResumePath: legacyResumePath,
        onBackgroundUnavailable: onBackgroundUnavailable,
      );
      return;
    }
    await downloader.start(
      target.absolutePath!,
      onBackgroundUnavailable: onBackgroundUnavailable,
    );
  }

  Widget _pendingDownloadsBanner() {
    return Container(
      key: const ValueKey('sf-pending-downloads'),
      width: double.infinity,
      color: DshColors.brandSoft(context),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
      child: Row(
        children: [
          Expanded(
            child: Text(
              L10n.t(
                '有 ${_pendingDownloads.length} 个未完成的下载',
                '${_pendingDownloads.length} unfinished download(s)',
              ),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
            ),
          ),
          TextButton(
            key: const ValueKey('sf-pending-view'),
            onPressed: () => unawaited(_openPendingPicker()),
            child: Text(L10n.t('查看', 'View')),
          ),
        ],
      ),
    );
  }

  Future<void> _openPendingPicker() async {
    final downloads = _downloads;
    if (downloads == null) return;
    final token = await showDownloadResumePicker(
      context,
      downloads,
      _pendingDownloads,
    );
    if (!mounted || token == null || token.isEmpty) return;
    PendingDownload? item;
    for (final pending in _pendingDownloads) {
      if (pending.remotePath == token) {
        item = pending;
        break;
      }
    }
    if (item != null && item.isRootCoordinate) {
      if (!_c.checkoutMode) {
        showToast(
          context,
          L10n.t(
            '当前宿主不支持关联检出断点，无法恢复',
            'This host cannot resume a checkout-root download',
          ),
        );
        return;
      }
      if (item.sessionId != widget.sessionId) {
        showToast(
          context,
          L10n.t(
            '该断点属于其他会话，无法恢复',
            'That partial download belongs to another session',
          ),
        );
        return;
      }
      // 任务坐标原样恢复（切根不重定向）；失根时由请求失败停止，绝不回落 cwd。
      await _startTargetDownload(
        BrowseTarget.root(
          rootId: item.rootId!,
          relativePath: item.relativePath!,
        ),
        legacyResumePath: item.legacyStorageKey ? item.remotePath : null,
      );
      return;
    }
    // 旧无根记录：只按旧 cwd 包含规则恢复，不得推断为外部根。
    final path = item?.remotePath ?? token;
    if (_c.checkoutMode) {
      final relative = relativePathWithinRoot(_c.root, path);
      if (relative == null) {
        showToast(
          context,
          L10n.t(
            '该断点不在当前会话工作目录内',
            'That partial file is outside this session workspace',
          ),
        );
        return;
      }
      await _startTargetDownload(
        BrowseTarget.root(rootId: _c.currentRootId, relativePath: relative),
        legacyResumePath: path,
      );
      return;
    }
    if (relativePathWithinRoot(_c.root, path) == null) {
      showToast(context, L10n.t('该断点不在当前会话工作目录内', 'That partial file is outside this session workspace'));
      return;
    }
    await _startTargetDownload(BrowseTarget.legacy(path));
  }

  Widget? _downloadBar() {
    if (widget.selectionMode || !_api.sessionRelativeFilesSupported) return null;
    final downloader = _downloader;
    if (downloader == null || downloader.phase == SessionFileDownloadPhase.idle) {
      return null;
    }
    final phase = downloader.phase;
    final progress = downloader.progress;
    final fraction = progress.fraction;
    final status = switch (phase) {
      SessionFileDownloadPhase.downloading => fraction == null
          ? _formatBytes(progress.received)
          : '${(fraction * 100).round()}% · ${_formatBytes(progress.received)}',
      SessionFileDownloadPhase.paused => L10n.t('已暂停 · 进度已保留', 'Paused · progress kept'),
      SessionFileDownloadPhase.saving => L10n.t('正在保存…', 'Saving…'),
      SessionFileDownloadPhase.failed => L10n.t('下载失败', 'Download failed'),
      SessionFileDownloadPhase.done => L10n.t('已完成', 'Completed'),
      SessionFileDownloadPhase.idle => '',
    };
    return Material(
      color: DshColors.surface(context),
      child: SafeArea(
        top: false,
        child: Container(
          key: const ValueKey('sf-download-bar'),
          padding: const EdgeInsets.fromLTRB(16, 8, 8, 8),
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: Theme.of(context).dividerColor.withValues(alpha: 0.5))),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      downloader.name ?? '',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                    ),
                  ),
                  Text(
                    status,
                    key: const ValueKey('sf-download-status'),
                    maxLines: 1,
                    style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                  ),
                  if (phase == SessionFileDownloadPhase.downloading)
                    IconButton(
                      key: const ValueKey('sf-download-pause'),
                      tooltip: L10n.t('暂停', 'Pause'),
                      onPressed: downloader.pause,
                      icon: const Icon(Icons.pause, size: 20),
                    )
                  else if (phase == SessionFileDownloadPhase.paused ||
                      phase == SessionFileDownloadPhase.failed)
                    IconButton(
                      key: const ValueKey('sf-download-resume'),
                      tooltip: phase == SessionFileDownloadPhase.failed
                          ? L10n.t('重试', 'Retry')
                          : L10n.t('继续', 'Resume'),
                      onPressed: () => unawaited(downloader.retry()),
                      icon: Icon(
                        phase == SessionFileDownloadPhase.failed
                            ? Icons.refresh
                            : Icons.play_arrow,
                        size: 20,
                      ),
                    ),
                  if (phase == SessionFileDownloadPhase.failed)
                    IconButton(
                      key: const ValueKey('sf-download-details'),
                      tooltip: L10n.t('详情', 'Details'),
                      onPressed: () => unawaited(_showFailureDialog(downloader)),
                      icon: const Icon(Icons.info_outline, size: 20),
                    ),
                ],
              ),
              const SizedBox(height: 4),
              LinearProgressIndicator(
                key: const ValueKey('sf-download-progress'),
                value: phase == SessionFileDownloadPhase.saving
                    ? null
                    : fraction,
                minHeight: 2,
              ),
            ],
          ),
        ),
      ),
    );
  }

  static String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KiB';
    if (bytes < 1024 * 1024 * 1024) {
      return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MiB';
    }
    return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(1)} GiB';
  }

  // ── 文件预览 ──
  //
  // 渲染交给统一的 GitFileViewer（issue #42）：本页只保留「取数 + 返回目录」的
  // 适配职责；Markdown 切换、行号、横向滚动与复制等交互由组件统一提供。
  Widget _preview() {
    final v = _c.preview;
    if (v is PreviewUnavailable) {
      // issue #97：不可预览不再只给一句提示——展示文件信息卡（类型/大小/
      // 修改时间/前 64 字节 hexdump + 下载），用户能分辨「文件坏了」还是
      // 「格式不支持预览」。返回与提交历史入口保持不变。
      final info = _c.previewInfo;
      if (info != null) {
        return FileInfoCard(
          key: const Key('sf-preview'),
          info: info,
          onDownload: () => unawaited(_downloadPreview()),
          downloading: _previewDownloading,
          leading: _previewBackButton(),
          topActions: [..._historyActions(), ..._previewDownloadActions()],
          keys: const FileInfoKeys(prefix: 'sf-preview'),
        );
      }
      return GitFileViewer(
        key: const Key('sf-preview'),
        mode: GitFileViewerMode.content,
        path: _c.previewPath,
        notice: v.reason,
        leading: _previewBackButton(),
        topActions: [..._historyActions(), ..._previewDownloadActions()],
        keys: const GitFileViewerKeys(prefix: 'sf-preview', modePrefix: 'sf'),
      );
    }
    if (v is! PreviewText) {
      return const Center(child: CircularProgressIndicator());
    }
    final imageCoords = _markdownImageCoordinates();
    final previewGeneration = _previewMarkdownGeneration;
    final previewKey = _previewMarkdownKey;
    bool imageRequestStillWanted() =>
        mounted &&
        _previewMarkdownGeneration == previewGeneration &&
        _previewMarkdownKey == previewKey &&
        _c.stage == BrowseStage.preview &&
        _c.preview is PreviewText;
    return GitFileViewer(
      key: const Key('sf-preview'),
      mode: GitFileViewerMode.content,
      path: _c.previewPath,
      content: v.text,
      imageLoader: imageCoords == null || previewKey == null
          ? null
          : _previewMarkdownImages.loaderFor(
              documentPath: imageCoords.documentPath,
              rootId: imageCoords.rootId,
              requestGuard: imageRequestStillWanted,
            ),
      imageUserAction: imageCoords == null || previewKey == null
          ? null
          : _previewMarkdownImages.userActionFor(
              documentPath: imageCoords.documentPath,
              rootId: imageCoords.rootId,
              requestGuard: imageRequestStillWanted,
            ),
      encodingLabel: v.encodingLabel,
      truncated: v.truncated,
      truncatedMessage: L10n.t(
        '文件较大，仅显示前 ${v.bytesShown ~/ 1024} KiB',
        'File is large: showing first ${v.bytesShown ~/ 1024} KiB',
      ),
      leading: _previewBackButton(),
      topActions: [..._historyActions(), ..._previewDownloadActions()],
      keys: const GitFileViewerKeys(prefix: 'sf-preview', modePrefix: 'sf'),
    );
  }

  /// issue #276 A：Markdown 文件预览的本地图片坐标。
  ///
  /// 根模式使用 `selectedRootId + 根内相对路径`；legacy 使用 cwd 相对文档路径
  /// （`/workspace-image`）。无法映射到这两种坐标时不注入 loader，避免猜路径。
  ({String documentPath, String? rootId})? _markdownImageCoordinates() {
    if (!isMarkdownPath(_c.previewPath)) return null;
    if (_c.checkoutMode) {
      final rootId = _c.selectedRootId;
      final documentPath = normalizeSessionRelativePath(_c.previewPath);
      if (rootId.isEmpty || documentPath == null) return null;
      return (documentPath: documentPath, rootId: rootId);
    }
    final documentPath = relativePathWithinRoot(_c.root, _c.previewPath);
    if (documentPath == null || documentPath.isEmpty) return null;
    return (documentPath: documentPath, rootId: null);
  }

  Widget _previewBackButton() => IconButton(
    key: const Key('sf-preview-back'),
    icon: const Icon(Icons.arrow_back),
    tooltip: L10n.t('返回目录', 'Back to directory'),
    onPressed: () => _c.closePreview(),
  );

  // ── 错误 ──
  Widget _errorBanner() {
    return Container(
      width: double.infinity,
      color: DshColors.brandSoft(context),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      child: Row(
        children: [
          Expanded(
            child: Text(
              _c.errorReason,
              key: const Key('sf-error-banner'),
              style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
            ),
          ),
          TextButton(
            key: const Key('sf-retry'),
            onPressed: () => _c.retry(),
            child: Text(L10n.t('重试', 'Retry')),
          ),
        ],
      ),
    );
  }

  Widget _errorPane() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.folder_off_outlined,
              size: 40,
              color: DshColors.ink3(context),
            ),
            const SizedBox(height: 12),
            Text(
              _c.errorReason,
              key: const Key('sf-error'),
              textAlign: TextAlign.center,
              style: TextStyle(color: DshColors.ink2(context)),
            ),
            const SizedBox(height: 16),
            FilledButton(
              key: const Key('sf-retry'),
              onPressed: () => _c.retry(),
              child: Text(L10n.t('重试', 'Retry')),
            ),
          ],
        ),
      ),
    );
  }
}
