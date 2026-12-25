// #263 A1：DSH 设置中心（只读壳 + 5 个分区 + Plugins 独立入口）。
//
// 信息架构对齐 DSH Web：账户 / 通用设置 / 模型 / Agent 预设 / 远程连接；Plugins 从
// AppBar 图标、通用设置行与现有 Drawer 进入同一页，不占第 6 个顶部标签。
// 本切片只读：不提供模型/预设/官方插件配置写入；通用 schema 编辑器降级到
// 「通用设置 → 高级」，保留既有审计/修改记录与安全语义。
import 'dart:async';
import 'dart:io';

import 'package:http/http.dart' show ClientException;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api.dart';
import '../host_settings_v2.dart';
import '../l10n.dart';
import '../models.dart';
import '../store.dart';
import '../theme.dart';
import 'host_settings_audit_screen.dart';
import 'host_settings_v2_screen.dart';
import 'plugin_inventory_screen.dart';

enum DshSettingsSection { account, general, models, agentPresets, remote }

extension DshSettingsSectionX on DshSettingsSection {
  String get wire => name == 'agentPresets' ? 'agent-presets' : name;
  String label() => switch (this) {
        DshSettingsSection.account => L10n.t('账户', 'Account'),
        DshSettingsSection.general => L10n.t('通用设置', 'General'),
        DshSettingsSection.models => L10n.t('模型', 'Models'),
        DshSettingsSection.agentPresets => L10n.t('Agent 预设', 'Agent presets'),
        DshSettingsSection.remote => L10n.t('远程连接', 'Remote connection'),
      };
  IconData get icon => switch (this) {
        DshSettingsSection.account => Icons.account_circle_outlined,
        DshSettingsSection.general => Icons.tune_outlined,
        DshSettingsSection.models => Icons.hub_outlined,
        DshSettingsSection.agentPresets => Icons.smart_toy_outlined,
        DshSettingsSection.remote => Icons.devices_outlined,
      };
}

/// 设置中心只读数据源（测试可注入 fake；生产走 [Api]）。
abstract class DshSettingsCenterDataSource {
  Future<Map<String, dynamic>> fetchAccount({String locale});
  Future<Map<String, dynamic>> fetchGeneral({String locale});
  Future<Map<String, dynamic>> fetchRemote();
  Future<Map<String, dynamic>> fetchPluginCards();
  Future<Map<String, dynamic>> fetchAgentPresets();
  Future<Map<String, dynamic>> fetchAgentPresetComposition(String id);
  Future<List<Map<String, dynamic>>> fetchProviders();
  Future<Catalog> fetchCatalog();
}

class ApiDshSettingsCenterDataSource implements DshSettingsCenterDataSource {
  final Api api;
  const ApiDshSettingsCenterDataSource(this.api);

  @override
  Future<Map<String, dynamic>> fetchAccount({String locale = 'zh'}) =>
      api.dshSettingsAccount(locale: locale);
  @override
  Future<Map<String, dynamic>> fetchGeneral({String locale = 'zh'}) =>
      api.dshSettingsGeneral(locale: locale);
  @override
  Future<Map<String, dynamic>> fetchRemote() => api.dshSettingsRemote();
  @override
  Future<Map<String, dynamic>> fetchPluginCards() => api.dshSettingsPluginCards();
  @override
  Future<Map<String, dynamic>> fetchAgentPresets() => api.dshSettingsAgentPresets();
  @override
  Future<Map<String, dynamic>> fetchAgentPresetComposition(String id) =>
      api.dshSettingsAgentPresetComposition(id);
  @override
  Future<List<Map<String, dynamic>>> fetchProviders() => api.llmProviders();
  @override
  Future<Catalog> fetchCatalog() => api.catalog();
}

String _targetComputerName(AppStore store) {
  final name = store.connections?.active?.displayName.trim() ?? '';
  if (name.isNotEmpty) return name;
  return L10n.t('当前电脑', 'This computer');
}

String _dshErrorKind(Object error) {
  // 真实网络/超时/畸形响应分类：Api.getJson 直接 rethrow 的 SocketException /
  // ClientException / TimeoutException 与解析 FormatException 都要独立识别。
  if (error is TimeoutException) return 'timeout';
  if (error is SocketException || error is HttpException || error is ClientException) return 'offline';
  if (error is FormatException) return 'invalid';
  if (error is ApiException) {
    if (error.code == 'agent-preset-not-found') return 'preset-not-found';
    if (error.status == 401) return 'auth';
    if (error.status == 403) return 'forbidden';
    if (error.status == 404 || error.status == 405) return 'unsupported';
    if (error.status == 429) return 'rate';
    if (error.status == null) return 'offline';
    if (error.status == 200) return 'invalid';
    if (error.status! >= 500) return 'server';
    return 'server';
  }
  return 'server';
}

bool _dshClearsSnapshot(String kind) => kind == 'auth' || kind == 'forbidden' || kind == 'unsupported';

String _dshErrorTitle(String kind, {String? unsupported}) => switch (kind) {
      'auth' => L10n.t('访问口令未通过验证，请重新扫码连接', 'Authentication failed; reconnect from the QR code'),
      'forbidden' => L10n.t('当前连接无权查看', 'This connection cannot view this'),
      'unsupported' => unsupported ?? L10n.t('当前电脑的 DSH 版本不支持此页', 'This DSH version does not support this page'),
      'preset-not-found' => L10n.t('预设不存在或已删除', 'Preset not found or deleted'),
      'rate' => L10n.t('请求过于频繁', 'Too many requests'),
      'timeout' => L10n.t('请求超时', 'Request timed out'),
      'offline' => L10n.t('无法连接电脑端', 'Cannot reach the computer'),
      'invalid' => L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data'),
      'server' => L10n.t('电脑端处理失败', 'The computer failed to handle the request'),
      _ => L10n.t('读取失败', 'Failed to load'),
    };

String _dshErrorHint(String kind) => switch (kind) {
      'offline' => L10n.t('请检查连接后重试', 'Check the connection and retry'),
      'timeout' => L10n.t('电脑端响应超时，请稍后重试', 'The computer timed out; try again later'),
      'forbidden' => L10n.t('请确认电脑端允许当前连接查看，或重新扫码连接', 'Check that this connection is allowed to view it, or reconnect from the QR code'),
      'auth' => L10n.t('请在电脑端重新获取二维码后扫码连接', 'Scan a fresh QR code from the computer to reconnect'),
      'unsupported' => L10n.t('请升级电脑端插件或 DSH 后再试', 'Update the desktop plugin or DSH and try again'),
      'preset-not-found' => L10n.t('该预设可能已在电脑端删除，请返回预设列表刷新', 'The preset may have been removed on the computer; go back and refresh the list'),
      'rate' => L10n.t('稍后再试', 'Try again later'),
      'server' => L10n.t('电脑端处理失败，请稍后重试', 'The computer failed; try again later'),
      _ => L10n.t('请稍后重试', 'Try again later'),
    };

bool _dshRetryable(String kind) =>
    kind == 'offline' || kind == 'timeout' || kind == 'server' || kind == 'invalid' || kind == 'rate';

String _dshStaleText(String kind) {
  if (kind == 'offline') return L10n.t('离线，显示最近一次数据', 'Offline; showing the last data');
  if (kind == 'timeout') return L10n.t('请求超时，显示最近一次数据', 'Request timed out; showing the last data');
  return L10n.t('刷新失败，显示最近一次数据（可能已过期）', 'Refresh failed; showing the last data (may be stale)');
}

String _maskContact(String raw) {
  final text = raw.trim();
  if (text.isEmpty) return '';
  if (text.contains('*')) {
    return RegExp(r'^[A-Za-z0-9@._+*-]{1,120}$').hasMatch(text) ? text : '';
  }
  final email = RegExp(r'^([^@\s]+)@([^@\s]+\.[^@\s]+)$').firstMatch(text);
  if (email != null) {
    final local = email.group(1)!;
    return '${local.substring(0, 1)}***@${email.group(2)}';
  }
  final digits = text.replaceAll(RegExp(r'[\s-]'), '');
  if (RegExp(r'^[+]?[0-9]{5,20}$').hasMatch(digits)) {
    return '${digits.substring(0, 3)}****${digits.substring(digits.length - 4)}';
  }
  return L10n.t('（已脱敏）', '(masked)');
}

class _Pill extends StatelessWidget {
  final String label;
  final bool strong;
  final Color? color;
  const _Pill(this.label, {this.strong = false, this.color});
  @override
  Widget build(BuildContext context) {
    final tone = color ?? DshColors.brand(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: strong ? tone.withValues(alpha: 0.18) : tone.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: tone),
      ),
    );
  }
}

