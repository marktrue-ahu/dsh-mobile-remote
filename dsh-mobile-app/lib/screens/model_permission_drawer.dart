// GitLab #189：模型与权限全屏抽屉（两个输入栏图标共用，入口只决定初始 Tab）。
//
// 规格（设计稿 v2 / SPEC-189）：
// - 头部 56dp：× 44dp 命中 / 标题 16 w700 居中 / 完成 14 brand；
// - Tab 44dp：选中 brand 14 w600 + 3dp 指示条；
// - Tab1 当前模型卡（min 80dp，常驻）→ 搜索 40dp → 供应商分组卡
//   （组头 40dp、模型行 56dp、卡间距 10dp、默认只展开当前供应商）；
// - Tab2 当前权限卡 → 预设行 60dp → 页脚与权限说明；danger 仍走既有二次确认；
// - 不可用模型：可见、ink3 名称 + 「不可用」chip + 原因副行、不可点（用现有
//   provider.dormant 推导，不新增宿主契约字段）；
// - 加载中 / 空结果 / 加载失败三态与 v1 图 05/06 一致；
// - 副文案统一 ink2（ink3 对比度不达标，仅作装饰）。
import 'dart:async';

import 'package:flutter/material.dart';

import '../l10n.dart';
import '../models.dart';
import '../store.dart';
import '../theme.dart';
import '../toast.dart';
import '../api.dart';
import 'dsh_settings_center_screen.dart';
import 'sheets.dart' show askDangerConfirm;
import '../widgets/team_mode_switch.dart';

/// 打开全屏抽屉。[initialTab] 0 = 模型与推理；1 = 权限预设。
///
/// #201：传入 [draft] / [permissionDraft] 即进入「新建会话」模式——抽屉只把
/// 选择写进草稿（[onDraftChanged] 通知调用方刷新），不触碰当前会话的
/// `sessionConfig`；点「创建」时由调用方随创建请求提交。两条入口共用本组件。
Future<void> showModelPermissionDrawer(
  BuildContext context,
  AppStore store, {
  int initialTab = 0,
  NewSessionModelDraft? draft,
  NewSessionPermissionDraft? permissionDraft,
  VoidCallback? onDraftChanged,
}) {
  assert(
    draft == null || permissionDraft != null,
    '新建会话模式必须同时提供模型与权限草稿',
  );
  final hostContext = context;
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    backgroundColor: Theme.of(context).scaffoldBackgroundColor,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(
        top: Radius.circular(DshTheme.radiusLg),
      ),
    ),
    builder: (sheetCtx) => FractionallySizedBox(
      heightFactor: 1,
      child: ModelPermissionDrawer(
        store: store,
        initialTab: initialTab,
        draft: draft,
        permissionDraft: permissionDraft,
        onDraftChanged: onDraftChanged,
        // 新建会话不离开草稿弹层；会话内仍保留「前往提供商设置」回退入口。
        onOpenProviders: draft != null
            ? null
            : () {
                Navigator.of(sheetCtx).pop();
                openDshSettingsCenter(hostContext, store, initialSection: DshSettingsSection.models);
              },
      ),
    ),
  );
}

class ModelPermissionDrawer extends StatefulWidget {
  final AppStore store;
  final int initialTab;
  final VoidCallback? onOpenProviders;

  /// #201：新建会话模型草稿；null 表示会话内模式（直接写 `sessionConfig`）。
  final NewSessionModelDraft? draft;

  /// #201：新建会话权限草稿；与 [draft] 同时提供。
  final NewSessionPermissionDraft? permissionDraft;

  /// #201：草稿变化后通知调用方（新建会话弹层刷新摘要行）。
  final VoidCallback? onDraftChanged;

  const ModelPermissionDrawer({
    super.key,
    required this.store,
    this.initialTab = 0,
    this.onOpenProviders,
    this.draft,
    this.permissionDraft,
    this.onDraftChanged,
  });

  @override
  State<ModelPermissionDrawer> createState() => _ModelPermissionDrawerState();
}

class _ModelPermissionDrawerState extends State<ModelPermissionDrawer> {
  static const _followDefaultToken = '__follow_model_default__';

  late int _tab = widget.initialTab.clamp(0, 1);
  Catalog? _catalog;
  bool _loading = false;
  bool _loadFailed = false;
  String? _errorReason;
  bool _saving = false;
  final Set<String> _expandedProviders = <String>{};
  final TextEditingController _searchCtrl = TextEditingController();
  String _query = '';
  Timer? _searchDebounce;

  AppStore get _store => widget.store;

  @override
  void initState() {
    super.initState();
    _catalog = _store.catalog;
    _store.addListener(_onStoreChanged);
    if (_catalog == null) {
      unawaited(_loadCatalog());
    } else {
      _expandCurrentProvider();
    }
  }

  @override
  void dispose() {
    _store.removeListener(_onStoreChanged);
    _searchDebounce?.cancel();
    _searchCtrl.dispose();
    super.dispose();
  }

