// #231 / #245：电脑端设置 v2 只读发现（列表 → 命名空间详情）。
//
// 本页只做只读发现与展示：
//   - 先握手 `/api/host-settings/v2/capabilities`；旧宿主/无 v2 能力才回退旧只读
//     `/api/host-settings`；401/403/429/网络/5xx 不伪装成旧宿主；
//   - 列表展示所有可发现的命名空间（含第三方/autoGenerate:false），详情递归展示字段；
//   - 没有任何写入控件；secret/credential 只显示配置状态；
//   - 已知自定义页只标「电脑端操作」+ 说明，不伪造页面条目；
//   - 搜索只匹配标题/命名空间/字段路径，绝不搜索值或密钥。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../host_settings.dart';
import '../host_settings_v2.dart';
import '../l10n.dart';
import '../store.dart';
import '../theme.dart';

class _ApiV2DataSource implements HostSettingV2DataSource {
  final Api api;
  const _ApiV2DataSource(this.api);
  @override
  Future<HostSettingV2Capabilities> fetchCapabilities() => api.hostSettingsV2Capabilities();
  @override
  Future<HostSettingV2Page> fetchNamespaces({int limit = 50, String? cursor}) =>
      api.hostSettingsV2Namespaces(limit: limit, cursor: cursor);
  @override
  Future<HostSettingV2View> fetchDescribe(String ns) => api.hostSettingsV2Describe(ns);
}

String _targetComputerName(AppStore store) {
  final name = store.connections?.active?.displayName.trim() ?? '';
  if (name.isNotEmpty) return name;
  return L10n.t('当前电脑', 'This computer');
}

String _classifyError(Object error) {
  if (error is FormatException) return 'invalid';
  if (error is ApiException) {
    if (error.status == 401) return 'auth';
    if (error.status == 403) return 'denied';
    if (error.status == 404 || error.status == 405) return 'unsupported';
    if (error.status == 429) return 'rate';
    if (error.status == null) return 'offline';
    return 'server';
  }
  return 'server';
}

String _classifyDetailError(Object error) {
  if (error is ApiException && (error.status == 404 || error.code == 'namespace-gone')) {
    return 'gone';
  }
  return _classifyError(error);
}

String _errorTitle(String kind) => switch (kind) {
  'auth' => L10n.t('访问口令未通过验证', 'Authentication failed'),
  'denied' => L10n.t('电脑端拒绝了设置读取请求', 'The computer denied the settings request'),
  'rate' => L10n.t('请求过于频繁', 'Too many requests'),
  'offline' => L10n.t('无法连接电脑端', 'Cannot reach the computer'),
  'invalid' => L10n.t('电脑端返回了无法识别的设置数据', 'The computer returned unrecognized settings data'),
  'unsupported' => L10n.t('当前电脑端不支持查看设置', 'This computer does not support viewing settings'),
  'gone' => L10n.t('设置已不可用', 'Setting unavailable'),
  _ => L10n.t('读取电脑端设置失败', 'Failed to read computer settings'),
};

String _errorHint(String kind) => switch (kind) {
  'auth' => L10n.t('请在电脑上重新扫码连接后再试', 'Scan the QR code on the computer again, then retry'),
  'denied' => L10n.t('请检查电脑端插件状态后重试', 'Check the plugin on the computer and retry'),
  'rate' => L10n.t('请稍后重试', 'Try again later'),
  'offline' => L10n.t('请检查连接后重试', 'Check the connection and retry'),
  'invalid' => L10n.t('请升级电脑端插件或稍后重试', 'Update the plugin on the computer or retry later'),
  'unsupported' => L10n.t('请升级电脑端插件后重试', 'Update the plugin on the computer and retry'),
  'gone' => L10n.t('该设置命名空间可能已被移除或禁用，请返回列表', 'This settings namespace may have been removed or disabled; return to the list'),
  _ => L10n.t('请稍后重试', 'Try again later'),
};

String _staleText(String kind) => kind == 'offline'
    ? L10n.t('离线，可能过期', 'Offline, may be stale')
    : L10n.t('刷新失败，数据可能已过期', 'Refresh failed; data may be stale');

/// 电脑端设置（v2 列表；旧宿主回退既有只读查看器）。
class HostSettingsV2Screen extends StatefulWidget {
  final AppStore store;
  final HostSettingV2DataSource? dataSource;
  final Future<HostSettingsView> Function()? legacyLoader;

  const HostSettingsV2Screen({
    super.key,
    required this.store,
    this.dataSource,
    this.legacyLoader,
  });

  @override
  State<HostSettingsV2Screen> createState() => _HostSettingsV2ScreenState();
}

class _HostSettingsV2ScreenState extends State<HostSettingsV2Screen> {
  late final HostSettingV2DataSource _source =
      widget.dataSource ?? _ApiV2DataSource(widget.store.api);
  final TextEditingController _searchController = TextEditingController();
  String _query = '';
  HostSettingV2Filter _filter = HostSettingV2Filter.all;
  bool _loading = true;
  bool _refreshing = false;
  bool _legacyMode = false;
  HostSettingV2Capabilities? _caps;
  List<HostSettingV2Namespace> _items = const [];
  bool _partial = false;
  String _errorKind = '';
  String _staleKind = '';
  HostSettingsView? _legacyView;
  String _legacyErrorKind = '';
  String _legacyStaleKind = '';