class _CenterCard extends StatelessWidget {
  final List<Widget> children;
  final EdgeInsetsGeometry padding;
  const _CenterCard({super.key, required this.children, this.padding = const EdgeInsets.fromLTRB(14, 4, 14, 4)});
  @override
  Widget build(BuildContext context) {
    final line = DshColors.line(context);
    return Container(
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        border: Border.all(color: line),
      ),
      padding: padding,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
    );
  }
}

class _GroupTitle extends StatelessWidget {
  final String text;
  const _GroupTitle(this.text);
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(2, 18, 2, 8),
        child: Text(
          text,
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink2(context)),
        ),
      );
}

class _CenterRow extends StatelessWidget {
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;
  final IconData? leading;
  const _CenterRow({Key? key, required this.title, this.subtitle, this.trailing, this.onTap, this.leading}) : super(key: key);

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink2(context);
    final content = ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 52),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            if (leading != null) ...[
              Icon(leading, size: 20, color: ink2),
              const SizedBox(width: 10),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: DshColors.ink(context))),
                  if (subtitle != null && subtitle!.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(subtitle!, style: TextStyle(fontSize: 12, height: 1.4, color: ink2)),
                  ],
                ],
              ),
            ),
            if (trailing != null) ...[
              const SizedBox(width: 8),
              Flexible(
                fit: FlexFit.loose,
                child: Align(alignment: Alignment.centerRight, child: trailing!),
              ),
            ],
            if (onTap != null) ...[
              const SizedBox(width: 4),
              Icon(Icons.chevron_right, size: 18, color: ink3),
            ],
          ],
        ),
      ),
    );
    if (onTap == null) return content;
    return InkWell(onTap: onTap, borderRadius: BorderRadius.circular(8), child: content);
  }
}

class _CenterBanner extends StatelessWidget {
  final String text;
  final IconData icon;
  final Widget? action;
  const _CenterBanner({key, required this.text, this.icon = Icons.info_outline, this.action}) : super(key: key);
  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    return Semantics(
      liveRegion: true,
      container: true,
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
            Icon(icon, size: 16, color: ink2),
            const SizedBox(width: 8),
            Expanded(child: Text(text, style: TextStyle(fontSize: 12, height: 1.4, color: ink2))),
            if (action != null) action!,
          ],
        ),
      ),
    );
  }
}

class _CenterError extends StatelessWidget {
  final String title;
  final String? hint;
  final VoidCallback? onRetry;
  const _CenterError({super.key, required this.title, this.hint, this.onRetry});
  @override
  Widget build(BuildContext context) {
    return Semantics(
      liveRegion: true,
      container: true,
      child: Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.cloud_off_outlined, size: 34, color: DshColors.ink2(context)),
            const SizedBox(height: 10),
            Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
            if (hint != null) ...[
              const SizedBox(height: 6),
              Text(hint!, textAlign: TextAlign.center, style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context))),
            ],
            if (onRetry != null) ...[
              const SizedBox(height: 12),
              OutlinedButton(onPressed: onRetry, child: Text(L10n.t('重试', 'Retry'))),
            ],
          ],
        ),
      ),
      ),
    );
  }
}

class _CenterEmpty extends StatelessWidget {
  final IconData icon;
  final String title;
  final String? hint;
  const _CenterEmpty({super.key, this.icon = Icons.inbox_outlined, required this.title, this.hint});
  @override
  Widget build(BuildContext context) {
    return Semantics(
      liveRegion: true,
      container: true,
      child: Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 34, color: DshColors.ink2(context)),
            const SizedBox(height: 10),
            Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
            if (hint != null) ...[
              const SizedBox(height: 6),
              Text(hint!, textAlign: TextAlign.center, style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context))),
            ],
          ],
        ),
      ),
      ),
    );
  }
}

class _PageHeading extends StatelessWidget {
  final String title;
  final String description;
  const _PageHeading({required this.title, required this.description});
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(title, style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, height: 1.3, color: DshColors.ink(context))),
            const SizedBox(height: 4),
            Text(description, style: TextStyle(fontSize: 12.5, height: 1.45, color: DshColors.ink2(context))),
          ],
        ),
      );
}

class _CenterAuditSource implements HostSettingV2AuditSource {
  final Api api;
  const _CenterAuditSource(this.api);
  @override
  Future<HostSettingV2AuditPage> fetchAudit({int limit = 50, String? cursor, String? ns, String? requestId}) =>
      api.hostSettingsV2Audit(limit: limit, cursor: cursor, ns: ns, requestId: requestId);
}

/// 打开 DSH 设置中心（旧入口/Drawer/模型弹层统一切到这个全屏页）。
Future<void> openDshSettingsCenter(
  BuildContext context,
  AppStore store, {
  DshSettingsSection? initialSection,
}) {
  return Navigator.of(context).push(
    MaterialPageRoute<void>(
      builder: (_) => DshSettingsCenterScreen(
        store: store,
        initialSection: initialSection,
      ),
    ),
  );
}

class DshSettingsCenterScreen extends StatefulWidget {
  final AppStore store;
  final DshSettingsCenterDataSource? dataSource;
  final DshSettingsSection? initialSection;
  final WidgetBuilder? pluginsBuilder;

  const DshSettingsCenterScreen({
    super.key,
    required this.store,
    this.dataSource,
    this.initialSection,
    this.pluginsBuilder,
  });

  @override
  State<DshSettingsCenterScreen> createState() => _DshSettingsCenterScreenState();
}

class _DshSettingsCenterScreenState extends State<DshSettingsCenterScreen> {
  static const _rememberKey = 'dsh_settings_center_section';
  late final DshSettingsCenterDataSource _source =
      widget.dataSource ?? ApiDshSettingsCenterDataSource(widget.store.api);
  late DshSettingsSection _section;
  final Map<DshSettingsSection, Widget> _pages = {};
  final Map<DshSettingsSection, GlobalKey> _tabKeys = {
    for (final s in DshSettingsSection.values) s: GlobalKey(),
  };
  final ScrollController _tabScroll = ScrollController();
  bool _userPicked = false;

  bool _initialized = false;

