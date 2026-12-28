// #231 / #245 / #246：电脑端设置 v2 发现 + 标量写入（列表 → 详情只读/编辑）。
//
// 本页只做只读发现与展示：
//   - 先握手 `/api/host-settings/v2/capabilities`；旧宿主/无 v2 能力才回退旧只读
//     `/api/host-settings`；401/403/429/网络/5xx 不伪装成旧宿主；
//   - 列表展示所有可发现的命名空间（含第三方/autoGenerate:false），详情递归展示字段；
//   - T8 仅对宿主标为 writable 的标量叶显示编辑控件：内存草稿、diff 确认、敏感强化确认、
//     409 冲突（保留草稿/重新加载/显式覆盖）、校验/离线/未知结果禁写；secret/credential 只显示状态；
//   - 已知自定义页只标「电脑端操作」+ 说明，不伪造页面条目；
//   - 搜索只匹配标题/命名空间/字段路径，绝不搜索值或密钥。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';

import '../api.dart';
import '../host_settings.dart';
import '../host_settings_v2.dart';
import '../l10n.dart';
import '../store.dart';
import '../theme.dart';
import 'host_settings_audit_screen.dart';

class _ApiV2DataSource implements HostSettingV2DataSource, HostSettingV2AuditSource {
  final Api api;
  const _ApiV2DataSource(this.api);
  @override
  Future<HostSettingV2AuditPage> fetchAudit({
    int limit = 50,
    String? cursor,
    String? ns,
    String? requestId,
  }) => api.hostSettingsV2Audit(limit: limit, cursor: cursor, ns: ns, requestId: requestId);
  @override
  Future<HostSettingV2Capabilities> fetchCapabilities() => api.hostSettingsV2Capabilities();
  @override
  Future<HostSettingV2Page> fetchNamespaces({int limit = 50, String? cursor}) =>
      api.hostSettingsV2Namespaces(limit: limit, cursor: cursor);
  @override
  Future<HostSettingV2View> fetchDescribe(String ns) => api.hostSettingsV2Describe(ns);
  @override
  Future<Map<String, dynamic>> prepare(Map<String, dynamic> body) => api.hostSettingsV2Prepare(body);
  @override
  Future<Map<String, dynamic>> mutate(Map<String, dynamic> body) => api.hostSettingsV2Mutate(body);
  Future<Map<String, dynamic>> secret(Map<String, dynamic> body) => api.hostSettingsV2Secret(body);
  Future<Map<String, dynamic>> credential(Map<String, dynamic> body) => api.hostSettingsV2Credential(body);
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
  'invalid' => L10n.t(
    '请在电脑端 DSH 插件页更新 dsh-mobile-remote 后重试，或稍后再试',
    'Update dsh-mobile-remote on the desktop DSH Plugins page and retry, or try again later',
  ),
  'unsupported' => L10n.t(
    '请在电脑端 DSH 插件页更新 dsh-mobile-remote 后重试',
    'Update dsh-mobile-remote on the desktop DSH Plugins page and retry',
  ),
  'gone' => L10n.t('该设置命名空间可能已被移除或禁用，请返回列表', 'This settings namespace may have been removed or disabled; return to the list'),
  _ => L10n.t('请稍后重试', 'Try again later'),
};

String _staleText(String kind) => kind == 'offline'
    ? L10n.t('离线，可能过期', 'Offline, may be stale')
    : L10n.t('刷新失败，数据可能已过期', 'Refresh failed; data may be stale');

String _pathKeyOf(List<String> path) => path.join('\u0000');

class _DraftEntry {
  final List<String> path;
  final bool unset;
  final String text;
  final Object? value;
  const _DraftEntry({
    required this.path,
    this.unset = false,
    this.text = '',
    this.value,
  });
}

class _PreparedOp {
  final HostSettingV2Field field;
  final String action;
  final Object? value;
  final bool unset;
  const _PreparedOp({
    required this.field,
    required this.action,
    this.value,
    this.unset = false,
  });
}

class _StructuredCheck {
  final String? error;
  final Object? value;
  const _StructuredCheck({this.error, this.value});
}

class _ConflictFieldEntry {
  final String title;
  final String currentText;
  final String draftText;
  const _ConflictFieldEntry({
    required this.title,
    required this.currentText,
    required this.draftText,
  });
}

bool _deepEqualStructured(Object? a, Object? b) {
  if (identical(a, b)) return true;
  if (a is num && b is num) return a == b;
  if (a is List && b is List) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i += 1) {
      if (!_deepEqualStructured(a[i], b[i])) return false;
    }
    return true;
  }
  if (a is Map && b is Map) {
    if (a.length != b.length) return false;
    for (final key in a.keys) {
      if (!b.containsKey(key) || !_deepEqualStructured(a[key], b[key])) return false;
    }
    return true;
  }
  return a == b;
}

final RegExp _structuredKeyPattern = RegExp(r'^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$');
const Set<String> _unsafeStructuredKeys = {'__proto__', 'prototype', 'constructor'};

enum _ConflictAction { keep, reload, overwrite }

String _rawTextOf(Object? value) {
  if (value == null) return '';
  if (value is String) return value;
  return '$value';
}

String _displayScalar(Object? value) {
  if (value is String) return value.isEmpty ? L10n.t('（空）', '(empty)') : value;
  if (value == null) return '—';
  return '$value';
}

String _displayStructuredValue(Object? value) {
  if (value is List) {
    return '[${value.map(_displayStructuredValue).join(', ')}]';
  }
  if (value is Map) {
    final parts = value.entries
        .map((entry) => '${entry.key}: ${_displayStructuredValue(entry.value)}')
        .toList();
    return '{${parts.join(', ')}}';
  }
  return _displayScalar(value);
}

String _fieldErrorText(String code) => switch (code) {
  'invalid-type' => L10n.t('格式或类型不正确', 'Invalid type or format'),
  'out-of-range' => L10n.t('超出允许范围', 'Out of allowed range'),
  'invalid-step' => L10n.t('不符合步进约束', 'Does not match step'),
  'too-short' => L10n.t('内容过短', 'Too short'),
  'too-long' => L10n.t('内容过长', 'Too long'),
  'invalid-value' => L10n.t('值不符合安全约束', 'Value rejected by safety rules'),
  'not-in-enum' => L10n.t('不是允许的选项', 'Not an allowed option'),
  'unknown-field' => L10n.t('字段已变化，请刷新', 'Field changed; refresh'),
  'not-writable' => L10n.t('该字段不可写', 'Field is not writable'),
  'policy-denied' => L10n.t('策略拒绝写入', 'Rejected by policy'),
  'insecure-transport' => L10n.t('当前传输未加密，密钥/凭据写入未开启', 'Insecure transport; secret/credential writes are disabled'),
  'credentials-unavailable' => L10n.t('电脑端凭据服务不可用', 'Credential service is unavailable'),
  'configured-unknown' => L10n.t('无法确认是否已设置，已禁止清除', 'Configured state unknown; removal is blocked'),
  'credential-not-managed' => L10n.t('非受管来源，不能通过手机清除', 'Not a managed source; cannot be removed from phone'),
  'credential-source-unknown' => L10n.t('凭据来源未知，已拒绝操作', 'Credential source unknown; operation refused'),
  'credential-shared-ref' => L10n.t('该凭据引用被多处共享，无法确认影响，已拒绝', 'Credential reference is shared; operation refused'),
  'credential-shared-unconfirmed' => L10n.t('无法确认凭据是否共享，已拒绝', 'Cannot confirm whether credential is shared; operation refused'),
  'secret-write-disabled' => L10n.t('密钥写入未开启', 'Secret writes are disabled'),
  'credential-write-disabled' => L10n.t('凭据写入未开启', 'Credential writes are disabled'),
  'credential-policy-denied' => L10n.t('该凭据槽位未获可信策略批准', 'Credential slot is not approved by trusted policy'),
  'credential-ref-unresolved' => L10n.t('无法解析当前凭据引用', 'Current credential reference cannot be resolved'),
  'credential-not-writable' => L10n.t('凭据服务不可写', 'Credential service is not writable'),
  'too-many-fields' => L10n.t('修改后将产生过多字段', 'Change would create too many fields'),
  'validation' => L10n.t('校验失败，请修正', 'Validation failed'),
  _ => L10n.t('写入失败：$code', 'Write failed: $code'),
};

String _writeErrorText(String code) => switch (code) {
  'conflict-keep' => L10n.t('草稿与电脑端最新值冲突，保存前需要选择覆盖或重新加载。', 'Draft conflicts with the computer\'s latest values; choose overwrite or reload before saving.'),
  'draft-stale' => L10n.t('部分草稿字段已不存在或不可写，请重新加载。', 'Some drafted fields are no longer available or writable; reload.'),
  'offline' => L10n.t('无法连接电脑端，离线时禁止写入。', 'Cannot reach the computer; writing is disabled offline.'),
  'reload-failed' => L10n.t('重新加载最新设置失败，草稿已保留。', 'Failed to reload latest settings; draft kept.'),
  'outcome-unknown' => L10n.t('写入结果未知：已自动重新读取电脑端设置，请确认当前值；不会自动重试。', 'Write outcome is unknown: settings were re-read; check current values. No automatic retry.'),
  'audit-unavailable' => L10n.t('电脑端审计不可用，写入已关闭。', 'Computer audit is unavailable; writing is disabled.'),
  'capability-unavailable' => L10n.t('电脑端当前不支持写入，写入已关闭。', 'The computer does not support writing right now; writing is disabled.'),
  'confirmation-required' => L10n.t('确认已过期，请重新确认。', 'Confirmation expired; please confirm again.'),
  'secret-reenter' => L10n.t('密钥输入已清空，请重新输入后再保存覆盖。', 'Secret input was cleared; enter it again before overwriting.'),
  'validation' => L10n.t('校验失败，未写入任何设置；请修正标出的字段。', 'Validation failed; nothing was written. Fix the marked fields.'),
  'policy-denied' => L10n.t('策略拒绝写入，未修改任何设置。', 'Write rejected by policy; nothing changed.'),
  'request-reused' => L10n.t('请求标识冲突，请重新保存。', 'Request ID conflict; save again.'),
  'rate-limited' => L10n.t('操作过于频繁，请稍后重试。', 'Too many requests; try again later.'),
  'applies-unsupported' => L10n.t('该设置需要重新加载插件/重启电脑端/重新连接后生效，手机端仅只读；请在电脑端修改。', 'This setting takes effect only after reloading the plugin, restarting the computer, or reconnecting; edit it on the computer.'),
  'auth-required' => L10n.t('访问口令未通过验证，请重新扫码连接。', 'Authentication failed; reconnect from the QR code.'),
  _ => L10n.t('写入失败（$code），草稿已保留。', 'Write failed ($code); draft kept.'),
};

/// 电脑端设置（v2 列表；旧宿主回退既有只读查看器）。
class HostSettingsV2Screen extends StatefulWidget {
  final AppStore store;
  final HostSettingV2DataSource? dataSource;
  final HostSettingV2AuditSource? auditSource;
  final Future<HostSettingsView> Function()? legacyLoader;
  /// #265 C1：仅列出第三方插件（非内置）schema 命名空间。
  final bool thirdPartyOnly;

  const HostSettingsV2Screen({
    super.key,
    required this.store,
    this.dataSource,
    this.auditSource,
    this.legacyLoader,
    this.thirdPartyOnly = false,
  });

  @override
  State<HostSettingsV2Screen> createState() => _HostSettingsV2ScreenState();
}