  @override
  void initState() {
    super.initState();
    unawaited(_load(initial: true));
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _load({bool initial = false}) async {
    if (!mounted) return;
    setState(() {
      if (_legacyMode) {
        _refreshing = _legacyView != null && !initial;
        if (initial) _legacyErrorKind = '';
      } else {
        _loading = initial || (_caps == null && _items.isEmpty);
        _refreshing = !_loading;
        if (initial) {
          _errorKind = '';
          _staleKind = '';
        }
        _partial = false;
      }
    });
    if (_legacyMode) {
      await _loadLegacy(initial: initial);
      return;
    }
    try {
      final caps = await _source.fetchCapabilities();
      if (!mounted) return;
      if (!caps.valid) {
        _failLoad('invalid', initial: initial);
        return;
      }
      if (!caps.dynamicRead) {
        await _enterLegacy(initial: initial);
        return;
      }
      final result = await _fetchAllNamespaces(caps.epoch);
      if (!mounted) return;
      setState(() {
        _caps = caps;
        _items = result.items;
        _partial = result.partialError != null;
        _loading = false;
        _refreshing = false;
        _errorKind = '';
        _staleKind = result.partialError == null ? '' : _classifyError(result.partialError!);
      });
    } catch (error) {
      if (!mounted) return;
      if (error is ApiException && (error.status == 404 || error.status == 405)) {
        await _enterLegacy(initial: initial);
        return;
      }
      _failLoad(_classifyError(error), initial: initial);
    }
  }

  Future<({List<HostSettingV2Namespace> items, Object? partialError})>
      _fetchAllNamespaces(String epoch) async {
    final items = <HostSettingV2Namespace>[];
    String? cursor;
    Object? partialError;
    for (var page = 0; page < 20; page += 1) {
      try {
        final result = await _source.fetchNamespaces(limit: 50, cursor: cursor);
        if (result.epoch.isNotEmpty && result.epoch != epoch) {
          throw const FormatException('epoch-changed');
        }
        items.addAll(result.items);
        cursor = result.nextCursor;
        if (cursor == null || cursor.isEmpty) return (items: items, partialError: null);
      } catch (error) {
        partialError = error;
        break;
      }
    }
    if (items.isEmpty && partialError != null) throw partialError;
    return (items: items, partialError: partialError);
  }

  void _failLoad(String kind, {required bool initial}) {
    if (!mounted) return;
    setState(() {
      _loading = false;
      _refreshing = false;
      if (_items.isNotEmpty || _legacyView != null) {
        _staleKind = kind;
      } else {
        _errorKind = kind;
      }
    });
  }

  Future<void> _enterLegacy({bool initial = false}) async {
    if (!mounted) return;
    setState(() {
      _legacyMode = true;
      _caps = null;
      _items = const [];
      _partial = false;
      _loading = true;
      _refreshing = false;
      _errorKind = '';
      _staleKind = '';
    });
    await _loadLegacy(initial: initial);
  }

  Future<void> _loadLegacy({bool initial = false}) async {
    try {
      final view = await (widget.legacyLoader ?? () => widget.store.api.hostSettings())();
      if (!mounted) return;
      setState(() {
        _legacyView = view;
        _legacyErrorKind = '';
        _legacyStaleKind = '';
        _loading = false;
        _refreshing = false;
      });
    } catch (error) {
      if (!mounted) return;
      final kind = _classifyError(error);
      setState(() {
        _loading = false;
        _refreshing = false;
        if (_legacyView != null) {
          _legacyStaleKind = kind;
        } else {
          _legacyErrorKind = kind;
        }
      });
    }
  }

  void _clearSearch() {
    _searchController.clear();
    setState(() => _query = '');
  }

  void _showAll() => setState(() => _filter = HostSettingV2Filter.all);

  @override
  Widget build(BuildContext context) {
    final badge = _legacyMode
        ? L10n.t('只读', 'Read-only')
        : (_partial ? L10n.t('部分不可用', 'Partially unavailable') : L10n.t('只读', 'Read-only'));
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('host-settings-v2-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(
                L10n.t('电脑端设置', 'Computer settings'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
              ),
            ),
            const SizedBox(width: 8),
            Flexible(child: _Badge(label: badge, key: const ValueKey('host-settings-v2-badge'))),
          ],
        ),
        actions: [
          if (_refreshing)
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 16),
              child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
            )
          else
            IconButton(
              key: const ValueKey('host-settings-v2-refresh'),
              tooltip: L10n.t('刷新', 'Refresh'),
              icon: const Icon(Icons.refresh),
              onPressed: () => unawaited(_load()),
            ),
        ],
      ),
      body: _legacyMode ? _buildLegacyBody(context) : _buildV2Body(context),
    );
  }

  Widget _buildV2Body(BuildContext context) {
    if (_loading && _items.isEmpty) {
      return const Center(
        key: ValueKey('host-settings-v2-loading'),
        child: CircularProgressIndicator(),
      );
    }
    if (_errorKind.isNotEmpty && _items.isEmpty) {
      return _ErrorState(
        key: const ValueKey('host-settings-v2-error'),
        title: _errorTitle(_errorKind),
        hint: _errorHint(_errorKind),
        retryKey: const ValueKey('host-settings-v2-retry'),
        onRetry: () => unawaited(_load(initial: true)),
      );
    }
    final visible = _items
        .where((item) => item.matchesQuery(_query) && item.matchesFilter(_filter))
        .toList();
    final hasAny = _items.isNotEmpty;
    return RefreshIndicator(
      onRefresh: () => _load(),
      child: ListView(
        key: const PageStorageKey<String>('host-settings-v2-list'),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _SummaryCard(
            targetName: _targetComputerName(widget.store),
            dshVersion: _caps?.dshVersion ?? '',
            badges: [
              L10n.t('只读', 'Read-only'),
              if (_partial) L10n.t('部分不可用', 'Partially unavailable'),
            ],
          ),
          if (_staleKind.isNotEmpty) ...[
            const SizedBox(height: 10),
            _Banner(text: _staleText(_staleKind), icon: Icons.cloud_off_outlined),
          ],
          if (_partial) ...[
            const SizedBox(height: 10),
            _Banner(
              text: L10n.t('部分设置暂不可用，可重试刷新', 'Some settings are unavailable; refresh to retry'),
              icon: Icons.error_outline,
              onRetry: () => unawaited(_load()),
            ),
          ],
          const SizedBox(height: 12),
          _SearchBox(
            key: const ValueKey('host-settings-v2-search'),
            controller: _searchController,
            onChanged: (value) => setState(() => _query = value.trim()),
          ),
          const SizedBox(height: 10),
          _FilterChips(
            selected: _filter,
            onSelected: (filter) => setState(() => _filter = filter),
          ),
          const SizedBox(height: 12),
          if (!hasAny)
            _EmptyState(
              key: const ValueKey('host-settings-v2-empty'),
              text: L10n.t('电脑端没有可显示的设置项', 'No settings to show on this computer'),
              actionLabel: L10n.t('刷新', 'Refresh'),
              onAction: () => unawaited(_load(initial: true)),
            )
          else if (visible.isEmpty)
            _EmptyState(
              key: const ValueKey('host-settings-v2-no-match'),
              text: L10n.t('没有匹配的设置项', 'No matching settings'),
              actionLabel: _query.isNotEmpty
                  ? L10n.t('清除搜索', 'Clear search')
                  : L10n.t('显示全部', 'Show all'),
              onAction: _query.isNotEmpty ? _clearSearch : _showAll,
              secondaryLabel: _query.isNotEmpty && _filter != HostSettingV2Filter.all
                  ? L10n.t('显示全部', 'Show all')
                  : null,
              onSecondary: _query.isNotEmpty && _filter != HostSettingV2Filter.all
                  ? _showAll
                  : null,
            )
          else
            for (final item in visible) ...[
              _NamespaceTile(
                key: ValueKey('host-settings-v2-ns-${item.ns}'),
                namespace: item,
                onTap: () => Navigator.of(context).push(
                  MaterialPageRoute(
                    builder: (_) => HostSettingsV2DetailScreen(
                      store: widget.store,
                      dataSource: _source,
                      namespace: item,
                      capabilities: _caps!,
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 10),
            ],
          const SizedBox(height: 4),
          _FooterNote(
            text: L10n.t(
              '部分插件提供电脑端自定义设置页，手机端不显示；请在电脑端 DSH 设置中操作。',
              "Some plugins provide custom desktop settings pages that aren't shown on the phone; use DSH settings on the computer.",
            ),
            key: const ValueKey('host-settings-v2-desktop-note'),
          ),
          const SizedBox(height: 6),
          _FooterNote(
            text: L10n.t(
              '这些设置来自电脑端 DSH；当前仅支持只读查看，以电脑端为准。',
              'These settings come from DSH on the computer; this screen is read-only and the computer is authoritative.',
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildLegacyBody(BuildContext context) {
    if (_loading && _legacyView == null) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_legacyErrorKind.isNotEmpty && _legacyView == null) {
      return _ErrorState(
        title: _errorTitle(_legacyErrorKind),
        hint: _errorHint(_legacyErrorKind),
        retryKey: const ValueKey('host-settings-v2-retry'),
        onRetry: () => unawaited(_load(initial: true)),
      );
    }
    final legacy = _legacyView;
    if (legacy == null) {
      return const Center(child: CircularProgressIndicator());
    }
    final header = [
      _SummaryCard(
        targetName: _targetComputerName(widget.store),
        dshVersion: legacy.dshVersion,
        badges: [L10n.t('只读', 'Read-only')],
      ),
      const SizedBox(height: 10),
      _Banner(
        key: const ValueKey('host-settings-v2-legacy-hint'),
        text: L10n.t(
          '当前电脑端插件仅支持只读查看；修改将在后续版本提供',
          "This computer's plugin only supports viewing; editing will be available in a future version",
        ),
        icon: Icons.info_outline,
      ),
      if (_legacyStaleKind.isNotEmpty) ...[
        const SizedBox(height: 10),
        _Banner(text: _staleText(_legacyStaleKind), icon: Icons.cloud_off_outlined),
      ],
    ];
    if (!legacy.supported) {
      return ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          ...header,
          const SizedBox(height: 16),
          _ErrorState(
            title: legacy.reasonText(),
            hint: _errorHint('unsupported'),
            retryKey: const ValueKey('host-settings-v2-retry'),
            onRetry: () => unawaited(_load(initial: true)),
          ),
        ],
      );
    }
    final oldFilter = switch (_filter) {
      HostSettingV2Filter.all => HostSettingFilter.all,
      HostSettingV2Filter.overridden => HostSettingFilter.overridden,
      HostSettingV2Filter.delta => HostSettingFilter.delta,
    };
    final cards = <Widget>[];
    for (final broken in legacy.failedNamespaces) {
      cards.add(_LegacyBrokenCard(namespace: broken, onRetry: () => unawaited(_load())));
      cards.add(const SizedBox(height: 10));
    }
    var matched = 0;
    for (final namespace in legacy.visibleNamespaces) {
      final fields = namespace.filtered(oldFilter, _query);
      if (fields.isEmpty) continue;
      matched += 1;
      cards.add(_LegacyNamespaceCard(namespace: namespace, fields: fields));
      cards.add(const SizedBox(height: 10));
    }
    return RefreshIndicator(
      onRefresh: () => _load(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          ...header,
          const SizedBox(height: 12),
          _SearchBox(
            key: const ValueKey('host-settings-v2-search'),
            controller: _searchController,
            onChanged: (value) => setState(() => _query = value.trim()),
          ),
          const SizedBox(height: 10),
          _FilterChips(
            selected: _filter,
            onSelected: (filter) => setState(() => _filter = filter),
          ),
          const SizedBox(height: 12),
          if (cards.isEmpty && matched == 0)
            _EmptyState(
              text: L10n.t('没有匹配的设置项', 'No matching settings'),
              actionLabel: _query.isNotEmpty ? L10n.t('清除搜索', 'Clear search') : L10n.t('显示全部', 'Show all'),
              onAction: _query.isNotEmpty ? _clearSearch : _showAll,
            )
          else
            ...cards,
        ],
      ),
    );
  }
}

/// 命名空间详情（只读；无写控件）。
class HostSettingsV2DetailScreen extends StatefulWidget {
  final AppStore store;
  final HostSettingV2DataSource dataSource;
  final HostSettingV2Namespace namespace;
  final HostSettingV2Capabilities capabilities;

  const HostSettingsV2DetailScreen({
    super.key,
    required this.store,
    required this.dataSource,
    required this.namespace,
    required this.capabilities,
  });

  @override
  State<HostSettingsV2DetailScreen> createState() => _HostSettingsV2DetailScreenState();
}

class _HostSettingsV2DetailScreenState extends State<HostSettingsV2DetailScreen> {
  final TextEditingController _searchController = TextEditingController();
  String _query = '';
  HostSettingV2Filter _filter = HostSettingV2Filter.all;
  bool _loading = true;
  bool _refreshing = false;
  HostSettingV2View? _view;
  String _errorKind = '';
  String _staleKind = '';

  @override
  void initState() {
    super.initState();
    unawaited(_load(initial: true));
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _load({bool initial = false}) async {
    if (!mounted) return;
    setState(() {
      _loading = initial || _view == null;
      _refreshing = !_loading;
      if (initial) {
        _errorKind = '';
        _staleKind = '';
      }
    });
    try {
      final view = await widget.dataSource.fetchDescribe(widget.namespace.ns);
      if (!mounted) return;
      if (view.ns != widget.namespace.ns) {
        throw const FormatException('describe-namespace-mismatch');
      }
      if (widget.capabilities.epoch.isNotEmpty && view.epoch != widget.capabilities.epoch) {
        throw const FormatException('epoch-changed');
      }
      setState(() {
        _view = view;
        _loading = false;
        _refreshing = false;
        _errorKind = '';
        _staleKind = '';
      });
    } catch (error) {
      if (!mounted) return;
      final kind = _classifyDetailError(error);
      setState(() {
        _loading = false;
        _refreshing = false;
        if (_view != null) {
          _staleKind = kind;
        } else {
          _errorKind = kind;
        }
      });
    }
  }

  void _clearSearch() {
    _searchController.clear();
    setState(() => _query = '');
  }

  void _showAll() => setState(() => _filter = HostSettingV2Filter.all);

  bool _leafMatches(HostSettingV2Field field, String ns, String nsTitle) =>
      field.matchesQuery(_query, ns: ns, namespaceTitle: nsTitle) &&
      field.matchesFilter(_filter);

  Widget? _buildFieldTree(HostSettingV2Field field, String ns, String nsTitle) {
    if (field.children.isNotEmpty) {
      final children = <Widget>[];
      for (final child in field.children) {
        final built = _buildFieldTree(child, ns, nsTitle);
        if (built != null) children.add(built);
      }
      if (children.isEmpty) return null;
      return _ContainerFieldCard(
        key: ValueKey('host-settings-v2-field-${field.fieldId}'),
        field: field,
        children: children,
      );
    }
    if (field.readable &&
        (field.kind == HostSettingV2FieldKind.object ||
            field.kind == HostSettingV2FieldKind.dict ||
            field.kind == HostSettingV2FieldKind.array ||
            field.kind == HostSettingV2FieldKind.union)) {
      final queryMatches =
          field.matchesQuery(_query, ns: ns, namespaceTitle: nsTitle);
      if (!queryMatches) return null;
      return _ContainerFieldCard(
        key: ValueKey('host-settings-v2-field-${field.fieldId}'),
        field: field,
        children: const [],
      );
    }
    if (!_leafMatches(field, ns, nsTitle)) return null;
    return _LeafFieldCard(
      key: ValueKey('host-settings-v2-field-${field.fieldId}'),
      field: field,
    );
  }

  @override
  Widget build(BuildContext context) {
    final title = _view?.displayTitle.isNotEmpty == true
        ? _view!.displayTitle
        : widget.namespace.displayTitle;
    final badge = _errorKind == 'invalid' || (_view != null && !_view!.complete)
        ? L10n.t('部分不可用', 'Partially unavailable')
        : L10n.t('只读', 'Read-only');
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('host-settings-v2-detail-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
              ),
            ),
            const SizedBox(width: 8),
            Flexible(child: _Badge(label: badge)),
          ],
        ),
        actions: [
          if (_refreshing)
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 16),
              child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
            )
          else
            IconButton(
              key: const ValueKey('host-settings-v2-detail-refresh'),
              tooltip: L10n.t('刷新', 'Refresh'),
              icon: const Icon(Icons.refresh),
              onPressed: () => unawaited(_load()),
            ),
        ],
      ),
      body: _buildBody(context),
    );
  }

  Widget _buildBody(BuildContext context) {
    if (_loading && _view == null) {
      return const Center(
        key: ValueKey('host-settings-v2-detail-loading'),
        child: CircularProgressIndicator(),
      );
    }
    if (_errorKind.isNotEmpty && _view == null) {
      final gone = _errorKind == 'gone';
      return _ErrorState(
        key: const ValueKey('host-settings-v2-detail-error'),
        title: _errorTitle(_errorKind),
        hint: _errorHint(_errorKind),
        actionLabel: gone ? L10n.t('返回列表', 'Back to list') : null,
        retryKey: const ValueKey('host-settings-v2-detail-retry'),
        onRetry: () => gone ? Navigator.of(context).pop() : unawaited(_load(initial: true)),
      );
    }
    final view = _view;
    if (view == null) return const SizedBox.shrink();
    final fields = <Widget>[];
    for (final field in view.fields) {
      final built = _buildFieldTree(field, view.ns, view.displayTitle);
      if (built != null) fields.add(built);
    }
    final hasFields = view.fields.isNotEmpty;
    return RefreshIndicator(
      onRefresh: () => _load(),
      child: ListView(
        key: PageStorageKey<String>('host-settings-v2-detail-${view.ns}'),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _SummaryCard(
            targetName: _targetComputerName(widget.store),
            dshVersion: widget.capabilities.dshVersion,
            ns: view.ns,
            badges: [
              if (view.isDedicated) L10n.t('由专用页面管理', 'Managed by a dedicated page'),
              if (view.isDesktopKnown) L10n.t('电脑端操作', 'On computer'),
              L10n.t('只读', 'Read-only'),
              if (!view.complete) L10n.t('部分不可用', 'Partially unavailable'),
            ],
          ),
          if (_staleKind.isNotEmpty) ...[
            const SizedBox(height: 10),
            _Banner(text: _staleText(_staleKind), icon: Icons.cloud_off_outlined),
          ],
          if (view.isDesktopKnown) ...[
            const SizedBox(height: 10),
            _Banner(
              key: const ValueKey('host-settings-v2-desktop-page-hint'),
              text: L10n.t(
                '此插件的设置页由电脑端自定义页面提供，手机端不显示该页面。请在电脑端 DSH 设置中操作。',
                "This plugin's settings page is provided by a custom desktop page and isn't shown on the phone. Use DSH settings on the computer.",
              ),
              icon: Icons.desktop_windows_outlined,
            ),
          ],
          if (view.isDedicated) ...[
            const SizedBox(height: 10),
            _Banner(
              text: L10n.t(
                '此命名空间由手机端专用页面管理；通用设置页只读。',
                'This namespace is managed by a dedicated mobile page; this generic view is read-only.',
              ),
              icon: Icons.tune,
            ),
          ],
          const SizedBox(height: 12),
          if (!view.complete && !hasFields)
            _ErrorState(
              title: L10n.t('该设置命名空间暂不可用', 'This settings namespace is unavailable'),
              hint: L10n.t('请稍后重试', 'Try again later'),
              retryKey: const ValueKey('host-settings-v2-detail-retry'),
              onRetry: () => unawaited(_load(initial: true)),
            )
          else if (!hasFields)
            _EmptyState(
              key: const ValueKey('host-settings-v2-detail-empty'),
              text: view.isDesktopKnown
                  ? L10n.t('此设置页面请在电脑端 DSH 设置中操作。', 'Use DSH settings on the computer for this page.')
                  : L10n.t('此命名空间没有可显示的设置项', 'This namespace has no settings to show'),
            )
          else ...[
            if (!view.complete) ...[
              _Banner(
                key: const ValueKey('host-settings-v2-detail-partial'),
                text: L10n.t(
                  '部分字段未完整投影，仅显示可用字段；当前不可写。',
                  'Some fields could not be fully projected; only available fields are shown and editing is disabled.',
                ),
                icon: Icons.error_outline,
              ),
              const SizedBox(height: 10),
            ],
            _SearchBox(
              key: const ValueKey('host-settings-v2-detail-search'),
              controller: _searchController,
              onChanged: (value) => setState(() => _query = value.trim()),
            ),
            const SizedBox(height: 10),
            _FilterChips(
              selected: _filter,
              onSelected: (filter) => setState(() => _filter = filter),
            ),
            const SizedBox(height: 12),
            if (fields.isEmpty)
              _EmptyState(
                key: const ValueKey('host-settings-v2-detail-no-match'),
                text: L10n.t('没有匹配的设置项', 'No matching settings'),
                actionLabel: _query.isNotEmpty ? L10n.t('清除搜索', 'Clear search') : L10n.t('显示全部', 'Show all'),
                onAction: _query.isNotEmpty ? _clearSearch : _showAll,
              )
            else
              for (final field in fields) ...[
                field,
                const SizedBox(height: 8),
              ],
            const SizedBox(height: 4),
            _FooterNote(
              text: L10n.t(
                '这些设置来自电脑端 DSH；当前仅支持只读查看，以电脑端为准。',
                'These settings come from DSH on the computer; this screen is read-only and the computer is authoritative.',
              ),
            ),
          ],
        ],
      ),
    );
  }
}