  @override
  void initState() {
    super.initState();
    _section = widget.initialSection ?? DshSettingsSection.models;
    if (widget.initialSection != null) {
      _initialized = true;
      _ensurePage(_section);
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollSelectedIntoView());
    } else {
      // 读取记住的分区前不预加载默认 Models 页（避免无谓请求与错误状态闪烁）。
      unawaited(_restoreRemembered());
    }
  }

  Future<void> _restoreRemembered() async {
    var target = DshSettingsSection.models;
    try {
      final prefs = await SharedPreferences.getInstance();
      final saved = prefs.getString(_rememberKey);
      final found = DshSettingsSection.values.where((s) => s.wire == saved || s.name == saved).firstOrNull;
      if (found != null) target = found;
    } catch (_) {
      // 偏好读取失败不阻断默认分区。
    }
    if (!mounted || _userPicked) {
      if (mounted && _initialized) _scrollSelectedIntoView();
      return;
    }
    setState(() {
      _section = target;
      _initialized = true;
      _ensurePage(target);
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _scrollSelectedIntoView());
  }

  void _ensurePage(DshSettingsSection section) {
    _pages[section] ??= switch (section) {
      DshSettingsSection.account => _AccountSection(source: _source),
      DshSettingsSection.general => _GeneralSection(
          source: _source,
          store: widget.store,
          onOpenPlugins: _openPlugins,
        ),
      DshSettingsSection.models => _ModelsSection(source: _source, store: widget.store),
      DshSettingsSection.agentPresets => _AgentPresetsSection(source: _source),
      DshSettingsSection.remote => _RemoteSection(source: _source),
    };
  }

  void _select(DshSettingsSection section) {
    if (section == _section) return;
    _userPicked = true;
    setState(() {
      _section = section;
      _initialized = true;
      _ensurePage(section);
    });
    unawaited(_remember(section));
    _scrollSelectedIntoView();
  }

  Future<void> _remember(DshSettingsSection section) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_rememberKey, section.wire);
    } catch (_) {}
  }

  void _scrollSelectedIntoView() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final ctx = _tabKeys[_section]?.currentContext;
      if (ctx != null) {
        Scrollable.ensureVisible(ctx, alignment: 0.35);
      }
    });
  }

  void _openPlugins() {
    if (!mounted) return;
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: widget.pluginsBuilder ?? (_) => PluginInventoryScreen(store: widget.store),
      ),
    );
  }

  @override
  void dispose() {
    _tabScroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final online = widget.store.connState != 'offline';
    final target = _targetComputerName(widget.store);
    final ink3 = DshColors.ink2(context);
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('dsh-settings-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          tooltip: L10n.t('返回', 'Back'),
          onPressed: () => Navigator.of(context).pop(),
        ),
        titleSpacing: 0,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Text(L10n.t('DSH 设置', 'DSH settings'), maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
            Text(
              online ? '${L10n.t('当前电脑', 'Computer')} · $target' : L10n.t('离线', 'Offline'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11.5, color: online ? ink3 : DshColors.warn(context)),
            ),
          ],
        ),
        actions: [
          IconButton(
            key: const ValueKey('dsh-settings-plugins'),
            tooltip: L10n.t('插件', 'Plugins'),
            icon: const Icon(Icons.extension_outlined, size: 22),
            onPressed: _openPlugins,
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: Column(
        children: [
          _buildTabBar(context),
          Expanded(
            child: SafeArea(
              top: false,
              child: _initialized
                  ? IndexedStack(
                      index: _section.index,
                      children: [
                        for (final section in DshSettingsSection.values)
                          _pages[section] ?? const SizedBox.shrink(),
                      ],
                    )
                  : const Center(child: CircularProgressIndicator(strokeWidth: 2)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTabBar(BuildContext context) {
    final line = DshColors.line(context);
    return Container(
      decoration: BoxDecoration(border: Border(bottom: BorderSide(color: line, width: 1))),
      child: SingleChildScrollView(
        key: const ValueKey('dsh-settings-tabs-scroll'),
        controller: _tabScroll,
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.fromLTRB(12, 2, 12, 2),
        child: Row(
          children: [
            for (final section in DshSettingsSection.values)
              Padding(
                key: _tabKeys[section],
                padding: const EdgeInsets.only(right: 8),
                child: Semantics(
                  container: true,
                  button: true,
                  selected: _section == section,
                  inMutuallyExclusiveGroup: true,
                  label: section.label(),
                  onTap: () => _select(section),
                  child: ExcludeSemantics(
                    child: InkWell(
                    key: ValueKey('dsh-settings-tab-${section.wire}'),
                    borderRadius: BorderRadius.circular(10),
                    onTap: () => _select(section),
                    child: Container(
                      constraints: const BoxConstraints(minHeight: 48),
                      padding: const EdgeInsets.symmetric(horizontal: 14),
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: _section == section ? DshColors.brandSoft(context) : Colors.transparent,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(section.icon, size: 16, color: _section == section ? DshColors.brand(context) : DshColors.ink2(context)),
                          const SizedBox(width: 6),
                          Text(
                            section.label(),
                            maxLines: 1,
                            softWrap: false,
                            style: TextStyle(
                              fontSize: 14,
                              fontWeight: _section == section ? FontWeight.w600 : FontWeight.w500,
                              color: _section == section ? DshColors.brand(context) : DshColors.ink2(context),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// ── 账户 ─────────────────────────────────────────────────────────────────────
class _AccountSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  const _AccountSection({required this.source});
  @override
  State<_AccountSection> createState() => _AccountSectionState();
}

class _AccountSectionState extends State<_AccountSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    try {
      final data = await widget.source.fetchAccount(locale: L10n.lang);
      if (!mounted) return;
      setState(() {
        _data = data;
        _errorKind = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        if (_data == null || _dshClearsSnapshot(kind)) {
          _data = null;
          _errorKind = kind;
          _staleKind = null;
        } else {
          _staleKind = kind;
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && _data == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _data == null) {
      return _CenterError(
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑不支持账户摘要', 'This computer does not support the account summary')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final available = data['available'] == true;
    final signedIn = data['signedIn'] == true;
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-account'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('账户', 'Account'),
            description: L10n.t(
              '这是当前电脑上 DSH 的账号，与手机 App 的用量与额度不同。',
              'This is the DSH account on this computer, separate from this app\'s usage and allowance.',
            ),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-account-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('登录、退出和充值请在电脑端完成；此页仅显示当前状态。', 'Sign in, sign out and top up on the computer; this page only shows the current state.'),
            icon: Icons.desktop_windows_outlined,
          ),
          const SizedBox(height: 10),
          if (!available)
            _CenterCard(children: [
              const SizedBox(height: 12),
              Icon(Icons.lock_outline, size: 30, color: DshColors.ink2(context)),
              const SizedBox(height: 8),
              Text(
                L10n.t('当前连接无法查看 DSH 账户', 'This connection cannot view the DSH account'),
                key: const ValueKey('dsh-account-unavailable'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
              ),
              const SizedBox(height: 4),
              Text(
                L10n.t('电脑端可能未提供账户服务，或当前连接无权读取；请稍后重试。', 'The desktop may not provide an account service, or this connection is not allowed; try again later.'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context)),
              ),
              const SizedBox(height: 12),
            ])
          else if (!signedIn)
            _CenterCard(children: [
              const SizedBox(height: 12),
              Icon(Icons.account_circle_outlined, size: 30, color: DshColors.ink2(context)),
              const SizedBox(height: 8),
              Text(
                '${data['status']}' == 'unknown'
                    ? L10n.t('账户状态未知', 'Account status unknown')
                    : L10n.t('电脑端尚未登录 DSH 账户', 'DSH is not signed in on the computer'),
                key: ValueKey('${data['status']}' == 'unknown' ? 'dsh-account-status-unknown' : 'dsh-account-signed-out'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
              ),
              const SizedBox(height: 4),
              Text(
                '${data['status']}' == 'unknown'
                    ? L10n.t('暂时无法确认电脑端 DSH 的登录状态；请稍后刷新，或到电脑端确认。', 'Could not confirm the DSH sign-in state; refresh later or check on the computer.')
                    : L10n.t('请在电脑端登录；登录后可在此查看资料与余额。', 'Sign in on the computer; profile and balance will appear here.'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context)),
              ),
              if ('${data['status']}' == 'unknown') ...[
                const SizedBox(height: 6),
                TextButton(key: const ValueKey('dsh-account-status-retry'), onPressed: _load, child: Text(L10n.t('重试', 'Retry'))),
              ],
              const SizedBox(height: 12),
            ])
          else ...[
            _buildProfileCard(data),
            const SizedBox(height: 12),
            _buildBalanceCard(data),
            const SizedBox(height: 16),
            _GroupTitle(L10n.t('电脑端操作', 'On the computer')),
            _CenterCard(children: [
              _CenterRow(
                key: const ValueKey('dsh-account-action-signin'),
                leading: Icons.login_outlined,
                title: L10n.t('登录', 'Sign in'),
                subtitle: L10n.t('登录由电脑端浏览器完成，手机端不启动登录流程。', 'Sign-in completes in the computer browser; this phone does not start it.'),
                trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
              ),
              _CenterRow(
                key: const ValueKey('dsh-account-action-signout'),
                leading: Icons.logout_outlined,
                title: L10n.t('退出登录', 'Sign out'),
                subtitle: L10n.t('为避免误操作，退出登录请在电脑端进行。', 'Sign out on the computer to avoid accidental changes.'),
                trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
              ),
              _CenterRow(
                key: const ValueKey('dsh-account-action-topup'),
                leading: Icons.account_balance_wallet_outlined,
                title: L10n.t('充值', 'Top up'),
                subtitle: L10n.t('手机端不显示充值链接或支付入口。', 'This phone does not show top-up links or payment entry.'),
                trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
              ),
            ]),
          ],
          const SizedBox(height: 16),
          Text(
            L10n.t('手机端用量与额度在 App 设置 → 通用 → 用量与额度；DSH 账户登录不影响手机连接。', 'This app\'s usage and allowance are in Settings → General → Usage & allowance; DSH sign-in does not affect the phone connection.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildProfileCard(Map<String, dynamic> data) {
    final status = '${data['profileStatus'] ?? 'unavailable'}';
    final profile = data['profile'];
    final ready = status == 'ready' && profile is Map;
    final name = ready ? ('${profile['name'] ?? ''}'.trim()) : '';
    final contact = ready ? _maskContact('${profile['contact'] ?? ''}') : '';
    return _CenterCard(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(0, 12, 0, 8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            CircleAvatar(
              radius: 20,
              backgroundColor: DshColors.brandSoft(context),
              child: Icon(Icons.person_outline, size: 22, color: DshColors.brand(context)),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: ready
                  ? Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            Text(name.isNotEmpty ? name : (contact.isNotEmpty ? contact : L10n.t('已登录的 DSH 账户', 'Signed-in DSH account')), style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
                            _Pill(L10n.t('已登录', 'Signed in'), color: DshColors.ok(context)),
                          ],
                        ),
                        if (contact.isNotEmpty && contact != name) ...[
                          const SizedBox(height: 2),
                          Text(contact, style: TextStyle(fontSize: 12, color: DshColors.ink2(context))),
                        ],
                      ],
                    )
                  : Row(
                      children: [
                        Expanded(
                          child: Text(
                            status == 'failed'
                                ? L10n.t('资料暂时不可用', 'Profile is temporarily unavailable')
                                : L10n.t('资料暂不可用', 'Profile is unavailable'),
                            key: const ValueKey('dsh-account-profile-unavailable'),
                            style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                          ),
                        ),
                        if (status == 'failed')
                          TextButton(key: const ValueKey('dsh-account-profile-retry'), onPressed: _load, child: Text(L10n.t('重试', 'Retry'))),
                      ],
                    ),
            ),
          ],
        ),
      ),
    ]);
  }

  bool _positiveAmount(String value) {
    final n = double.tryParse(value.trim());
    return n != null && n > 0;
  }

  List<Map<String, dynamic>> _wallets(dynamic raw, {bool bonus = false}) {
    if (raw is! List) return const [];
    return raw
        .whereType<Map>()
        .map((e) => Map<String, dynamic>.from(e))
        .where((w) => !bonus || _positiveAmount('${w['balance'] ?? ''}'))
        .toList();
  }

  Widget _buildBalanceCard(Map<String, dynamic> data) {
    final status = '${data['balanceStatus'] ?? 'unavailable'}';
    final balance = data['balance'];
    final ready = status == 'ready' && balance is Map;
    final wallets = ready ? _wallets(balance['wallets']) : const <Map<String, dynamic>>[];
    final bonus = ready ? _wallets(balance['bonusWallets'], bonus: true) : const <Map<String, dynamic>>[];
    return _CenterCard(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(0, 12, 0, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(child: Text(L10n.t('余额', 'Balance'), style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink2(context)))),
                _Pill(L10n.t('只读', 'Read-only')),
              ],
            ),
            const SizedBox(height: 8),
            if (!ready) ...[
              if (status == 'failed')
                Row(
                  key: const ValueKey('dsh-account-balance-failed'),
                  children: [
                    Expanded(child: Text(L10n.t('余额暂时无法读取', 'Balance is temporarily unavailable'), style: TextStyle(fontSize: 13, color: DshColors.ink2(context)))),
                    TextButton(key: const ValueKey('dsh-account-balance-retry'), onPressed: _load, child: Text(L10n.t('重试', 'Retry'))),
                  ],
                )
              else
                Text(L10n.t('余额暂不可用', 'Balance is unavailable'), key: const ValueKey('dsh-account-balance-unavailable'), style: TextStyle(fontSize: 13, color: DshColors.ink2(context))),
            ] else ...[
              _walletLine(L10n.t('充值余额', 'Top-up balance'), wallets, key: const ValueKey('dsh-account-wallet-main')),
              if (bonus.isNotEmpty) ...[
                const SizedBox(height: 6),
                _walletLine(L10n.t('赠金余额', 'Bonus balance'), bonus, key: const ValueKey('dsh-account-wallet-bonus')),
              ],
            ],
          ],
        ),
      ),
    ]);
  }

  Widget _walletLine(String label, List<Map<String, dynamic>> wallets, {Key? key}) {
    final text = wallets.isEmpty
        ? '—'
        : wallets.map((w) => '${w['currency'] ?? ''} ${w['balance'] ?? ''}'.trim()).join(' · ');
    return Row(
      key: key,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context))),
        const SizedBox(width: 12),
        Expanded(
          child: Text(text, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
        ),
      ],
    );
  }
}

// ── 通用设置 ─────────────────────────────────────────────────────────────────
class _GeneralSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  final AppStore store;
  final VoidCallback onOpenPlugins;
  const _GeneralSection({required this.source, required this.store, required this.onOpenPlugins});
  @override
  State<_GeneralSection> createState() => _GeneralSectionState();
}

class _GeneralSectionState extends State<_GeneralSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    try {
      final data = await widget.source.fetchGeneral(locale: L10n.lang);
      if (!mounted) return;
      setState(() {
        _data = data;
        _errorKind = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        if (_data == null || _dshClearsSnapshot(kind)) {
          _data = null;
          _errorKind = kind;
          _staleKind = null;
        } else {
          _staleKind = kind;
        }
      });
    }
  }

  void _openAdvancedEditor() {
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => HostSettingsV2Screen(store: widget.store),
    ));
  }

  void _openAudit() {
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => HostSettingsAuditScreen(
        store: widget.store,
        dataSource: _CenterAuditSource(widget.store.api),
      ),
    ));
  }

  String _groupLabel(String group) => switch (group) {
        'session' => L10n.t('会话偏好', 'Session preferences'),
        'data' => L10n.t('数据管理', 'Data management'),
        'about' => L10n.t('版本与更新', 'Version & updates'),
        _ => L10n.t('其他', 'Other'),
      };

  @override
  Widget build(BuildContext context) {
    if (_loading && _data == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _data == null) {
      return _CenterError(
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑不支持在手机上查看这些通用设置', 'This computer does not support viewing these general settings on the phone')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final rawRows = data['rows'];
    final rows = rawRows is List ? rawRows.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : const <Map<String, dynamic>>[];
    final grouped = <String, List<Map<String, dynamic>>>{};
    for (final row in rows) {
      final group = '${row['group'] ?? 'other'}';
      grouped.putIfAbsent(group, () => []).add(row);
    }
    const groupOrder = ['session', 'data', 'about'];
    final groups = [
      ...groupOrder.where(grouped.containsKey),
      ...grouped.keys.where((g) => !groupOrder.contains(g)),
    ];
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-general'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('通用设置', 'General settings'),
            description: L10n.t('电脑端 DSH 的通用偏好；仅显示与手机使用相关的项目。', 'General preferences of DSH on the computer; only items relevant to phone use are shown.'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-general-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('本机外观、语言、通知、用量与 App 更新在 App 设置中管理；此处为电脑端 DSH 偏好（只读）。', 'This app\'s appearance, language, notifications, usage and updates live in App settings; these are read-only DSH preferences on the computer.'),
            icon: Icons.lock_outline,
          ),
          if (rows.isEmpty) ...[
            const SizedBox(height: 16),
            _CenterCard(children: [
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 16),
                child: Column(
                  children: [
                    Text(L10n.t('这台电脑没有需要在手机上显示的通用设置', 'No general settings need to be shown on the phone'), key: const ValueKey('dsh-general-empty'), textAlign: TextAlign.center, style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
                    const SizedBox(height: 4),
                    Text(L10n.t('电脑端 DSH 的更多设置请在电脑端查看。', 'View more DSH settings on the computer.'), textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: DshColors.ink2(context))),
                  ],
                ),
              ),
            ]),
          ] else
            for (final group in groups) ...[
              _GroupTitle(_groupLabel(group)),
              _CenterCard(children: [
                for (var i = 0; i < grouped[group]!.length; i += 1) ...[
                  if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                  _buildSummaryRow(grouped[group]![i]),
                ],
              ]),
            ],
          _GroupTitle(L10n.t('扩展', 'Extensions')),
          _CenterCard(children: [
            _CenterRow(
              key: const ValueKey('dsh-settings-general-plugins'),
              leading: Icons.extension_outlined,
              title: L10n.t('插件', 'Plugins'),
              subtitle: L10n.t('官方插件配置为只读摘要；可管理已安装/实验性插件、安装更新与启停', 'Official plugin cards are read-only summaries; manage installed/experimental plugins, install/update and enablement'),
              trailing: _Pill(L10n.t('管理', 'Manage')),
              onTap: widget.onOpenPlugins,
            ),
          ]),
          _GroupTitle(L10n.t('高级', 'Advanced')),
          _CenterCard(children: [
            _CenterRow(
              key: const ValueKey('dsh-settings-advanced-editor'),
              leading: Icons.tune_outlined,
              title: L10n.t('通用设置编辑器', 'General settings editor'),
              subtitle: L10n.t('高级：直接查看或修改电脑端通用字段；含未适配专用页的插件命名空间兜底', 'Advanced: view or edit general desktop fields directly; fallback for plugin namespaces without a dedicated page'),
              trailing: _Pill(L10n.t('高级', 'Advanced')),
              onTap: _openAdvancedEditor,
            ),
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(
              key: const ValueKey('dsh-settings-advanced-audit'),
              leading: Icons.history_outlined,
              title: L10n.t('修改记录', 'Change log'),
              subtitle: L10n.t('查看电脑端设置的修改与结果（只读）', 'View desktop setting changes and outcomes (read-only)'),
              onTap: _openAudit,
            ),
          ]),
          const SizedBox(height: 14),
          Text(
            L10n.t('以上为电脑端设置；手机本机偏好请返回 App 设置。', 'The above are desktop settings; return to App settings for phone preferences.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildSummaryRow(Map<String, dynamic> row) {
    final status = '${row['status'] ?? ''}';
    final value = row['value'];
    final title = '${row['title'] ?? ''}';
    final id = '${row['id'] ?? ''}';
    final available = status == 'available' && value != null && '$value'.trim().isNotEmpty;
    final trailing = status == 'desktop-only'
        ? _Pill(L10n.t('电脑端操作', 'On computer'))
        : status == 'unavailable'
            ? _Pill('—')
            : _Pill(L10n.t('只读', 'Read-only'));
    return _CenterRow(
      key: ValueKey('dsh-general-row-$id'),
      title: title,
      subtitle: available
          ? '$value'
          : status == 'desktop-only'
              ? L10n.t('请在电脑端查看或修改', 'View or change this on the computer')
              : L10n.t('当前不可用', 'Unavailable now'),
      trailing: trailing,
    );
  }
}

// ── 远程连接 ─────────────────────────────────────────────────────────────────
class _RemoteSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  const _RemoteSection({required this.source});
  @override
  State<_RemoteSection> createState() => _RemoteSectionState();
}

class _RemoteSectionState extends State<_RemoteSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    try {
      final data = await widget.source.fetchRemote();
      if (!mounted) return;
      setState(() {
        _data = data;
        _errorKind = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        if (_data == null || _dshClearsSnapshot(kind)) {
          _data = null;
          _errorKind = kind;
          _staleKind = null;
        } else {
          _staleKind = kind;
        }
      });
    }
  }

  String _availabilityLabel(String value) => switch (value) {
        'available' => L10n.t('可用', 'Available'),
        'unreachable-host' => L10n.t('当前访问地址不可达（请检查电脑端地址）', 'The advertised address is unreachable (check the computer address)'),
        'untrusted-host' => L10n.t('当前访问地址不受信任（仅本机可用）', 'The advertised address is untrusted (local use only)'),
        _ => L10n.t('不可用', 'Unavailable'),
      };

  @override
  Widget build(BuildContext context) {
    if (_loading && _data == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _data == null) {
      return _CenterError(
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑不支持远程连接管理', 'This computer does not support remote connection management')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final available = data['available'] == true;
    final url = '${data['url'] ?? ''}'.trim();
    final loopbackOnly = data['loopbackOnly'] == true;
    final availability = '${data['availability'] ?? 'unavailable'}';
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-remote'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('远程连接', 'Remote connection'),
            description: L10n.t('管理其他设备访问这台电脑的 DSH。当前手机与电脑的连接在 App「连接」中管理。', 'Manage other devices accessing DSH on this computer. The current phone-to-computer connection is managed in App "Connections".'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-remote-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('二维码登录、登录链接、配对审批与退出设备请在电脑端操作；此页不显示登录链接或凭据。', 'QR login, login links, pairing approval and device sign-out are on the computer; this page never shows login links or credentials.'),
            icon: Icons.desktop_windows_outlined,
          ),
          const SizedBox(height: 10),
          if (!available) ...[
            _CenterCard(children: [
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 16),
                child: Column(
                  children: [
                    Icon(Icons.devices_other_outlined, size: 30, color: DshColors.ink2(context)),
                    const SizedBox(height: 8),
                    Text(L10n.t('当前电脑不支持远程连接管理', 'This computer does not support remote connection management'), key: const ValueKey('dsh-remote-unavailable'), textAlign: TextAlign.center, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
                    const SizedBox(height: 4),
                    Text(L10n.t('电脑端可能未安装或未启用远程连接能力。', 'The desktop may not have remote connection capabilities installed or enabled.'), textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: DshColors.ink2(context))),
                  ],
                ),
              ),
            ]),
          ] else ...[
            _GroupTitle(L10n.t('访问地址', 'Access address')),
            _CenterCard(children: [
              _CenterRow(
                key: const ValueKey('dsh-remote-address'),
                leading: Icons.language_outlined,
                title: L10n.t('其他设备访问地址', 'Address for other devices'),
                subtitle: loopbackOnly
                    ? L10n.t('当前访问地址仅本机可用', 'The current access address is local-only')
                    : url.isEmpty
                        ? L10n.t('尚未配置公开访问地址', 'No public access address is configured')
                        : url,
                trailing: _Pill(L10n.t('只读', 'Read-only')),
              ),
            ]),
            _GroupTitle(L10n.t('状态', 'Status')),
            _CenterCard(children: [
              _CenterRow(
                key: const ValueKey('dsh-remote-status'),
                leading: Icons.wifi_tethering_outlined,
                title: L10n.t('远程访问', 'Remote access'),
                subtitle: _availabilityLabel(availability),
                trailing: _Pill(L10n.t('只读', 'Read-only')),
              ),
            ]),
          ],
          _GroupTitle(L10n.t('电脑端操作', 'On the computer')),
          _CenterCard(children: [
            _CenterRow(
              key: const ValueKey('dsh-remote-action-qr'),
              leading: Icons.qr_code_2_outlined,
              title: L10n.t('生成二维码登录', 'Generate QR login'),
              subtitle: L10n.t('登录二维码属于凭据，仅电脑端生成与展示。', 'The login QR is a credential and is generated only on the computer.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
            _CenterRow(
              key: const ValueKey('dsh-remote-action-link'),
              leading: Icons.link_outlined,
              title: L10n.t('复制登录链接', 'Copy login link'),
              subtitle: L10n.t('手机端不展示或复制登录链接。', 'This phone never shows or copies login links.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
            _CenterRow(
              key: const ValueKey('dsh-remote-action-pairing'),
              leading: Icons.verified_user_outlined,
              title: L10n.t('审批配对申请', 'Approve pairing requests'),
              subtitle: L10n.t('配对审批在电脑端完成，手机端不显示申请内容或来源地址。', 'Pairing approval happens on the computer; this phone shows no request details or source addresses.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
            _CenterRow(
              key: const ValueKey('dsh-remote-action-logout'),
              leading: Icons.devices_outlined,
              title: L10n.t('退出其他设备', 'Sign out other devices'),
              subtitle: L10n.t('设备列表与退出操作仅在电脑端提供。', 'The device list and sign-out actions are available only on the computer.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
          ]),
          const SizedBox(height: 14),
          Text(
            L10n.t('此页管理其他浏览器/设备访问这台电脑；不是当前手机到电脑的连接方案。', 'This page manages other browsers/devices accessing this computer; it is not the current phone-to-computer connection.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }
}

// ── 模型（只读） ─────────────────────────────────────────────────────────────
String _safeBaseUrl(Object? raw) {
  final text = raw is String ? raw.trim() : '';
  if (text.isEmpty) return '';
  final uri = Uri.tryParse(text);
  if (uri == null || (uri.scheme != 'http' && uri.scheme != 'https') || uri.host.isEmpty) return '';
  // 只读展示不需要路径：仅显示 origin（scheme+host+port），避免旧宿主/原始 baseURL 泄漏 path。
  return uri.origin;
}

bool _isDeepSeekAccount(Map<String, dynamic> provider) => provider['id'] == 'deepseek-account';

String _providerName(Map<String, dynamic> provider) {
  final id = '${provider['id'] ?? ''}'.trim();
  final name = '${provider['name'] ?? ''}'.trim();
  if (id == 'deepseek-account') return L10n.t('DeepSeek 账号', 'DeepSeek account');
  if (name.isNotEmpty) return name;
  return id;
}

String _keyStatusLabel(Map<String, dynamic> provider) {
  if (_isDeepSeekAccount(provider)) return L10n.t('账号', 'Account');
  final status = '${provider['keyStatus'] ?? ''}';
  if (status == 'configured' || (status.isEmpty && provider['keyConfigured'] == true)) {
    return L10n.t('密钥已配置', 'API key configured');
  }
  if (status == 'unconfigured' || (status.isEmpty && provider['keyConfigured'] == false)) {
    return L10n.t('密钥未配置', 'API key not configured');
  }
  return L10n.t('密钥状态未知', 'API key status unknown');
}

int? _providerModelCount(Map<String, dynamic> provider, Catalog? catalog) {
  // 模型数优先 provider 自带列表；空/缺失且目录也没有可用模型时返回 unknown（不伪造 0）。
  final raw = provider['catalogModels'];
  if (raw is List && raw.isNotEmpty) return raw.length;
  if (catalog != null) {
    final count = catalog.models.where((m) => m.provider == provider['id']).length;
    if (count > 0) return count;
  }
  return null;
}

class _ModelsSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  final AppStore store;
  const _ModelsSection({required this.source, required this.store});
  @override
  State<_ModelsSection> createState() => _ModelsSectionState();
}

class _ModelsSectionState extends State<_ModelsSection> {
  List<Map<String, dynamic>>? _providers;
  Catalog? _catalog;
  bool _catalogUnavailable = false;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;
  String? _catalogStaleKind;
  bool _dormantExpanded = false;
  int _loadGeneration = 0;
  String? _fatalCatalogKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    final gen = ++_loadGeneration;
    setState(() {
      _loading = _providers == null;
      _staleKind = null;
      _catalogStaleKind = null;
      _fatalCatalogKind = null;
    });
    // catalog 异步加载/刷新，不阻塞 provider 列表首次显示与刷新。
    unawaited(() async {
      try {
        final catalog = await widget.source.fetchCatalog();
        if (!mounted || gen != _loadGeneration) return;
        setState(() {
          _catalog = catalog;
          _catalogUnavailable = false;
          _catalogStaleKind = null;
        });
      } catch (e) {
        if (!mounted || gen != _loadGeneration) return;
        final kind = _dshErrorKind(e);
        setState(() {
          if (_dshClearsSnapshot(kind)) {
            _providers = null;
            _catalog = null;
            _errorKind = kind;
            _staleKind = null;
            _catalogStaleKind = null;
            _catalogUnavailable = false;
            _loading = false;
            _fatalCatalogKind = kind;
            return;
          }
          // 目录刷新失败不拖死提供商列表；保留旧 catalog 并标明 stale kind。
          _catalogStaleKind = kind;
          _catalogUnavailable = _catalog == null;
        });
      }
    }());
    try {
      final providers = await widget.source.fetchProviders();
      if (!mounted || gen != _loadGeneration) return;
      setState(() {
        _loading = false;
        if (_fatalCatalogKind != null) {
          _providers = null;
          _catalog = null;
          _errorKind = _fatalCatalogKind;
          _staleKind = null;
          _catalogStaleKind = null;
          return;
        }
        _providers = providers;
        _errorKind = null;
        _staleKind = null;
      });
    } catch (e) {
      if (!mounted || gen != _loadGeneration) return;
      final kind = _dshErrorKind(e);
      setState(() {
        _loading = false;
        if (_providers == null || _dshClearsSnapshot(kind)) {
          _providers = null;
          _catalog = null;
          _errorKind = kind;
          _staleKind = null;
          _catalogStaleKind = null;
          _catalogUnavailable = false;
          return;
        }
        _staleKind = kind;
        _catalogUnavailable = _catalog == null;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && _providers == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _providers == null) {
      return _CenterError(
        key: const ValueKey('dsh-models-error'),
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑的 DSH 版本不支持模型设置', 'This DSH version does not support model settings')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final all = _providers ?? const <Map<String, dynamic>>[];
    final live = all.where((p) => p['dormant'] != true).toList();
    final dormant = all.where((p) => p['dormant'] == true).toList();
    int order(Map<String, dynamic> p) {
      final id = p['id'];
      if (id == 'deepseek-account') return 0;
      if (id == 'deepseek-official') return 1;
      return 2;
    }
    live.sort((a, b) => order(a) != order(b) ? order(a).compareTo(order(b)) : _providerName(a).compareTo(_providerName(b)));
    dormant.sort((a, b) => _providerName(a).compareTo(_providerName(b)));
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-models'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('模型', 'Models'),
            description: L10n.t('查看当前电脑的模型提供商配置。当前版本暂不支持在手机上修改。', 'View model provider configuration on this computer. Editing on this phone is not supported in this version.'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-models-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('修改模型配置需在电脑端操作，或等待后续版本提供手机端编辑。密钥仅显示是否已配置，不显示值、长度或引用名。', 'Change model settings on the computer, or wait for a later version. Keys only show configured status; values, length and references are never shown.'),
            icon: Icons.desktop_windows_outlined,
            action: _Pill(L10n.t('只读', 'Read-only')),
          ),
          if (all.isEmpty) ...[
            const SizedBox(height: 24),
            _CenterEmpty(
              key: const ValueKey('dsh-models-empty'),
              icon: Icons.hub_outlined,
              title: L10n.t('尚未配置模型提供商', 'No model providers configured'),
              hint: L10n.t('请在电脑端添加模型提供商。', 'Add model providers on the computer.'),
            ),
          ] else ...[
            const SizedBox(height: 4),
            _GroupTitle(L10n.t('模型提供商', 'Model providers')),
            _CenterCard(children: [
              for (var i = 0; i < live.length; i += 1) ...[
                if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                _buildProviderRow(live[i], context),
              ],
              if (live.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 14),
                  child: Text(L10n.t('没有已配置的模型提供商', 'No configured model providers'), style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context))),
                ),
            ]),
            if (dormant.isNotEmpty) ...[
              const SizedBox(height: 8),
              Semantics(
                button: true,
                expanded: _dormantExpanded,
                label: L10n.t('未配置的提供商（${dormant.length}）', 'Not configured (${dormant.length})'),
                child: InkWell(
                key: const ValueKey('dsh-models-dormant-toggle'),
                borderRadius: BorderRadius.circular(8),
                onTap: () => setState(() => _dormantExpanded = !_dormantExpanded),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 48),
                  child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 2),
                  child: Row(
                    children: [
                      Icon(_dormantExpanded ? Icons.expand_more : Icons.chevron_right, size: 18, color: DshColors.ink2(context)),
                      const SizedBox(width: 4),
                      Expanded(
                        child: Text(
                          L10n.t('未配置的提供商（${dormant.length}）', 'Not configured (${dormant.length})'),
                          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink2(context)),
                        ),
                      ),
                      Text(_dormantExpanded ? L10n.t('收起', 'Collapse') : L10n.t('展开', 'Expand'), style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context))),
                    ],
                  ),
                ),
                ),
              ),
              ),
              if (_dormantExpanded)
                _CenterCard(children: [
                  for (var i = 0; i < dormant.length; i += 1) ...[
                    if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                    _buildProviderRow(dormant[i], context),
                  ],
                ]),
            ],
            if (_catalogUnavailable && _catalog == null) ...[
              const SizedBox(height: 10),
              _CenterBanner(
                key: const ValueKey('dsh-models-catalog-unavailable'),
                text: L10n.t('模型目录暂不可用；提供商摘要仍可查看，模型列表可能不完整。', 'The model catalog is unavailable; the provider summary is still shown and the model list may be incomplete.'),
                icon: Icons.info_outline,
              ),
            ] else if (_catalogStaleKind != null) ...[
              const SizedBox(height: 10),
              _CenterBanner(
                key: const ValueKey('dsh-models-catalog-stale'),
                text: L10n.t('模型目录可能不是最新（刷新失败），仍显示最近一次可用数据。', 'The model catalog may be stale (refresh failed); the last available data is shown.'),
                icon: Icons.info_outline,
              ),
            ],
          ],
          const SizedBox(height: 14),
          Text(
            L10n.t('只读：添加或修改提供商、密钥、模型与重试策略请在电脑端完成。', 'Read-only: add or change providers, keys, models and retry policies on the computer.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildProviderRow(Map<String, dynamic> provider, BuildContext context) {
    final id = '${provider['id'] ?? ''}';
    final name = _providerName(provider);
    final isAccount = _isDeepSeekAccount(provider);
    final subs = <String>[
      if (id.isNotEmpty && id != name) id,
      if (!isAccount) _keyStatusLabel(provider),
      if (_providerModelCount(provider, _catalog) != null) L10n.t('${_providerModelCount(provider, _catalog)} 个模型', '${_providerModelCount(provider, _catalog)} models'),
    ];
    return _CenterRow(
      key: ValueKey('dsh-models-provider-$id'),
      leading: isAccount ? Icons.account_circle_outlined : Icons.hub_outlined,
      title: name,
      subtitle: subs.join(' · '),
      trailing: isAccount
          ? _Pill(L10n.t('账号', 'Account'))
          : _Pill(
              _keyStatusLabel(provider),
              color: provider['keyStatus'] == 'configured' || (provider['keyStatus'] == null && provider['keyConfigured'] == true)
                  ? DshColors.ok(context)
                  : null,
            ),
      onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(
        builder: (_) => DshModelProviderDetailPage(
          provider: provider,
          catalog: _catalog,
          catalogUnavailable: _catalogUnavailable,
        ),
      )),
    );
  }
}

class DshModelProviderDetailPage extends StatelessWidget {
  final Map<String, dynamic> provider;
  final Catalog? catalog;
  final bool catalogUnavailable;
  const DshModelProviderDetailPage({super.key, required this.provider, this.catalog, this.catalogUnavailable = false});

  @override
  Widget build(BuildContext context) {
    final id = '${provider['id'] ?? ''}';
    final name = _providerName(provider);
    final isAccount = _isDeepSeekAccount(provider);
    final baseUrl = _safeBaseUrl(provider['baseURL']);
    final fromCatalog = catalog?.models.where((m) => m.provider == id).toList() ?? const <CatalogModel>[];
    final rawCatalog = provider['catalogModels'];
    final fallbackModels = rawCatalog is List ? rawCatalog.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : const <Map<String, dynamic>>[];
    final modelCount = fromCatalog.isNotEmpty
        ? fromCatalog.length
        : (fallbackModels.isNotEmpty ? fallbackModels.length : null);
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('dsh-model-detail-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(name, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              _Pill(L10n.t('只读', 'Read-only')),
              if (isAccount) _Pill(L10n.t('DeepSeek 账号', 'DeepSeek account')),
              _Pill(
                isAccount ? L10n.t('由电脑端登录状态决定', 'Set by desktop sign-in') : _keyStatusLabel(provider),
                color: !isAccount && (provider['keyStatus'] == 'configured' || (provider['keyStatus'] == null && provider['keyConfigured'] == true))
                    ? DshColors.ok(context)
                    : null,
              ),
            ],
          ),
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('只读：修改模型配置、密钥、模型列表或重试策略请在电脑端完成。', 'Read-only: change model configuration, keys, model lists or retry policies on the computer.'),
            icon: Icons.desktop_windows_outlined,
          ),
          _GroupTitle(L10n.t('提供商信息', 'Provider')),
          _CenterCard(children: [
            _CenterRow(title: L10n.t('名称', 'Name'), subtitle: name),
            if (id.isNotEmpty) ...[Divider(height: 1, color: DshColors.line(context)), _CenterRow(title: 'Provider ID', subtitle: id)],
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(title: L10n.t('密钥状态', 'Key status'), subtitle: isAccount ? L10n.t('DeepSeek 账号不使用 API Key 配置卡', 'DeepSeek account does not use the API-key card') : _keyStatusLabel(provider)),
            if (baseUrl.isNotEmpty) ...[
              Divider(height: 1, color: DshColors.line(context)),
              _CenterRow(title: L10n.t('API 地址', 'API base URL'), subtitle: baseUrl),
            ],
          ]),
          _GroupTitle(L10n.t('模型', 'Models')),
          _CenterCard(children: [
            if (fromCatalog.isNotEmpty)
              for (var i = 0; i < fromCatalog.length; i += 1) ...[
                if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                _buildCatalogModel(context, fromCatalog[i]),
              ]
            else if (fallbackModels.isNotEmpty)
              for (var i = 0; i < fallbackModels.length; i += 1) ...[
                if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                _CenterRow(
                  key: ValueKey('dsh-model-item-${fallbackModels[i]['id'] ?? i}'),
                  title: '${fallbackModels[i]['name'] ?? fallbackModels[i]['id'] ?? '—'}',
                  subtitle: '${fallbackModels[i]['id'] ?? ''}',
                ),
              ]
            else
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 14),
                child: Text(
                  catalogUnavailable ? L10n.t('模型目录暂不可用，仅显示提供商摘要', 'The model catalog is unavailable; only the provider summary is shown') : L10n.t('没有可显示的模型', 'No models to show'),
                  key: const ValueKey('dsh-models-no-models'),
                  style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
                ),
              ),
          ]),
          _GroupTitle(L10n.t('高级信息', 'Advanced')),
          _CenterCard(children: [
            _CenterRow(title: L10n.t('模型数量', 'Model count'), subtitle: modelCount == null ? '—' : '$modelCount'),
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(title: L10n.t('重试策略与推理等级', 'Retry policy & reasoning'), subtitle: L10n.t('请在电脑端 DSH 设置查看；手机端只读', 'View in DSH settings on the computer; read-only here')),
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(title: L10n.t('获取可用模型', 'Discover models'), subtitle: L10n.t('获取模型与探测端点需在电脑端操作', 'Discovering models and probing endpoints requires the computer')),
          ]),
          const SizedBox(height: 14),
          Text(
            L10n.t('只读：修改请在电脑端完成。', 'Read-only: make changes on the computer.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildCatalogModel(BuildContext context, CatalogModel model) {
    final meta = <String>[
      if (model.id != model.name) model.id,
      if (model.contextWindow != null) L10n.t('上下文 ${model.contextWindow}', 'Context ${model.contextWindow}'),
      if (model.imageSupported) L10n.t('支持图片', 'Image input'),
      if (model.reasoning != null && model.reasoning!.efforts.isNotEmpty)
        L10n.t('推理等级：${model.reasoning!.efforts.map((e) => e.name).join('/')}', 'Reasoning: ${model.reasoning!.efforts.map((e) => e.name).join('/')}'),
    ];
    return _CenterRow(
      key: ValueKey('dsh-model-item-${model.id}'),
      title: model.name,
      subtitle: meta.join(' · '),
    );
  }
}

// ── Agent 预设（只读） ───────────────────────────────────────────────────────
class _AgentPresetsSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  const _AgentPresetsSection({required this.source});
  @override
  State<_AgentPresetsSection> createState() => _AgentPresetsSectionState();
}