  void _onStoreChanged() {
    if (!mounted) return;
    setState(() {});
  }

  Future<void> _loadCatalog({bool force = false}) async {
    if (mounted) {
      setState(() {
        _loading = true;
        _loadFailed = false;
        _errorReason = null;
      });
    }
    final catalog = await _store.refreshCatalog(force: force);
    if (!mounted) return;
    if (catalog == null) {
      setState(() {
        _loading = false;
        _loadFailed = true;
        _errorReason = L10n.t(
          '连接宿主超时，请检查网络后重试',
          'Timed out reaching the host — check your network and retry',
        );
      });
      return;
    }
    setState(() {
      _catalog = catalog;
      _loading = false;
      _loadFailed = false;
    });
    _expandCurrentProvider();
  }

  void _expandCurrentProvider() {
    // #201：新建模式没有「当前会话」；优先展开草稿所选供应商，未选时展开第一组，
    // 避免列表全折叠。会话内保持 #189 语义（当前供应商，缺失则不展开）。
    final provider =
        _activeProvider ??
        _selectedModel?.provider ??
        (widget.draft != null ? _providerOrder.firstOrNull : null);
    if (provider == null || provider.isEmpty) return;
    _expandedProviders.add(provider);
  }

  // ── 选择目标（#201：会话内配置 vs 新建会话草稿） ──────────────────

  bool get _isNewSession => widget.draft != null;

  String? get _activeProvider =>
      _isNewSession ? widget.draft!.model?.provider : _store.sessionConfig.provider;

  String? get _activeModelId =>
      _isNewSession ? widget.draft!.model?.id : _store.sessionConfig.model;

  String? get _activeEffort =>
      _isNewSession ? widget.draft!.reasoningEffort : _store.sessionConfig.reasoningEffort;

  String? get _activePermission => _isNewSession
      ? widget.permissionDraft!.permissionPreset
      : _store.sessionConfig.permissionPreset;

  bool get _needsEffortReselection =>
      _isNewSession && widget.draft!.needsEffortReselection;

  bool _isActiveModel(CatalogModel model) {
    final id = _activeModelId;
    if (id == null || id != model.id) return false;
    final provider = _activeProvider;
    return provider == null || provider == model.provider;
  }

  void _notifyDraftChanged() => widget.onDraftChanged?.call();

  // ── 目录派生 ──────────────────────────────────────────────────────

  List<CatalogModel> get _models => _catalog?.models ?? const <CatalogModel>[];

  CatalogModel? get _selectedModel {
    final id = _activeModelId;
    if (id == null) return null;
    final provider = _activeProvider;
    for (final m in _models) {
      if (m.id == id && (provider == null || m.provider == provider)) {
        return m;
      }
    }
    for (final m in _models) {
      if (m.id == id) return m;
    }
    return _isNewSession ? widget.draft!.model : null;
  }

  String _providerName(String? providerId) {
    if (providerId == null || providerId.isEmpty) {
      return L10n.t('未配置', 'Not configured');
    }
    for (final p in _catalog?.providers ?? const <ProviderInfo>[]) {
      if (p.id == providerId) return p.name;
    }
    return providerId;
  }

  bool _isProviderDormant(String providerId) {
    for (final p in _catalog?.providers ?? const <ProviderInfo>[]) {
      if (p.id == providerId) return p.dormant;
    }
    return false;
  }

  String _effortName(CatalogModel? model, String id) {
    for (final e in model?.reasoning?.efforts ?? const <ReasoningEffort>[]) {
      if (e.id == id) return e.name;
    }
    return id;
  }

  String _currentEffortLabel() {
    final model = _selectedModel;
    if (_needsEffortReselection) {
      return L10n.t('需重新选择', 'Reselect');
    }
    final current = _activeEffort;
    if (current != null) return _effortName(model, current);
    final fallback = model?.reasoning?.defaultEffort;
    if (fallback != null) return _effortName(model, fallback);
    return L10n.t('默认', 'Default');
  }

  bool get _canPickEffort =>
      (_selectedModel?.reasoning?.efforts ?? const <ReasoningEffort>[])
          .isNotEmpty;

  String _formatContext(int? window) {
    if (window == null || window <= 0) return '';
    if (window >= 1024) {
      final thousands = window / 1000;
      if (thousands >= 1) return '${thousands.round()}K';
    }
    return '$window';
  }

  List<CatalogModel> get _filteredModels {
    final q = _query.trim().toLowerCase();
    if (q.isEmpty) return _models;
    return _models
        .where((m) {
          final providerName = _providerName(m.provider).toLowerCase();
          return m.name.toLowerCase().contains(q) ||
              m.id.toLowerCase().contains(q) ||
              providerName.contains(q);
        })
        .toList(growable: false);
  }

  bool get _isSearching => _query.trim().isNotEmpty;