// ── 通用小组件 ──────────────────────────────────────────────────────────────

class _Badge extends StatelessWidget {
  final String label;
  const _Badge({super.key, required this.label});
  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: DshColors.brandSoft(context),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        label,
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: DshColors.brand(context)),
      ),
    );
  }
}

class _SummaryCard extends StatelessWidget {
  final String targetName;
  final String dshVersion;
  final String? ns;
  final List<String> badges;
  const _SummaryCard({
    required this.targetName,
    required this.dshVersion,
    this.ns,
    this.badges = const [],
  });

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final rows = <Widget>[
      _kv(L10n.t('目标电脑', 'Target computer'), targetName, ink2, ink3),
      if (dshVersion.isNotEmpty) _kv('DSH', dshVersion, ink2, ink3),
      if (ns != null && ns!.isNotEmpty) _kv('ns', ns!, ink2, ink3, mono: true),
    ];
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        boxShadow: Theme.of(context).brightness == Brightness.dark ? DshTheme.shadowDark : DshTheme.shadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          ...rows,
          if (badges.isNotEmpty) ...[
            const SizedBox(height: 6),
            Wrap(spacing: 6, runSpacing: 4, children: [for (final b in badges) _Badge(label: b)]),
          ],
        ],
      ),
    );
  }

  Widget _kv(String label, String value, Color ink2, Color ink3, {bool mono = false}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 84,
            child: Text(label, style: TextStyle(fontSize: 11, color: ink3)),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              value,
              style: TextStyle(fontSize: 12, color: ink2, fontFamily: mono ? 'monospace' : null),
            ),
          ),
        ],
      ),
    );
  }
}