class _HostSettingsV2ScreenState extends State<HostSettingsV2Screen> {
  late final HostSettingV2DataSource _source =
      widget.dataSource ?? _ApiV2DataSource(widget.store.api);
  HostSettingV2AuditSource get _auditSource =>
      widget.auditSource ??
      (_source is HostSettingV2AuditSource
          ? _source as HostSettingV2AuditSource
          : ApiHostSettingV2AuditSource(widget.store.api));
  void _openAudit() {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => HostSettingsAuditScreen(
          store: widget.store,
          dataSource: _auditSource,
        ),
      ),
    );
  }
  final TextEditingController _searchController = TextEditingController();
  String _query = '';
  HostSettingV2Filter _filter = HostSettingV2Filter.all;
  bool _loading = true;
  bool _refreshing = false;
  bool _legacyMode = false;
  HostSettingV2Capabilities? _caps;
  bool _auditRead = false;
  List<HostSettingV2Namespace> _items = const [];
  bool get _hasWritableItem =>
      _caps?.anyWrite == true &&
      _items.any((item) => item.writable != false && hostSettingV2AppliesLive(item.applies));
  bool get _hasErrorItem => _items.any((item) => item.hasError);
  String get _listCapabilityLabel => (_partial || _hasErrorItem)
      ? L10n.t('部分不可用', 'Partially unavailable')
      : (_hasWritableItem ? L10n.t('可修改', 'Editable') : L10n.t('只读', 'Read-only'));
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
        _auditRead = false;
        _failLoad('invalid', initial: initial);
        return;
      }
      _auditRead = caps.auditRead;
      if (!caps.dynamicRead) {
        await _enterLegacy(initial: initial);
        return;
      }
      final result = await _fetchAllNamespaces(caps.epoch);
      if (!mounted) return;
      setState(() {
        _caps = caps;
        _auditRead = caps.auditRead;
        _items = widget.thirdPartyOnly
            ? result.items
                .where((item) =>
                    !item.builtin &&
                    !item.isDedicated &&
                    !item.isDesktopKnown &&
                    item.pluginId.isNotEmpty &&
                    !item.pluginId.startsWith('@deepseek-ai/'))
                .toList()
            : result.items;
        _partial = result.partialError != null;
        _loading = false;
        _refreshing = false;
        _errorKind = '';
        _staleKind = result.partialError == null ? '' : _classifyError(result.partialError!);
      });
    } catch (error) {
      if (!mounted) return;
      if (error is ApiException && (error.status == 404 || error.status == 405)) {
        _auditRead = false;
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
    final badge = _legacyMode ? L10n.t('只读', 'Read-only') : _listCapabilityLabel;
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
                widget.thirdPartyOnly
                    ? L10n.t('第三方插件设置', 'Third-party plugin settings')
                    : L10n.t('电脑端设置', 'Computer settings'),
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
              _listCapabilityLabel,
            ],
          ),
          if (_staleKind.isNotEmpty) ...[
            const SizedBox(height: 10),
            _Banner(text: _staleText(_staleKind), icon: Icons.cloud_off_outlined),
          ],
          if (widget.thirdPartyOnly) ...[
            const SizedBox(height: 10),
            _Banner(
              key: const ValueKey('host-settings-v2-third-party-hint'),
              text: L10n.t(
                '仅显示第三方插件通过 schema 提供的字段（含 autoGenerate:false）；隐藏字段、业务对象与不可读项保持只读。插件自定义 React 设置页不在手机端渲染，请在电脑端使用。',
                "Only fields exposed by third-party plugin schemas are shown (including autoGenerate:false); hidden fields, business objects and unreadable items stay read-only. Custom React settings pages are not rendered on the phone; use them on the computer.",
              ),
              icon: Icons.extension_outlined,
            ),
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
                canWrite: _caps?.anyWrite == true,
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
          if (_auditRead) ...[
            const SizedBox(height: 6),
            _buildAuditEntryTile(context),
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
            text: _hasWritableItem
                ? L10n.t(
                    '这些设置来自电脑端 DSH；修改仅在确认后写入并以电脑端回读为准。',
                    'These settings come from DSH on the computer; changes are written only after confirmation and the computer is authoritative.',
                  )
                : L10n.t(
                    '这些设置来自电脑端 DSH；当前为只读查看，以电脑端为准。',
                    'These settings come from DSH on the computer; this screen is read-only and the computer is authoritative.',
                  ),
          ),
        ],
      ),
    );
  }

  Widget _buildAuditEntryTile(BuildContext context) {
    return Material(
      color: DshColors.surface(context),
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        key: const ValueKey('host-settings-v2-audit-entry'),
        borderRadius: BorderRadius.circular(12),
        onTap: _openAudit,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: DshColors.line(context)),
          ),
          child: Row(
            children: [
              Icon(Icons.history, size: 20, color: DshColors.ink2(context)),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      L10n.t('修改记录', 'Change log'),
                      style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      L10n.t('查看通过手机发起的修改（不含设置值或密钥）', 'View changes made from this phone (no values or secrets)'),
                      style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                    ),
                  ],
                ),
              ),
              Icon(Icons.chevron_right, size: 18, color: DshColors.ink3(context)),
            ],
          ),
        ),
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
      if (_auditRead) ...[
        const SizedBox(height: 10),
        _buildAuditEntryTile(context),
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
  final Map<String, _DraftEntry> _drafts = {};
  final Map<String, TextEditingController> _controllers = {};
  final Map<String, TextEditingController> _structuredControllers = {};
  final Map<String, TextEditingController> _secretControllers = {};
  final Map<String, _DraftEntry> _secretDrafts = {};
  final Map<String, String> _fieldErrors = {};
  String _query = '';
  HostSettingV2Filter _filter = HostSettingV2Filter.all;
  bool _loading = true;
  bool _refreshing = false;
  HostSettingV2View? _view;
  String _errorKind = '';
  String _staleKind = '';
  String _writeError = '';
  String _writeNotice = '';
  bool _saving = false;
  bool _outcomeUnknown = false;
  bool _outcomeUnknownConsistent = false;
  bool _capabilityBlocked = false;
  bool _allowPop = false;
  int _baselineGeneration = 0;
  int _refreshGeneration = 0;
  int? _autoRereadGen;
  final Map<String, FocusNode> _fieldFocusNodes = {};
  final Map<String, GlobalKey> _fieldAnchorKeys = {};
  late HostSettingV2Capabilities _caps;
  bool get _autoRereadInFlight => _autoRereadGen != null;

  @override
  void initState() {
    super.initState();
    _caps = widget.capabilities;
    unawaited(_load(initial: true));
  }

  @override
  void dispose() {
    _disposeControllers();
    _searchController.dispose();
    super.dispose();
  }

  void _disposeControllers() {
    for (final controller in _controllers.values) {
      controller.dispose();
    }
    _controllers.clear();
    for (final controller in _structuredControllers.values) {
      controller.dispose();
    }
    _structuredControllers.clear();
    for (final controller in _secretControllers.values) {
      controller.dispose();
    }
    _secretControllers.clear();
    _secretDrafts.clear();
    for (final node in _fieldFocusNodes.values) {
      node.dispose();
    }
    _fieldFocusNodes.clear();
    _fieldAnchorKeys.clear();
  }

  FocusNode _focusNodeFor(String fieldId) =>
      _fieldFocusNodes.putIfAbsent(fieldId, () => FocusNode(debugLabel: 'field-$fieldId'));

  GlobalKey _anchorKeyFor(String fieldId) =>
      _fieldAnchorKeys.putIfAbsent(fieldId, () => GlobalKey(debugLabel: 'anchor-$fieldId'));

  void _resetStructuredControllers(String prefix) {
    final keys = _structuredControllers.keys
        .where((key) => key == prefix || key.startsWith('$prefix-'))
        .toList();
    for (final key in keys) {
      _structuredControllers.remove(key)?.dispose();
    }
  }

  TextEditingController _structuredController(String prefix, String initial) {
    final existing = _structuredControllers[prefix];
    if (existing != null) return existing;
    final controller = TextEditingController(text: initial);
    _structuredControllers[prefix] = controller;
    return controller;
  }

  Iterable<HostSettingV2Field> _walkFields(List<HostSettingV2Field> fields) sync* {
    for (final field in fields) {
      yield field;
      if (field.children.isNotEmpty) yield* _walkFields(field.children);
    }
  }

  /// 可编辑字段遍历：array/dict 只允许整体结构化 set，不独立计入其子成员；
  /// object/union 递归纳入可编辑子字段。避免只读容器内隐藏子字段误开保存条。
  Iterable<HostSettingV2Field> _walkEditableFields(List<HostSettingV2Field> fields) sync* {
    for (final field in fields) {
      yield field;
      if (field.kind == HostSettingV2FieldKind.array || field.kind == HostSettingV2FieldKind.dict) {
        continue;
      }
      if (field.children.isNotEmpty) yield* _walkEditableFields(field.children);
    }
  }

  bool get _anyWriteEnabled =>
      _caps.scalarWrite ||
      _caps.structuredWrite ||
      _caps.secretWrite ||
      _caps.credentialWrite;
  bool get _hasUnsaved => _drafts.isNotEmpty || _secretDrafts.isNotEmpty;

  bool _capabilityEnabledFor(HostSettingV2Field field) =>
      field.isSecret
          ? _caps.secretWrite
          : field.isCredentialRef
              ? _caps.credentialWrite
              : (field.isEditableCollection || field.isEditableUnion)
                  ? _caps.structuredWrite
                  : _caps.scalarWrite;

  List<HostSettingV2Field> _editableFields(HostSettingV2View view) => [
        if (hostSettingV2AppliesLive(view.applies))
          for (final field in _walkEditableFields(view.fields))
          if (((field.isSecret || field.isCredentialRef) &&
                  field.writable &&
                  field.allowedOps.any((op) => op == 'set' || op == 'unset') &&
                  _capabilityEnabledFor(field)) ||
              ((field.isEditableScalar ||
                      field.isEditableCollection ||
                      field.isEditableUnion) &&
                  _capabilityEnabledFor(field)))
            field,
      ];

  Map<String, HostSettingV2Field> _fieldByPath(HostSettingV2View view) {
    final map = <String, HostSettingV2Field>{};
    for (final field in _walkFields(view.fields)) {
      if (field.path.isNotEmpty) {
        map[_pathKeyOf(field.path)] = field;
      }
    }
    return map;
  }

  void _pruneDraftsFor(HostSettingV2View view) {
    final paths = _fieldByPath(view);
    _drafts.removeWhere((key, _) => !paths.containsKey(key));
    _secretDrafts.removeWhere((key, _) => !paths.containsKey(key));
  }

  bool get _baseControlsEnabled =>
      _staleKind.isEmpty &&
      !_outcomeUnknown &&
      !_capabilityBlocked &&
      !_saving &&
      !_autoRereadInFlight;

  bool _controlsEnabledFor(HostSettingV2Field field) =>
      _baseControlsEnabled && _capabilityEnabledFor(field);

  bool _canSave(HostSettingV2View view) =>
      _baseControlsEnabled &&
      hostSettingV2AppliesLive(view.applies) &&
      view.revision != null &&
      (_drafts.isNotEmpty || _secretDrafts.isNotEmpty) &&
      _editableFields(view).isNotEmpty;

  Future<void> _load({bool initial = false}) async {
    if (!mounted || _saving || _autoRereadInFlight) return;
    final gen = ++_baselineGeneration;
    _refreshGeneration = gen;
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
      if (!mounted || gen != _baselineGeneration) {
        if (mounted && _refreshGeneration == gen) setState(() => _refreshing = false);
        return;
      }
      if (view.ns != widget.namespace.ns) {
        throw const FormatException('describe-namespace-mismatch');
      }
      if (_caps.epoch.isNotEmpty && view.epoch != _caps.epoch) {
        throw const FormatException('epoch-changed');
      }
      _disposeControllers();
      setState(() {
        _view = view;
        _loading = false;
        _refreshing = false;
        _errorKind = '';
        _staleKind = '';
        _fieldErrors.clear();
        _writeError = _capabilityBlocked ? _writeError : '';
        _outcomeUnknown = false;
        _outcomeUnknownConsistent = false;
        _pruneDraftsFor(view);
      });
    } catch (error) {
      if (!mounted || gen != _baselineGeneration) {
        if (mounted && _refreshGeneration == gen) setState(() => _refreshing = false);
        return;
      }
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

  Future<void> _refreshAll() async {
    if (!mounted || _saving || _autoRereadInFlight) return;
    final gen = ++_baselineGeneration;
    _refreshGeneration = gen;
    setState(() {
      _loading = _view == null;
      _refreshing = _view != null;
      if (_view == null) {
        _errorKind = '';
        _staleKind = '';
      }
    });
    try {
      final caps = await widget.dataSource.fetchCapabilities();
      if (!mounted || gen != _baselineGeneration) {
        if (mounted && _refreshGeneration == gen) setState(() => _refreshing = false);
        return;
      }
      _caps = caps;
      setState(() {
        // 只有主动重新握手才允许解除 capability/audit blocked；describe 刷新本身不清除。
        final writeReason = _caps.scalarWriteReason.isNotEmpty
            ? _caps.scalarWriteReason
            : _caps.structuredWriteReason.isNotEmpty
                ? _caps.structuredWriteReason
                : _caps.secretWriteReason.isNotEmpty
                    ? _caps.secretWriteReason
                    : _caps.credentialWriteReason;
        if (_anyWriteEnabled) {
          _capabilityBlocked = false;
          if (_writeError == 'capability-unavailable' || _writeError == 'audit-unavailable') _writeError = '';
        } else {
          _capabilityBlocked = true;
          _writeError = writeReason.isNotEmpty ? writeReason : 'capability-unavailable';
        }
      });
      final view = await widget.dataSource.fetchDescribe(widget.namespace.ns);
      if (!mounted || gen != _baselineGeneration) {
        if (mounted && _refreshGeneration == gen) setState(() => _refreshing = false);
        return;
      }
      if (view.ns != widget.namespace.ns) {
        throw const FormatException('describe-namespace-mismatch');
      }
      if (_caps.epoch.isNotEmpty && view.epoch != _caps.epoch) {
        throw const FormatException('epoch-changed');
      }
      _disposeControllers();
      setState(() {
        _view = view;
        _loading = false;
        _refreshing = false;
        _errorKind = '';
        _staleKind = '';
        _fieldErrors.clear();
        _outcomeUnknown = false;
        _outcomeUnknownConsistent = false;
        if (!_capabilityBlocked) _writeError = '';
        _pruneDraftsFor(view);
      });
    } catch (error) {
      if (!mounted || gen != _baselineGeneration) {
        if (mounted && _refreshGeneration == gen) setState(() => _refreshing = false);
        return;
      }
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

  TextEditingController _controllerFor(HostSettingV2Field field) {
    final key = _pathKeyOf(field.path);
    final existing = _controllers[key];
    if (existing != null) return existing;
    final draft = _drafts[key];
    final initial = draft != null && !draft.unset ? draft.text : _rawTextOf(field.value);
    final controller = TextEditingController(text: initial);
    _controllers[key] = controller;
    return controller;
  }

  void _updateDraft(HostSettingV2Field field, _DraftEntry? entry) {
    final key = _pathKeyOf(field.path);
    setState(() {
      if (entry == null) {
        _drafts.remove(key);
      } else {
        _drafts[key] = entry;
      }
      _fieldErrors.remove(field.fieldId);
      _writeError = '';
      _writeNotice = '';
    });
  }

  void _onTextChanged(HostSettingV2Field field, String text) {
    _baselineGeneration += 1;
    if (text == _rawTextOf(field.value)) {
      _updateDraft(field, null);
    } else {
      _updateDraft(field, _DraftEntry(path: List<String>.from(field.path), text: text));
    }
  }

  void _onBoolChanged(HostSettingV2Field field, bool value) {
    _baselineGeneration += 1;
    if (field.value is bool && field.value == value) {
      _updateDraft(field, null);
    } else {
      _updateDraft(field, _DraftEntry(path: List<String>.from(field.path), value: value));
    }
  }

  void _onEnumChanged(HostSettingV2Field field, Object? value) {
    _baselineGeneration += 1;
    if (field.value == value) {
      _updateDraft(field, null);
    } else {
      _updateDraft(field, _DraftEntry(path: List<String>.from(field.path), value: value));
    }
  }

  void _clearDraft(HostSettingV2Field field) {
    _baselineGeneration += 1;
    final controller = _controllers[_pathKeyOf(field.path)];
    if (controller != null && field.kind != HostSettingV2FieldKind.boolean && field.kind != HostSettingV2FieldKind.enumValue) {
      controller.text = _rawTextOf(field.value);
    }
    _updateDraft(field, null);
  }

  void _markUnset(HostSettingV2Field field) {
    _baselineGeneration += 1;
    final key = _pathKeyOf(field.path);
    setState(() {
      _drafts[key] = _DraftEntry(path: List<String>.from(field.path), unset: true);
      _fieldErrors.remove(field.fieldId);
      _writeError = '';
      _writeNotice = '';
    });
  }

  String _structuredChildKey(HostSettingV2Field field) =>
      field.path.isEmpty ? '' : field.path.last;

  Object? _initialStructuredValue(HostSettingV2Field field) {
    switch (field.kind) {
      case HostSettingV2FieldKind.object:
        return <String, Object?>{
          for (final child in field.children)
            if (_structuredChildKey(child).isNotEmpty)
              _structuredChildKey(child): _initialStructuredValue(child),
        };
      case HostSettingV2FieldKind.array:
        final indexed = <MapEntry<int, HostSettingV2Field>>[];
        for (final child in field.children) {
          if (!child.present) continue;
          final index = int.tryParse(child.path.isEmpty ? '' : child.path.last);
          if (index != null) indexed.add(MapEntry(index, child));
        }
        indexed.sort((a, b) => a.key.compareTo(b.key));
        return <Object?>[
          for (final entry in indexed) _initialStructuredValue(entry.value),
        ];
      case HostSettingV2FieldKind.dict:
        final map = <String, Object?>{};
        for (final child in field.children) {
          final key = _structuredChildKey(child);
          if (key.isNotEmpty && key != '*') {
            map[key] = _initialStructuredValue(child);
          }
        }
        return map;
      case HostSettingV2FieldKind.string:
        if (field.hasValue) return field.value ?? '';
        if (field.hasDefaultValue) return field.defaultValue ?? '';
        return '';
      case HostSettingV2FieldKind.integer:
        if (field.hasValue) return field.value;
        if (field.hasDefaultValue) return field.defaultValue;
        final min = field.constraints['min'];
        return min is num ? min.toInt() : 0;
      case HostSettingV2FieldKind.number:
        if (field.hasValue) return field.value;
        if (field.hasDefaultValue) return field.defaultValue;
        final min = field.constraints['min'];
        return min is num ? min : 0;
      case HostSettingV2FieldKind.boolean:
        if (field.hasValue) return field.value == true;
        if (field.hasDefaultValue) return field.defaultValue == true;
        return false;
      case HostSettingV2FieldKind.enumValue:
      case HostSettingV2FieldKind.union:
        if (field.hasValue) return field.value;
        if (field.hasDefaultValue) return field.defaultValue;
        if (field.options.isNotEmpty) return field.options.first.value;
        return null;
      default:
        return null;
    }
  }

  Object? _containerDraftValue(HostSettingV2Field field) {
    final draft = _drafts[_pathKeyOf(field.path)];
    if (draft != null && !draft.unset) return draft.value;
    return _initialStructuredValue(field);
  }

  void _setContainerDraft(HostSettingV2Field field, Object? value) {
    _baselineGeneration += 1;
    final key = _pathKeyOf(field.path);
    final initial = _initialStructuredValue(field);
    setState(() {
      if (_deepEqualStructured(value, initial)) {
        _drafts.remove(key);
      } else {
        _drafts[key] = _DraftEntry(path: List<String>.from(field.path), value: value);
      }
      _fieldErrors.remove(field.fieldId);
      _writeError = '';
      _writeNotice = '';
    });
  }

  void _clearContainerDraft(HostSettingV2Field field) {
    _baselineGeneration += 1;
    _resetStructuredControllers('host-settings-v2-structured-${field.fieldId}');
    setState(() {
      _drafts.remove(_pathKeyOf(field.path));
      _fieldErrors.remove(field.fieldId);
      _writeError = '';
      _writeNotice = '';
    });
  }

  _StructuredCheck _invalidStructured(String code) => _StructuredCheck(error: code);

  _StructuredCheck _validateStructuredValue(
    HostSettingV2Field field,
    Object? value, {
    int depth = 0,
    List<int>? budget,
  }) {
    if (depth > 12) return _invalidStructured('invalid-value');
    final state = budget ?? <int>[0];
    state[0] += 1;
    if (state[0] > 1000) return _invalidStructured('invalid-value');
    if (!field.readable ||
        field.hidden ||
        field.businessObject ||
        field.role != 'plain' ||
        field.risk == 'blocked') {
      return _invalidStructured('not-writable');
    }
    switch (field.kind) {
      case HostSettingV2FieldKind.object:
        if (value is! Map) return _invalidStructured('invalid-type');
        final expected = <String, HostSettingV2Field>{};
        for (final child in field.children) {
          final key = _structuredChildKey(child);
          if (key.isEmpty ||
              key == '*' ||
              key == '__proto__' ||
              key == 'prototype' ||
              key == 'constructor' ||
              expected.containsKey(key)) {
            return _invalidStructured('not-writable');
          }
          expected[key] = child;
        }
        if (value.length != expected.length) return _invalidStructured('invalid-value');
        final out = <String, Object?>{};
        for (final entry in expected.entries) {
          if (!value.containsKey(entry.key)) return _invalidStructured('invalid-value');
          final checked = _validateStructuredValue(
            entry.value,
            value[entry.key],
            depth: depth + 1,
            budget: state,
          );
          if (checked.error != null) return checked;
          out[entry.key] = checked.value;
        }
        return _StructuredCheck(value: out);
      case HostSettingV2FieldKind.array:
        if (value is! List) return _invalidStructured('invalid-type');
        final minItems = field.constraints['minItems'];
        final maxItems = field.constraints['maxItems'];
        if (minItems is num && value.length < minItems) return _invalidStructured('too-short');
        if (maxItems is num && value.length > maxItems) return _invalidStructured('too-long');
        if (value.length > 50) return _invalidStructured('too-long');
        final item = field.item;
        if (item == null) return _invalidStructured('not-writable');
        final out = <Object?>[];
        for (final element in value) {
          final checked = _validateStructuredValue(item, element, depth: depth + 1, budget: state);
          if (checked.error != null) return checked;
          out.add(checked.value);
        }
        return _StructuredCheck(value: out);
      case HostSettingV2FieldKind.dict:
        if (value is! Map) return _invalidStructured('invalid-type');
        final minItems = field.constraints['minItems'];
        final maxItems = field.constraints['maxItems'];
        if (minItems is num && value.length < minItems) return _invalidStructured('too-short');
        if (maxItems is num && value.length > maxItems) return _invalidStructured('too-long');
        if (value.length > 50) return _invalidStructured('too-long');
        final item = field.item;
        if (item == null) return _invalidStructured('not-writable');
        final out = <String, Object?>{};
        final keys = value.keys.map((key) => key.toString()).toList()..sort();
        for (final key in keys) {
          if (!_structuredKeyPattern.hasMatch(key) || _unsafeStructuredKeys.contains(key)) {
            return _invalidStructured('invalid-value');
          }
          final checked = _validateStructuredValue(
            item,
            value[key],
            depth: depth + 1,
            budget: state,
          );
          if (checked.error != null) return checked;
          out[key] = checked.value;
        }
        return _StructuredCheck(value: out);
      case HostSettingV2FieldKind.string:
        if (value is! String) return _invalidStructured('invalid-type');
        final chars = value.runes.length;
        final minLength = field.constraints['minLength'];
        final maxLength = field.constraints['maxLength'];
        if (minLength is num && chars < minLength) return _invalidStructured('too-short');
        if ((maxLength is num && chars > maxLength) || chars > 512) {
          return _invalidStructured('too-long');
        }
        if (RegExp(r'[\u0000-\u001f\u007f]').hasMatch(value)) {
          return _invalidStructured('invalid-value');
        }
        return _StructuredCheck(value: value);
      case HostSettingV2FieldKind.integer:
        int? parsed;
        if (value is int) {
          parsed = value;
        } else if (value is num && value.isFinite && value == value.roundToDouble()) {
          parsed = value.toInt();
        } else if (value is String) {
          parsed = int.tryParse(value.trim());
        }
        if (parsed == null) return _invalidStructured('invalid-type');
        final min = field.constraints['min'];
        final max = field.constraints['max'];
        final step = field.constraints['step'];
        if ((min is num && parsed < min) || (max is num && parsed > max)) {
          return _invalidStructured('out-of-range');
        }
        if (step is num && step > 0) {
          final base = min is num ? min : 0;
          final ratio = (parsed - base) / step;
          if (ratio != ratio.roundToDouble()) return _invalidStructured('invalid-step');
        }
        return _StructuredCheck(value: parsed);
      case HostSettingV2FieldKind.number:
        num? parsed;
        if (value is num) {
          parsed = value;
        } else if (value is String) {
          parsed = num.tryParse(value.trim());
        }
        if (parsed == null || !parsed.isFinite) return _invalidStructured('invalid-type');
        final min = field.constraints['min'];
        final max = field.constraints['max'];
        final step = field.constraints['step'];
        if ((min is num && parsed < min) || (max is num && parsed > max)) {
          return _invalidStructured('out-of-range');
        }
        if (step is num && step > 0) {
          final base = min is num ? min : 0;
          final ratio = (parsed - base) / step;
          if ((ratio - ratio.roundToDouble()).abs() > 1e-9) {
            return _invalidStructured('invalid-step');
          }
        }
        return _StructuredCheck(value: parsed);
      case HostSettingV2FieldKind.boolean:
        if (value is! bool) return _invalidStructured('invalid-type');
        return _StructuredCheck(value: value);
      case HostSettingV2FieldKind.enumValue:
      case HostSettingV2FieldKind.union:
        if (field.options.isEmpty) return _invalidStructured('not-in-enum');
        if (!field.options.any((option) => option.value == value)) {
          return _invalidStructured('not-in-enum');
        }
        return _StructuredCheck(value: value);
      default:
        return _invalidStructured('not-writable');
    }
  }

  Widget _buildStructuredValueEditor({
    required HostSettingV2Field template,
    required Object? value,
    required String keyPrefix,
    required bool enabled,
    required ValueChanged<Object?> onChanged,
  }) {
    switch (template.kind) {
      case HostSettingV2FieldKind.object:
        final map = value is Map
            ? <String, Object?>{for (final e in value.entries) e.key.toString(): e.value}
            : <String, Object?>{};
        final rows = <Widget>[];
        for (final child in template.children) {
          final key = _structuredChildKey(child);
          if (key.isEmpty) continue;
          rows.add(Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  child.title,
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                ),
                const SizedBox(height: 2),
                _buildStructuredValueEditor(
                  template: child,
                  value: map.containsKey(key) ? map[key] : _initialStructuredValue(child),
                  keyPrefix: '$keyPrefix-$key',
                  enabled: enabled,
                  onChanged: (next) {
                    final updated = Map<String, Object?>.from(map);
                    updated[key] = next;
                    onChanged(updated);
                  },
                ),
              ],
            ),
          ));
        }
        return Column(
          key: ValueKey('$keyPrefix-object'),
          crossAxisAlignment: CrossAxisAlignment.start,
          children: rows,
        );
      case HostSettingV2FieldKind.array:
        final list = value is List ? List<Object?>.from(value) : <Object?>[];
        final item = template.item;
        if (item == null) {
          return Text(
            L10n.t('此列表暂不支持在手机上修改', 'This list cannot be edited on the phone'),
            style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
          );
        }
        final rows = <Widget>[];
        for (var index = 0; index < list.length; index += 1) {
          final currentIndex = index;
          rows.add(Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: _buildStructuredValueEditor(
                    template: item,
                    value: list[currentIndex],
                    keyPrefix: '$keyPrefix-item-$currentIndex',
                    enabled: enabled,
                    onChanged: (next) {
                      final updated = List<Object?>.from(list);
                      updated[currentIndex] = next;
                      onChanged(updated);
                    },
                  ),
                ),
                IconButton(
                  key: ValueKey('$keyPrefix-remove-$currentIndex'),
                  tooltip: L10n.t('删除', 'Remove'),
                  icon: const Icon(Icons.remove_circle_outline, size: 18),
                  onPressed: enabled
                      ? () {
                          _resetStructuredControllers(keyPrefix);
                          final updated = List<Object?>.from(list)..removeAt(currentIndex);
                          onChanged(updated);
                        }
                      : null,
                ),
              ],
            ),
          ));
        }
        rows.add(Padding(
          padding: const EdgeInsets.only(top: 4),
          child: TextButton.icon(
            key: ValueKey('$keyPrefix-add'),
            onPressed: enabled && list.length < 50
                ? () {
                    _resetStructuredControllers(keyPrefix);
                    final updated = List<Object?>.from(list)
                      ..add(_initialStructuredValue(item));
                    onChanged(updated);
                  }
                : null,
            icon: const Icon(Icons.add, size: 16),
            label: Text(L10n.t('添加项', 'Add item')),
          ),
        ));
        return Column(
          key: ValueKey('$keyPrefix-array'),
          crossAxisAlignment: CrossAxisAlignment.start,
          children: rows,
        );
      case HostSettingV2FieldKind.dict:
        final map = value is Map
            ? <String, Object?>{for (final e in value.entries) e.key.toString(): e.value}
            : <String, Object?>{};
        final item = template.item;
        if (item == null) {
          return Text(
            L10n.t('此字典暂不支持在手机上修改', 'This map cannot be edited on the phone'),
            style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
          );
        }
        final entries = map.entries.toList();
        final rows = <Widget>[];
        for (var index = 0; index < entries.length; index += 1) {
          final entry = entries[index];
          final keyController =
              _structuredController('$keyPrefix-k-$index', entry.key);
          rows.add(Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: 96,
                  child: TextField(
                    key: ValueKey('$keyPrefix-dict-key-$index'),
                    controller: keyController,
                    enabled: enabled,
                    decoration: const InputDecoration(isDense: true),
                    onChanged: (newKey) {
                      final updated = <String, Object?>{};
                      for (final pair in map.entries) {
                        if (pair.key == entry.key) {
                          updated[newKey] = pair.value;
                        } else {
                          updated[pair.key] = pair.value;
                        }
                      }
                      onChanged(updated);
                    },
                  ),
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: _buildStructuredValueEditor(
                    template: item,
                    value: entry.value,
                    keyPrefix: '$keyPrefix-dv-$index',
                    enabled: enabled,
                    onChanged: (next) {
                      final updated = Map<String, Object?>.from(map);
                      updated[entry.key] = next;
                      onChanged(updated);
                    },
                  ),
                ),
                IconButton(
                  key: ValueKey('$keyPrefix-remove-$index'),
                  tooltip: L10n.t('删除', 'Remove'),
                  icon: const Icon(Icons.remove_circle_outline, size: 18),
                  onPressed: enabled
                      ? () {
                          _resetStructuredControllers(keyPrefix);
                          final updated = Map<String, Object?>.from(map)..remove(entry.key);
                          onChanged(updated);
                        }
                      : null,
                ),
              ],
            ),
          ));
        }
        rows.add(Padding(
          padding: const EdgeInsets.only(top: 4),
          child: TextButton.icon(
            key: ValueKey('$keyPrefix-add'),
            onPressed: enabled && entries.length < 50
                ? () {
                    _resetStructuredControllers(keyPrefix);
                    var serial = entries.length + 1;
                    while (map.containsKey('key$serial')) {
                      serial += 1;
                    }
                    final updated = Map<String, Object?>.from(map)
                      ..['key$serial'] = _initialStructuredValue(item);
                    onChanged(updated);
                  }
                : null,
            icon: const Icon(Icons.add, size: 16),
            label: Text(L10n.t('添加键值', 'Add entry')),
          ),
        ));
        return Column(
          key: ValueKey('$keyPrefix-dict'),
          crossAxisAlignment: CrossAxisAlignment.start,
          children: rows,
        );
      case HostSettingV2FieldKind.boolean:
        final checked = value == true;
        return Row(
          children: [
            Switch(
              key: ValueKey('$keyPrefix-switch'),
              value: checked,
              onChanged: enabled ? (next) => onChanged(next) : null,
            ),
            const SizedBox(width: 8),
            Text(checked ? L10n.t('开启', 'On') : L10n.t('关闭', 'Off'),
                style: const TextStyle(fontSize: 12)),
          ],
        );
      case HostSettingV2FieldKind.enumValue:
      case HostSettingV2FieldKind.union:
        final selected = value;
        final hasSelected = template.options.any((option) => option.value == selected);
        return DropdownButton<Object?>(
          key: ValueKey('$keyPrefix-enum'),
          isExpanded: true,
          value: hasSelected ? selected : null,
          hint: Text(L10n.t('请选择', 'Select')),
          items: [
            for (final option in template.options)
              DropdownMenuItem<Object?>(value: option.value, child: Text(option.label)),
          ],
          onChanged: enabled ? (next) => onChanged(next) : null,
        );
      default:
        final numeric = template.kind == HostSettingV2FieldKind.integer ||
            template.kind == HostSettingV2FieldKind.number;
        final controller = _structuredController(keyPrefix, _rawTextOf(value));
        return TextField(
          key: ValueKey('$keyPrefix-input'),
          controller: controller,
          enabled: enabled,
          keyboardType: numeric
              ? TextInputType.numberWithOptions(
                  decimal: template.kind == HostSettingV2FieldKind.number)
              : TextInputType.text,
          decoration: const InputDecoration(isDense: true),
          onChanged: (text) {
            if (template.kind == HostSettingV2FieldKind.integer) {
              onChanged(int.tryParse(text.trim()) ?? text);
            } else if (template.kind == HostSettingV2FieldKind.number) {
              onChanged(num.tryParse(text.trim()) ?? text);
            } else {
              onChanged(text);
            }
          },
        );
    }
  }

  Widget _buildCollectionEditor(HostSettingV2Field field, bool enabled) {
    final keyPrefix = 'host-settings-v2-structured-${field.fieldId}';
    final value = _containerDraftValue(field);
    final children = <Widget>[
      _buildStructuredValueEditor(
        template: field,
        value: value,
        keyPrefix: keyPrefix,
        enabled: enabled,
        onChanged: (next) => _setContainerDraft(field, next),
      ),
    ];
    final errorCode = _fieldErrors[field.fieldId];
    if (errorCode != null) {
      children.add(Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Semantics(
          liveRegion: true,
          child: Text(
            _fieldErrorText(errorCode),
            key: ValueKey('host-settings-v2-field-error-${field.fieldId}'),
            style: TextStyle(fontSize: 11.5, color: DshColors.danger(context)),
          ),
        ),
      ));
    }
    if (_drafts.containsKey(_pathKeyOf(field.path))) {
      children.add(TextButton(
        key: ValueKey('host-settings-v2-revert-${field.fieldId}'),
        onPressed: enabled ? () => _clearContainerDraft(field) : null,
        child: Text(L10n.t('撤销修改', 'Undo change')),
      ));
    }
    return Column(
      key: ValueKey('host-settings-v2-editor-${field.fieldId}'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: children,
    );
  }

  Widget? _buildEditor(HostSettingV2Field field, bool controlsEnabled) {
    if (!(field.isEditableScalar || field.isEditableUnion) ||
        !_capabilityEnabledFor(field)) {
      return null;
    }
    final key = _pathKeyOf(field.path);
    final draft = _drafts[key];
    final errorCode = _fieldErrors[field.fieldId];
    final children = <Widget>[];
    if (draft?.unset == true) {
      children.add(Text(
        L10n.t('已标记恢复继承（保存后生效）', 'Marked to restore inherited value (applies on save)'),
        style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
      ));
    } else if (field.kind == HostSettingV2FieldKind.boolean) {
      final current = draft?.value is bool ? draft!.value as bool : field.value == true;
      children.add(Row(
        children: [
          Switch(
            key: ValueKey('host-settings-v2-edit-${field.fieldId}'),
            value: current,
            onChanged: controlsEnabled ? (value) => _onBoolChanged(field, value) : null,
          ),
          const SizedBox(width: 8),
          Text(current ? L10n.t('开启', 'On') : L10n.t('关闭', 'Off'), style: const TextStyle(fontSize: 12)),
        ],
      ));
    } else if (field.kind == HostSettingV2FieldKind.enumValue || field.kind == HostSettingV2FieldKind.union) {
      final options = field.options;
      final selected = draft != null && !draft.unset ? draft.value : field.value;
      final hasSelected = options.any((option) => option.value == selected);
      children.add(DropdownButton<Object?>(
        key: ValueKey('host-settings-v2-edit-${field.fieldId}'),
        isExpanded: true,
        value: hasSelected ? selected : null,
        hint: Text(L10n.t('请选择', 'Select')),
        items: [
          for (final option in options)
            DropdownMenuItem<Object?>(value: option.value, child: Text(option.label)),
        ],
        onChanged: controlsEnabled ? (value) => _onEnumChanged(field, value) : null,
      ));
    } else {
      final numeric = field.kind == HostSettingV2FieldKind.integer || field.kind == HostSettingV2FieldKind.number;
      children.add(TextField(
        key: ValueKey('host-settings-v2-edit-${field.fieldId}'),
        controller: _controllerFor(field),
        focusNode: _focusNodeFor(field.fieldId),
        enabled: controlsEnabled,
        keyboardType: numeric ? TextInputType.number : TextInputType.text,
        decoration: const InputDecoration(isDense: true),
        onChanged: (value) => _onTextChanged(field, value),
      ));
    }
    if (errorCode != null) {
      children.add(Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Semantics(
          liveRegion: true,
          child: Text(
            _fieldErrorText(errorCode),
            key: ValueKey('host-settings-v2-field-error-${field.fieldId}'),
            style: TextStyle(fontSize: 11.5, color: DshColors.danger(context)),
          ),
        ),
      ));
    }
    final actions = <Widget>[];
    if (field.canUnset && field.hasUserOverride == true && draft?.unset != true) {
      actions.add(TextButton(
        key: ValueKey('host-settings-v2-unset-${field.fieldId}'),
        onPressed: controlsEnabled ? () => _markUnset(field) : null,
        child: Text(L10n.t('恢复继承', 'Restore inherited')),
      ));
    }
    if (draft != null) {
      actions.add(TextButton(
        key: ValueKey('host-settings-v2-revert-${field.fieldId}'),
        onPressed: controlsEnabled ? () => _clearDraft(field) : null,
        child: Text(draft.unset ? L10n.t('取消恢复', 'Cancel restore') : L10n.t('撤销修改', 'Undo change')),
      ));
    }
    if (actions.isNotEmpty) {
      children.add(Wrap(spacing: 4, runSpacing: 2, children: actions));
    }
    return Column(
      key: ValueKey('host-settings-v2-editor-${field.fieldId}'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: children,
    );
  }

  int? _intConstraint(HostSettingV2Field field, String key) {
    final value = field.constraints[key];
    return value is num && value >= 0 ? value.toInt() : null;
  }

  num? _numConstraint(HostSettingV2Field field, String key) {
    final value = field.constraints[key];
    return value is num && value.isFinite ? value : null;
  }

  TextEditingController _secretController(HostSettingV2Field field) {
    final key = _pathKeyOf(field.path);
    final existing = _secretControllers[key];
    if (existing != null) return existing;
    final controller = TextEditingController();
    _secretControllers[key] = controller;
    return controller;
  }

  void _onSecretChanged(HostSettingV2Field field, String text) {
    _baselineGeneration += 1;
    final key = _pathKeyOf(field.path);
    if (text.isNotEmpty && _secretDrafts.keys.any((other) => other != key)) {
      // 一次仅允许编辑一个密钥/凭据槽位；其它槽位禁用并提示，避免静默丢失第二条草稿。
      return;
    }
    setState(() {
      if (text.isEmpty) {
        _secretDrafts.remove(key);
      } else {
        _secretDrafts[key] = _DraftEntry(path: List<String>.from(field.path), text: text);
      }
      _fieldErrors.remove(field.fieldId);
      _writeError = '';
      _writeNotice = '';
    });
  }

  void _clearSecretInputs() {
    for (final controller in _secretControllers.values) {
      controller.clear();
    }
    _secretDrafts.clear();
  }

  Widget _buildSecretEditor(HostSettingV2Field field) {
    final controller = _secretController(field);
    final pathKey = _pathKeyOf(field.path);
    final draft = _secretDrafts[pathKey];
    final isCredential = field.isCredentialRef;
    final canSet = field.allowedOps.contains('set');
    // 清除入口按宿主 allowedOps/writable 能力显示，不以 configured==true 为唯一门禁（真实宿主状态可为 null 或来自回退来源）。
    final canUnset = field.allowedOps.contains('unset');
    final errorCode = _fieldErrors[field.fieldId];
    final anotherSlotEditing =
        _secretDrafts.keys.any((other) => other != pathKey);
    final controlsEnabled = _controlsEnabledFor(field) && !anotherSlotEditing;
    return Column(
      key: ValueKey('host-settings-v2-secret-editor-${field.fieldId}'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (canSet) ...[
          TextField(
            key: ValueKey('host-settings-v2-secret-input-${field.fieldId}'),
            controller: controller,
            focusNode: _focusNodeFor(field.fieldId),
            enabled: controlsEnabled,
            obscureText: true,
            enableSuggestions: false,
            autocorrect: false,
            enableInteractiveSelection: false,
            keyboardType: TextInputType.visiblePassword,
            onChanged: (text) => _onSecretChanged(field, text),
            decoration: InputDecoration(
              isDense: true,
              labelText: isCredential
                  ? L10n.t('输入新凭据（每次留空，留空不写入）', 'Enter new credential (blank each time; blank is not saved)')
                  : L10n.t('输入新密钥（每次留空，留空不写入）', 'Enter new secret (blank each time; blank is not saved)'),
              border: const OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 4),
        ],
        if (draft != null)
          Text(
            isCredential
                ? L10n.t('待保存：替换凭据（值不显示、不落盘）', 'Unsaved: replace credential (value hidden, not persisted)')
                : L10n.t('待保存：替换密钥（值不显示、不落盘）', 'Unsaved: replace secret (value hidden, not persisted)'),
            key: ValueKey('host-settings-v2-secret-draft-${field.fieldId}'),
            style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
          ),
        if (canUnset)
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton(
              key: ValueKey('host-settings-v2-secret-clear-${field.fieldId}'),
              onPressed: controlsEnabled ? () => unawaited(_clearSecret(field)) : null,
              child: Text(isCredential ? L10n.t('移除受管凭据', 'Remove managed credential') : L10n.t('清除密钥覆盖', 'Remove secret override')),
            ),
          ),
        if (anotherSlotEditing)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              L10n.t(
                '一次只能编辑一个密钥/凭据槽位；请先保存或清空当前输入。',
                'Only one secret/credential slot can be edited at a time; save or clear the current input first.',
              ),
              key: ValueKey('host-settings-v2-secret-single-slot-${field.fieldId}'),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
            ),
          ),
        if (errorCode != null)
          Semantics(
            liveRegion: true,
            child: Text(
              _fieldErrorText(errorCode),
              key: ValueKey('host-settings-v2-field-error-${field.fieldId}'),
              style: TextStyle(fontSize: 11.5, color: DshColors.danger(context)),
            ),
          ),
      ],
    );
  }

  Future<Map<String, dynamic>> _postSecret(
    HostSettingV2Field field,
    Map<String, dynamic> body,
  ) async {
    // T10 方法不加入 HostSettingV2DataSource 抽象契约，避免破坏既有只读/标量 fake；
    // 支持 fake 直接提供 secret/credential 方法（生产 _ApiV2DataSource 同样实现）。
    final dynamic source = widget.dataSource;
    try {
      final result = field.isCredentialRef
          ? await source.credential(body)
          : await source.secret(body);
      if (result is Map) return Map<String, dynamic>.from(result);
      throw const FormatException('invalid-secret-response');
    } on NoSuchMethodError {
      throw UnimplementedError('secret');
    }
  }

  Future<void> _handleSecretPrepareFailure(
    HostSettingV2Field field,
    ApiException error,
  ) async {
    if (!mounted) return;
    final structured = error.body is Map &&
        error.body!['contractVersion'] == 2 &&
        error.body!['ok'] == false &&
        error.body!['error'] is String;
    if (error.status == null || (!structured && error.status! >= 500)) {
      _clearSecretInputs();
      setState(() {
        _saving = false;
        if (error.status == null) {
          _staleKind = 'offline';
          _writeError = 'offline';
        } else {
          _writeError = 'capability-unavailable';
        }
      });
      return;
    }
    final writeError = HostSettingV2WriteError.fromBody(
      status: error.status,
      body: error.body,
      fallbackCode: error.code,
    );
    if (writeError.isConflict) {
      await _handleConflict(writeError, secretCleared: true);
      return;
    }
    _clearSecretInputs();
    setState(() {
      _saving = false;
      _writeError = writeError.code.isEmpty ? 'unknown-error' : writeError.code;
      if (writeError.code == 'audit-unavailable' || writeError.code == 'capability-unavailable') {
        _capabilityBlocked = true;
      }
      _fieldErrors.clear();
      for (final item in writeError.fieldErrors) {
        _fieldErrors[item.fieldId] = item.code;
      }
    });
    _focusFirstErrorField();
  }

  Future<void> _handleSecretApiError(
    HostSettingV2Field field,
    ApiException error,
  ) async {
    if (!mounted) return;
    final structured = error.body is Map &&
        error.body!['contractVersion'] == 2 &&
        error.body!['ok'] == false &&
        error.body!['error'] is String;
    if (error.status == null || (!structured && error.status! >= 500)) {
      await _handleUnknownOutcome(secretFlow: true);
      return;
    }
    final writeError = HostSettingV2WriteError.fromBody(
      status: error.status,
      body: error.body,
      fallbackCode: error.code,
    );
    if (writeError.isUnknown) {
      await _handleUnknownOutcome(secretFlow: true);
      return;
    }
    if (writeError.isAppliedButAuditFailed) {
      _clearSecretInputs();
      setState(() {
        _saving = false;
        _capabilityBlocked = true;
        _outcomeUnknown = false;
        _outcomeUnknownConsistent = false;
        _fieldErrors.clear();
        _writeError = '';
        _writeNotice = L10n.t(
          '密钥/凭据修改已生效，但审计写入异常；后续写入已关闭，请刷新核对。',
          'The secret/credential change was applied, but audit persistence failed; further writes are disabled. Refresh to verify.',
        );
      });
      _announce(_writeNotice);
      try {
        final latest = await widget.dataSource.fetchDescribe(widget.namespace.ns);
        if (mounted && latest.ns == widget.namespace.ns) {
          setState(() {
            _view = latest;
            _pruneDraftsFor(latest);
          });
        }
      } catch (_) {
        // 回读失败保留已生效提示并维持写入关闭。
      }
      return;
    }
    if (writeError.isConflict) {
      await _handleConflict(writeError, secretCleared: true);
      return;
    }
    _clearSecretInputs();
    setState(() {
      _saving = false;
      _fieldErrors.clear();
      for (final item in writeError.fieldErrors) {
        _fieldErrors[item.fieldId] = item.code;
      }
      if (writeError.code == 'audit-unavailable' || writeError.code == 'capability-unavailable') {
        _capabilityBlocked = true;
        _writeError = error.status == 503 && writeError.result == 'applied'
            ? 'audit-unavailable'
            : writeError.code;
      } else {
        _writeError = writeError.code.isEmpty ? 'unknown-error' : writeError.code;
      }
    });
    _focusFirstErrorField();
    _announce(_writeErrorText(_writeError));
  }

  Future<void> _handleSecretSuccess(
    HostSettingV2Field field,
    HostSettingV2SecretResult result, {
    required bool clear,
  }) async {
    if (!mounted) return;
    _clearSecretInputs();
    String notice;
    if (field.isCredentialRef) {
      if (clear || result.effect == 'managedRemoved') {
        notice = result.configured == true || result.fallbackRemaining
            ? L10n.t(
                '已移除受管凭据；可能仍由环境变量或其他回退来源提供，请核对配置状态。',
                'Managed credential removed; an environment variable or other fallback may still provide it. Check status.',
              )
            : L10n.t('已移除受管凭据；当前未配置其他来源。', 'Managed credential removed; no other source is configured.');
      } else if (result.mappingChanged) {
        notice = L10n.t(
          '凭据已更新，但配置中的引用映射已变化；请刷新核对，不会向新目标补写。',
          'Credential updated, but the configured reference mapping changed. Refresh to verify; no write was sent to the new target.',
        );
      } else if (result.overriddenAmbient) {
        notice = L10n.t(
          '凭据已更新（写入受管存储，已覆盖环境变量来源）。',
          'Credential updated in the managed store, overriding the ambient environment source.',
        );
      } else {
        notice = L10n.t('凭据已更新。', 'Credential updated.');
      }
    } else if (clear || result.effect == 'overrideRemoved') {
      notice = L10n.t(
        '已清除密钥覆盖；可能回落到继承值或其他来源。',
        'Secret override removed; the inherited value or another source may apply now.',
      );
    } else {
      notice = L10n.t('密钥已更新。', 'Secret updated.');
    }
    setState(() {
      _saving = false;
      _fieldErrors.clear();
      _writeError = '';
      _staleKind = '';
      _outcomeUnknown = false;
      _outcomeUnknownConsistent = false;
      _writeNotice = notice;
    });
    _announce(notice);
    try {
      final latest = await widget.dataSource.fetchDescribe(widget.namespace.ns);
      if (!mounted || latest.ns != widget.namespace.ns) return;
      setState(() {
        _view = latest;
        _pruneDraftsFor(latest);
      });
    } catch (_) {
      // 回读失败保留旧视图与成功提示；下次刷新核对。
    }
  }

  Future<bool?> _showSecretConfirmDialog(
    HostSettingV2Field field,
    HostSettingV2Prepared prepared,
  ) {
    var strongChecked = false;
    final isCredential = field.isCredentialRef;
    return showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          key: const ValueKey('host-settings-v2-secret-confirm-dialog'),
          title: Semantics(
            liveRegion: true,
            child: Text(isCredential
                ? L10n.t('确认更新凭据', 'Confirm credential update')
                : L10n.t('确认更新密钥', 'Confirm secret update')),
          ),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(field.displayTitle, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                const SizedBox(height: 4),
                Text(field.pathLabel, style: TextStyle(fontSize: 11, color: DshColors.ink3(context), fontFamily: 'monospace')),
                const SizedBox(height: 8),
                Text(
                  isCredential
                      ? L10n.t('将向宿主受管凭据存储写入新值；不回显、不保存摘要，清除需单独确认。', 'A new value will be written to the managed credential store; it is never echoed or digested, and removal requires a separate confirmation.')
                      : L10n.t('将替换配置中的用户层密钥覆盖；不回显值、不保存摘要，清除需单独确认。', 'The user-layer secret override will be replaced; the value is never echoed or digested, and removal requires a separate confirmation.'),
                  style: const TextStyle(fontSize: 12.5),
                ),
                if (_caps.insecureSecretOptIn) ...[
                  const SizedBox(height: 8),
                  Container(
                    key: const ValueKey('host-settings-v2-secret-insecure-warning'),
                    padding: const EdgeInsets.all(8),
                    decoration: BoxDecoration(
                      color: DshColors.warn(context).withValues(alpha: 0.16),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      L10n.t(
                        '二次确认：当前通过未加密 LAN HTTP 传输密钥，可能被网络窃听。仅在已显式开启且信任的网络中使用。',
                        'Second confirmation: secrets are sent over unencrypted LAN HTTP and may be intercepted. Use only on a trusted network with explicit opt-in.',
                      ),
                      style: TextStyle(fontSize: 11.5, color: DshColors.ink(context), height: 1.35),
                    ),
                  ),
                ],
                const SizedBox(height: 4),
                Text(
                  '${L10n.t('生效说明：', 'Effect: ')}${hostSettingV2AppliesLabel(_view?.applies ?? 'unknown')}',
                  key: const ValueKey('host-settings-v2-secret-confirm-effect'),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                ),
                if (prepared.riskReasons.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    '${L10n.t('风险提示：', 'Risk: ')}${hostSettingV2RiskReasonLabels(prepared.riskReasons)}',
                    key: const ValueKey('host-settings-v2-secret-confirm-risk'),
                    style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                  ),
                ],
                if (prepared.requiresStrong) ...[
                  CheckboxListTile(
                    key: const ValueKey('host-settings-v2-strong-confirm'),
                    value: strongChecked,
                    contentPadding: EdgeInsets.zero,
                    dense: true,
                    controlAffinity: ListTileControlAffinity.leading,
                    title: Text(
                      L10n.t('我了解风险并确认本次密钥/凭据操作', 'I understand the risk and confirm this secret/credential operation'),
                      style: const TextStyle(fontSize: 12.5),
                    ),
                    onChanged: (value) => setDialogState(() => strongChecked = value == true),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              key: const ValueKey('host-settings-v2-confirm-cancel'),
              autofocus: true,
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
            FilledButton(
              key: const ValueKey('host-settings-v2-confirm-save'),
              onPressed: prepared.requiresStrong && !strongChecked
                  ? null
                  : () => Navigator.of(dialogContext).pop(true),
              child: Text(isCredential ? L10n.t('确认更新凭据', 'Update credential') : L10n.t('确认更新密钥', 'Update secret')),
            ),
          ],
        ),
      ),
    );
  }

  Future<bool?> _showSecretClearDialog(HostSettingV2Field field) {
    var strongChecked = false;
    final isCredential = field.isCredentialRef;
    return showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          key: const ValueKey('host-settings-v2-secret-clear-dialog'),
          title: Text(isCredential
              ? L10n.t('确认移除受管凭据？', 'Remove managed credential?')
              : L10n.t('确认清除密钥覆盖？', 'Remove secret override?')),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(field.displayTitle, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                const SizedBox(height: 8),
                Text(
                  isCredential
                      ? L10n.t(
                          '只移除受管存储中的凭据；环境变量或其他回退来源不会被删除，清除后仍可能显示已配置。此为独立确认，不会与普通设置修改合并提交。',
                          'Only the managed-store credential is removed; environment or fallback sources are not deleted and it may remain configured. This is a separate confirmation and is not combined with normal setting changes.',
                        )
                      : L10n.t(
                          '将移除用户层密钥覆盖；之后可能回落到继承值或其他来源，不承诺变为“未设置”。此为独立确认，不会与普通设置修改合并提交。',
                          'The user-layer secret override is removed; an inherited value or other source may apply, so it may not become "not set". This is a separate confirmation and is not combined with normal setting changes.',
                        ),
                  style: const TextStyle(fontSize: 12.5, height: 1.35),
                ),
                if (_caps.insecureSecretOptIn) ...[
                  const SizedBox(height: 8),
                  Text(
                    L10n.t(
                      '当前通过未加密 LAN HTTP 传输密钥/凭据操作（已显式 opt-in），请确认处于可信网络。',
                      'This secret/credential operation uses unencrypted LAN HTTP (explicit opt-in); confirm you are on a trusted network.',
                    ),
                    key: const ValueKey('host-settings-v2-secret-insecure-warning'),
                    style: TextStyle(fontSize: 11.5, color: DshColors.danger(context)),
                  ),
                ],
                CheckboxListTile(
                  key: const ValueKey('host-settings-v2-strong-confirm'),
                  value: strongChecked,
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                  controlAffinity: ListTileControlAffinity.leading,
                  title: Text(
                    isCredential
                        ? L10n.t('我确认移除受管凭据，并了解可能回落到其他来源', 'I confirm removing the managed credential and understand fallback sources may remain')
                        : L10n.t('我确认清除密钥覆盖，并了解可能回落到继承值', 'I confirm removing the secret override and understand the inherited value may apply'),
                    style: const TextStyle(fontSize: 12.5),
                  ),
                  onChanged: (value) => setDialogState(() => strongChecked = value == true),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              key: const ValueKey('host-settings-v2-confirm-cancel'),
              autofocus: true,
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
            FilledButton(
              key: const ValueKey('host-settings-v2-confirm-save'),
              onPressed: strongChecked ? () => Navigator.of(dialogContext).pop(true) : null,
              child: Text(isCredential ? L10n.t('确认移除凭据', 'Remove credential') : L10n.t('确认清除密钥', 'Remove secret')),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _saveSecretDraft() async {
    final view = _view;
    if (view == null || _secretDrafts.isEmpty) return;
    final entry = _secretDrafts.entries.first;
    final field = _fieldByPath(view)[entry.key];
    if (field == null ||
        !(field.isSecret || field.isCredentialRef) ||
        !_capabilityEnabledFor(field) ||
        !field.writable ||
        !field.allowedOps.contains('set')) {
      _clearSecretInputs();
      setState(() {
        _writeError = 'draft-stale';
        _fieldErrors.clear();
      });
      return;
    }
    final value = entry.value.text;
    if (value.isEmpty || value.trim().isEmpty || value.length > 4096 || value.contains('\u0000')) {
      setState(() {
        _writeError = 'validation';
        _fieldErrors[field.fieldId] = 'invalid-value';
      });
      _focusFirstErrorField();
      return;
    }
    final requestId = genRequestId();
    final channel = field.isCredentialRef ? 'credential' : 'secret';
    final prepareBody = <String, dynamic>{
      'epoch': _caps.epoch,
      'policyVersion': _caps.policyVersion,
      'requestId': requestId,
      'ns': view.ns,
      'expectedRevision': view.revision,
      'channel': channel,
      'slot': <String, dynamic>{'op': 'set', 'fieldId': field.fieldId},
    };
    setState(() {
      _saving = true;
      _writeError = '';
      _writeNotice = '';
      _fieldErrors.clear();
    });
    HostSettingV2Prepared prepared;
    try {
      final response = await _postSecret(field, prepareBody);
      prepared = HostSettingV2Prepared.fromJson(response);
    } on ApiException catch (error) {
      await _handleSecretPrepareFailure(field, error);
      return;
    } catch (_) {
      if (!mounted) return;
      _clearSecretInputs();
      setState(() {
        _saving = false;
        _staleKind = 'offline';
        _writeError = 'offline';
      });
      return;
    }
    if (!mounted) return;
    setState(() => _saving = false);
    final confirmed = await _showSecretConfirmDialog(field, prepared);
    if (!mounted || confirmed != true) return;
    setState(() => _saving = true);
    final executeBody = <String, dynamic>{
      ...prepareBody,
      'slot': <String, dynamic>{'op': 'set', 'fieldId': field.fieldId, 'value': value},
      'ticket': prepared.ticket,
      'confirmation': prepared.requiresStrong ? 'strong' : 'review',
    };
    try {
      final response = await _postSecret(field, executeBody);
      final result = HostSettingV2SecretResult.fromJson(response);
      if (!mounted) return;
      await _handleSecretSuccess(field, result, clear: false);
    } on ApiException catch (error) {
      await _handleSecretApiError(field, error);
    } catch (_) {
      if (!mounted) return;
      await _handleUnknownOutcome(secretFlow: true);
    }
  }

  Future<void> _clearSecret(HostSettingV2Field field) async {
    final view = _view;
    if (view == null || _saving) return;
    final clearKey = _pathKeyOf(field.path);
    if (_secretDrafts.keys.any((other) => other != clearKey)) return;
    if (!field.writable ||
        !field.allowedOps.contains('unset') ||
        !_controlsEnabledFor(field)) {
      return;
    }
    final confirmed = await _showSecretClearDialog(field);
    if (!mounted || confirmed != true) return;
    final requestId = genRequestId();
    final channel = field.isCredentialRef ? 'credential' : 'secret';
    final prepareBody = <String, dynamic>{
      'epoch': _caps.epoch,
      'policyVersion': _caps.policyVersion,
      'requestId': requestId,
      'ns': view.ns,
      'expectedRevision': view.revision,
      'channel': channel,
      'slot': <String, dynamic>{'op': 'unset', 'fieldId': field.fieldId},
    };
    setState(() {
      _saving = true;
      _writeError = '';
      _writeNotice = '';
      _fieldErrors.clear();
    });
    HostSettingV2Prepared prepared;
    try {
      final response = await _postSecret(field, prepareBody);
      prepared = HostSettingV2Prepared.fromJson(response);
    } on ApiException catch (error) {
      await _handleSecretPrepareFailure(field, error);
      return;
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _staleKind = 'offline';
        _writeError = 'offline';
      });
      return;
    }
    if (!mounted) return;
    final executeBody = <String, dynamic>{
      ...prepareBody,
      'ticket': prepared.ticket,
      // 独立清除确认已勾选强风险；服务端仍要求 strong。
      'confirmation': 'strong',
    };
    try {
      final response = await _postSecret(field, executeBody);
      final result = HostSettingV2SecretResult.fromJson(response);
      if (!mounted) return;
      await _handleSecretSuccess(field, result, clear: true);
    } on ApiException catch (error) {
      await _handleSecretApiError(field, error);
    } catch (_) {
      if (!mounted) return;
      await _handleUnknownOutcome(secretFlow: true);
    }
  }

  void _announce(String message) {
    if (!mounted || message.isEmpty) return;
    SemanticsService.sendAnnouncement(View.of(context), message, Directionality.of(context));
  }

  void _focusFirstErrorField() {
    final view = _view;
    if (view == null || _fieldErrors.isEmpty) return;
    HostSettingV2Field? first;
    String? code;
    for (final field in _walkFields(view.fields)) {
      final found = _fieldErrors[field.fieldId];
      if (found != null) {
        first = field;
        code = found;
        break;
      }
    }
    if (first == null) return;
    final fieldId = first.fieldId;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      final anchorContext = _fieldAnchorKeys[fieldId]?.currentContext;
      if (anchorContext != null) {
        await Scrollable.ensureVisible(anchorContext, alignment: 0.2, duration: const Duration(milliseconds: 120));
      }
      if (!mounted) return;
      final node = _fieldFocusNodes[fieldId];
      if (node != null && node.context != null) node.requestFocus();
      if (code != null) SemanticsService.sendAnnouncement(View.of(context), _fieldErrorText(code), Directionality.of(context));
    });
  }

  List<_PreparedOp>? _collectDraftOps(HostSettingV2View view) {
    final fieldsByPath = _fieldByPath(view);
    final errors = <String, String>{};
    final ops = <_PreparedOp>[];
    for (final entry in _drafts.entries) {
      final field = fieldsByPath[entry.key];
      if (field == null ||
          !(field.isEditableScalar || field.isEditableUnion || field.isEditableCollection) ||
          !_capabilityEnabledFor(field)) {
        setState(() {
          _fieldErrors.clear();
          _writeError = 'draft-stale';
        });
        return null;
      }
      final draft = entry.value;
      if (draft.unset) {
        if (!field.canUnset) {
          errors[field.fieldId] = 'not-writable';
          continue;
        }
        ops.add(_PreparedOp(field: field, action: 'unset', unset: true));
        continue;
      }
      if (field.isEditableCollection) {
        final checked = _validateStructuredValue(field, draft.value);
        if (checked.error != null) {
          errors[field.fieldId] = checked.error!;
        } else {
          ops.add(_PreparedOp(field: field, action: 'set', value: checked.value));
        }
        continue;
      }
      if (field.isEditableUnion) {
        if (!field.options.any((option) => option.value == draft.value)) {
          errors[field.fieldId] = 'not-in-enum';
        } else {
          ops.add(_PreparedOp(field: field, action: 'set', value: draft.value));
        }
        continue;
      }
      switch (field.kind) {
        case HostSettingV2FieldKind.string:
          final text = draft.text;
          final chars = text.runes.length;
          final minLength = _intConstraint(field, 'minLength');
          final maxLength = _intConstraint(field, 'maxLength');
          if (minLength != null && chars < minLength) {
            errors[field.fieldId] = 'too-short';
          } else if ((maxLength != null && chars > maxLength) || chars > 512) {
            errors[field.fieldId] = 'too-long';
          } else if (RegExp(r'[\u0000-\u001f\u007f]').hasMatch(text)) {
            errors[field.fieldId] = 'invalid-value';
          } else {
            ops.add(_PreparedOp(field: field, action: 'set', value: text));
          }
        case HostSettingV2FieldKind.integer:
          final parsed = int.tryParse(draft.text.trim());
          if (parsed == null) {
            errors[field.fieldId] = 'invalid-type';
          } else {
            final min = _numConstraint(field, 'min');
            final max = _numConstraint(field, 'max');
            final step = _numConstraint(field, 'step');
            if ((min != null && parsed < min) || (max != null && parsed > max)) {
              errors[field.fieldId] = 'out-of-range';
            } else if (step != null && step > 0 && ((parsed - (min ?? 0)) / step) != ((parsed - (min ?? 0)) / step).roundToDouble()) {
              errors[field.fieldId] = 'invalid-step';
            } else {
              ops.add(_PreparedOp(field: field, action: 'set', value: parsed));
            }
          }
        case HostSettingV2FieldKind.number:
          final parsed = num.tryParse(draft.text.trim());
          if (parsed == null || !parsed.isFinite) {
            errors[field.fieldId] = 'invalid-type';
          } else {
            final min = _numConstraint(field, 'min');
            final max = _numConstraint(field, 'max');
            final step = _numConstraint(field, 'step');
            if ((min != null && parsed < min) || (max != null && parsed > max)) {
              errors[field.fieldId] = 'out-of-range';
            } else if (step != null && step > 0) {
              final ratio = (parsed - (min ?? 0)) / step;
              if ((ratio - ratio.roundToDouble()).abs() > 1e-9) {
                errors[field.fieldId] = 'invalid-step';
              } else {
                ops.add(_PreparedOp(field: field, action: 'set', value: parsed));
              }
            } else {
              ops.add(_PreparedOp(field: field, action: 'set', value: parsed));
            }
          }
        case HostSettingV2FieldKind.boolean:
          if (draft.value is! bool) {
            errors[field.fieldId] = 'invalid-type';
          } else {
            ops.add(_PreparedOp(field: field, action: 'set', value: draft.value));
          }
        case HostSettingV2FieldKind.enumValue:
          final options = field.options;
          if (!options.any((option) => option.value == draft.value)) {
            errors[field.fieldId] = 'not-in-enum';
          } else {
            ops.add(_PreparedOp(field: field, action: 'set', value: draft.value));
          }
        default:
          errors[field.fieldId] = 'not-writable';
      }
    }
    if (errors.isNotEmpty) {
      setState(() {
        _fieldErrors
          ..clear()
          ..addAll(errors);
        _writeError = 'validation';
      });
      _focusFirstErrorField();
      return null;
    }
    return ops;
  }

  Future<void> _saveDraft() async {
    if (!mounted || _saving) return;
    final view = _view;
    if (view == null || !_canSave(view)) return;
    if (_secretDrafts.isNotEmpty) {
      await _saveSecretDraft();
      return;
    }
    final ops = _collectDraftOps(view);
    if (ops == null || ops.isEmpty) return;
    await _runPrepareAndConfirm(view, ops, genRequestId());
  }

  Future<void> _runPrepareAndConfirm(
    HostSettingV2View view,
    List<_PreparedOp> ops,
    String requestId,
  ) async {
    final revision = view.revision;
    if (revision == null) return;
    if (!hostSettingV2AppliesLive(view.applies)) {
      setState(() {
        _saving = false;
        _writeError = 'applies-unsupported';
      });
      return;
    }
    final prepareBody = <String, dynamic>{
      'epoch': _caps.epoch,
      'policyVersion': _caps.policyVersion,
      'requestId': requestId,
      'ns': view.ns,
      'expectedRevision': revision,
      'channel': 'mutate',
      'ops': [
        for (final op in ops) <String, dynamic>{'op': op.action, 'fieldId': op.field.fieldId},
      ],
    };
    setState(() {
      _saving = true;
      _writeError = '';
      _writeNotice = '';
      _fieldErrors.clear();
    });
    HostSettingV2Prepared prepared;
    try {
      final response = await widget.dataSource.prepare(prepareBody);
      prepared = HostSettingV2Prepared.fromJson(response);
    } on ApiException catch (error) {
      if (!mounted) return;
      final writeError = HostSettingV2WriteError.fromBody(
        status: error.status,
        body: error.body,
        fallbackCode: error.code,
      );
      await _handlePrepareError(error, writeError);
      return;
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _staleKind = 'offline';
        _writeError = 'offline';
      });
      return;
    }
    if (!mounted) return;
    setState(() => _saving = false);
    final confirmed = await _showConfirmDialog(view, ops, prepared);
    if (!mounted) return;
    if (confirmed != true) return;
    setState(() => _saving = true);
    final mutateBody = <String, dynamic>{
      ...prepareBody,
      'ops': [
        for (final op in ops)
          <String, dynamic>{
            'op': op.action,
            'fieldId': op.field.fieldId,
            if (!op.unset) 'value': op.value,
          },
      ],
      'ticket': prepared.ticket,
      'confirmation': prepared.requiresStrong ? 'strong' : 'review',
    };
    try {
      final response = await widget.dataSource.mutate(mutateBody);
      final result = HostSettingV2WriteResult.fromJson(response);
      if (!mounted) return;
      await _handleWriteSuccess(result);
    } on ApiException catch (error) {
      if (!mounted) return;
      final structured = error.body is Map &&
          error.body!['contractVersion'] == 2 &&
          error.body!['ok'] == false &&
          error.body!['error'] is String;
      if (error.status == null || (!structured && (error.status! >= 500))) {
        await _handleUnknownOutcome();
        return;
      }
      final writeError = HostSettingV2WriteError.fromBody(
        status: error.status,
        body: error.body,
        fallbackCode: error.code,
      );
      await _handleMutateError(writeError);
    } catch (_) {
      if (!mounted) return;
      await _handleUnknownOutcome();
    }
  }

  Future<void> _handlePrepareError(ApiException error, HostSettingV2WriteError writeError) async {
    if (!mounted) return;
    if (writeError.isConflict) {
      await _handleConflict(writeError);
      return;
    }
    setState(() {
      _saving = false;
      if (error.status == null) {
        _staleKind = 'offline';
        _writeError = 'offline';
      } else if (writeError.code == 'audit-unavailable' || writeError.code == 'capability-unavailable') {
        _capabilityBlocked = true;
        _writeError = writeError.code;
      } else if (writeError.code == 'auth-required') {
        _writeError = 'auth-required';
      } else if (writeError.code == 'rate-limited') {
        _writeError = 'rate-limited';
      } else {
        _writeError = writeError.code.isEmpty ? 'unknown-error' : writeError.code;
      }
      _fieldErrors.clear();
      for (final item in writeError.fieldErrors) {
        _fieldErrors[item.fieldId] = item.code;
      }
    });
    _focusFirstErrorField();
    _announce(_writeErrorText(_writeError));
  }

  Future<void> _handleMutateError(HostSettingV2WriteError writeError) async {
    if (!mounted) return;
    if (writeError.isAppliedButAuditFailed) {
      _clearDraftState();
      setState(() {
        _saving = false;
        _capabilityBlocked = true;
        _writeError = '';
        _writeNotice = L10n.t(
          '修改已生效，但审计写入异常；后续写入已关闭，请刷新核对。',
          'Change was applied, but audit persistence failed; further writes are disabled. Refresh to verify.',
        );
      });
      _announce(_writeNotice);
      await _load();
      if (!mounted) return;
      setState(() {
        _capabilityBlocked = true;
        _writeNotice = L10n.t(
          '修改已生效，但审计写入异常；后续写入已关闭，请刷新核对。',
          'Change was applied, but audit persistence failed; further writes are disabled. Refresh to verify.',
        );
      });
      return;
    }
    if (writeError.isUnknown) {
      await _handleUnknownOutcome();
      return;
    }
    if (writeError.isConflict) {
      await _handleConflict(writeError);
      return;
    }
    setState(() {
      _saving = false;
      _fieldErrors.clear();
      for (final item in writeError.fieldErrors) {
        _fieldErrors[item.fieldId] = item.code;
      }
      if (writeError.code == 'audit-unavailable' || writeError.code == 'capability-unavailable') {
        _capabilityBlocked = true;
        _writeError = writeError.code;
      } else if (writeError.code == 'validation') {
        _writeError = 'validation';
      } else if (writeError.code == 'confirmation-required') {
        _writeError = 'confirmation-required';
      } else if (writeError.code == 'auth-required') {
        _writeError = 'auth-required';
      } else if (writeError.code == 'rate-limited') {
        _writeError = 'rate-limited';
      } else {
        _writeError = writeError.code.isEmpty ? 'unknown-error' : writeError.code;
      }
    });
    _focusFirstErrorField();
    _announce(_writeErrorText(_writeError));
  }

  bool _draftMatchesField(HostSettingV2Field field, _DraftEntry draft) {
    if (draft.unset) return field.hasUserOverride == false;
    if (draft.value != null ||
        field.isEditableCollection ||
        field.isEditableUnion ||
        field.kind == HostSettingV2FieldKind.boolean ||
        field.kind == HostSettingV2FieldKind.enumValue) {
      return _deepEqualStructured(field.value, draft.value);
    }
    switch (field.kind) {
      case HostSettingV2FieldKind.string:
        return field.value is String && field.value == draft.text;
      case HostSettingV2FieldKind.integer:
        final parsed = int.tryParse(draft.text.trim());
        return parsed != null && field.value is num && field.value == parsed;
      case HostSettingV2FieldKind.number:
        final parsed = num.tryParse(draft.text.trim());
        return parsed != null && parsed.isFinite && field.value is num && field.value == parsed;
      default:
        return false;
    }
  }

  /// G6：未知结果后自动重读当前值并重建基线；密钥/凭据输入清空。仅保留当前值仍与
  /// 用户期望不同的普通字段为未保存草稿；一致项只表示现状相符，绝不显示“已保存”。
  Future<void> _handleUnknownOutcome({bool secretFlow = false}) async {
    if (!mounted) return;
    final gen = ++_baselineGeneration;
    _autoRereadGen = gen;
    final hadSecret = secretFlow || _secretDrafts.isNotEmpty;
    final snapshot = Map<String, _DraftEntry>.from(_drafts);
    _clearSecretInputs();
    setState(() {
      _saving = false;
      _outcomeUnknown = true;
      _outcomeUnknownConsistent = false;
      _writeError = 'outcome-unknown';
      _writeNotice = '';
    });
    _announce(_writeErrorText('outcome-unknown'));
    try {
      final latest = await widget.dataSource.fetchDescribe(widget.namespace.ns);
      // 自动重读返回时仅在状态序号未变且仍为未知结果时应用；手动刷新/重基/清草稿/新编辑均递增序号。
      if (!mounted || gen != _baselineGeneration || !_outcomeUnknown) return;
      if (latest.ns != widget.namespace.ns) return;
      if (_caps.epoch.isNotEmpty && latest.epoch != _caps.epoch) {
        setState(() {
          _writeError = 'reload-failed';
          _outcomeUnknown = true;
        });
        return;
      }
      final fields = _fieldByPath(latest);
      final retained = <String, _DraftEntry>{};
      var allMatched = snapshot.isNotEmpty;
      for (final entry in snapshot.entries) {
        final field = fields[entry.key];
        if (field == null || !_draftMatchesField(field, entry.value)) {
          allMatched = false;
          retained[entry.key] = entry.value;
        }
      }
      _disposeControllers();
      setState(() {
        _view = latest;
        _staleKind = '';
        _drafts
          ..clear()
          ..addAll(retained);
        _secretDrafts.clear();
        _outcomeUnknown = true;
        _writeError = 'outcome-unknown';
        _outcomeUnknownConsistent = allMatched && retained.isEmpty && !hadSecret;
        _pruneDraftsFor(latest);
      });
      if (_outcomeUnknownConsistent) {
        _announce(L10n.t(
          '当前值与你的草稿一致，但无法确认本次保存成功；请确认当前值。',
          'Current values match your draft, but the save is not confirmed; verify the current values.',
        ));
      }
    } catch (_) {
      // 回读失败：保留未知结果但不得谎称已自动重读；用户手动刷新核对（不自动重试写入）。
      if (mounted && gen == _baselineGeneration && _outcomeUnknown) {
        setState(() {
          _writeError = 'reload-failed';
          _outcomeUnknown = true;
        });
      }
    } finally {
      if (mounted && _autoRereadGen == gen) {
        setState(() => _autoRereadGen = null);
      }
    }
  }

  void _clearDraftState() {
    _baselineGeneration += 1;
    _disposeControllers();
    _drafts.clear();
    _fieldErrors.clear();
  }

  Future<void> _handleWriteSuccess(HostSettingV2WriteResult result) async {
    if (!mounted) return;
    final notice = L10n.t('已保存', 'Saved');
    _clearDraftState();
    if (result.view != null) {
      final latest = result.view!;
      if (latest.ns == widget.namespace.ns) {
        setState(() {
          _saving = false;
          _view = latest;
          _writeError = '';
          _staleKind = '';
          _outcomeUnknown = false;
          _outcomeUnknownConsistent = false;
          _writeNotice = notice;
        });
        _announce(notice);
        return;
      }
    }
    setState(() {
      _saving = false;
      _writeError = '';
      _outcomeUnknown = false;
      _outcomeUnknownConsistent = false;
      _writeNotice = notice;
    });
    await _load();
    if (!mounted) return;
    setState(() => _writeNotice = notice);
    _announce(notice);
  }

  Future<HostSettingV2View?> _resolveConflictView(HostSettingV2WriteError writeError) async {
    if (writeError.latestView != null) return writeError.latestView;
    try {
      final latest = await widget.dataSource.fetchDescribe(widget.namespace.ns);
      if (!mounted) return null;
      if (latest.ns != widget.namespace.ns) {
        setState(() {
          _saving = false;
          _writeError = 'reload-failed';
        });
        return null;
      }
      return latest;
    } catch (error) {
      if (!mounted) return null;
      setState(() {
        _saving = false;
        _writeError = 'reload-failed';
        if (_classifyDetailError(error) == 'offline') _staleKind = 'offline';
      });
      return null;
    }
  }

  List<_ConflictFieldEntry> _conflictEntries(HostSettingV2WriteError writeError, HostSettingV2View latestView) {
    final fields = _fieldByPath(latestView);
    final entries = <_ConflictFieldEntry>[];
    for (final entry in _drafts.entries) {
      final draft = entry.value;
      final field = fields[entry.key];
      final current = field == null
          ? '—'
          : (field.isSecret || field.isCredentialRef ? field.configuredLabel : field.displayValue);
      final draftText = draft.unset
          ? L10n.t('恢复继承', 'Restore inherited')
          : draft.value != null
              ? _displayStructuredValue(draft.value)
              : (draft.text.isEmpty ? L10n.t('（空）', '(empty)') : draft.text);
      entries.add(_ConflictFieldEntry(
        title: field?.displayTitle ?? (draft.path.isNotEmpty ? draft.path.last : '—'),
        currentText: current,
        draftText: draftText,
      ));
    }
    for (final entry in _secretDrafts.entries) {
      final field = fields[entry.key];
      entries.add(_ConflictFieldEntry(
        title: field?.displayTitle ?? (entry.value.path.isNotEmpty ? entry.value.path.last : '—'),
        currentText: field == null ? '—' : field.configuredLabel,
        draftText: L10n.t('替换密钥（输入已清空，需重新输入）', 'Replace secret (input cleared; re-enter)'),
      ));
    }
    return entries;
  }

  Future<void> _handleConflict(HostSettingV2WriteError writeError, {bool secretCleared = false}) async {
    if (!mounted) return;
    // G5：无 latestView 时先立即重读电脑端当前值；读取失败显示 reload-failed，绝不把旧视图标作“电脑端当前”。
    final prefetched = await _resolveConflictView(writeError);
    if (!mounted || prefetched == null) return;
    final resolvedError = writeError.latestView != null
        ? writeError
        : HostSettingV2WriteError(
            status: writeError.status,
            code: writeError.code,
            requestId: writeError.requestId,
            fieldErrors: writeError.fieldErrors,
            latestRevision: prefetched.revision ?? writeError.latestRevision,
            latestView: prefetched,
            result: writeError.result,
            refreshRequired: writeError.refreshRequired,
          );
    final entries = _conflictEntries(resolvedError, prefetched);
    final hadSecret = secretCleared || _secretDrafts.isNotEmpty;
    // 统一由 _handleConflict 内部清密钥/凭据输入；调用方不得提前清空，保证密钥草稿分支可达。
    if (_secretDrafts.isNotEmpty) _clearSecretInputs();
    final canOverwrite = _drafts.isNotEmpty;
    setState(() {
      _saving = false;
      _writeError = '';
    });
    while (mounted) {
      final action = await _showConflictDialog(
        resolvedError,
        entries,
        secretCleared: hadSecret,
        canOverwrite: canOverwrite,
      );
      if (!mounted) return;
      if (action == null || action == _ConflictAction.keep) {
        setState(() => _writeError = 'conflict-keep');
        return;
      }
      if (action == _ConflictAction.reload) {
        // 仅当仍有普通草稿需要丢弃时确认；密钥/凭据输入已在冲突弹层前统一清空，不再重复要求确认。
        if (_drafts.isNotEmpty) {
          final confirmed = await _confirmDiscard(reload: true, count: _drafts.length + _secretDrafts.length);
          if (!mounted) return;
          if (!confirmed) continue;
        }
        _clearDraftState();
        setState(() {
          _writeError = '';
          _writeNotice = '';
          _outcomeUnknown = false;
          _outcomeUnknownConsistent = false;
        });
        await _rebaseKeepingDrafts(resolvedError, discardDrafts: true, prefetchedView: prefetched);
        return;
      }
      // 用我的草稿覆盖：被清空的密钥必须重新输入；仅密钥草稿时覆盖不可用并提示。
      if (_drafts.isEmpty) {
        setState(() => _writeError = 'secret-reenter');
        return;
      }
      final reloaded = await _rebaseKeepingDrafts(resolvedError, prefetchedView: prefetched);
      if (!mounted || !reloaded) return;
      await _saveDraft();
      return;
    }
  }

  Future<bool> _rebaseKeepingDrafts(HostSettingV2WriteError writeError, {bool discardDrafts = false, HostSettingV2View? prefetchedView}) async {
    final gen = ++_baselineGeneration;
    final needsRehandshake = writeError.code == 'epoch-changed' ||
        writeError.code == 'schema-changed';
    HostSettingV2View? latest = prefetchedView ?? writeError.latestView;
    if (needsRehandshake) {
      try {
        final caps = await widget.dataSource.fetchCapabilities();
        if (!mounted || gen != _baselineGeneration) return false;
        _caps = caps;
        latest = null;
      } catch (error) {
        if (!mounted) return false;
        setState(() {
          _writeError = 'reload-failed';
          if (_classifyDetailError(error) == 'offline') _staleKind = 'offline';
        });
        return false;
      }
    }
    if (latest == null) {
      try {
        latest = await widget.dataSource.fetchDescribe(widget.namespace.ns);
      } catch (error) {
        if (!mounted || gen != _baselineGeneration) return false;
        setState(() {
          _writeError = 'reload-failed';
          if (_classifyDetailError(error) == 'offline') _staleKind = 'offline';
        });
        return false;
      }
    }
    if (!mounted || gen != _baselineGeneration) return false;
    if (latest.ns != widget.namespace.ns) {
      setState(() => _writeError = 'reload-failed');
      return false;
    }
    if (_caps.epoch.isNotEmpty && latest.epoch != _caps.epoch) {
      setState(() => _writeError = 'reload-failed');
      return false;
    }
    _disposeControllers();
    if (discardDrafts) _drafts.clear();
    setState(() {
      _view = latest;
      _loading = false;
      _refreshing = false;
      _errorKind = '';
      _staleKind = '';
      _fieldErrors.clear();
      _writeError = '';
      _outcomeUnknown = false;
      _outcomeUnknownConsistent = false;
      if (_anyWriteEnabled) {
        _capabilityBlocked = false;
      } else {
        _capabilityBlocked = true;
        final reason = _caps.scalarWriteReason.isNotEmpty
            ? _caps.scalarWriteReason
            : _caps.structuredWriteReason.isNotEmpty
                ? _caps.structuredWriteReason
                : _caps.secretWriteReason.isNotEmpty
                    ? _caps.secretWriteReason
                    : _caps.credentialWriteReason;
        _writeError = reason.isNotEmpty ? reason : 'capability-unavailable';
      }
      _pruneDraftsFor(latest!);
    });
    return true;
  }

  Future<bool?> _showConfirmDialog(
    HostSettingV2View view,
    List<_PreparedOp> ops,
    HostSettingV2Prepared prepared,
  ) {
    var strongChecked = false;
    return showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          key: const ValueKey('host-settings-v2-confirm-dialog'),
          title: Semantics(
            liveRegion: true,
            child: Text(L10n.t('确认修改 ${ops.length} 项设置', 'Confirm ${ops.length} changes')),
          ),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '${L10n.t('目标电脑', 'Target computer')}：${_targetComputerName(widget.store)}${_caps.dshVersion.isNotEmpty ? ' · DSH ${_caps.dshVersion}' : ''}',
                  key: const ValueKey('host-settings-v2-confirm-target'),
                  style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 2),
                Text(view.ns, style: TextStyle(fontSize: 11, color: DshColors.ink2(context))),
                const SizedBox(height: 8),
                for (final op in ops)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Text(
                      '${op.field.displayTitle}：${op.field.isEditableCollection ? _displayStructuredValue(_initialStructuredValue(op.field)) : op.field.displayValue} → ${op.unset ? L10n.t('恢复继承', 'Restore inherited') : _displayStructuredValue(op.value)}',
                      style: const TextStyle(fontSize: 12.5),
                    ),
                  ),
                const SizedBox(height: 4),
                Text(
                  '${L10n.t('生效说明：', 'Effect: ')}${hostSettingV2AppliesLabel(view.applies)}',
                  key: const ValueKey('host-settings-v2-confirm-effect'),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                ),
                if (prepared.riskReasons.isNotEmpty) ...[
                  const SizedBox(height: 6),
                  Text(
                    '${L10n.t('风险提示：', 'Risk: ')}${hostSettingV2RiskReasonLabels(prepared.riskReasons)}',
                    key: const ValueKey('host-settings-v2-confirm-risk'),
                    style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                  ),
                ],
                if (prepared.requiresStrong) ...[
                  const SizedBox(height: 8),
                  Container(
                    padding: const EdgeInsets.all(8),
                    decoration: BoxDecoration(
                      color: DshColors.warn(context).withValues(alpha: 0.12),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      L10n.t(
                        '敏感设置：修改可能影响权限、安全、网络、更新源或第三方插件行为，请确认后再保存。',
                        'Sensitive settings: this change can affect permissions, security, network, update sources or third-party plugin behavior.',
                      ),
                      style: TextStyle(fontSize: 11.5, color: DshColors.ink(context), height: 1.35),
                    ),
                  ),
                  CheckboxListTile(
                    key: const ValueKey('host-settings-v2-strong-confirm'),
                    value: strongChecked,
                    contentPadding: EdgeInsets.zero,
                    dense: true,
                    controlAffinity: ListTileControlAffinity.leading,
                    title: Text(
                      L10n.t('我已了解风险，仍要修改', 'I understand the risk and want to change it'),
                      style: const TextStyle(fontSize: 12.5),
                    ),
                    onChanged: (value) => setDialogState(() => strongChecked = value == true),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              key: const ValueKey('host-settings-v2-confirm-cancel'),
              autofocus: true,
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
            FilledButton(
              key: const ValueKey('host-settings-v2-confirm-save'),
              onPressed: prepared.requiresStrong && !strongChecked
                  ? null
                  : () => Navigator.of(dialogContext).pop(true),
              child: Text(prepared.requiresStrong ? L10n.t('确认修改敏感设置', 'Confirm sensitive changes') : L10n.t('确认保存', 'Save')),
            ),
          ],
        ),
      ),
    );
  }

  Future<_ConflictAction?> _showConflictDialog(
    HostSettingV2WriteError writeError,
    List<_ConflictFieldEntry> entries, {
    required bool secretCleared,
    required bool canOverwrite,
  }) {
    return showDialog<_ConflictAction>(
      context: context,
      barrierDismissible: false,
      builder: (dialogContext) => AlertDialog(
        key: const ValueKey('host-settings-v2-conflict-dialog'),
        title: Semantics(
          liveRegion: true,
          child: Text(L10n.t('电脑端设置已更新', 'Settings changed on the computer')),
        ),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '${L10n.t('你的草稿尚未保存；不会自动覆盖电脑端的新值。', 'Your draft is not saved yet and will not overwrite the computer automatically.')}（revision ${writeError.latestRevision ?? '?'}）',
                style: const TextStyle(fontSize: 12.5, height: 1.35),
              ),
              if (secretCleared) ...[
                const SizedBox(height: 8),
                Container(
                  key: const ValueKey('host-settings-v2-conflict-secret-cleared'),
                  padding: const EdgeInsets.all(8),
                  decoration: BoxDecoration(
                    color: DshColors.warn(context).withValues(alpha: 0.12),
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    L10n.t('密钥输入已清空，需要重新输入。', 'Secret input was cleared; enter it again.'),
                    style: TextStyle(fontSize: 12, color: DshColors.ink(context)),
                  ),
                ),
              ],
              if (!canOverwrite)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text(
                    secretCleared
                        ? L10n.t('密钥输入已清空，需要重新输入后才能覆盖。', 'Secret input was cleared; enter it again before overwriting.')
                        : L10n.t('没有可覆盖的普通字段草稿。', 'No ordinary field drafts to overwrite.'),
                    key: const ValueKey('host-settings-v2-conflict-overwrite-hint'),
                    style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
                  ),
                ),
              for (var i = 0; i < entries.length; i += 1)
                Container(
                  key: ValueKey('host-settings-v2-conflict-field-$i'),
                  margin: const EdgeInsets.only(top: 8),
                  padding: const EdgeInsets.all(8),
                  decoration: BoxDecoration(
                    color: DshColors.surface(dialogContext),
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: DshColors.line(dialogContext)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(entries[i].title, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
                      const SizedBox(height: 3),
                      Text(
                        '${L10n.t('电脑端当前', 'On computer')}：${entries[i].currentText}',
                        style: TextStyle(fontSize: 12, color: DshColors.ink2(dialogContext)),
                      ),
                      Text(
                        '${L10n.t('我的草稿', 'My draft')}：${entries[i].draftText}',
                        style: TextStyle(fontSize: 12, color: DshColors.brand(dialogContext)),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        ),
        actions: [
          TextButton(
            key: const ValueKey('host-settings-v2-conflict-reload'),
            onPressed: () => Navigator.of(dialogContext).pop(_ConflictAction.reload),
            child: Text(L10n.t('重新加载', 'Reload')),
          ),
          TextButton(
            key: const ValueKey('host-settings-v2-conflict-keep'),
            autofocus: true,
            onPressed: () => Navigator.of(dialogContext).pop(_ConflictAction.keep),
            child: Text(L10n.t('保留草稿', 'Keep draft')),
          ),
          FilledButton(
            key: const ValueKey('host-settings-v2-conflict-overwrite'),
            onPressed: canOverwrite ? () => Navigator.of(dialogContext).pop(_ConflictAction.overwrite) : null,
            child: Text(L10n.t('用我的草稿覆盖', 'Overwrite with my draft')),
          ),
        ],
      ),
    );
  }

  bool _leafMatches(HostSettingV2Field field, String ns, String nsTitle) =>
      field.matchesQuery(_query, ns: ns, namespaceTitle: nsTitle) &&
      field.matchesFilter(_filter);

  String _fieldSemanticsLabel(HostSettingV2Field field) {
    final secret = field.isSecret || field.isCredentialRef;
    final valueText = secret ? field.configuredLabel : field.displayValue;
    final live = hostSettingV2AppliesLive(_view?.applies ?? 'unknown');
    final canWriteSecret = secret && field.writable == true && live && _capabilityEnabledFor(field);
    final parts = <String>[
      field.displayTitle,
      '${L10n.t('当前值', 'Current value')}：$valueText',
      '${L10n.t('来源', 'Source')}：${hostSettingV2SourceLabel(field.source)}',
      if (canWriteSecret)
        L10n.t('可写但敏感，只写不回读', 'Writable but sensitive; write-only')
      else if (field.writable == false || !live || secret)
        L10n.t('只读/按敏感处理', 'Read-only or treated as sensitive'),
    ];
    return parts.join('，');
  }

  Widget? _buildFieldTree(HostSettingV2Field field, String ns, String nsTitle) {
    final built = _buildFieldTreeBody(field, ns, nsTitle);
    if (built == null) return null;
    return Semantics(
      container: true,
      label: _fieldSemanticsLabel(field),
      child: KeyedSubtree(key: _anchorKeyFor(field.fieldId), child: built),
    );
  }

  Widget? _buildFieldTreeBody(HostSettingV2Field field, String ns, String nsTitle) {
    if (!hostSettingV2AppliesLive(_view?.applies ?? 'unknown')) {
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
          live: false,
          children: children,
        );
      }
      if (field.readable &&
          (field.kind == HostSettingV2FieldKind.object ||
              field.kind == HostSettingV2FieldKind.dict ||
              field.kind == HostSettingV2FieldKind.array ||
              field.kind == HostSettingV2FieldKind.union)) {
        if (!field.matchesQuery(_query, ns: ns, namespaceTitle: nsTitle)) return null;
        return _ContainerFieldCard(
          key: ValueKey('host-settings-v2-field-${field.fieldId}'),
          field: field,
          live: false,
          children: const [],
        );
      }
      if (!_leafMatches(field, ns, nsTitle)) return null;
      return _LeafFieldCard(
        key: ValueKey('host-settings-v2-field-${field.fieldId}'),
        field: field,
        live: false,
        editor: null,
        draftChanged: false,
      );
    }
    if (field.isEditableCollection && _caps.structuredWrite) {
      if (!_leafMatches(field, ns, nsTitle)) return null;
      final controlsEnabled = _controlsEnabledFor(field);
      return _ContainerFieldCard(
        key: ValueKey('host-settings-v2-field-${field.fieldId}'),
        field: field,
        editor: _buildCollectionEditor(field, controlsEnabled),
        draftChanged: _drafts.containsKey(_pathKeyOf(field.path)),
        children: const [],
      );
    }
    if (field.isEditableUnion && _caps.structuredWrite) {
      if (!_leafMatches(field, ns, nsTitle)) return null;
      final controlsEnabled = _controlsEnabledFor(field);
      return _LeafFieldCard(
        key: ValueKey('host-settings-v2-field-${field.fieldId}'),
        field: field,
        editor: _buildEditor(field, controlsEnabled),
        draftChanged: _drafts.containsKey(_pathKeyOf(field.path)),
      );
    }
    if (field.isSecret || field.isCredentialRef) {
      if (!_leafMatches(field, ns, nsTitle)) return null;
      final controlsEnabled = _controlsEnabledFor(field);
      final editor = controlsEnabled && field.writable && _capabilityEnabledFor(field)
          ? _buildSecretEditor(field)
          : null;
      return _LeafFieldCard(
        key: ValueKey('host-settings-v2-field-${field.fieldId}'),
        field: field,
        editor: editor,
        draftChanged: _secretDrafts.containsKey(_pathKeyOf(field.path)),
      );
    }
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
    final controlsEnabled = _controlsEnabledFor(field);
    final draftKey = _pathKeyOf(field.path);
    return _LeafFieldCard(
      key: ValueKey('host-settings-v2-field-${field.fieldId}'),
      field: field,
      editor: _buildEditor(field, controlsEnabled),
      draftChanged: _drafts.containsKey(draftKey),
    );
  }

  @override
  Widget build(BuildContext context) {
    final title = _view?.displayTitle.isNotEmpty == true
        ? _view!.displayTitle
        : widget.namespace.displayTitle;
    final editable = _view != null && _editableFields(_view!).isNotEmpty;
    final badge = _errorKind == 'invalid' || (_view != null && !_view!.complete)
        ? L10n.t('部分不可用', 'Partially unavailable')
        : editable
            ? L10n.t('可修改', 'Editable')
            : L10n.t('只读', 'Read-only');
    return PopScope(
      canPop: _allowPop || (!_saving && !_autoRereadInFlight && !_hasUnsaved),
      onPopInvokedWithResult: (didPop, _) {
        if (didPop || !mounted) return;
        unawaited(_requestLeave());
      },
      child: Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('host-settings-v2-detail-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => unawaited(_requestLeave()),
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
              onPressed: (_saving || _autoRereadInFlight) ? null : () => unawaited(_refreshAll()),
            ),
        ],
      ),
      body: _buildBody(context),
    ),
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
    final editableFields = _editableFields(view);
    final editableMode = _anyWriteEnabled && editableFields.isNotEmpty;
    final fields = <Widget>[];
    for (final field in view.fields) {
      final built = _buildFieldTree(field, view.ns, view.displayTitle);
      if (built != null) fields.add(built);
    }
    final hasFields = view.fields.isNotEmpty;
    final banners = <Widget>[
      if (_staleKind.isNotEmpty)
        _Banner(text: _staleText(_staleKind), icon: Icons.cloud_off_outlined),
      if (!hostSettingV2AppliesLive(view.applies))
        _Banner(
          key: const ValueKey('host-settings-v2-applies-readonly'),
          text: hostSettingV2AppliesLabel(view.applies),
          icon: Icons.desktop_windows_outlined,
        ),
      if (_writeNotice.isNotEmpty)
        _Banner(
          key: const ValueKey('host-settings-v2-write-notice'),
          text: _writeNotice,
          icon: Icons.check_circle_outline,
        ),
      if (_outcomeUnknown)
        _Banner(
          key: const ValueKey('host-settings-v2-outcome-unknown'),
          text: _writeError == 'reload-failed'
              ? L10n.t(
                  '保存结果未知：自动重新读取电脑端设置失败（连接或实例已变化）。当前值可能已过期，请手动刷新核对；不会自动重试。',
                  'Save outcome unknown: automatic reload failed (connection or instance changed). Current values may be stale; refresh to verify. No automatic retry.',
                )
              : _outcomeUnknownConsistent
                  ? L10n.t(
                      '保存结果未知：已自动重新读取电脑端设置。当前值与你的草稿一致，但无法确认本次保存成功；请确认当前值。',
                      'Save outcome unknown: settings were re-read. Current values match your draft, but the save is not confirmed; verify the current values.',
                    )
                  : _writeErrorText('outcome-unknown'),
          icon: Icons.help_outline,
        )
      else if (_capabilityBlocked)
        _Banner(
          key: const ValueKey('host-settings-v2-write-closed'),
          text: _writeErrorText(_writeError.isEmpty ? 'capability-unavailable' : _writeError),
          icon: Icons.lock_outline,
        )
      else if (_writeError.isNotEmpty)
        _Banner(
          key: const ValueKey('host-settings-v2-write-error'),
          text: _writeErrorText(_writeError),
          icon: Icons.error_outline,
        ),
    ];
    final list = RefreshIndicator(
      onRefresh: () => _refreshAll(),
      child: ListView(
        key: PageStorageKey<String>('host-settings-v2-detail-${view.ns}'),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _SummaryCard(
            targetName: _targetComputerName(widget.store),
            dshVersion: _caps.dshVersion,
            ns: view.ns,
            pluginId: view.pluginId,
            badges: [
              if (view.isDedicated) L10n.t('由专用页面管理', 'Managed by a dedicated page'),
              if (view.isDesktopKnown) L10n.t('电脑端操作', 'On computer'),
              if (!hostSettingV2AppliesLive(view.applies)) L10n.t('仅电脑端', 'On computer only'),
              if (editableMode) L10n.t('可修改', 'Editable') else L10n.t('只读', 'Read-only'),
              if (!view.complete) L10n.t('部分不可用', 'Partially unavailable'),
            ],
          ),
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
            if (_caps.insecureSecretOptIn) ...[
              _Banner(
                key: const ValueKey('host-settings-v2-secret-optin-banner'),
                text: L10n.t(
                  '高风险：当前通过未加密 LAN HTTP 启用密钥/凭据写入（已显式 opt-in）。密钥可能被网络窃听，请仅在可信网络使用；确认弹层会再次提示。',
                  'High risk: secret/credential writes are enabled over unencrypted LAN HTTP (explicit opt-in). Secrets may be intercepted; use only on a trusted network. The confirmation dialog warns again.',
                ),
                icon: Icons.warning_amber_rounded,
              ),
              const SizedBox(height: 10),
            ],
            if (!view.complete) ...[
              _Banner(
                key: const ValueKey('host-settings-v2-detail-partial'),
                text: editableMode
                    ? L10n.t(
                        '部分字段未完整投影，仅安全字段可修改；不可用字段保持只读。',
                        'Some fields could not be fully projected; only safe fields can be edited and unavailable fields stay read-only.',
                      )
                    : L10n.t(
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
              text: editableMode
                  ? L10n.t(
                      '这些设置来自电脑端 DSH；保存前会显示差异，敏感项需要强化确认，写入会记录审计元数据。',
                      'These settings come from DSH on the computer; review changes before saving, sensitive fields require strong confirmation, and writes are audited.',
                    )
                  : L10n.t(
                      '这些设置来自电脑端 DSH；当前仅支持只读查看，以电脑端为准。',
                      'These settings come from DSH on the computer; this screen is read-only and the computer is authoritative.',
                    ),
            ),
          ],
        ],
      ),
    );
    final scrollBody = banners.isEmpty
        ? list
        : Column(
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (var i = 0; i < banners.length; i += 1) ...[
                      if (i > 0) const SizedBox(height: 6),
                      banners[i],
                    ],
                  ],
                ),
              ),
              Expanded(child: list),
            ],
          );
    if (!editableMode) return scrollBody;
    // G3：保存条固定在安全区底部（不随列表滚动），键盘弹起时随 Scaffold resize 上移。
    return Column(
      children: [
        Expanded(child: scrollBody),
        SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 8),
            child: _buildSaveBar(view),
          ),
        ),
      ],
    );
  }

  Future<bool> _confirmDiscard({bool reload = false, int? count}) async {
    final n = count ?? (_drafts.length + _secretDrafts.length);
    final result = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (dialogContext) => AlertDialog(
        key: const ValueKey('host-settings-v2-discard-dialog'),
        title: Semantics(
          liveRegion: true,
          child: Text(
            reload
                ? L10n.t('放弃未保存的修改并加载最新值？', 'Discard unsaved changes and load the latest?')
                : L10n.t('放弃未保存的修改？', 'Discard unsaved changes?'),
          ),
        ),
        content: Text(
          n > 0
              ? L10n.t(
                  '$n 项未保存修改将丢失（包括密钥/凭据输入，草稿仅保存在本页内存）。',
                  '$n unsaved changes will be lost (including secret/credential input; drafts are in-memory only).',
                )
              : L10n.t('未保存的修改将丢失。', 'Unsaved changes will be lost.'),
          style: const TextStyle(fontSize: 12.5, height: 1.4),
        ),
        actions: [
          TextButton(
            key: const ValueKey('host-settings-v2-discard-cancel'),
            autofocus: true,
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(L10n.t('继续编辑', 'Keep editing')),
          ),
          FilledButton(
            key: const ValueKey('host-settings-v2-discard-confirm'),
            style: FilledButton.styleFrom(backgroundColor: DshColors.danger(context)),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(L10n.t('放弃修改', 'Discard')),
          ),
        ],
      ),
    );
    return result == true;
  }

  void _discardDrafts() {
    _clearDraftState();
    setState(() {
      _writeError = '';
      _writeNotice = '';
      _outcomeUnknown = false;
      _outcomeUnknownConsistent = false;
      _fieldErrors.clear();
    });
  }

  void _showSaveBusyNotice() {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        key: const ValueKey('host-settings-v2-save-busy-notice'),
        content: Text(L10n.t('保存尚未结束，请等待结果后再返回。', 'The save is still in progress; wait for the result before leaving.')),
      ),
    );
  }

  Future<void> _requestLeave() async {
    if (!mounted) return;
    if (_saving || _autoRereadInFlight) {
      _showSaveBusyNotice();
      return;
    }
    if (!_hasUnsaved) {
      Navigator.of(context).pop();
      return;
    }
    final confirmed = await _confirmDiscard();
    if (!mounted || !confirmed) return;
    setState(() => _allowPop = true);
    Navigator.of(context).pop();
  }

  Widget _buildSaveBar(HostSettingV2View view) {
    final draftCount = _drafts.length + _secretDrafts.length;
    final canSave = _canSave(view);
    final ink2 = DshColors.ink2(context);
    return Container(
      key: const ValueKey('host-settings-v2-write-bar'),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              draftCount > 0
                  ? L10n.t('$draftCount 项未保存', '$draftCount unsaved')
                  : L10n.t('修改字段后点击保存；草稿仅保存在本页内存', 'Edit fields, then save; drafts stay in memory only'),
              style: TextStyle(fontSize: 12, color: ink2),
            ),
          ),
          if (draftCount > 0)
            TextButton(
              key: const ValueKey('host-settings-v2-discard'),
              onPressed: _saving
                  ? null
                  : () async {
                      final confirmed = await _confirmDiscard();
                      if (mounted && confirmed) _discardDrafts();
                    },
              child: Text(L10n.t('放弃', 'Discard')),
            ),
          const SizedBox(width: 4),
          FilledButton(
            key: const ValueKey('host-settings-v2-save'),
            onPressed: canSave ? () => unawaited(_saveDraft()) : null,
            child: _saving
                ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                : Text(L10n.t('保存', 'Save')),
          ),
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
  final String pluginId;
  final List<String> badges;
  const _SummaryCard({
    required this.targetName,
    required this.dshVersion,
    this.ns,
    this.pluginId = '',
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
      if (pluginId.isNotEmpty) _kv(L10n.t('插件', 'Plugin'), pluginId, ink2, ink3),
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
    return Semantics(
      liveRegion: true,
      child: Container(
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
  final bool canWrite;
  final VoidCallback onTap;
  const _NamespaceTile({super.key, required this.namespace, this.canWrite = false, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final live = hostSettingV2AppliesLive(namespace.applies);
    final effectiveWritable =
        !namespace.isDedicated && !namespace.isDesktopKnown && live && canWrite && (namespace.writable ?? true);
    final badges = <String>[
      if (namespace.isDedicated) L10n.t('由专用页面管理', 'Dedicated page'),
      if (namespace.isDesktopKnown) L10n.t('电脑端操作', 'On computer'),
      if (!live) L10n.t('仅电脑端', 'On computer only'),
      if (effectiveWritable)
        L10n.t('可修改', 'Editable')
      else
        L10n.t('只读', 'Read-only'),
      if (namespace.hasError) L10n.t('部分不可用', 'Unavailable'),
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
                      if (namespace.pluginId.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          L10n.t('插件：${namespace.pluginId}', 'Plugin: ${namespace.pluginId}'),
                          key: ValueKey('host-settings-v2-plugin-${namespace.ns}'),
                          style: TextStyle(fontSize: 11, color: ink3),
                        ),
                      ],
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
  final Widget? editor;
  final bool draftChanged;
  final bool live;
  final List<Widget> children;
  const _ContainerFieldCard({
    super.key,
    required this.field,
    this.editor,
    this.draftChanged = false,
    this.live = true,
    required this.children,
  });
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
              Flexible(
                child: Wrap(
                  spacing: 4,
                  runSpacing: 4,
                  children: [
                    if (draftChanged) _Badge(label: L10n.t('待保存', 'Unsaved')),
                    if (live && field.writable)
                      _Badge(
                        label: field.risk == 'sensitive'
                            ? L10n.t('敏感 · 需强确认', 'Sensitive')
                            : L10n.t('可修改', 'Editable'),
                      )
                    else
                      _Badge(label: live ? field.readOnlyLabel : L10n.t('只读', 'Read-only')),
                    if (field.children.isNotEmpty)
                      _Badge(label: L10n.t('${field.children.length} 项', '${field.children.length} items')),
                  ],
                ),
              ),
            ],
          ),
          if (editor != null) ...[
            const SizedBox(height: 8),
            editor!,
          ],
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
          ] else if (editor == null)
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
  final Widget? editor;
  final bool draftChanged;
  final bool live;
  const _LeafFieldCard({
    super.key,
    required this.field,
    this.editor,
    this.draftChanged = false,
    this.live = true,
  });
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
              Flexible(
                child: Wrap(
                  spacing: 4,
                  runSpacing: 4,
                  children: [
                    if (!isSecret && !isPlaceholder) _Badge(label: field.sourceLabel),
                    if (draftChanged) _Badge(label: L10n.t('待保存', 'Unsaved')),
                    if (live && field.writable)
                      _Badge(label: field.risk == 'sensitive' ? L10n.t('敏感 · 需强确认', 'Sensitive') : L10n.t('可修改', 'Editable'))
                    else
                      _Badge(label: live ? field.readOnlyLabel : L10n.t('只读', 'Read-only')),
                  ],
                ),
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
              field.isCredentialRef
                  ? L10n.t('仅显示配置状态；值与引用名不回显', 'Only configuration status is shown; value and ref are never shown')
                  : L10n.t('仅显示配置状态，不显示值或长度', 'Only configuration status is shown; no value or length'),
              style: TextStyle(fontSize: 11, color: ink3),
            ),
            if (editor != null) ...[
              const SizedBox(height: 8),
              Divider(height: 1, color: DshColors.line(context)),
              const SizedBox(height: 8),
              editor!,
            ],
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
            if (editor != null) ...[
              const SizedBox(height: 8),
              Divider(height: 1, color: DshColors.line(context)),
              const SizedBox(height: 8),
              editor!,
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