  List<String> get _providerOrder {
    final order = <String>[];
    for (final p in _catalog?.providers ?? const <ProviderInfo>[]) {
      if (_models.any((m) => m.provider == p.id)) order.add(p.id);
    }
    for (final m in _models) {
      if (!order.contains(m.provider)) order.add(m.provider);
    }
    return order;
  }

  Map<String, List<CatalogModel>> get _groupedModels {
    final groups = <String, List<CatalogModel>>{};
    for (final m in _filteredModels) {
      groups.putIfAbsent(m.provider, () => <CatalogModel>[]).add(m);
    }
    return groups;
  }

  List<String> get _visibleGroups {
    final groups = _groupedModels;
    final order = _providerOrder;
    return order.where(groups.containsKey).toList(growable: false);
  }

  bool _isExpanded(String providerId) {
    // 搜索时命中分组自动展开；清空搜索恢复抽屉内的折叠记忆。
    if (_isSearching) return true;
    return _expandedProviders.contains(providerId);
  }

  // ── 交互 ──────────────────────────────────────────────────────────

  void _onQueryChanged(String value) {
    _searchDebounce?.cancel();
    _query = value.trim();
    if (_query.isEmpty) {
      if (mounted) setState(() {});
      return;
    }
    _searchDebounce = Timer(const Duration(milliseconds: 300), () {
      if (mounted) setState(() {});
    });
  }

  void _clearSearch() {
    _searchDebounce?.cancel();
    _searchCtrl.clear();
    setState(() => _query = '');
  }