class _Banner extends StatelessWidget {
  final String text;
  final IconData icon;
  final VoidCallback? onRetry;
  const _Banner({super.key, required this.text, required this.icon, this.onRetry});
  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 16, color: DshColors.ink2(context)),
          const SizedBox(width: 8),
          Expanded(
            child: Text(text, style: TextStyle(fontSize: 12, color: DshColors.ink2(context), height: 1.4)),
          ),
          if (onRetry != null)
            TextButton(
              onPressed: onRetry,
              child: Text(L10n.t('重试', 'Retry')),
            ),
        ],
      ),
    );
  }
}

class _SearchBox extends StatelessWidget {
  final TextEditingController controller;
  final ValueChanged<String> onChanged;
  const _SearchBox({super.key, required this.controller, required this.onChanged});
  @override
  Widget build(BuildContext context) {
    final line = DshColors.line(context);
    final ink3 = DshColors.ink3(context);
    return ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 44),
      child: TextField(
        controller: controller,
        style: const TextStyle(fontSize: 13.5),
        onChanged: onChanged,
        decoration: InputDecoration(
          hintText: L10n.t('搜索设置项', 'Search settings'),
          hintStyle: TextStyle(fontSize: 13, color: ink3),
          prefixIcon: const Icon(Icons.search, size: 18),
          suffixIcon: controller.text.isEmpty
              ? null
              : IconButton(
                  icon: const Icon(Icons.close, size: 16),
                  onPressed: () {
                    controller.clear();
                    onChanged('');
                  },
                ),
          isDense: true,
          border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: line)),
          enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: line)),
        ),
      ),
    );
  }
}