class _AgentPresetsSectionState extends State<_AgentPresetsSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    try {
      final data = await widget.source.fetchAgentPresets();
      if (!mounted) return;
      setState(() {
        _data = data;
        _errorKind = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        if (_data == null || _dshClearsSnapshot(kind)) {
          _data = null;
          _errorKind = kind;
          _staleKind = null;
        } else {
          _staleKind = kind;
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && _data == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _data == null) {
      return _CenterError(
        key: const ValueKey('dsh-agent-error'),
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑的 DSH 版本不支持 Agent 预设', 'This DSH version does not support Agent presets')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final available = data['available'] == true;
    final canRead = data['canRead'] == true;
    final rawRows = data['presets'];
    final rows = rawRows is List ? rawRows.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : const <Map<String, dynamic>>[];
    final builtin = rows.where((p) => p['builtin'] == true).toList();
    final custom = rows.where((p) => p['builtin'] != true).toList();
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-agent-presets'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('Agent 预设', 'Agent presets'),
            description: L10n.t('选择新会话的默认 Agent 模式。', 'Choose the default agent mode for new sessions.'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-agent-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          if (data['truncated'] == true) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-agent-presets-truncated'),
              text: L10n.t('部分预设未显示，请到电脑端查看完整列表。', 'Some presets are hidden; view the full list on the computer.'),
              icon: Icons.info_outline,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('当前版本暂不支持在手机上修改默认预设；请在电脑端选择。', 'Changing the default preset on the phone is not supported in this version; select it on the computer.'),
            icon: Icons.desktop_windows_outlined,
          ),
          const SizedBox(height: 6),
          if (!available) ...[
            const SizedBox(height: 24),
            _CenterEmpty(
              key: const ValueKey('dsh-agent-unavailable'),
              icon: Icons.smart_toy_outlined,
              title: L10n.t('当前电脑不支持查看 Agent 预设', 'This computer does not support viewing Agent presets'),
              hint: L10n.t('电脑端可能未提供预设清单；请升级电脑端插件或 DSH。', 'The desktop may not expose a preset roster; update the desktop plugin or DSH.'),
            ),
          ] else if (rows.isEmpty) ...[
            const SizedBox(height: 24),
            _CenterEmpty(
              key: const ValueKey('dsh-agent-empty'),
              icon: Icons.smart_toy_outlined,
              title: L10n.t('电脑端没有可用的 Agent 预设', 'No Agent presets are available on the computer'),
              hint: L10n.t('请在电脑端检查预设配置。', 'Check the preset configuration on the computer.'),
            ),
          ] else ...[
            if (builtin.isNotEmpty) ...[
              _GroupTitle(L10n.t('内置', 'Built-in')),
              for (final preset in builtin) _buildPresetCard(context, preset, canRead),
            ],
            if (custom.isNotEmpty) ...[
              _GroupTitle(L10n.t('自定义', 'Custom')),
              for (final preset in custom) _buildPresetCard(context, preset, canRead),
            ],
          ],
          const SizedBox(height: 14),
          Text(
            L10n.t('只读：设为默认与组合配置修改请在电脑端完成；手机端仅查看。', 'Read-only: set the default and edit compositions on the computer; this phone only views them.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildPresetCard(BuildContext context, Map<String, dynamic> preset, bool canRead) {
    final id = '${preset['id'] ?? ''}';
    final name = '${preset['name'] ?? id}';
    final description = '${preset['description'] ?? ''}';
    final isDefault = preset['isDefault'] == true;
    final broken = preset['broken'] == true;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: _CenterCard(
        key: ValueKey('dsh-agent-card-$id'),
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(name, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
              if (isDefault) _Pill(L10n.t('默认', 'Default'), strong: true),
              if (broken) _Pill(L10n.t('异常', 'Broken'), color: DshColors.danger(context)),
            ],
          ),
          if (description.isNotEmpty) ...[
            const SizedBox(height: 4),
            Text(description, style: TextStyle(fontSize: 12, height: 1.4, color: DshColors.ink2(context))),
          ],
          const SizedBox(height: 4),
          Row(
            children: [
              if (canRead)
                TextButton(
                  key: ValueKey('dsh-agent-view-$id'),
                  onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(
                    builder: (_) => DshAgentPresetCompositionScreen(
                      source: widget.source,
                      presetId: id,
                      presetName: name,
                    ),
                  )),
                  child: Text(L10n.t('查看配置', 'View composition')),
                )
              else
                Expanded(
                  child: Text(
                    L10n.t('此电脑不支持查看组合配置', 'Composition viewer is not available on this computer'),
                    style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class DshAgentPresetCompositionScreen extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  final String presetId;
  final String presetName;
  const DshAgentPresetCompositionScreen({
    super.key,
    required this.source,
    required this.presetId,
    required this.presetName,
  });
  @override
  State<DshAgentPresetCompositionScreen> createState() => _DshAgentPresetCompositionScreenState();
}

class _DshAgentPresetCompositionScreenState extends State<DshAgentPresetCompositionScreen> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _errorKind = null;
    });
    try {
      final data = await widget.source.fetchAgentPresetComposition(widget.presetId);
      if (!mounted) return;
      setState(() {
        _data = data;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        _data = null;
        _errorKind = kind;
      });
    }
  }

  Future<void> _copy() async {
    final content = '${_data?['content'] ?? ''}';
    if (content.isEmpty || _data?['truncated'] == true || _data?['copyAllowed'] == false || _data?['broken'] == true) return;
    await Clipboard.setData(ClipboardData(text: content));
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(L10n.t('已复制组合配置', 'Composition copied'))),
    );
  }

  @override
  Widget build(BuildContext context) {
    final data = _data ?? const <String, dynamic>{};
    final content = '${data['content'] ?? ''}';
    final compositionAvailable = data['compositionAvailable'] == true;
    // copyAllowed==false / truncated（含 broken 状态）时不得使用 SelectableText，避免系统选择菜单绕过复制禁用。
    final compositionSelectable = data['truncated'] != true && data['copyAllowed'] != false && data['broken'] != true;
    final title = '${data['name'] ?? widget.presetName}'.trim().isEmpty ? widget.presetName : '${data['name'] ?? widget.presetName}';
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('dsh-agent-composition-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(
          L10n.t('组合配置 · $title', 'Composition · $title'),
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        actions: [
          IconButton(
            key: const ValueKey('dsh-agent-composition-copy'),
            tooltip: L10n.t('复制配置', 'Copy composition'),
            icon: const Icon(Icons.copy_outlined, size: 20),
            onPressed: compositionAvailable && content.isNotEmpty && data['truncated'] != true && data['copyAllowed'] != false && data['broken'] != true ? _copy : null,
          ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
          : _errorKind != null
              ? _CenterError(
                  key: const ValueKey('dsh-agent-composition-error'),
                  title: _errorKind == 'unsupported'
                      ? L10n.t('此电脑不支持查看预设组合配置', 'The preset composition viewer is not available on this computer')
                      : _errorKind == 'server'
                          ? L10n.t('读取预设配置失败', 'Failed to load the preset composition')
                          : _errorKind == 'preset-not-found'
                              ? L10n.t('预设不存在或已删除', 'Preset not found or deleted')
                              : _dshErrorTitle(_errorKind!),
                  hint: _dshErrorHint(_errorKind!),
                  onRetry: _dshRetryable(_errorKind!) ? _load : null,
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
                  children: [
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        _Pill(L10n.t('只读', 'Read-only')),
                        if (data['truncated'] == true) _Pill(L10n.t('已截断显示', 'Truncated')),
                      ],
                    ),
                    const SizedBox(height: 10),
                    if (data['description'] != null && '${data['description']}'.trim().isNotEmpty) ...[
                      Text('${data['description']}', style: TextStyle(fontSize: 12.5, height: 1.45, color: DshColors.ink2(context))),
                      const SizedBox(height: 8),
                    ],
                    _CenterBanner(
                      text: L10n.t('只读：组合配置由电脑端管理；长行可横向滚动查看。', 'Read-only: compositions are managed on the computer; long lines scroll horizontally.'),
                      icon: Icons.lock_outline,
                    ),
                    const SizedBox(height: 10),
                    if (data['broken'] == true || data['reason'] == 'composition-broken')
                      _CenterEmpty(
                        key: const ValueKey('dsh-agent-composition-broken'),
                        icon: Icons.warning_amber_outlined,
                        title: L10n.t('该预设当前不可用（异常）', 'This preset is currently unavailable (broken)'),
                        hint: L10n.t('组合摘要无法生成；请在电脑端检查该预设。', 'The composition summary cannot be generated; check this preset on the computer.'),
                      )
                    else if (!compositionAvailable)
                      _CenterEmpty(
                        key: const ValueKey('dsh-agent-composition-unavailable'),
                        icon: Icons.code_off_outlined,
                        title: L10n.t('此电脑不支持查看组合配置', 'This computer does not support the composition viewer'),
                        hint: L10n.t('请在电脑端 DSH 设置中查看该预设。', 'View this preset in DSH settings on the computer.'),
                      )
                    else if (data['truncated'] == true) ...[
                      _CenterBanner(
                        key: const ValueKey('dsh-agent-composition-truncated'),
                        text: L10n.t('内容已按 UTF-8 字节截断，复制已禁用；完整组合请在电脑端查看。', 'The content was truncated by UTF-8 bytes and copying is disabled; view the full composition on the computer.'),
                        icon: Icons.info_outline,
                      ),
                      if (data['redactedRows'] is num && (data['redactedRows'] as num) > 0) ...[
                        const SizedBox(height: 8),
                        _CenterBanner(
                          key: const ValueKey('dsh-agent-composition-redacted'),
                          text: L10n.t('部分模块/条目名称无法证明安全，已隐藏。', 'Some module/entry names could not be verified as safe and are hidden.'),
                          icon: Icons.security_outlined,
                        ),
                      ],
                      const SizedBox(height: 8),
                      _buildSummary(context, content, selectable: compositionSelectable),
                    ] else ...[
                      if (data['redactedRows'] is num && (data['redactedRows'] as num) > 0) ...[
                        _CenterBanner(
                          key: const ValueKey('dsh-agent-composition-redacted'),
                          text: L10n.t('部分模块/条目名称无法证明安全，已隐藏。', 'Some module/entry names could not be verified as safe and are hidden.'),
                          icon: Icons.security_outlined,
                        ),
                        const SizedBox(height: 8),
                      ],
                      _buildSummary(context, content, selectable: compositionSelectable),
                    ],
                  ],
                ),
    );
  }

  Widget _buildSummary(BuildContext context, String content, {required bool selectable}) {
    final style = TextStyle(fontSize: 12, height: 1.5, fontFamily: 'monospace', color: DshColors.ink(context));
    final text = content.isEmpty ? L10n.t('（空配置）', '(empty composition)') : content;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: selectable
            ? SelectableText(text, key: const ValueKey('dsh-agent-composition-content'), style: style)
            : Text(text, key: const ValueKey('dsh-agent-composition-content'), softWrap: false, style: style),
      ),
    );
  }
}