  Future<void> _pickModel(CatalogModel model) async {
    if (_saving) return;
    // #201：新建模式只暂存进草稿，不写当前会话 sessionConfig。
    if (_isNewSession) {
      widget.draft!.selectModel(model);
      setState(() => _expandedProviders.add(model.provider));
      _notifyDraftChanged();
      return;
    }
    final messenger = ScaffoldMessenger.of(context);
    setState(() => _saving = true);
    try {
      await _store.applySessionConfig({
        'provider': model.provider,
        'model': model.id,
      });
      if (!mounted) return;
      setState(() => _expandedProviders.add(model.provider));
    } catch (e) {
      // 目录可能已过期：强制绕开服务端缓存重拉，再明确报错。
      if (e is ApiException &&
          (e.code == 'session/model-unavailable' ||
              e.code == 'model-select-failed')) {
        await _store.refreshCatalog(force: true);
      }
      showToastAt(messenger, '${L10n.t('切换失败：', 'Switch failed: ')}$e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  /// #201：新建模式回到「电脑端默认模型」（不指定 provider/model）。
  void _pickDesktopDefault() {
    if (!_isNewSession) return;
    widget.draft!.selectModel(null);
    setState(() {});
    _notifyDraftChanged();
  }

  Future<void> _pickEffort(String? effort) async {
    if (_saving) return;
    if (_isNewSession) {
      widget.draft!.selectEffort(effort);
      setState(() {});
      _notifyDraftChanged();
      return;
    }
    final messenger = ScaffoldMessenger.of(context);
    setState(() => _saving = true);
    try {
      await _store.applySessionConfig(
        effort == null
            ? {'resetReasoningEffort': true}
            : {'reasoningEffort': effort},
      );
      if (mounted) setState(() {});
    } catch (e) {
      if (e is ApiException &&
          (e.code == 'session/model-unavailable' ||
              e.code == 'model-select-failed')) {
        await _store.refreshCatalog(force: true);
      }
      showToastAt(messenger, '${L10n.t('切换失败：', 'Switch failed: ')}$e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _openEffortPicker() async {
    if (_saving || !_canPickEffort) return;
    final model = _selectedModel!;
    final efforts = model.reasoning!.efforts;
    final isDefault = _activeEffort == null && !_needsEffortReselection;
    final picked = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      backgroundColor: DshColors.surface(context),
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(
          top: Radius.circular(DshTheme.radiusLg),
        ),
      ),
      builder: (ctx) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Center(
                child: Container(
                  width: 36,
                  height: 4,
                  decoration: BoxDecoration(
                    color: DshColors.line(ctx),
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              const SizedBox(height: 12),
              Text(
                L10n.t('推理强度', 'Reasoning effort'),
                textAlign: TextAlign.center,
                style: const TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 8),
              Flexible(
                child: SingleChildScrollView(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      _optionRow(
                        ctx,
                        key: const ValueKey('drawer-effort-default'),
                        name: L10n.t('跟随模型默认', 'Follow model default'),
                        sub: model.reasoning!.defaultEffort == null
                            ? null
                            : '${L10n.t('默认强度', 'Default effort')}: '
                                  '${_effortName(model, model.reasoning!.defaultEffort!)}',
                        active: isDefault,
                        onTap: () => Navigator.of(ctx).pop(_followDefaultToken),
                      ),
                      for (final effort in efforts)
                        _optionRow(
                          ctx,
                          key: ValueKey('drawer-effort-${effort.id}'),
                          name: effort.name,
                          sub: effort.description,
                          active:
                              !isDefault &&
                              _activeEffort == effort.id,
                          onTap: () => Navigator.of(ctx).pop(effort.id),
                        ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
    if (!mounted) return;
    if (picked == null) return;
    if (picked == _followDefaultToken) {
      await _pickEffort(null);
    } else {
      await _pickEffort(picked);
    }
  }

  Future<void> _pickPermission(PermissionPreset preset) async {
    if (_saving) return;
    if (_activePermission == preset.id) return;
    final messenger = ScaffoldMessenger.of(context);
    final danger = preset.id == 'danger-full-access';
    if (danger) {
      final confirmed = await askDangerConfirm(context);
      if (!mounted || confirmed != true) return;
    }
    // #201：新建模式只暂存；danger 的确认意图一并记入草稿，创建时不再二次询问。
    if (_isNewSession) {
      widget.permissionDraft!.select(preset.id, confirmed: danger);
      setState(() {});
      _notifyDraftChanged();
      if (danger) {
        showToastAt(messenger, L10n.t('已启用完全访问', 'Full access enabled'));
      }
      return;
    }
    setState(() => _saving = true);
    try {
      await _store.applySessionConfig({
        'permissionPreset': preset.id,
        if (danger) 'confirmDanger': true,
      });
      if (!mounted) return;
      setState(() {});
      if (danger) {
        showToastAt(messenger, L10n.t('已启用完全访问', 'Full access enabled'));
      }
    } catch (e) {
      showToastAt(messenger, '${L10n.t('切换失败：', 'Switch failed: ')}$e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  // ── 结构 ──────────────────────────────────────────────────────────

  @override
  Widget build(BuildContext context) {
    return Material(
      key: const ValueKey('model-permission-drawer'),
      color: Theme.of(context).scaffoldBackgroundColor,
      child: SafeArea(
        top: true,
        bottom: false,
        child: Column(
          children: [
            _buildHeader(context),
            Container(height: 1, color: DshColors.line(context)),
            _buildTabs(context),
            Expanded(
              child: IndexedStack(
                index: _tab,
                children: [
                  _buildModelsTab(context),
                  _buildPermissionsTab(context),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildHeader(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final brand = DshColors.brand(context);
    return SizedBox(
      height: 56,
      child: Stack(
        alignment: Alignment.center,
        children: [
          Align(
            alignment: Alignment.centerLeft,
            child: Semantics(
              button: true,
              label: L10n.t('关闭', 'Close'),
              child: InkWell(
                key: const ValueKey('model-drawer-close'),
                onTap: () => Navigator.of(context).pop(),
                child: SizedBox(
                  width: 44,
                  height: 44,
                  child: Icon(Icons.close, size: 20, color: ink2),
                ),
              ),
            ),
          ),
          Text(
            L10n.t('模型与权限', 'Model & permissions'),
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
          ),
          Align(
            alignment: Alignment.centerRight,
            child: Semantics(
              button: true,
              label: L10n.t('完成', 'Done'),
              child: InkWell(
                key: const ValueKey('model-drawer-done'),
                onTap: () => Navigator.of(context).pop(),
                child: SizedBox(
                  width: 64,
                  height: 44,
                  child: Center(
                    child: Text(
                      L10n.t('完成', 'Done'),
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        color: brand,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTabs(BuildContext context) {
    return SizedBox(
      height: 44,
      child: Row(
        children: [
          Expanded(
            child: _tabButton(context, 0, L10n.t('模型与推理', 'Model & reasoning')),
          ),
          Expanded(
            child: _tabButton(context, 1, L10n.t('权限预设', 'Permission presets')),
          ),
        ],
      ),
    );
  }

  Widget _tabButton(BuildContext context, int index, String label) {
    final active = _tab == index;
    final color = active ? DshColors.brand(context) : DshColors.ink2(context);
    return Semantics(
      key: ValueKey(
        index == 0 ? 'drawer-tab-models' : 'drawer-tab-permissions',
      ),
      button: true,
      selected: active,
      label: label,
      child: InkWell(
        onTap: () => setState(() => _tab = index),
        child: ExcludeSemantics(
          child: Column(
            children: [
              Expanded(
                child: Center(
                  child: Text(
                    label,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      color: color,
                    ),
                  ),
                ),
              ),
              AnimatedContainer(
                duration: const Duration(milliseconds: 160),
                height: 3,
                width: active ? 56 : 0,
                decoration: BoxDecoration(
                  color: DshColors.brand(context),
                  borderRadius: const BorderRadius.vertical(
                    top: Radius.circular(2),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  // ── Tab1：模型与推理 ──────────────────────────────────────────────

  Widget _buildModelsTab(BuildContext context) {
    // 当前配置卡与搜索框「常驻」：只有模型分组区滚动。
    return Column(
      key: const ValueKey('drawer-models-tab-content'),
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
          child: _buildCurrentModelCard(context),
        ),
        const SizedBox(height: 12),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: _buildSearchField(context),
        ),
        const SizedBox(height: 12),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
            children: [
              ..._buildModelsBody(context),
              // GitLab #200（F4）：会话级团队开关。独立 widget（子代理/旧宿主/新建草稿
              // 在 widget 内部隐藏），不改变模型列表的既有结构。
              TeamModeSwitch(store: _store),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildCurrentModelCard(BuildContext context) {
    final model = _selectedModel;
    final isDraft = _isNewSession;
    final modelLabel = isDraft
        ? (widget.draft!.model?.name ?? L10n.t('电脑端默认', 'Desktop default'))
        : (_activeModelId ?? model?.name ?? L10n.t('未配置', 'Not configured'));
    final provider = _providerName(_activeProvider ?? model?.provider);
    final effort = _currentEffortLabel();
    final sub = isDraft && widget.draft!.model == null
        ? L10n.t(
            '跟随电脑端当前默认模型',
            'Uses the desktop default model',
          )
        : '$provider · ${L10n.t('推理强度', 'Effort')} $effort';
    return Container(
      key: const ValueKey('drawer-current-config'),
      constraints: const BoxConstraints(minHeight: 80),
      padding: const EdgeInsets.fromLTRB(14, 10, 12, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  isDraft
                      ? L10n.t('新建会话模型', 'New session model')
                      : L10n.t('当前模型', 'Current model'),
                  style: TextStyle(
                    fontSize: 10.5,
                    color: DshColors.ink2(context),
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  modelLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  sub,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11.5,
                    color: DshColors.ink2(context),
                  ),
                ),
              ],
            ),
          ),
          if (_canPickEffort) ...[
            const SizedBox(width: 8),
            Semantics(
              button: true,
              label: L10n.t(
                '推理强度 $effort，点按更改',
                'Effort $effort. Tap to change',
              ),
              child: InkWell(
                key: const ValueKey('drawer-effort-pill'),
                borderRadius: BorderRadius.circular(999),
                onTap: _openEffortPicker,
                child: SizedBox(
                  height: 44,
                  child: Center(
                    child: Container(
                      height: 24,
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      decoration: BoxDecoration(
                        color: DshColors.line(context),
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            '${L10n.t('推理强度：', 'Effort: ')}$effort',
                            style: TextStyle(
                              fontSize: 11.5,
                              color: DshColors.ink2(context),
                            ),
                          ),
                          Icon(
                            Icons.arrow_drop_down,
                            size: 16,
                            color: DshColors.ink2(context),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildSearchField(BuildContext context) {
    return SizedBox(
      height: 40,
      child: TextField(
        key: const ValueKey('drawer-model-search'),
        controller: _searchCtrl,
        onChanged: _onQueryChanged,
        style: const TextStyle(fontSize: 13),
        decoration: InputDecoration(
          isDense: true,
          filled: true,
          fillColor: DshColors.surface(context),
          hintText: L10n.t('搜索模型或供应商', 'Search models or providers'),
          hintStyle: TextStyle(fontSize: 13, color: DshColors.ink2(context)),
          contentPadding: const EdgeInsets.symmetric(vertical: 10),
          prefixIcon: Icon(
            Icons.search,
            size: 17,
            color: DshColors.ink2(context),
          ),
          prefixIconConstraints: const BoxConstraints(
            minWidth: 40,
            minHeight: 40,
          ),
          suffixIconConstraints: const BoxConstraints(
            minWidth: 40,
            minHeight: 40,
          ),
          suffixIcon: _query.isEmpty
              ? null
              : IconButton(
                  key: const ValueKey('drawer-search-clear'),
                  tooltip: L10n.t('清除搜索', 'Clear search'),
                  icon: Icon(
                    Icons.close,
                    size: 16,
                    color: DshColors.ink2(context),
                  ),
                  onPressed: _clearSearch,
                ),
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(10),
            borderSide: BorderSide(color: DshColors.line(context)),
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(10),
            borderSide: BorderSide(color: DshColors.line(context)),
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(10),
            borderSide: BorderSide(color: DshColors.brand(context), width: 1.5),
          ),
        ),
      ),
    );
  }

  List<Widget> _buildModelsBody(BuildContext context) {
    if (_loading) return _buildLoadingBody(context);
    if (_loadFailed) return _buildFailedBody(context);
    if (_catalog == null) return _buildLoadingBody(context);
    final groups = _groupedModels;
    final visible = _visibleGroups;
    if (visible.isEmpty) {
      return _buildEmptyBody(context);
    }
    return [
      // #201：新建会话可显式回到「电脑端默认模型」（等价于不指定 provider/model）。
      if (_isNewSession && !_isSearching) ...[
        _buildDesktopDefaultRow(context),
        const SizedBox(height: 10),
      ],
      if (_isNewSession && widget.draft!.needsModelReselection) ...[
        Padding(
          key: const ValueKey('drawer-draft-model-reselection'),
          padding: const EdgeInsets.only(bottom: 8),
          child: Text(
            L10n.t(
              '原选模型已不可用，请重新选择',
              'Selected model unavailable; choose again',
            ),
            style: TextStyle(
              fontSize: 11.5,
              color: DshColors.danger(context),
            ),
          ),
        ),
      ],
      if (_needsEffortReselection) ...[
        Padding(
          key: const ValueKey('drawer-draft-effort-reselection'),
          padding: const EdgeInsets.only(bottom: 8),
          child: Text(
            L10n.t(
              '原选强度已失效，请重新选择强度或模型',
              'Previous effort is unavailable; choose an effort or model',
            ),
            style: TextStyle(
              fontSize: 11.5,
              color: DshColors.danger(context),
            ),
          ),
        ),
      ],
      if (_isSearching)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Text(
            L10n.t(
              '找到 ${_filteredModels.length} 个模型',
              '${_filteredModels.length} models found',
            ),
            style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
          ),
        ),
      for (final providerId in visible)
        _buildProviderGroup(context, providerId, groups[providerId]!),
    ];
  }

  /// #201：新建模式的「电脑端默认模型」行（恢复不指定模型）。
  Widget _buildDesktopDefaultRow(BuildContext context) {
    final active =
        widget.draft!.model == null && !widget.draft!.needsModelReselection;
    return Container(
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(14),
      ),
      clipBehavior: Clip.antiAlias,
      child: Semantics(
        button: true,
        selected: active,
        label: L10n.t(
          '电脑端默认模型，跟随电脑端当前默认部署',
          'Desktop default model, follows the desktop deployment',
        ),
        child: ExcludeSemantics(
          child: InkWell(
            key: const ValueKey('drawer-model-default'),
            onTap: _pickDesktopDefault,
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 56),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 8,
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            L10n.t('电脑端默认模型', 'Desktop default model'),
                            style: TextStyle(
                              fontSize: 14,
                              fontWeight: FontWeight.w600,
                              color: active ? DshColors.brand(context) : null,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            L10n.t(
                              '跟随电脑端当前默认部署',
                              'Follows the desktop deployment default',
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 11.5,
                              color: DshColors.ink2(context),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 8),
                    if (active)
                      Icon(
                        Icons.check,
                        size: 18,
                        color: DshColors.brand(context),
                      )
                    else
                      const SizedBox(width: 18),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  List<Widget> _buildLoadingBody(BuildContext context) {
    final line = DshColors.line(context);
    Widget skeleton() => Container(
      height: 78,
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            height: 14,
            width: 120,
            decoration: BoxDecoration(
              color: line,
              borderRadius: BorderRadius.circular(4),
            ),
          ),
          const SizedBox(height: 10),
          Container(
            height: 10,
            width: 210,
            decoration: BoxDecoration(
              color: line,
              borderRadius: BorderRadius.circular(4),
            ),
          ),
          const SizedBox(height: 8),
          Container(
            height: 10,
            width: 160,
            decoration: BoxDecoration(
              color: line,
              borderRadius: BorderRadius.circular(4),
            ),
          ),
        ],
      ),
    );
    return [
      Padding(
        key: const ValueKey('drawer-catalog-loading'),
        padding: const EdgeInsets.symmetric(vertical: 12),
        child: Text(
          L10n.t('正在加载模型目录…', 'Loading model catalog…'),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
        ),
      ),
      skeleton(),
      skeleton(),
      skeleton(),
    ];
  }

  List<Widget> _buildFailedBody(BuildContext context) {
    return [
      Padding(
        key: const ValueKey('drawer-catalog-error'),
        padding: const EdgeInsets.symmetric(vertical: 28),
        child: Column(
          children: [
            Container(
              width: 52,
              height: 52,
              decoration: BoxDecoration(
                color: DshColors.danger(context).withValues(alpha: 0.12),
                shape: BoxShape.circle,
              ),
              child: Icon(
                Icons.priority_high_rounded,
                size: 26,
                color: DshColors.danger(context),
              ),
            ),
            const SizedBox(height: 14),
            Text(
              L10n.t('模型目录加载失败', "Couldn't load the model catalog"),
              style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 6),
            Text(
              _errorReason ??
                  L10n.t('请检查网络后重试', 'Check your network and retry'),
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 12,
                color: DshColors.ink2(context),
                height: 1.5,
              ),
            ),
            const SizedBox(height: 12),
            FilledButton(
              key: const ValueKey('drawer-catalog-retry'),
              onPressed: _loading ? null : () => _loadCatalog(force: true),
              child: Text(L10n.t('重试', 'Retry')),
            ),
            if (widget.onOpenProviders != null)
              TextButton(
                key: const ValueKey('drawer-open-providers'),
                onPressed: widget.onOpenProviders,
                child: Text(L10n.t('前往提供商设置 →', 'Open provider settings →')),
              ),
          ],
        ),
      ),
    ];
  }

  List<Widget> _buildEmptyBody(BuildContext context) {
    return [
      Padding(
        key: const ValueKey('drawer-search-empty'),
        padding: const EdgeInsets.symmetric(vertical: 32),
        child: Column(
          children: [
            Container(
              width: 52,
              height: 52,
              decoration: BoxDecoration(
                color: DshColors.line(context),
                shape: BoxShape.circle,
              ),
              child: Icon(
                Icons.search_off,
                size: 24,
                color: DshColors.ink2(context),
              ),
            ),
            const SizedBox(height: 14),
            Text(
              L10n.t('没有匹配的模型', 'No matching models'),
              style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 6),
            Text(
              L10n.t(
                '换个关键词，或检查「未配置」的供应商',
                'Try another keyword, or check providers marked "Not configured"',
              ),
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 12,
                color: DshColors.ink2(context),
                height: 1.5,
              ),
            ),
            if (_isSearching) ...[
              const SizedBox(height: 12),
              TextButton(
                key: const ValueKey('drawer-search-empty-clear'),
                onPressed: _clearSearch,
                child: Text(L10n.t('清除搜索', 'Clear search')),
              ),
            ],
          ],
        ),
      ),
    ];
  }

  Widget _buildProviderGroup(
    BuildContext context,
    String providerId,
    List<CatalogModel> models,
  ) {
    final provider = _catalog?.providers
        .where((p) => p.id == providerId)
        .firstOrNull;
    final name = provider?.name ?? providerId;
    final dormant = provider?.dormant ?? false;
    final expanded = _isExpanded(providerId);
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(14),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          Semantics(
            button: true,
            expanded: expanded,
            label: '$name，${models.length} ${L10n.t('个模型', 'models')}',
            child: InkWell(
              key: ValueKey('drawer-provider-$providerId'),
              onTap: () => setState(() {
                if (expanded) {
                  _expandedProviders.remove(providerId);
                } else {
                  _expandedProviders.add(providerId);
                }
              }),
              child: ExcludeSemantics(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 40),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 4,
                    ),
                    child: Row(
                      children: [
                        Icon(
                          expanded
                              ? Icons.keyboard_arrow_down
                              : Icons.keyboard_arrow_right,
                          size: 17,
                          color: DshColors.ink2(context),
                        ),
                        const SizedBox(width: 6),
                        Flexible(
                          child: Text(
                            name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w700,
                              color: DshColors.ink2(context),
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                        Text(
                          '${models.length}',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: DshColors.ink2(context),
                          ),
                        ),
                        const Spacer(),
                        if (dormant)
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 6,
                              vertical: 2,
                            ),
                            decoration: BoxDecoration(
                              borderRadius: BorderRadius.circular(999),
                              border: Border.all(
                                color: DshColors.line(context),
                              ),
                            ),
                            child: Text(
                              L10n.t('未配置', 'Not configured'),
                              style: TextStyle(
                                fontSize: 10,
                                color: DshColors.ink2(context),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
          if (expanded)
            for (final model in models) ...[
              Container(height: 1, color: DshColors.line(context)),
              _buildModelRow(context, model),
            ],
        ],
      ),
    );
  }

  Widget _buildModelRow(BuildContext context, CatalogModel model) {
    final current = _isActiveModel(model);
    final dormant = _isProviderDormant(model.provider);
    final reason = dormant
        ? L10n.t('提供商未配置密钥', 'Provider key not configured')
        : null;
    final contextWindow = _formatContext(model.contextWindow);
    final subtitle = [
      model.id,
      if (contextWindow.isNotEmpty) contextWindow,
      if (model.imageSupported) L10n.t('支持图片', 'images'),
    ].join(' · ');
    final enabled = !dormant && !_saving;
    return Semantics(
      container: true,
      button: true,
      enabled: enabled,
      selected: current,
      label: dormant
          ? '${model.name}，${L10n.t('不可用', 'Unavailable')}，$reason'
          : '${model.name}，$subtitle',
      child: ExcludeSemantics(
        child: InkWell(
          key: ValueKey('drawer-model-${model.provider}-${model.id}'),
          onTap: enabled ? () => _pickModel(model) : null,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 56),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          model.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: dormant
                                ? DshColors.ink3(context)
                                : current
                                ? DshColors.brand(context)
                                : null,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          subtitle,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: DshColors.ink2(context),
                          ),
                        ),
                        if (reason != null)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              '${L10n.t('不可用', 'Unavailable')} · $reason',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 11.5,
                                color: DshColors.ink2(context),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  if (current)
                    Icon(Icons.check, size: 18, color: DshColors.brand(context))
                  else if (dormant)
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 7,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(color: DshColors.warn(context)),
                      ),
                      child: Text(
                        L10n.t('不可用', 'Unavailable'),
                        style: TextStyle(
                          fontSize: 10.5,
                          color: DshColors.warn(context),
                        ),
                      ),
                    )
                  else
                    const SizedBox(width: 18),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  // ── Tab2：权限预设 ────────────────────────────────────────────────

  Widget _buildPermissionsTab(BuildContext context) {
    final presets = _catalog?.permissionPresets ?? const <PermissionPreset>[];
    final effectiveId =
        _activePermission ?? _catalog?.defaults['permissionPreset'] as String?;
    // 当前权限卡常驻，预设列表与说明滚动。
    return Column(
      key: const ValueKey('drawer-permissions-tab-content'),
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
          child: _buildCurrentPermissionCard(context, effectiveId, presets),
        ),
        const SizedBox(height: 12),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
            children: [
              Container(
                decoration: BoxDecoration(
                  color: DshColors.surface(context),
                  borderRadius: BorderRadius.circular(14),
                ),
                clipBehavior: Clip.antiAlias,
                child: Column(
                  children: [
                    for (var i = 0; i < presets.length; i++) ...[
                      if (i > 0)
                        Container(height: 1, color: DshColors.line(context)),
                      _buildPermissionRow(context, presets[i], effectiveId),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Text(
                L10n.t(
                  '选择完全访问需确认风险',
                  'Selecting Full Access requires a risk confirmation',
                ),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 11, color: DshColors.ink2(context)),
              ),
              const SizedBox(height: 12),
              Container(
                padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
                decoration: BoxDecoration(
                  color: DshColors.surface(context),
                  borderRadius: BorderRadius.circular(14),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      L10n.t('权限说明', 'About permissions'),
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: DshColors.ink2(context),
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      L10n.t(
                        '完全访问允许 agent 读写文件并执行命令；仅在可信任务下使用，切换需二次确认。',
                        'Full access lets the agent read/write files and run commands. Use it only for trusted tasks; switching requires confirmation.',
                      ),
                      style: TextStyle(
                        fontSize: 12,
                        height: 1.6,
                        color: DshColors.ink2(context),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildCurrentPermissionCard(
    BuildContext context,
    String? effectiveId,
    List<PermissionPreset> presets,
  ) {
    final current = presets.where((p) => p.id == effectiveId).firstOrNull;
    final name =
        current?.name ??
        effectiveId ??
        L10n.t('默认（工作区写入）', 'Default (Workspace Write)');
    final sub = current?.description ?? effectiveId ?? '';
    return Container(
      key: const ValueKey('drawer-current-permission'),
      constraints: const BoxConstraints(minHeight: 80),
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            _isNewSession
                ? L10n.t('新建会话权限', 'New session permission')
                : L10n.t('当前权限', 'Current permission'),
            style: TextStyle(fontSize: 10.5, color: DshColors.ink2(context)),
          ),
          const SizedBox(height: 2),
          Text(
            name,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
          ),
          if (sub.isNotEmpty) ...[
            const SizedBox(height: 2),
            Text(
              effectiveId == null ? sub : '$effectiveId · $sub',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildPermissionRow(
    BuildContext context,
    PermissionPreset preset,
    String? effectiveId,
  ) {
    final active = preset.id == effectiveId;
    final danger = preset.id == 'danger-full-access';
    final nameColor = active
        ? DshColors.brand(context)
        : danger
        ? DshColors.warn(context)
        : null;
    return Semantics(
      container: true,
      button: true,
      selected: active,
      label: danger
          ? '${preset.name}，${L10n.t('需二次确认风险', 'requires risk confirmation')}'
          : preset.name,
      child: ExcludeSemantics(
        child: InkWell(
          key: ValueKey('drawer-permission-${preset.id}'),
          onTap: _saving ? null : () => _pickPermission(preset),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 60),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                children: [
                  if (danger) ...[
                    Icon(
                      Icons.warning_amber_rounded,
                      size: 17,
                      color: DshColors.warn(context),
                    ),
                    const SizedBox(width: 6),
                  ],
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          preset.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: nameColor,
                          ),
                        ),
                        if (preset.description.isNotEmpty)
                          Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Text(
                              preset.description,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 11.5,
                                color: DshColors.ink2(context),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  if (active)
                    Icon(Icons.check, size: 18, color: DshColors.brand(context))
                  else
                    const SizedBox(width: 18),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _optionRow(
    BuildContext context, {
    Key? key,
    required String name,
    String? sub,
    required bool active,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: key,
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 2),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    name,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      color: active
                          ? DshColors.brand(context)
                          : DshColors.ink(context),
                    ),
                  ),
                  if (sub != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 1),
                      child: Text(
                        sub,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: DshColors.ink2(context),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            if (active)
              Icon(Icons.check, size: 18, color: DshColors.brand(context))
            else
              const SizedBox(width: 18),
          ],
        ),
      ),
    );
  }
}