class _FilterChips extends StatelessWidget {
  final HostSettingV2Filter selected;
  final ValueChanged<HostSettingV2Filter> onSelected;
  const _FilterChips({required this.selected, required this.onSelected});
  @override
  Widget build(BuildContext context) {
    return Wrap(
      spacing: 8,
      runSpacing: 6,
      children: [
        for (final filter in HostSettingV2Filter.values)
          _Chip(
            key: ValueKey('host-settings-v2-filter-${filter.name}'),
            label: hostSettingV2FilterLabel(filter),
            selected: selected == filter,
            onTap: () => onSelected(filter),
          ),
      ],
    );
  }
}

class _Chip extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;
  const _Chip({super.key, required this.label, required this.selected, required this.onTap});
  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(18),
      child: ConstrainedBox(
        constraints: const BoxConstraints(minWidth: 44, minHeight: 44),
        child: Container(
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
          decoration: BoxDecoration(
            color: selected ? DshColors.brandSoft(context) : DshColors.surface(context),
            borderRadius: BorderRadius.circular(18),
            border: Border.all(color: selected ? DshColors.brandSoft(context) : DshColors.line(context)),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w600,
              color: selected ? DshColors.brand(context) : DshColors.ink2(context),
            ),
          ),
        ),
      ),
    );
  }
}

class _EmptyState extends StatelessWidget {
  final String text;
  final String? actionLabel;
  final VoidCallback? onAction;
  final String? secondaryLabel;
  final VoidCallback? onSecondary;
  const _EmptyState({
    super.key,
    required this.text,
    this.actionLabel,
    this.onAction,
    this.secondaryLabel,
    this.onSecondary,
  });
  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 28, horizontal: 16),
      child: Column(
        children: [
          Icon(Icons.inbox_outlined, size: 32, color: DshColors.ink3(context)),
          const SizedBox(height: 10),
          Text(text, textAlign: TextAlign.center, style: TextStyle(fontSize: 13, color: ink2)),
          if (actionLabel != null && onAction != null) ...[
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 4,
              alignment: WrapAlignment.center,
              children: [
                OutlinedButton(onPressed: onAction, child: Text(actionLabel!)),
                if (secondaryLabel != null && onSecondary != null)
                  TextButton(onPressed: onSecondary, child: Text(secondaryLabel!)),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _ErrorState extends StatelessWidget {
  final String title;
  final String hint;
  final String? actionLabel;
  final Key? retryKey;
  final VoidCallback onRetry;
  const _ErrorState({
    super.key,
    required this.title,
    required this.hint,
    this.actionLabel,
    this.retryKey,
    required this.onRetry,
  });
  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.error_outline, size: 32, color: DshColors.danger(context)),
            const SizedBox(height: 12),
            Text(title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
            const SizedBox(height: 6),
            Text(hint, textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: ink2)),
            const SizedBox(height: 14),
            OutlinedButton(
              key: retryKey,
              onPressed: onRetry,
              child: Text(actionLabel ?? L10n.t('重试', 'Retry')),
            ),
          ],
        ),
      ),
    );
  }
}

class _FooterNote extends StatelessWidget {
  final String text;
  const _FooterNote({super.key, required this.text});
  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(2, 6, 2, 2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(Icons.info_outline, size: 13, color: DshColors.ink3(context)),
          const SizedBox(width: 6),
          Expanded(
            child: Text(text, style: TextStyle(fontSize: 11, color: DshColors.ink3(context), height: 1.4)),
          ),
        ],
      ),
    );
  }
}

class _NamespaceTile extends StatelessWidget {
  final HostSettingV2Namespace namespace;
  final VoidCallback onTap;
  const _NamespaceTile({super.key, required this.namespace, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final badges = <String>[
      if (namespace.isDedicated) L10n.t('由专用页面管理', 'Dedicated page'),
      if (namespace.isDesktopKnown) L10n.t('电脑端操作', 'On computer'),
      if (namespace.hasError)
        L10n.t('部分不可用', 'Unavailable')
      else
        L10n.t('只读', 'Read-only'),
    ];
    final counts = [
      L10n.t('${namespace.fieldCount} 项', '${namespace.fieldCount} items'),
      if (namespace.overrideCount > 0)
        L10n.t('${namespace.overrideCount} 项已覆盖', '${namespace.overrideCount} overridden'),
    ].join(' · ');
    return Container(
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        boxShadow: Theme.of(context).brightness == Brightness.dark ? DshTheme.shadowDark : DshTheme.shadow,
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 56),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.tune, size: 17, color: ink3),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        namespace.displayTitle,
                        style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        namespace.ns,
                        style: TextStyle(fontSize: 11, color: ink3, fontFamily: 'monospace'),
                      ),
                      const SizedBox(height: 2),
                      Text(counts, style: TextStyle(fontSize: 11.5, color: ink2)),
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        children: [for (final b in badges) _Badge(label: b)],
                      ),
                    ],
                  ),
                ),
                Icon(Icons.chevron_right, size: 18, color: ink3),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ContainerFieldCard extends StatelessWidget {
  final HostSettingV2Field field;
  final List<Widget> children;
  const _ContainerFieldCard({super.key, required this.field, required this.children});
  @override
  Widget build(BuildContext context) {
    final ink3 = DshColors.ink3(context);
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      field.displayTitle,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                    ),
                    if (field.readable &&
                        !field.hidden &&
                        !field.businessObject &&
                        !field.isSecret &&
                        !field.isCredentialRef &&
                        field.description.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(field.description, style: TextStyle(fontSize: 11.5, color: ink3, height: 1.35)),
                      ),
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        field.pathLabel,
                        style: TextStyle(fontSize: 10.5, color: ink3, fontFamily: 'monospace'),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Wrap(
                spacing: 4,
                runSpacing: 4,
                children: [
                  _Badge(label: field.readOnlyLabel),
                  if (field.children.isNotEmpty)
                    _Badge(label: L10n.t('${field.children.length} 项', '${field.children.length} items')),
                ],
              ),
            ],
          ),
          if (children.isNotEmpty) ...[
            const SizedBox(height: 8),
            Padding(
              padding: const EdgeInsets.only(left: 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (var i = 0; i < children.length; i += 1) ...[
                    if (i > 0) const SizedBox(height: 6),
                    children[i],
                  ],
                ],
              ),
            ),
          ] else
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                L10n.t('（空）', '(empty)'),
                style: TextStyle(fontSize: 12, color: ink3),
              ),
            ),
        ],
      ),
    );
  }
}

class _LeafFieldCard extends StatelessWidget {
  final HostSettingV2Field field;
  const _LeafFieldCard({super.key, required this.field});
  @override
  Widget build(BuildContext context) {
    final ink = DshColors.ink(context);
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final isSecret = field.isSecret || field.isCredentialRef;
    final isPlaceholder = field.hidden ||
        field.businessObject ||
        field.kind == HostSettingV2FieldKind.unsupported ||
        !field.readable;
    final valueText = isPlaceholder ? field.readOnlyLabel : field.displayValue;
    final meta = <String>[];
    if (!isSecret && !isPlaceholder) {
      meta.add(field.sourceLabel);
    }
    if (!isSecret && !isPlaceholder && field.hasDefaultValue) {
      meta.add('${L10n.t('默认值', 'Default')}: ${field.displayDefaultValue}');
    }
    if (!isSecret && !isPlaceholder && field.hasInheritedValue) {
      meta.add('${L10n.t('继承值', 'Inherited')}: ${field.displayInheritedValue}');
    }
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      field.displayTitle,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                    ),
                    if (!isPlaceholder && !isSecret && field.description.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(field.description, style: TextStyle(fontSize: 11.5, color: ink3, height: 1.35)),
                      ),
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        field.pathLabel,
                        style: TextStyle(fontSize: 10.5, color: ink3, fontFamily: 'monospace'),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Wrap(
                spacing: 4,
                runSpacing: 4,
                children: [
                  if (!isSecret && !isPlaceholder) _Badge(label: field.sourceLabel),
                  _Badge(label: field.readOnlyLabel),
                ],
              ),
            ],
          ),
          const SizedBox(height: 8),
          if (isSecret) ...[
            Row(
              children: [
                Icon(
                  field.configured == true
                      ? Icons.check_circle_outline
                      : field.configured == false
                          ? Icons.remove_circle_outline
                          : Icons.help_outline,
                  size: 15,
                  color: field.configured == true ? DshColors.ok(context) : ink3,
                ),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(
                    field.configuredLabel,
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: ink2),
                  ),
                ),
                _Badge(label: field.isCredentialRef ? L10n.t('凭据引用', 'Credential ref') : L10n.t('密钥', 'Secret')),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              L10n.t('仅显示配置状态，不显示值或长度', 'Only configuration status is shown; no value or length'),
              style: TextStyle(fontSize: 11, color: ink3),
            ),
          ] else ...[
            Text(
              valueText,
              style: TextStyle(
                fontSize: 13,
                color: isPlaceholder ? ink3 : ink,
                fontWeight: isPlaceholder ? FontWeight.normal : FontWeight.w500,
              ),
            ),
            if (meta.isNotEmpty) ...[
              const SizedBox(height: 4),
              Wrap(
                spacing: 8,
                runSpacing: 2,
                children: [
                  for (final item in meta)
                    Text(item, style: TextStyle(fontSize: 11, color: ink3)),
                ],
              ),
            ],
          ],
        ],
      ),
    );
  }
}

class _LegacyNamespaceCard extends StatelessWidget {
  final HostSettingNamespace namespace;
  final List<HostSettingField> fields;
  const _LegacyNamespaceCard({required this.namespace, required this.fields});
  @override
  Widget build(BuildContext context) {
    final ink = DshColors.ink(context);
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(namespace.displayTitle, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
          Text(namespace.ns, style: TextStyle(fontSize: 11, color: ink3, fontFamily: 'monospace')),
          const SizedBox(height: 8),
          for (var i = 0; i < fields.length; i += 1) ...[
            if (i > 0) Divider(height: 14, color: DshColors.line(context)),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(fields[i].displayTitle, style: TextStyle(fontSize: 13, color: ink, fontWeight: FontWeight.w500)),
                      const SizedBox(height: 2),
                      Text(
                        fields[i].isSecret
                            ? (fields[i].secretSet ? L10n.t('已设置', 'Set') : L10n.t('未设置', 'Not set'))
                            : (fields[i].valueText.isEmpty ? '—' : fields[i].valueText),
                        style: TextStyle(fontSize: 12.5, color: ink2),
                      ),
                      if (!fields[i].isSecret && fields[i].hasDefault) ...[
                        const SizedBox(height: 2),
                        Text(
                          '${L10n.t('默认值', 'Default')}: ${fields[i].defaultText ?? ''}',
                          style: TextStyle(fontSize: 11, color: ink3),
                        ),
                      ],
                    ],
                  ),
                ),
                _Badge(label: fields[i].isSecret ? L10n.t('密钥', 'Secret') : sourceLabel(fields[i].source)),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class _LegacyBrokenCard extends StatelessWidget {
  final HostSettingNamespace namespace;
  final VoidCallback onRetry;
  const _LegacyBrokenCard({required this.namespace, required this.onRetry});
  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              '${namespace.displayTitle} · ${L10n.t('设置不可用', 'Settings unavailable')}',
              style: TextStyle(fontSize: 12.5, color: DshColors.danger(context)),
            ),
          ),
          TextButton(onPressed: onRetry, child: Text(L10n.t('重试', 'Retry'))),
        ],
      ),
    );
  }
}
