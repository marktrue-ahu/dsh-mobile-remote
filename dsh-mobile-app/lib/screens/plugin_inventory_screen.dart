// issue #145/#147/#265：设置 → 插件管理。
//
// 展示当前连接宿主返回的清单/版本/来源/启停/健康/兼容；bundle 与独立 entry 启停、
// 官方卡片信任字段逐项安全写、第三方 schema 设置入口；旧宿主/缺能力降级只读。
import 'dart:async';
import 'dart:math';

import 'package:flutter/material.dart';

import '../api.dart';
import '../dedicated_outcome.dart';
import '../l10n.dart';
import '../plugin_inventory.dart';
import '../store.dart';
import '../theme.dart';
import '../toast.dart';
import 'host_settings_v2_screen.dart';
import 'current_plugin_upgrade.dart';
import 'plugin_install_source_screen.dart';
import 'plugin_management_widgets.dart';
import 'plugin_market_screen.dart';
import 'plugin_spec_install_screen.dart';
import 'plugin_update_scan.dart';
import 'sheets.dart';

/// #146：安装/升级动作依赖（默认走真实 API；测试可注入 fake）。
///
/// #153 的 `registry` 透传**不改动既有三个函数签名**，而是新增一组可选 `*At` 钩子：
/// 既有 fake（`Function(String)` / `Function(String, String)`）无需改动仍可赋值，
/// 而需要验证源透传的调用方注入 `*At`。只影响本次解析的源，不持久化。
class PluginInventoryActions {
  final Future<PluginVersionCheck> Function(String name) checkVersions;
  final Future<PluginOperation> Function(String name) install;
  final Future<PluginOperation> Function(String name, String version) upgrade;
  final Future<PluginOperation> Function(String name) uninstall;
  final Future<PluginOperation> Function(String name, bool enabled) toggle;
  /// #265 C1：单 entry 启停（旧宿主/旧注入为 null → 独立 entry 保持只读）。
  final Future<PluginOperation> Function(
    String entryId,
    bool enabled, {
    bool? expectedEnabled,
    bool? confirm,
  })?
  toggleEntry;
  final Future<String> Function() restartHost;
  final Future<PluginOperation> Function(String opId) poll;
  final Future<String> Function(String opId) cancel;

  /// #153：带安装源的版本检查（`registry == null` 表示沿用宿主自己的解析顺序）。
  final Future<PluginVersionCheck> Function(String name, String? registry)?
  checkVersionsAt;

  /// #153：带安装源的安装（`registry == null` 表示沿用宿主自己的解析顺序）。
  final Future<PluginOperation> Function(String name, String? registry)?
  installAt;

  /// #153：带安装源的升级（避免“检查到的版本装不上”）。
  final Future<PluginOperation> Function(
    String name,
    String version,
    String? registry,
  )?
  upgradeAt;

  /// #153：宿主只读安装源投影（旧宿主无该端点 → supported:false）。
  /// 未注入时安装走原有确认框（没有源可选，多一跳没有信息增益）。
  final Future<PluginRegistryList> Function()? registries;

  /// issue #175 P2：任意 spec 的安装前预校验（`null` = 当前宿主/注入方不支持，
  /// 插件页不显示「手动安装」入口，而不是给一个点了会失败的按钮）。
  final Future<PluginSpecInspection> Function(String spec, String? registry)?
  inspectSpec;

  /// issue #175 P2：按任意 spec 安装（`null` = 不支持手动安装）。
  final Future<PluginOperation> Function(String spec, String? registry)?
  installBySpec;

  /// issue #175 P3：插件市场（`null` = 入口不显示）。
  final PluginMarketActions? market;

  /// #279：当前连接插件升级专用的只读 `/api/bootstrap` 运行态探针
  /// （`null` = 旧注入/旧测试不支持，当前插件保持只读兼容）。
  final Future<PluginRuntimeProbe> Function()? probeCurrentPlugin;

  const PluginInventoryActions({
    required this.checkVersions,
    required this.install,
    required this.upgrade,
    required this.uninstall,
    required this.toggle,
    required this.restartHost,
    required this.poll,
    required this.cancel,
    this.toggleEntry,
    this.checkVersionsAt,
    this.installAt,
    this.upgradeAt,
    this.registries,
    this.inspectSpec,
    this.installBySpec,
    this.market,
    this.probeCurrentPlugin,
  });

  factory PluginInventoryActions.fromApi(Api api) => PluginInventoryActions(
    checkVersions: api.pluginVersions,
    install: api.pluginInstall,
    upgrade: api.pluginUpgrade,
    uninstall: api.pluginUninstall,
    toggle: api.pluginToggle,
    toggleEntry: (entryId, enabled, {expectedEnabled, confirm}) =>
        api.pluginEntryToggle(
          entryId,
          enabled,
          expectedEnabled: expectedEnabled,
          confirm: confirm == true,
        ),
    restartHost: api.pluginRestartHost,
    poll: api.pluginOperation,
    cancel: api.pluginCancelOperation,
    checkVersionsAt: (name, registry) =>
        api.pluginVersions(name, registry: registry),
    installAt: (name, registry) => api.pluginInstall(name, registry: registry),
    upgradeAt: (name, version, registry) =>
        api.pluginUpgrade(name, version, registry: registry),
    registries: api.pluginRegistries,
    inspectSpec: (spec, registry) =>
        api.pluginInspectSpec(spec, registry: registry),
    installBySpec: (spec, registry) =>
        api.pluginInstallBySpec(spec, registry: registry),
    market: PluginMarketActions.fromApi(api),
    probeCurrentPlugin: () => api.pluginRuntimeProbe(),
  );

  /// issue #175 P2：宿主/注入方是否支持「手动安装任意 spec」。
  bool get supportsManualInstall =>
      inspectSpec != null && installBySpec != null;

  /// issue #175 P3：是否显示市场入口。
  bool get supportsMarket => market != null;

  /// #279：是否支持当前连接插件的断线重连/版本核对升级流程。
  bool get supportsCurrentUpgrade => probeCurrentPlugin != null;

  /// 检查更新（有 `*At` 钩子时带源，否则退回无源版本）。
  Future<PluginVersionCheck> checkVersionsWith(
    String name, {
    String? registry,
  }) {
    final at = checkVersionsAt;
    if (at != null && (registry == null || registry.isEmpty)) {
      return at(name, null);
    }
    if (at != null) return at(name, registry);
    return checkVersions(name);
  }

  /// 安装（有 `*At` 钩子时带源，否则退回无源版本）。
  Future<PluginOperation> installWith(String name, {String? registry}) {
    final at = installAt;
    if (at != null) {
      return at(name, registry == null || registry.isEmpty ? null : registry);
    }
    return install(name);
  }

  /// 升级（有 `*At` 钩子时带源，否则退回无源版本）。
  Future<PluginOperation> upgradeWith(
    String name,
    String version, {
    String? registry,
  }) {
    final at = upgradeAt;
    if (at != null) {
      return at(name, version, registry == null || registry.isEmpty ? null : registry);
    }
    return upgrade(name, version);
  }
}

String pluginOperationErrorText(String code) {
  final key = code.trim();
  return switch (key) {
    'plugin-manager-unavailable' => L10n.t(
      '当前电脑端不支持该操作',
      'This desktop does not support the operation',
    ),
    'plugin-not-installed' => L10n.t('插件未安装', 'Plugin is not installed'),
    'not-installable' => L10n.t(
      '该插件不在电脑端配置渠道的可安装清单中',
      'This plugin is not installable from the configured source',
    ),
    'plugin-not-updatable' => L10n.t(
      '当前插件不支持手机端升级',
      'This plugin cannot be updated from the phone',
    ),
    'current-plugin-update-desktop-required' => L10n.t(
      '当前电脑端不支持在手机上升级当前连接插件，请在电脑端 DSH 插件页更新',
      'This desktop does not support updating the current-connection plugin from the phone; update it on the desktop DSH Plugins page',
    ),
    'git-update-desktop-required' => L10n.t(
      'Git 来源的升级请在电脑端进行',
      'Update this Git-sourced plugin on the desktop',
    ),
    'plugin-operation-in-progress' => L10n.t(
      '该插件已有操作进行中，请等待完成',
      'An operation is already running for this plugin',
    ),
    'plugin-mutation-busy' => L10n.t(
      '已有插件安装、升级或卸载正在进行，请查看当前进度并等待完成后重试',
      'Another plugin install, update, or uninstall is running; check its progress and retry when it finishes',
    ),
    'plugin-mutation-lock-unavailable' => L10n.t(
      '电脑端插件锁暂时不可用，本次没有开始任何操作，请稍后重试；仍失败请检查电脑端插件目录权限',
      'The desktop plugin lock is temporarily unavailable; nothing was started. Retry shortly, or check the plugin directory permission on the desktop',
    ),
    'plugin-mutation-result-unknown' => L10n.t(
      '电脑端曾重启，上次插件操作结果未知：手机端不会判定为成功或已回滚，也无法自动恢复。'
          '请在电脑端核对插件状态与事务记录后移除遗留锁，再回到手机重试',
      'The desktop restarted during a plugin operation; the result is unknown — it is not treated as success or rollback, '
          'and the phone cannot recover it automatically. Verify the plugin state and transaction on the desktop, '
          'remove the leftover lock, then retry from the phone',
    ),
    'plugin-operation-not-found' => L10n.t(
      '操作记录不存在或已过期，请刷新清单',
      'The operation is gone or expired; refresh the list',
    ),
    'invalid-plugin-name' ||
    'invalid-plugin-version' => L10n.t('插件参数无效', 'Invalid plugin parameters'),
    'plugin-versions-unavailable' => L10n.t(
      '无法检查更新，请检查网络或电脑端状态',
      'Could not check for updates; check the network or desktop',
    ),
    // #153：安装源校验失败——明确归因，不静默换源。
    'registry-invalid' => L10n.t(
      '安装源地址无效：只接受 http(s) 地址，不接受凭据、查询参数、片段或本地路径',
      'Invalid registry URL: only http(s) addresses are accepted, without credentials, query or fragment',
    ),
    'plugin-inventory-unavailable' => L10n.t(
      '读取插件清单失败',
      'Could not read the plugin list',
    ),
    'management-required' => L10n.t(
      '插件管理所需，不能停用或卸载',
      'Required for plugin management; cannot be disabled or removed',
    ),
    'not-removable' || 'plugin-not-removable' => L10n.t(
      '当前插件不可卸载',
      'This plugin cannot be removed',
    ),
    'unaddressable' => L10n.t(
      '当前插件无法通过配置管理',
      'This plugin cannot be managed here',
    ),
    'stop-profile' => L10n.t(
      '需要先停止 profile',
      'The profile must be stopped first',
    ),
    'bundle-in-use' => L10n.t('插件正在使用中', 'The plugin is in use'),
    'plugin-entry-not-found' => L10n.t(
      '配置条目不存在或已移除，请刷新清单',
      'The configured entry was not found; refresh the list',
    ),
    'entry-bundle-managed' => L10n.t(
      '该配置条目由插件包管理，不能单独启停',
      'This configured entry is managed by a bundle and cannot be toggled separately',
    ),
    'entry-ambiguous' => L10n.t(
      '条目存在歧义匹配，无法安全启停；请刷新清单',
      'The entry matches ambiguously and cannot be toggled safely; refresh the list',
    ),
    'entry-identity-mismatch' => L10n.t(
      '条目身份与运行态不一致，已拒绝启停；请刷新清单',
      'Entry identity no longer matches the runtime; refresh the list',
    ),
    'entry-state-mismatch' => L10n.t(
      '条目运行态与配置状态不一致，已拒绝启停；请刷新清单',
      'Entry runtime state and configured state differ; refresh the list',
    ),
    'entry-state-changed' => L10n.t(
      '条目状态已变化，请刷新清单后重试',
      'The entry state changed; refresh the list and try again',
    ),
    'entry-state-unchanged' => L10n.t(
      '条目已是目标状态，无需操作',
      'The entry is already in the requested state',
    ),
    'entry-toggle-in-progress' => L10n.t(
      '该条目已有启停操作进行中，请等待完成',
      'A toggle is already running for this entry; wait for it to finish',
    ),
    'entry-toggle-unavailable' => L10n.t(
      '当前电脑端无法单独启停该条目',
      'This entry cannot be toggled separately on the desktop',
    ),
    'confirmation-required' => L10n.t(
      '需要先确认启用或停用操作',
      'Confirm the enable or disable action first',
    ),
    'invalid-entry-id' => L10n.t('条目 ID 无效', 'Invalid entry ID'),
    'invalid-entry-enabled' => L10n.t('启停目标状态无效', 'Invalid enable/disable state'),
    'invalid-expected-enabled' => L10n.t('期望状态参数无效', 'Invalid expected state'),
    'invalid-confirm' => L10n.t('确认参数无效', 'Invalid confirmation'),
    'invalid-body' || 'unknown-field' => L10n.t('请求参数无效', 'Invalid request'),
    'plugin-install-failed' ||
    'plugin-update-failed' => L10n.t('操作失败', 'Operation failed'),
    _ => key.isEmpty ? L10n.t('操作失败', 'Operation failed') : key,
  };
}

class PluginInventoryScreen extends StatefulWidget {
  final AppStore store;
  final Future<PluginInventory> Function()? loader;
  final PluginInventoryActions? actions;
  final Future<void> Function()? refreshAll;
  /// #279：等待状态机时钟（测试可注入；生产默认 `DateTime.now`）。
  final DateTime Function()? now;

  /// #263 A1：官方插件配置卡片只读摘要加载器（默认走宿主只读端点；测试可注入）。
  final Future<Map<String, dynamic>> Function()? officialCardsLoader;
  /// #265 C1：官方插件卡片安全字段目标加载器（失败/旧宿主 → 字段只读）。
  final Future<Map<String, dynamic>> Function()? officialTargetsLoader;

  const PluginInventoryScreen({
    super.key,
    required this.store,
    this.loader,
    this.actions,
    this.refreshAll,
    this.officialCardsLoader,
    this.officialTargetsLoader,
    this.now,
  });

  @override
  State<PluginInventoryScreen> createState() => _PluginInventoryScreenState();
}

/// #279：触发升级时的连接归属快照。比较档案/宿主身份/口令/挂载路径，但不比较
/// baseUrl（同一宿主候选地址自动轮换应继续等待）。
class _CurrentConnectionBinding {
  final String profileId;
  final String hostIdentity;
  final String token;
  final String path;
  const _CurrentConnectionBinding({
    required this.profileId,
    required this.hostIdentity,
    required this.token,
    required this.path,
  });

  factory _CurrentConnectionBinding.capture(Api api) => _CurrentConnectionBinding(
    profileId: api.profileId.trim(),
    hostIdentity: api.hostIdentity.trim(),
    token: api.token.trim(),
    path: api.path.trim(),
  );

  bool hasChanged(Api api) {
    if (profileId.isNotEmpty && api.profileId.trim() != profileId) return true;
    if (hostIdentity.isNotEmpty &&
        api.hostIdentity.trim().isNotEmpty &&
        api.hostIdentity.trim() != hostIdentity) {
      return true;
    }
    if (token.isNotEmpty && api.token.trim() != token) return true;
    if (path.isNotEmpty && api.path.trim() != path) return true;
    return false;
  }
}

class _PluginInventoryScreenState extends State<PluginInventoryScreen>
    with WidgetsBindingObserver {
  PluginInventory? _inventory;
  String? _error;
  bool _loading = true;
  PluginOperation? _operation;
  Timer? _operationTimer;
  String? _actionError;
  bool _cancelPending = false;
  bool _restartPending = false;
  String? _restartError;

  /// #153：当前 Tab（`builtin`/`experimental`/`custom`；扁平降级时不使用）。
  String _tab = pluginCategoryOrder.first;

  /// 搜索只作用当前 Tab（本地过滤，不打服务端搜索）。
  final _searchController = TextEditingController();
  String _search = '';

  /// 默认不展示 HIDDEN 项（无插件页的 bundle）。
  bool _showHidden = false;

  PluginUpdateScanController? _scanner;
  PluginUpdateScan _scan = const PluginUpdateScan();

  /// #279：当前连接插件升级的本地等待/结果（不持久化；页面销毁即失效）。
  CurrentPluginUpgradeController? _currentUpgradeController;
  CurrentPluginUpgradeView? _currentUpgrade;
  final FocusNode _currentUpgradeCardFocus = FocusNode(
    debugLabel: 'current-plugin-upgrade-card',
  );

  /// #263 A1：官方插件配置卡片（只读摘要；独立加载/失败，不阻塞插件清单）。
  Map<String, dynamic>? _officialCards;
  Map<String, dynamic>? _officialTargets;
  String? _officialTargetsAuthError;
  String? _officialCardsError;
  bool _officialCardsLoading = true;

  PluginInventoryActions get _actions =>
      widget.actions ?? PluginInventoryActions.fromApi(widget.store.api);

  Future<PluginInventory> _load() =>
      (widget.loader ?? widget.store.api.pluginInventory)();

  @override
  void dispose() {
    _operationTimer?.cancel();
    _scanner?.cancel();
    widget.store.removeListener(_onStoreChanged);
    WidgetsBinding.instance.removeObserver(this);
    _currentUpgradeController?.dispose();
    _currentUpgradeController = null;
    _currentUpgradeCardFocus.dispose();
    _searchController.dispose();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.store.addListener(_onStoreChanged);
    _refresh();
  }

  bool get _currentUpgradeActive => _currentUpgrade?.active == true;

  void _onStoreChanged() {
    _currentUpgradeController?.checkConnectionChanged();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
      _currentUpgradeController?.pause();
    } else if (state == AppLifecycleState.resumed) {
      _currentUpgradeController?.resume();
    }
  }

  Future<void> _loadOfficialCards() async {
    if (!mounted) return;
    setState(() {
      _officialCardsLoading = true;
      _officialCardsError = null;
    });
    try {
      final data = await (widget.officialCardsLoader ?? widget.store.api.dshSettingsPluginCards)();
      final targets = await _fetchOfficialTargets();
      if (!mounted) return;
      setState(() {
        _officialCards = data;
        _officialTargets = targets.data;
        _officialTargetsAuthError = targets.authKind;
        _officialCardsLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      final kind = _officialCardsErrorKind(e);
      setState(() {
        // 401/403：清除旧卡片并显示权限态；普通失败保留旧卡片并标 stale/retry。
        if (kind == 'auth' || kind == 'forbidden') {
          _officialCards = null;
          _officialTargets = null;
          _officialTargetsAuthError = null;
        }
        _officialCardsError = kind;
        _officialCardsLoading = false;
      });
    }
  }

  Future<({Map<String, dynamic>? data, String? authKind})>
  _fetchOfficialTargets() async {
    Future<({Map<String, dynamic>? data, String? authKind})> fetch(
      Future<Map<String, dynamic>> Function() loader,
    ) async {
      try {
        return (data: await loader(), authKind: null);
      } catch (e) {
        if (e is ApiException && (e.status == 401 || e.status == 403)) {
          return (data: null, authKind: e.status == 401 ? 'auth' : 'forbidden');
        }
        return (data: null, authKind: null);
      }
    }
    if (widget.officialTargetsLoader != null) {
      return fetch(widget.officialTargetsLoader!);
    }
    // 注入 officialCardsLoader 的旧测试/自定义源未提供目标加载器时保持只读摘要。
    if (widget.officialCardsLoader != null) return (data: null, authKind: null);
    return fetch(widget.store.api.dshSettingsDedicatedOfficialCards);
  }

  Future<void> _refresh() async {
    final hadData = _inventory != null;
    unawaited(_loadOfficialCards());
    setState(() {
      _loading = true;
      if (!hadData) _error = null;
    });
    try {
      final inventory = await _load();
      if (!mounted) return;
      setState(() {
        _inventory = inventory;
        _error = null;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = L10n.t(
          '读取失败，请检查连接后重试',
          'Could not read. Check the connection and retry.',
        );
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    // issue #174：原判定用 `scale(14)`（缩放后的**像素值**，正常倍率下恒为 14）去比
    // 倍率 1.4，条件恒真 → 「宽屏保留文字按钮」的分支永远不会渲染，于是两个动作
    // 都是同等权重的纯图标。这里改成按**倍率**判断：390 正常字号才真的走宽屏分支。
    final compact =
        MediaQuery.sizeOf(context).width <= 340 ||
        MediaQuery.textScalerOf(context).scale(1) >= 1.4 ||
        (L10n.lang == 'en' && MediaQuery.sizeOf(context).width < 420);
    final canScan =
        _inventory?.supported == true &&
        !_scan.running &&
        !_currentUpgradeActive;
    return Scaffold(
      appBar: AppBar(
        title: Text(
          L10n.t('插件', 'Plugins'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        actions: [
          // issue #175 P2：手动安装任意 spec（包名 / Git / 电脑绝对路径 / tarball）。
          // 只在注入方支持时出现——旧宿主不支持时不给一个点了会失败的入口。
          if (_actions.supportsManualInstall)
            IconButton(
              key: const ValueKey('plugin-manual-install'),
              tooltip: L10n.t('手动安装（包名/地址/路径）', 'Install manually (name/URL/path)'),
              icon: const Icon(Icons.add_circle_outline, size: 20),
              onPressed: _loading ? null : _openManualInstall,
            ),
          // issue #175 P3：插件市场（索引管理 + 搜索 + 从市场安装）。
          if (_actions.supportsMarket)
            IconButton(
              key: const ValueKey('plugin-market'),
              tooltip: L10n.t('插件市场', 'Plugin market'),
              icon: const Icon(Icons.storefront_outlined, size: 20),
              onPressed: _loading ? null : _openMarket,
            ),
          // issue #174：两者原来的 `Icons.sync` / `Icons.refresh` 都是圆形循环箭头，
          // 形状几乎一样、权重也相同，分不出「查更新」和「刷清单」。
          // 现在：「检查全部更新」= `system_update_alt`（与详情页「检查更新」同图标）
          // 且带 tonal 底色（主要动作）；「刷新清单」= 纯图标 `refresh`（次要动作）。
          if (compact)
            IconButton.filledTonal(
              key: const ValueKey('plugin-check-all'),
              tooltip: L10n.t('检查全部更新', 'Check all for updates'),
              icon: _scan.running
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.system_update_alt, size: 20),
              onPressed: canScan ? _checkAllUpdates : null,
            )
          else
            FilledButton.tonalIcon(
              key: const ValueKey('plugin-check-all'),
              onPressed: canScan ? _checkAllUpdates : null,
              icon: _scan.running
                  ? const SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.system_update_alt, size: 16),
              label: Text(L10n.t('检查全部更新', 'Check updates')),
            ),
          IconButton(
            key: const ValueKey('plugin-refresh'),
            tooltip: L10n.t('刷新插件清单', 'Refresh plugins'),
            icon: _loading
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.refresh),
            onPressed: _loading || _currentUpgradeActive ? null : _refresh,
          ),
        ],
      ),
      body: SafeArea(
        child: AnimatedBuilder(
          animation: widget.store,
          builder: (context, _) {
            final body = _buildBody(context);
            final card = _buildCurrentUpgradeCard(context);
            if (card == null) return body;
            return Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 10, 16, 0),
                  child: card,
                ),
                Expanded(child: body),
              ],
            );
          },
        ),
      ),
    );
  }

  /// issue #175 P2：打开手动安装页（任意 spec）。安装成功后刷新清单与能力。
  ///
  /// 安装源选择、进度/取消/回滚都由该页承担；这里只负责在返回后对齐状态。
  Future<void> _openManualInstall() async {
    final actions = _actions;
    final inspect = actions.inspectSpec;
    final installBySpec = actions.installBySpec;
    if (inspect == null || installBySpec == null) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => PluginSpecInstallScreen(
          store: widget.store,
          inspect: (spec, {registry}) => inspect(spec, registry),
          onInstall: (spec, {registry}) => installBySpec(spec, registry),
          loadRegistries: actions.registries,
          poll: actions.poll,
          cancel: actions.cancel,
        ),
      ),
    );
    if (!mounted) return;
    // 与 #146/#153 一致：安装可能已改宿主状态，返回后对齐清单与能力。
    await _refresh();
    unawaited((widget.refreshAll ?? widget.store.refreshAll)());
  }

  Future<void> _showOfficialCard(Map<String, dynamic> card) async {
    if (!mounted) return;
    Map<String, dynamic>? targets = _officialTargets;
    String? targetsAuthError = _officialTargetsAuthError;
    if (targets == null) {
      final fetched = await _fetchOfficialTargets();
      targets = fetched.data;
      targetsAuthError = fetched.authKind;
    }
    if (!mounted) return;
    final cardId = '${card['id'] ?? ''}';
    await showDialog<void>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (dialogContext, setDialogState) {
          final raw = targets?['targets'];
          final fields = raw is List
              ? raw
                    .whereType<Map>()
                    .map((e) => Map<String, dynamic>.from(e))
                    .where((e) => '${e['cardId'] ?? ''}' == cardId)
                    .toList()
              : const <Map<String, dynamic>>[];
          final epoch = '${targets?['epoch'] ?? ''}';
          final policyVersion = targets?['policyVersion'];
          return AlertDialog(
            key: const ValueKey('plugin-official-card-dialog'),
            title: Text(
              _officialCardTitle(card),
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
            ),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    _officialCardDescription(card),
                    style: const TextStyle(fontSize: 13, height: 1.45),
                  ),
                  const SizedBox(height: 8),
                  Wrap(spacing: 6, runSpacing: 6, children: [_officialCardBadge(card, editable: fields.any((field) => field['canWrite'] == true))]),
                  const SizedBox(height: 10),
                  if (fields.isEmpty)
                    Text(
                      targetsAuthError == 'auth'
                          ? L10n.t(
                              '读取安全字段失败：专用写入口鉴权失败（401），请重新扫码连接后再试。',
                              'Could not read safe fields: dedicated write endpoint authentication failed (401); reconnect from the QR code.',
                            )
                          : targetsAuthError == 'forbidden'
                              ? L10n.t(
                                  '读取安全字段失败：当前连接无权使用专用写入口（403），请检查权限后再试。',
                                  'Could not read safe fields: this connection cannot use the dedicated write endpoint (403); check permissions.',
                                )
                              : L10n.t(
                                  '只读摘要：当前没有可证明安全的可写字段；其余配置请在电脑端 DSH 设置中修改。',
                                  'Read-only summary: no safely provable writable fields are available; change other settings in DSH settings on the computer.',
                                ),
                      style: TextStyle(
                        fontSize: 12,
                        height: 1.45,
                        color: DshColors.ink2(dialogContext),
                      ),
                    )
                  else
                    for (final field in fields)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.center,
                          children: [
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    _officialFieldLabel(field),
                                    style: const TextStyle(
                                      fontSize: 13,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    _officialFieldValueLabel(field),
                                    style: TextStyle(
                                      fontSize: 12,
                                      color: DshColors.ink2(dialogContext),
                                    ),
                                  ),
                                  if (field['canWrite'] != true)
                                    Text(
                                      _officialFieldReadOnlyReason(field),
                                      style: TextStyle(
                                        fontSize: 11,
                                        color: DshColors.ink2(dialogContext),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                            if (field['canWrite'] == true &&
                                epoch.isNotEmpty &&
                                policyVersion is int)
                              TextButton(
                                key: ValueKey(
                                  'plugin-official-field-$cardId-${field['key']}',
                                ),
                                onPressed: () async {
                                  final changed = await showDialog<Object?>(
                                    context: dialogContext,
                                    barrierDismissible: false,
                                    builder: (_) => _OfficialFieldEditDialog(
                                      api: widget.store.api,
                                      target: field,
                                      epoch: epoch,
                                      policyVersion: policyVersion,
                                    ),
                                  );
                                  if ((changed != true && changed != 'refresh') || !mounted) {
                                    return;
                                  }
                                  final fresh = await _fetchOfficialTargets();
                                  if (!mounted) return;
                                  setState(() {
                                    _officialTargets = fresh.data;
                                    _officialTargetsAuthError = fresh.authKind;
                                  });
                                  if (dialogContext.mounted) {
                                    setDialogState(() {
                                      targets = fresh.data;
                                      targetsAuthError = fresh.authKind;
                                    });
                                  }
                                  unawaited(_loadOfficialCards());
                                },
                                child: Text(L10n.t('修改', 'Edit')),
                              ),
                          ],
                        ),
                      ),
                  if (fields.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    Text(
                      L10n.t(
                        '仅列出的安全字段可改，逐项强确认并校验版本；其他字段只读。凭据/密钥仅在高级通用设置中按 T10 可信槽位处理。',
                        'Only the listed safe fields are editable, one at a time with strong confirmation and revision checks; other fields are read-only. Credentials/keys are handled only in the advanced general editor through T10 trusted slots.',
                      ),
                      style: TextStyle(
                        fontSize: 11.5,
                        height: 1.4,
                        color: DshColors.ink2(dialogContext),
                      ),
                    ),
                  ],
                ],
              ),
            ),
            actions: [
              TextButton(
                key: const ValueKey('plugin-official-card-close'),
                onPressed: () => Navigator.of(dialogContext).pop(),
                child: Text(L10n.t('关闭', 'Close')),
              ),
            ],
          );
        },
      ),
    );
  }

  Widget _officialCardBadge(Map<String, dynamic> card, {bool editable = false}) {
    final state = '${card['state'] ?? ''}';
    final tone = state == 'desktop_only' || state == 'unknown' ? DshColors.ink2(context) : DshColors.brand(context);
    if (editable && state != 'desktop_only') {
      return _OfficialBadge(label: L10n.t('可修改', 'Editable'), color: tone);
    }
    return _OfficialBadge(label: _officialCardStateLabel(card), color: tone);
  }

  /// issue #175 P3：打开插件市场页（索引管理 + 搜索 + 安装）。
  Future<void> _openMarket() async {
    final market = _actions.market;
    if (market == null) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => PluginMarketScreen(actions: market, store: widget.store),
      ),
    );
    if (!mounted) return;
    // 市场里可能装过插件：返回后对齐清单与能力。
    await _refresh();
    unawaited((widget.refreshAll ?? widget.store.refreshAll)());
  }

  /// 按钮入口：没有可检查的插件时给出明确反馈。
  void _checkAllUpdates() {
    final inventory = _inventory;
    if (inventory == null || _currentUpgradeActive) return;
    if (_scanCandidates(inventory).isEmpty) {
      showToast(
        context,
        L10n.t('没有可检查更新的插件', 'No plugins to check for updates'),
      );
      return;
    }
    _startScan();
  }

  /// #279：当前插件只有在注入了运行态探针时才进入扫描；旧注入/旧测试保持只读兼容。
  List<PluginInfo> _scanCandidates(PluginInventory inventory) =>
      pluginUpdateScanCandidates(
        inventory,
      ).where((p) => !p.current || _actions.supportsCurrentUpgrade).toList();

  /// 开始「检查全部更新」：只查 `canUpdate` 的行，Git 来源跳过、不创建任何宿主事务。
  void _startScan() {
    final inventory = _inventory;
    if (inventory == null || _currentUpgradeActive) return;
    _scanner?.cancel();
    final controller = PluginUpdateScanController(
      checkVersions: _actions.checkVersionsWith,
      include: (p) => !p.current || _actions.supportsCurrentUpgrade,
      onUpdate: (scan) {
        if (!mounted) return;
        setState(() => _scan = scan);
      },
    );
    _scanner = controller;
    unawaited(controller.start(inventory));
  }

  void _cancelScan() {
    _scanner?.cancel();
    if (mounted) setState(() => _scan = _scanner?.scan ?? _scan.copyWith(running: false));
  }

  /// 单项重试：只在完成后的 banner 里点失败行触发；不创建宿主事务。
  void _rescanOne(String name) {
    if (_currentUpgradeActive) return;
    final inventory = _inventory;
    final plugin = inventory?.plugins.where((p) => p.name == name).firstOrNull;
    if (plugin == null) return;
    unawaited(() async {
      PluginUpdateCheckResult result;
      try {
        final check = await _actions.checkVersionsWith(plugin.name);
        result = pluginScanResultOf(plugin, check);
      } catch (e) {
        final code = e is ApiException ? (e.code ?? '') : '';
        result = PluginUpdateCheckResult(
          name: plugin.name,
          state: 'failed',
          installed: plugin.version,
          errorCode: code.isEmpty ? 'check-failed' : code,
        );
      }
      if (!mounted) return;
      setState(() {
        _scan = _scan.copyWith(
          results: Map.unmodifiable({..._scan.results, plugin.name: result}),
        );
      });
    }());
  }

  Future<bool> _confirm({
    required String title,
    required String body,
    required String confirmLabel,
  }) async {
    final result = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(title, style: const TextStyle(fontSize: 16)),
        content: Text(body, style: const TextStyle(fontSize: 13, height: 1.5)),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(L10n.t('取消', 'Cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(confirmLabel),
          ),
        ],
      ),
    );
    return result == true;
  }

  /// #153：安装先进入**安装源选择页**（三选一 + 手动 URL），由该页完成校验、安装与
  /// 进度/回滚/取消展示。
  ///
  /// 降级：宿主/注入方没有安装源信息（`actions.registries == null`，例如旧宿主或
  /// 只注入安装能力的调用方）时，回到原有的确认对话框——此时页面上唯一可选项就是
  /// 「宿主默认源」，多一次跳转没有信息增益。
  Future<void> _startInstall(PluginInstallable item) async {
    if (_actions.registries == null) {
      await _startInstallWithDialog(item);
      return;
    }
    final spec = item.version.isEmpty
        ? item.packageName
        : '${item.packageName}@${item.version}';
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => PluginInstallSourceScreen(
          packageName: item.packageName,
          displayName: item.displayName,
          packageSpec: spec,
          version: item.version,
          category: item.hasCategory ? item.category : null,
          restartHint: true,
          loadRegistries: _actions.registries,
          onInstall: (registry) =>
              _actions.installWith(item.name, registry: registry),
          poll: _actions.poll,
          cancel: _actions.cancel,
          // issue #175 P1：记住上次选择的源（只存手机本地，不写电脑端配置）。
          store: widget.store,
        ),
      ),
    );
    if (!mounted) return;
    // 返回后用一次刷新对齐版本/健康/能力（安装可能已改宿主状态）。
    await _refresh();
    unawaited((widget.refreshAll ?? widget.store.refreshAll)());
  }

  /// 无安装源信息时的确认框安装路径（保留 #146 的语义与文案）。
  Future<void> _startInstallWithDialog(PluginInstallable item) async {
    final version = item.version.isEmpty ? '' : ' v${item.version}';
    final ok = await _confirm(
      title: L10n.t(
        '安装「${item.displayName}」？',
        'Install “${item.displayName}”?',
      ),
      body: L10n.t(
        '${item.source.displayLabel}${version.isEmpty ? '' : ' · 版本$version'}\n'
            '仅从电脑端已配置的渠道安装；失败会自动回滚，不会留下半安装。',
        '${item.source.displayLabel}${version.isEmpty ? '' : ' · version$version'}\n'
            'Installation uses only the configured desktop source; a failure rolls back automatically.',
      ),
      confirmLabel: L10n.t('安装', 'Install'),
    );
    if (!ok) return;
    await _runAction(() => _actions.install(item.name));
  }

  Future<void> _startUpgrade(
    PluginInfo plugin,
    PluginVersionInfo version,
  ) async {
    if (plugin.current) {
      if (!plugin.canUpdate || !_actions.supportsCurrentUpgrade) return;
      if (_currentUpgradeActive) return;
      final ok = await _confirmCurrentUpgrade(plugin, version);
      if (!ok || !mounted) return;
      _beginCurrentUpgrade(plugin, version);
      return;
    }
    final ok = await _confirm(
      title: L10n.t(
        '升级「${plugin.displayName}」',
        'Update “${plugin.displayName}”',
      ),
      body: L10n.t(
        '将从 ${plugin.version.isEmpty ? '未知版本' : 'v${plugin.version}'} 升级到 v${version.version}，期间插件可能短暂停止。\n'
            '安装失败会自动恢复旧版本；完成后可能需要重启电脑端。',
        'Update from ${plugin.version.isEmpty ? 'unknown' : 'v${plugin.version}'} to v${version.version}; the plugin may briefly stop.\n'
            'A failure restores the previous version automatically; a desktop restart may be required.',
      ),
      confirmLabel: L10n.t('升级', 'Update'),
    );
    if (!ok) return;
    await _runAction(() => _actions.upgrade(plugin.name, version.version));
  }

  /// #279：当前连接插件专用的强确认（默认焦点取消；明确卸载/断线/10 秒/版本核对）。
  Future<bool> _confirmCurrentUpgrade(
    PluginInfo plugin,
    PluginVersionInfo version,
  ) async {
    final target = version.version.trim();
    final result = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        scrollable: true,
        title: Text(
          L10n.t(
            '升级当前连接插件「${plugin.name}」？',
            'Update the current-connection plugin “${plugin.name}”?',
          ),
          style: const TextStyle(fontSize: 16),
        ),
        content: Text(
          L10n.t(
            '升级会先卸载 ${plugin.name}，手机连接将随之断开。升级开始后，App 每 10 秒检测一次重连，并在重连后核对运行版本；只有运行版本达到 v$target 才视为成功。\n'
                '升级期间请保持电脑端 DSH 运行；请不要重复点击或进行其他插件操作。',
            'Updating removes ${plugin.name} first, so the phone connection will drop. After the update starts, the app checks for reconnection every 10 seconds and verifies the running version; only reaching v$target counts as success.\n'
                'Keep the desktop DSH running during the update; do not tap again or operate other plugins.',
          ),
          style: const TextStyle(fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(
            key: const ValueKey('current-upgrade-cancel'),
            autofocus: true,
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(L10n.t('取消', 'Cancel')),
          ),
          FilledButton(
            key: const ValueKey('current-upgrade-confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(L10n.t('升级并重连', 'Update and reconnect')),
          ),
        ],
      ),
    );
    return result == true;
  }

  void _beginCurrentUpgrade(PluginInfo plugin, PluginVersionInfo version) {
    final probe = _actions.probeCurrentPlugin;
    if (probe == null) return;
    _currentUpgradeController?.dispose();
    final binding = _CurrentConnectionBinding.capture(widget.store.api);
    final controller = CurrentPluginUpgradeController(
      pluginName: plugin.name,
      targetVersion: version.version,
      probe: probe,
      postUpdate: (name, target) => _actions.upgradeWith(name, target),
      pollOperation: _actions.poll,
      readInstalledVersion: _readInstalledVersionForCurrent,
      connectionChanged: () => binding.hasChanged(widget.store.api),
      onChanged: _onCurrentUpgradeChanged,
      onSettled: _onCurrentUpgradeSettled,
      now: widget.now ?? DateTime.now,
    );
    _currentUpgradeController = controller;
    if (mounted) {
      setState(() {
        _currentUpgrade = null;
        _error = null;
      });
    }
    controller.begin();
  }

  Future<String?> _readInstalledVersionForCurrent(String name) async {
    try {
      final inventory = await _load();
      final row = inventory.plugins
          .where((p) => p.name == name || p.packageName == name)
          .firstOrNull;
      return row?.version.trim();
    } catch (_) {
      return null;
    }
  }

  void _onCurrentUpgradeChanged(CurrentPluginUpgradeView view) {
    if (!mounted) return;
    final previous = _currentUpgrade;
    setState(() => _currentUpgrade = view);
    final nowResult = view.result;
    final focusChanged =
        (previous == null && view.active) ||
        (nowResult != null && previous?.result != nowResult);
    if (focusChanged) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || _currentUpgradeController == null) return;
        if (_currentUpgradeCardFocus.hasFocus) return;
        _currentUpgradeCardFocus.requestFocus();
      });
    }
  }

  void _onCurrentUpgradeSettled(
    CurrentPluginUpgradeResult result,
    String pluginName,
  ) {
    if (!mounted) return;
    // 成功/失败/需重启/超时/已运行目标版本都重拉清单与 Store，并使 current 扫描结果失效；
    // 刷新失败不回滚已观察到的事实。
    if (result == CurrentPluginUpgradeResult.success ||
        result == CurrentPluginUpgradeResult.versionMismatch ||
        result == CurrentPluginUpgradeResult.operationFailed ||
        result == CurrentPluginUpgradeResult.needsRestart ||
        result == CurrentPluginUpgradeResult.timeout ||
        result == CurrentPluginUpgradeResult.alreadyAtTarget) {
      _invalidateScanResult(pluginName);
      unawaited(_refresh());
      unawaited((widget.refreshAll ?? widget.store.refreshAll)());
    }
  }

  void _stopCurrentUpgrade() {
    _currentUpgradeController?.stopWaiting();
  }

  Future<void> _requestStopCurrentUpgrade() async {
    final view = _currentUpgrade;
    if (view == null || !view.active) return;
    final needsRestart = view.result == CurrentPluginUpgradeResult.needsRestart;
    final ok = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        scrollable: true,
        title: Text(
          needsRestart
              ? L10n.t('停止等待重启核对？', 'Stop waiting for restart verification?')
              : L10n.t('停止等待升级结果？', 'Stop waiting for the update result?'),
          style: const TextStyle(fontSize: 16),
        ),
        content: Text(
          L10n.t(
            '只停止本页检测，不取消电脑端升级；升级可能仍在电脑端进行。请稍后刷新或在电脑端 DSH 插件页核对。',
            'Stops checking on this page only; the desktop update is not cancelled and may still be running. Refresh later or check the desktop DSH Plugins page.',
          ),
          style: const TextStyle(fontSize: 13, height: 1.5),
        ),
        actions: [
          TextButton(
            key: const ValueKey('current-upgrade-stop-cancel'),
            autofocus: true,
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(L10n.t('继续等待', 'Keep waiting')),
          ),
          FilledButton(
            key: const ValueKey('current-upgrade-stop-confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(L10n.t('停止等待', 'Stop waiting')),
          ),
        ],
      ),
    );
    if (ok == true) _stopCurrentUpgrade();
  }

  void _dismissCurrentUpgrade() {
    if (_currentUpgradeActive) return;
    _currentUpgradeController?.dispose();
    _currentUpgradeController = null;
    if (mounted) setState(() => _currentUpgrade = null);
  }

  Future<void> _startUninstall(PluginInfo plugin) async {
    if (plugin.current && _currentUpgradeActive) return;
    final current = plugin.current;
    final ok = await _confirm(
      title: L10n.t(
        '卸载「${plugin.displayName}」？',
        'Remove “${plugin.displayName}”?',
      ),
      body: current
          ? L10n.t(
              '这是当前手机连接所依赖的插件：卸载后手机将无法再连接此电脑，除非重新安装。\n'
                  '卸载由宿主事务执行；若失败请刷新清单核对是否留下半卸载。',
              'This is the plugin this phone connects through: removing it disconnects the phone until it is installed again.\n'
                  'The host performs the removal; if it fails, refresh to check for a partial removal.',
            )
          : L10n.t(
              '卸载后该插件提供的功能会消失；宿主事务失败时请刷新清单核对。',
              'The plugin\'s features disappear after removal; if the host transaction fails, refresh to verify.',
            ),
      confirmLabel: L10n.t('卸载', 'Remove'),
    );
    if (!ok) return;
    await _runAction(() => _actions.uninstall(plugin.name));
  }

  Future<void> _startToggle(PluginInfo plugin, bool enabled) async {
    if (!plugin.canToggle) return;
    if (plugin.current && _currentUpgradeActive) return;
    if (plugin.current) {
      final ok = await _confirm(
        title: enabled
            ? L10n.t('启用当前连接插件？', 'Enable the current-connection plugin?')
            : L10n.t('停用当前连接插件？', 'Disable the current-connection plugin?'),
        body: L10n.t(
          '该插件是当前手机连接所依赖的插件：停用后手机将断开，直到重新启用或重启电脑端。',
          'This plugin carries the current phone connection: disabling it disconnects the phone until it is enabled again or the desktop restarts.',
        ),
        confirmLabel: enabled
            ? L10n.t('启用', 'Enable')
            : L10n.t('停用', 'Disable'),
      );
      if (!ok) return;
    }
    if (plugin.source.kind == 'entry') {
      final toggleEntry = _actions.toggleEntry;
      if (toggleEntry == null) {
        setState(() {
          _actionError = L10n.t(
            '当前电脑端插件不支持单 entry 启停，请刷新或在电脑端操作。',
            'This desktop plugin cannot toggle a single entry; refresh or use the computer.',
          );
        });
        return;
      }
      final ok = await _confirm(
        title: enabled
            ? L10n.t('启用配置条目？', 'Enable configured entry?')
            : L10n.t('停用配置条目？', 'Disable configured entry?'),
        body: L10n.t(
          '将按当前版本与运行态校验后由宿主应用；停用后该条目功能停止，状态变化需刷新核对。',
          'The host rechecks revision and runtime state before applying; disabling stops this entry. Refresh to verify the resulting state.',
        ),
        confirmLabel: enabled ? L10n.t('启用', 'Enable') : L10n.t('停用', 'Disable'),
      );
      if (!ok) return;
      await _runAction(
        () => toggleEntry(
          plugin.id,
          enabled,
          expectedEnabled: plugin.enabled,
          confirm: true,
        ),
      );
      return;
    }
    await _runAction(() => _actions.toggle(plugin.name, enabled));
  }

  void _openThirdPartySettings() {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => HostSettingsV2Screen(
          store: widget.store,
          thirdPartyOnly: true,
        ),
      ),
    );
  }

  Future<void> _restartHost() async {
    final ok = await _confirm(
      title: L10n.t('重启电脑端宿主？', 'Restart the desktop host?'),
      body: L10n.t(
        '重启期间手机将断开连接；页面会自动重连并刷新插件状态。',
        'The phone disconnects during the restart; the page reconnects and refreshes plugin state afterwards.',
      ),
      confirmLabel: L10n.t('重启', 'Restart'),
    );
    if (!ok) return;
    setState(() {
      _restartPending = true;
      _restartError = null;
    });
    try {
      final mode = await _actions.restartHost();
      if (!mounted) return;
      setState(() => _restartPending = false);
      // 重启已受理：SSE/连接看门狗会处理重连；这里只给明确反馈，不轮询进程。
      setState(
        () => _actionError = mode.isEmpty
            ? null
            : L10n.t(
                '正在重启电脑端（$mode），等待自动重连…',
                'Restarting the desktop ($mode); waiting to reconnect…',
              ),
      );
    } catch (e) {
      if (!mounted) return;
      final code = e is ApiException ? (e.code ?? '') : '';
      setState(() {
        _restartPending = false;
        _restartError = pluginOperationErrorText(code);
      });
    }
  }

  Future<void> _runAction(Future<PluginOperation> Function() action) async {
    setState(() => _actionError = null);
    try {
      final operation = await action();
      if (!mounted) return;
      _watchOperation(operation);
    } catch (e) {
      if (!mounted) return;
      final code = e is ApiException ? (e.code ?? '') : '';
      setState(() => _actionError = pluginOperationErrorText(code));
      if (_entryRefreshErrorCodes.contains(code)) {
        unawaited(_refresh());
        unawaited((widget.refreshAll ?? widget.store.refreshAll)());
      }
    }
  }

  static const _entryRefreshErrorCodes = <String>{
    'entry-bundle-managed',
    'entry-ambiguous',
    'entry-identity-mismatch',
    'entry-state-mismatch',
    'entry-state-changed',
    'entry-toggle-unavailable',
    'plugin-entry-not-found',
  };

  void _watchOperation(PluginOperation operation) {
    _operationTimer?.cancel();
    setState(() {
      _operation = operation;
      _cancelPending = false;
    });
    if (!operation.running) {
      _handleTerminalOperation(operation);
      return;
    }
    _operationTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      unawaited(_pollOperation());
    });
  }

  Future<void> _pollOperation() async {
    final current = _operation;
    if (current == null || !current.running) return;
    try {
      final operation = await _actions.poll(current.opId);
      if (!mounted) return;
      setState(() => _operation = operation);
      if (!operation.running) _handleTerminalOperation(operation);
    } catch (_) {
      // 轮询失败不伪造结果：保持进行中，下一 tick 重试。
    }
  }

  void _handleTerminalOperation(PluginOperation operation) {
    _operationTimer?.cancel();
    // issue #174：清单重拉只改清单里的 `version`，scan 里旧结果的 `latest` 还在，
    // 行渲染同时看两者 → 升级成功后仍显示「可更新 vX」。
    // 这里**只**让该插件的扫描结果失效（其他插件的结果继续有效，不必重扫）：
    //   - 成功：版本/可更新状态确实变了；
    //   - 结果未知（outcomeUnknown）：可能已改，不能继续声称「可更新」。
    // 失败且已回滚/未变更时版本未变，保留原结果（不制造无谓的「未扫描」态）。
    if (operation.succeeded || operation.outcomeUnknown) {
      _invalidateScanResult(operation.name);
    }
    // 安装/升级成功或回滚后都重拉清单：版本/健康/能力以宿主为准。
    unawaited(_refresh());
    unawaited((widget.refreshAll ?? widget.store.refreshAll)());
  }

  /// issue #174：让单个插件的批量检查结果失效（同时作废其在飞结果）。
  void _invalidateScanResult(String name) {
    if (name.isEmpty) return;
    _scanner?.invalidate([name]);
    final next = _scan.withoutResult(name);
    if (identical(next, _scan)) return;
    setState(() => _scan = next);
  }

  Future<void> _cancelOperation() async {
    final operation = _operation;
    if (operation == null || !operation.running || _cancelPending) return;
    setState(() => _cancelPending = true);
    try {
      await _actions.cancel(operation.opId);
    } catch (e) {
      if (!mounted) return;
      final code = e is ApiException ? (e.code ?? '') : '';
      setState(() => _actionError = pluginOperationErrorText(code));
    } finally {
      if (mounted) setState(() => _cancelPending = false);
    }
  }

  Widget? _buildCurrentUpgradeCard(BuildContext context) {
    final view = _currentUpgrade;
    if (view == null) return null;
    return _CurrentPluginUpgradeCard(
      view: view,
      restartSupported: _inventory?.host.restartSupported == true,
      restartPending: _restartPending,
      restartError: _restartError,
      focusNode: _currentUpgradeCardFocus,
      onStop: _requestStopCurrentUpgrade,
      onClose: _dismissCurrentUpgrade,
      onRestart: _restartHost,
      refreshError: _error,
    );
  }

  Widget _buildBody(BuildContext context) {
    final inventory = _inventory;
    if (_loading && inventory == null) return const _CenterLoading();
    if (inventory == null) {
      return _FailureState(
        message: _error ?? L10n.t('读取失败', 'Failed to load'),
        onRetry: _refresh,
      );
    }
    if (!inventory.supported && inventory.plugins.isEmpty) {
      return _UnsupportedState(
        onRetry: _refresh,
        error: _error,
        loading: _loading,
      );
    }
    return _buildList(context, inventory);
  }

  Widget _buildList(BuildContext context, PluginInventory inventory) {
    final partial = inventory.isPartial;
    // 三 Tab 只在宿主**每一行**都给了 category 时启用；否则退回原来的单列表。
    final categorized = inventory.hasCategories;
    final selectedTab = _tab;
    final list = ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 24),
        children: [
          _HostContextCard(store: widget.store, host: inventory.host),
          if (_operation != null && _operation!.running)
            _OperationBanner(
              operation: _operation!,
              cancelPending: _cancelPending,
              onCancel: _cancelOperation,
              canCancel:
                  _operation!.action == 'install' ||
                  _operation!.action == 'update',
            ),
          if (_operation != null && !_operation!.running)
            _OperationResultBanner(
              operation: _operation!,
              restartSupported:
                  inventory.host.restartSupported && !_restartPending,
              onRestart: _restartHost,
              restartError: _restartError,
              onDismiss: () => setState(() => _operation = null),
            ),
          if (_actionError != null)
            _InlineNotice(
              icon: Icons.error_outline,
              text: _actionError!,
              actionLabel: L10n.t('关闭', 'Dismiss'),
              onAction: () => setState(() => _actionError = null),
            ),
          if (partial)
            _InlineNotice(
              icon: Icons.info_outline,
              text: L10n.t(
                '清单不完整：宿主运行态或独立插件列表不可用，以下可能缺少条目。',
                'Incomplete list: the host runtime or standalone plugins are unavailable; some entries may be missing.',
              ),
              actionLabel: L10n.t('重试', 'Retry'),
              onAction: _refresh,
            ),
          if (_error != null && _currentUpgrade == null)
            _InlineNotice(
              icon: Icons.warning_amber_outlined,
              text: L10n.t(
                '$_error，下面可能不是最新清单',
                '$_error The list below may be stale.',
              ),
              actionLabel: L10n.t('重试', 'Retry'),
              onAction: _refresh,
            ),
          const SizedBox(height: 12),
          _OfficialPluginCardsSection(
            data: _officialCards,
            loading: _officialCardsLoading,
            failed: _officialCardsError != null,
            errorKind: _officialCardsError,
            onRetry: _loadOfficialCards,
            onOpenCard: _showOfficialCard,
          ),
          if (categorized) ...[
            if (inventory.classificationMismatch)
              PluginClassificationNotice(classification: inventory.classification),
            const SizedBox(height: 12),
            PluginCategoryTabs(
              selected: selectedTab,
              counts: {
                for (final kind in pluginCategoryOrder)
                  kind: _tabVisiblePlugins(inventory, kind).length +
                      _tabVisibleInstallable(inventory, kind).length,
              },
              onSelect: _selectTab,
            ),
            const SizedBox(height: 10),
            _searchField(context, selectedTab),
            if (selectedTab == 'experimental')
              PluginExperimentalNotice(
                tableVersion: inventory.classification.tableVersion,
              ),
            if (_scan.running || _scan.results.isNotEmpty)
              PluginUpdateScanBanner(scan: _scan, onCancel: _cancelScan),
            _hiddenToggle(context, inventory),
            ..._unclassifiedContent(context, inventory),
            ..._tabContent(context, inventory, selectedTab),
          ] else ...[
            if (inventory.supported)
              const PluginCategoryUnavailableNotice(),
            _searchField(context, ''),
            if (_scan.running || _scan.results.isNotEmpty)
              PluginUpdateScanBanner(scan: _scan, onCancel: _cancelScan),
            _hiddenToggle(context, inventory),
            ..._flatContent(context, inventory),
          ],
          const SizedBox(height: 12),
          Align(
            alignment: Alignment.centerLeft,
            child: OutlinedButton.icon(
              key: const ValueKey('plugin-third-party-settings'),
              onPressed: _openThirdPartySettings,
              icon: const Icon(Icons.tune, size: 18),
              label: Text(
                L10n.t(
                  '第三方插件设置（schema 字段）',
                  'Third-party plugin settings (schema fields)',
                ),
              ),
            ),
          ),
          const SizedBox(height: 18),
          Text(
            L10n.t(
              '仅显示当前电脑上的插件。安装/升级只使用电脑端已配置的渠道（可在安装时选择本次来源）；失败会自动回滚。',
              'Only plugins on this computer are shown. Install/update use configured desktop sources '
                  '(the source can be chosen per installation); a failure rolls back automatically.',
            ),
            style: TextStyle(
              fontSize: 11.5,
              height: 1.45,
              color: DshColors.ink3(context),
            ),
          ),
        ],
      );
    // #279：当前插件升级等待/结果期间禁用下拉刷新（保留滚动与其它内容）。
    return _currentUpgradeActive
        ? list
        : RefreshIndicator(onRefresh: _refresh, child: list);
  }

  /// 某 Tab 下（过滤搜索/HIDDEN 后）的已安装行。
  List<PluginInfo> _tabVisiblePlugins(PluginInventory inventory, String kind) {
    final query = _search.trim().toLowerCase();
    return inventory
        .pluginsFor(kind, showHidden: _showHidden)
        .where((p) => _matchesQuery(p, query))
        .toList();
  }

  List<PluginInstallable> _tabVisibleInstallable(
    PluginInventory inventory,
    String kind,
  ) {
    final query = _search.trim().toLowerCase();
    return inventory
        .installableFor(kind, showHidden: _showHidden)
        .where((i) => _matchesInstallableQuery(i, query))
        .toList();
  }

  /// 本地搜索：标题/描述/包名（与 ADR 0037 的已安装搜索口径一致）。
  bool _matchesQuery(PluginInfo plugin, String query) {
    if (query.isEmpty) return true;
    final title = plugin.displayName.toLowerCase();
    final package = plugin.packageName.toLowerCase();
    final name = plugin.name.toLowerCase();
    return title.contains(query) || package.contains(query) || name.contains(query);
  }

  bool _matchesInstallableQuery(PluginInstallable item, String query) {
    if (query.isEmpty) return true;
    return item.displayName.toLowerCase().contains(query) ||
        item.packageName.toLowerCase().contains(query) ||
        item.name.toLowerCase().contains(query);
  }

  void _selectTab(String kind) {
    setState(() {
      _tab = kind;
      _search = '';
      _searchController.clear();
    });
  }

  Widget _searchField(BuildContext context, String kind) {
    return TextField(
      key: const ValueKey('plugin-search'),
      controller: _searchController,
      onChanged: (value) => setState(() => _search = value),
      decoration: InputDecoration(
        isDense: true,
        hintText: kind.isEmpty
            ? L10n.t('搜索插件', 'Search plugins')
            : pluginSearchHint(kind),
        prefixIcon: const Icon(Icons.search, size: 18),
        suffixIcon: _search.isEmpty
            ? null
            : IconButton(
                tooltip: L10n.t('清除搜索', 'Clear search'),
                icon: const Icon(Icons.close, size: 16),
                onPressed: () => setState(() {
                  _search = '';
                  _searchController.clear();
                }),
              ),
      ),
    );
  }

  Widget _hiddenToggle(BuildContext context, PluginInventory inventory) {
    final hiddenCount = inventory.plugins.where((p) => p.hidden).length;
    if (hiddenCount == 0) return const SizedBox.shrink();
    return Align(
      alignment: Alignment.centerLeft,
      child: PluginHiddenToggle(
        value: _showHidden,
        hiddenCount: hiddenCount,
        onChanged: (value) => setState(() => _showHidden = value),
      ),
    );
  }

  List<Widget> _tabContent(
    BuildContext context,
    PluginInventory inventory,
    String kind,
  ) {
    final plugins = _tabVisiblePlugins(inventory, kind);
    final installable = _tabVisibleInstallable(inventory, kind);
    final searching = _search.trim().isNotEmpty;
    final widgets = <Widget>[const SizedBox(height: 4)];
    if (plugins.isEmpty && installable.isEmpty) {
      widgets.add(
        _tabEmptyState(
          context,
          searching
              ? L10n.t('没有匹配的插件', 'No matching plugins')
              : pluginTabEmptyText(kind),
          searching: searching,
        ),
      );
      return widgets;
    }
    if (plugins.isEmpty) {
      if (!searching) {
        widgets.add(_tabEmptyState(context, pluginTabEmptyText(kind)));
      }
    } else {
      widgets.add(
        _SectionTitle(
          title: L10n.t('已安装', 'Installed'),
          count: plugins.length,
        ),
      );
      for (final plugin in plugins) {
        widgets.add(
          _PluginRow(
            plugin: plugin,
            actions: _actions,
            onUpgrade: _startUpgrade,
            onToggle: _startToggle,
            onUninstall: _startUninstall,
            scanResult: _scan.results[plugin.name],
            onRetryScan: _rescanOne,
            currentUpgradeWaiting: _currentUpgradeActive,
          ),
        );
      }
    }
    if (installable.isNotEmpty) {
      widgets.add(const SizedBox(height: 18));
      widgets.add(
        _SectionTitle(
          title: L10n.t('可安装', 'Available'),
          count: installable.length,
        ),
      );
      for (final item in installable) {
        widgets.add(
          _InstallableRow(item: item, onInstall: () => _startInstall(item)),
        );
      }
    } else if (!searching && plugins.isNotEmpty) {
      widgets.add(const SizedBox(height: 10));
      widgets.add(
        Text(
          pluginTabNoInstallableText(kind),
          style: TextStyle(
            fontSize: 11.5,
            height: 1.4,
            color: DshColors.ink3(context),
          ),
        ),
      );
    }
    return widgets;
  }

  /// 独立配置条目（category=unclassified）不属于内置/实验性/自定义三 Tab，
  /// 单独列在三 Tab 之上，避免 entry 级启停入口不可见；不重算/猜测分类。
  List<Widget> _unclassifiedContent(
    BuildContext context,
    PluginInventory inventory,
  ) {
    final query = _search.trim().toLowerCase();
    final plugins = inventory
        .visiblePlugins(showHidden: _showHidden)
        .where((p) => p.category.isUnclassified)
        .where((p) => _matchesQuery(p, query))
        .toList();
    if (plugins.isEmpty) return const [];
    return [
      _SectionTitle(
        title: L10n.t('独立配置条目', 'Configured entries'),
        count: plugins.length,
      ),
      for (final plugin in plugins)
        _PluginRow(
          plugin: plugin,
          actions: _actions,
          onUpgrade: _startUpgrade,
          onToggle: _startToggle,
          onUninstall: _startUninstall,
          scanResult: _scan.results[plugin.name],
          onRetryScan: _rescanOne,
          currentUpgradeWaiting: _currentUpgradeActive,
        ),
    ];
  }

  List<Widget> _flatContent(BuildContext context, PluginInventory inventory) {
    final query = _search.trim().toLowerCase();
    final plugins = inventory
        .visiblePlugins(showHidden: _showHidden)
        .where((p) => _matchesQuery(p, query))
        .toList();
    final installable = inventory.installable
        .where((i) => _showHidden || !i.hidden)
        .where((i) => _matchesInstallableQuery(i, query))
        .toList();
    final searching = query.isNotEmpty;
    final widgets = <Widget>[const SizedBox(height: 16)];
    if (plugins.isEmpty && installable.isEmpty && searching) {
      widgets.add(_tabEmptyState(context, L10n.t('没有匹配的插件', 'No matching plugins'), searching: true));
      return widgets;
    }
    widgets.add(
      _SectionTitle(
        title: inventory.hasCategories
            ? L10n.t('已安装插件', 'Installed plugins')
            : L10n.t('已安装（未分类）', 'Installed (unclassified)'),
        count: plugins.length,
      ),
    );
    if (plugins.isEmpty) {
      widgets.add(_EmptyState(onRetry: _refresh));
    } else {
      for (final plugin in plugins) {
        widgets.add(
          _PluginRow(
            plugin: plugin,
            actions: _actions,
            onUpgrade: _startUpgrade,
            onToggle: _startToggle,
            onUninstall: _startUninstall,
            scanResult: _scan.results[plugin.name],
            onRetryScan: _rescanOne,
            currentUpgradeWaiting: _currentUpgradeActive,
          ),
        );
      }
    }
    if (installable.isNotEmpty) {
      widgets.add(const SizedBox(height: 18));
      widgets.add(
        _SectionTitle(
          title: L10n.t('可安装（配置渠道）', 'Available (configured source)'),
          count: installable.length,
        ),
      );
      for (final item in installable) {
        widgets.add(
          _InstallableRow(item: item, onInstall: () => _startInstall(item)),
        );
      }
    }
    return widgets;
  }

  Widget _tabEmptyState(
    BuildContext context,
    String text, {
    bool searching = false,
  }) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 26),
    child: Column(
      children: [
        Icon(
          searching ? Icons.search_off : Icons.extension_off_outlined,
          size: 26,
          color: DshColors.ink2(context),
        ),
        const SizedBox(height: 8),
        Text(
          text,
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 12.5, color: DshColors.ink3(context)),
        ),
        if (searching) ...[
          const SizedBox(height: 6),
          TextButton(
            onPressed: () => setState(() {
              _search = '';
              _searchController.clear();
            }),
            child: Text(L10n.t('清除搜索', 'Clear search')),
          ),
        ],
      ],
    ),
  );
}

class _CenterLoading extends StatelessWidget {
  const _CenterLoading();
  @override
  Widget build(BuildContext context) => const Center(
    child: SizedBox(
      width: 24,
      height: 24,
      child: CircularProgressIndicator(strokeWidth: 2),
    ),
  );
}


class _CurrentPluginUpgradeCard extends StatelessWidget {
  final CurrentPluginUpgradeView view;
  final bool restartSupported;
  final bool restartPending;
  final String? restartError;
  final String? refreshError;
  final FocusNode focusNode;
  final VoidCallback onStop;
  final VoidCallback onClose;
  final VoidCallback onRestart;

  const _CurrentPluginUpgradeCard({
    required this.view,
    required this.restartSupported,
    required this.restartPending,
    required this.restartError,
    this.refreshError,
    required this.focusNode,
    required this.onStop,
    required this.onClose,
    required this.onRestart,
  });

  String _stageLabel() => switch (view.stage) {
    CurrentPluginUpgradeStage.submitting => L10n.t('提交中', 'Submitting'),
    CurrentPluginUpgradeStage.stillOnline => L10n.t(
      '仍在线，尚未观察到断开',
      'Still online; no disconnect observed',
    ),
    CurrentPluginUpgradeStage.disconnected => L10n.t(
      '已断开，等待重连',
      'Disconnected; waiting to reconnect',
    ),
    CurrentPluginUpgradeStage.reconnected => L10n.t(
      '已重连，核对运行版本',
      'Reconnected; verifying the running version',
    ),
    CurrentPluginUpgradeStage.restartWaiting => L10n.t(
      '等待重启',
      'Waiting for restart',
    ),
  };

  String _title() {
    return switch (view.result) {
      null => L10n.t(
        '正在升级当前连接插件',
        'Updating the current-connection plugin',
      ),
      CurrentPluginUpgradeResult.success => L10n.t(
        '升级成功',
        'Update succeeded',
      ),
      CurrentPluginUpgradeResult.versionMismatch => L10n.t(
        '升级未达到目标',
        'Update did not reach the target',
      ),
      CurrentPluginUpgradeResult.operationFailed => L10n.t(
        '升级操作未成功',
        'Update operation did not succeed',
      ),
      CurrentPluginUpgradeResult.requestRejected => L10n.t(
        '升级未开始',
        'Update not started',
      ),
      CurrentPluginUpgradeResult.baselineFailed => L10n.t(
        '升级未开始',
        'Update not started',
      ),
      CurrentPluginUpgradeResult.alreadyAtTarget => L10n.t(
        '无需升级',
        'No update needed',
      ),
      CurrentPluginUpgradeResult.needsRestart => L10n.t(
        '需要重启电脑端',
        'Desktop restart required',
      ),
      CurrentPluginUpgradeResult.timeout => L10n.t(
        '未能确认升级结果',
        'Update result unconfirmed',
      ),
      CurrentPluginUpgradeResult.cancelled => L10n.t(
        '已停止等待',
        'Stopped waiting',
      ),
      CurrentPluginUpgradeResult.connectionChanged => L10n.t(
        '连接已切换',
        'Connection changed',
      ),
      CurrentPluginUpgradeResult.authInvalid => L10n.t(
        '无法验证升级结果',
        'Could not verify the update',
      ),
    };
  }

  IconData _icon() {
    return switch (view.result) {
      null => Icons.system_update_alt,
      CurrentPluginUpgradeResult.success => Icons.check_circle_outline,
      CurrentPluginUpgradeResult.versionMismatch ||
      CurrentPluginUpgradeResult.operationFailed ||
      CurrentPluginUpgradeResult.requestRejected => Icons.error_outline,
      CurrentPluginUpgradeResult.needsRestart => Icons.restart_alt,
      CurrentPluginUpgradeResult.alreadyAtTarget => Icons.info_outline,
      _ => Icons.info_outline,
    };
  }

  Color _tone(BuildContext context) {
    if (view.result == null) return DshColors.brand(context);
    return switch (view.result!) {
      CurrentPluginUpgradeResult.success => DshColors.ok(context),
      CurrentPluginUpgradeResult.versionMismatch ||
      CurrentPluginUpgradeResult.operationFailed ||
      CurrentPluginUpgradeResult.requestRejected => DshColors.danger(context),
      CurrentPluginUpgradeResult.needsRestart => DshColors.warn(context),
      _ => DshColors.ink2(context),
    };
  }

  String _displayVersion(String value) =>
      value.trim().isEmpty ? L10n.t('未知版本', 'unknown') : value.trim();

  List<String> _lines() {
    final result = view.result;
    final target = view.targetVersion;
    final actual = _displayVersion(view.actualVersion);
    final errorText = view.errorCode.trim().isEmpty
        ? ''
        : pluginOperationErrorText(view.errorCode);
    final lines = <String>[];
    if (result == null) {
      lines.add(
        L10n.t(
          '每 10 秒检测重连；重连后核对运行版本（目标 v$target）。',
          'Checking for reconnection every 10 seconds and verifying the running version (target v$target).',
        ),
      );
      if (view.stage == CurrentPluginUpgradeStage.disconnected) {
        lines.add(
          L10n.t(
            '连接暂时中断，正在等待重连并核对版本…',
            'Connection interrupted; waiting to reconnect and verify the running version…',
          ),
        );
      } else if (view.stage == CurrentPluginUpgradeStage.reconnected) {
        lines.add(
          L10n.t(
            '已重新连接，但当前插件仍在运行旧实例；继续等待…',
            'Reconnected, but the plugin is still running the old instance; continuing to wait…',
          ),
        );
      }
      return lines;
    }
    switch (result) {
      case CurrentPluginUpgradeResult.success:
        lines.add(
          L10n.t(
            '版本核对通过：当前运行版本为 v$target。',
            'Version verified: running v$target.',
          ),
        );
      case CurrentPluginUpgradeResult.versionMismatch:
        lines.add(
          L10n.t(
            '当前运行版本为 v$actual，目标版本为 v$target。可关闭本卡后在插件详情重试，或到电脑端 DSH 插件页核对。',
            'The running version is v$actual; target is v$target. Dismiss this card to retry from the plugin details, or check the desktop DSH Plugins page.',
          ),
        );
      case CurrentPluginUpgradeResult.operationFailed:
        lines.add(
          L10n.t(
            '电脑端升级操作未成功${errorText.isEmpty ? '' : '（$errorText）'}；当前运行版本为 v$actual，目标版本为 v$target。未确认已回滚，请在电脑端核对。',
            'The desktop update operation did not succeed${errorText.isEmpty ? '' : ' ($errorText)'}; the running version is v$actual, target is v$target. Rollback is not confirmed; verify on the desktop.',
          ),
        );
      case CurrentPluginUpgradeResult.requestRejected:
        lines.add(
          L10n.t(
            '升级未开始：${view.errorCode.trim().isEmpty ? '电脑端拒绝了升级请求' : errorText}',
            'Update not started: ${view.errorCode.trim().isEmpty ? 'the desktop refused the update request' : errorText}',
          ),
        );
      case CurrentPluginUpgradeResult.baselineFailed:
        lines.add(
          L10n.t(
            '未能读取当前连接插件版本，未开始升级。',
            'Could not read the current-connection plugin version; the update was not started.',
          ),
        );
      case CurrentPluginUpgradeResult.alreadyAtTarget:
        lines.add(
          L10n.t(
            '当前已运行目标版本 v$target，无需升级。',
            'Already running the target version v$target; no update needed.',
          ),
        );
      case CurrentPluginUpgradeResult.needsRestart:
        lines.add(
          L10n.t(
            '新版本 v$target 已安装，当前仍运行 v$actual；需要重启电脑端 DSH 后生效。',
            'The new version v$target is installed, while v$actual is still running; restart the desktop DSH to apply it.',
          ),
        );
        if (view.active) {
          lines.add(
            L10n.t(
              '重启后会继续每 10 秒检测运行版本；只有运行版本达到 v$target 才算成功。',
              'After restart, the app keeps checking the running version every 10 seconds; only reaching v$target counts as success.',
            ),
          );
        } else {
          lines.add(
            L10n.t(
              '等待已结束，仍未能确认重启后的运行版本；请重启电脑端 DSH 后在插件页刷新核对。',
              'Waiting has ended without confirming the restarted running version; restart the desktop DSH and refresh the plugin page to verify.',
            ),
          );
        }
      case CurrentPluginUpgradeResult.timeout:
        lines.add(
          L10n.t(
            '等待超时，未能确认升级结果。升级可能仍在电脑端进行；请关闭本卡后刷新插件页，或在电脑端 DSH 插件页核对。',
            'Timed out without confirming the update result. The update may still be running on the desktop; dismiss this card and refresh the plugin page, or check the desktop DSH Plugins page.',
          ),
        );
        if (view.timeoutInstalledHint) {
          lines.add(
            L10n.t(
              '插件清单显示已安装 v$target，但当前运行版本仍为 v$actual；新版本可能已安装，需重启 DSH 后在插件页刷新核对。',
              'The plugin list shows v$target installed while v$actual is still running; the new version may be installed — restart DSH and refresh the plugin page to verify.',
            ),
          );
        }
      case CurrentPluginUpgradeResult.cancelled:
        lines.add(
          L10n.t(
            '已停止等待；升级可能仍在电脑端进行。请关闭本卡后刷新插件页，或在电脑端 DSH 插件页核对。',
            'Stopped waiting; the desktop update may still be running. Dismiss this card and refresh the plugin page, or check the desktop DSH Plugins page.',
          ),
        );
      case CurrentPluginUpgradeResult.connectionChanged:
        lines.add(
          L10n.t(
            '连接已切换，已停止等待本次升级结果；请在当前连接刷新核对。',
            'The connection changed; stopped waiting for this update. Refresh on the current connection to verify.',
          ),
        );
      case CurrentPluginUpgradeResult.authInvalid:
        lines.add(
          L10n.t(
            '当前连接认证失效，请重新连接后核对。',
            'Authentication for the current connection failed; reconnect and verify.',
          ),
        );
    }
    return lines;
  }

  @override
  Widget build(BuildContext context) {
    final tone = _tone(context);
    final active = view.active;
    final needsRestart = view.result == CurrentPluginUpgradeResult.needsRestart;
    final ink2 = DshColors.ink2(context);
    final liveLabel = active ? '${_title()} · ${_stageLabel()}' : _title();
    return Focus(
      focusNode: focusNode,
      child: Container(
        key: const ValueKey('current-upgrade-card'),
        padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
        decoration: BoxDecoration(
          color: DshColors.surface(context),
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: tone.withValues(alpha: 0.55)),
        ),
        child: ConstrainedBox(
            constraints: BoxConstraints(
              maxHeight: MediaQuery.sizeOf(context).height * 0.42,
            ),
            child: SingleChildScrollView(
              padding: const EdgeInsets.only(right: 4),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Icon(_icon(), size: 18, color: tone),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Semantics(
                          liveRegion: true,
                          header: true,
                          label: liveLabel,
                          child: ExcludeSemantics(
                            child: Text(
                              _title(),
                              style: const TextStyle(
                                fontSize: 13.5,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ),
                        ),
                      ),
                      if (!active)
                        IconButton(
                          key: const ValueKey('current-upgrade-close'),
                          tooltip: L10n.t('关闭', 'Dismiss'),
                          constraints: const BoxConstraints(
                            minWidth: 48,
                            minHeight: 48,
                          ),
                          padding: EdgeInsets.zero,
                          icon: const Icon(Icons.close, size: 18),
                          onPressed: onClose,
                        )
                      else
                        const SizedBox(width: 8),
                    ],
                  ),
                  for (final line in _lines())
                    Padding(
                      padding: const EdgeInsets.only(top: 4, left: 26),
                      child: Text(
                        line,
                        style: TextStyle(fontSize: 12, height: 1.4, color: ink2),
                      ),
                    ),
                  if (active)
                    Padding(
                      padding: const EdgeInsets.only(top: 6, left: 26),
                      child: ExcludeSemantics(
                        child: Text(
                          L10n.t(
                            '阶段：${_stageLabel()} · 已等待 ${view.elapsed.inSeconds} 秒',
                            'Stage: ${_stageLabel()} · Waited ${view.elapsed.inSeconds}s',
                          ),
                          style: TextStyle(fontSize: 11.5, color: ink2),
                        ),
                      ),
                    ),
                  if (!active && refreshError != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 4, left: 26),
                      child: Text(
                        L10n.t(
                          '刷新清单失败：$refreshError。已核对结果以本卡为准。',
                          'Refreshing the plugin list failed: $refreshError. The verified result above still stands.',
                        ),
                        style: TextStyle(
                          fontSize: 11.5,
                          height: 1.4,
                          color: DshColors.danger(context),
                        ),
                      ),
                    ),
                  if (needsRestart) ...[
                    Padding(
                      padding: const EdgeInsets.only(top: 6, left: 16),
                      child: restartSupported
                          ? OutlinedButton(
                              key: const ValueKey('current-upgrade-restart'),
                              style: OutlinedButton.styleFrom(
                                minimumSize: const Size(48, 48),
                              ),
                              onPressed: restartPending ? null : onRestart,
                              child: Text(
                                restartPending
                                    ? L10n.t('正在重启…', 'Restarting…')
                                    : L10n.t('重启电脑端', 'Restart desktop'),
                              ),
                            )
                          : Text(
                              L10n.t(
                                '请在电脑端手动重启 DSH；重启后继续等待版本核对。',
                                'Restart DSH manually on the desktop; version verification continues afterwards.',
                              ),
                              style: TextStyle(fontSize: 12, color: ink2),
                            ),
                    ),
                    if (restartError != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 4, left: 26),
                        child: Text(
                          restartError!,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: DshColors.danger(context),
                          ),
                        ),
                      ),
                  ],
                  if (active) ...[
                    Padding(
                      padding: const EdgeInsets.only(top: 6, left: 16),
                      child: TextButton(
                        key: const ValueKey('current-upgrade-stop'),
                        style: TextButton.styleFrom(
                          minimumSize: const Size(48, 48),
                        ),
                        onPressed: onStop,
                        child: Text(
                          needsRestart
                              ? L10n.t('稍后', 'Later')
                              : L10n.t('停止等待', 'Stop waiting'),
                        ),
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.only(left: 26),
                      child: Text(
                        L10n.t(
                          '只停止本页检测，不取消电脑端升级；升级可能仍在电脑端进行。',
                          'Stops checking on this page only; the desktop update may still be running.',
                        ),
                        style: TextStyle(fontSize: 11.5, color: ink2),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
    );
  }
}

class _OperationBanner extends StatelessWidget {
  final PluginOperation operation;
  final bool cancelPending;
  final VoidCallback onCancel;
  final bool canCancel;
  const _OperationBanner({
    required this.operation,
    required this.cancelPending,
    required this.onCancel,
    required this.canCancel,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(top: 10),
      padding: const EdgeInsets.fromLTRB(12, 10, 10, 10),
      decoration: BoxDecoration(
        color: DshColors.brandSoft(context),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const SizedBox(
                width: 14,
                height: 14,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  switch (operation.action) {
                    'update' => L10n.t(
                      '正在升级 ${operation.name}…',
                      'Updating ${operation.name}…',
                    ),
                    'uninstall' => L10n.t(
                      '正在卸载 ${operation.name}…',
                      'Removing ${operation.name}…',
                    ),
                    'toggle' =>
                      operation.targetVersion == 'on'
                          ? L10n.t(
                              '正在启用 ${operation.name}…',
                              'Enabling ${operation.name}…',
                            )
                          : L10n.t(
                              '正在停用 ${operation.name}…',
                              'Disabling ${operation.name}…',
                            ),
                    _ => L10n.t(
                      '正在安装 ${operation.name}…',
                      'Installing ${operation.name}…',
                    ),
                  },
                  style: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              if (canCancel)
                TextButton(
                  onPressed: cancelPending ? null : onCancel,
                  child: Text(L10n.t('取消', 'Cancel')),
                ),
            ],
          ),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              for (final step in operation.steps)
                _OperationStepChip(step: step),
            ],
          ),
        ],
      ),
    );
  }
}

class _OperationStepChip extends StatelessWidget {
  final PluginOperationStep step;
  const _OperationStepChip({required this.step});

  @override
  Widget build(BuildContext context) {
    final color = switch (step.state) {
      'done' => DshColors.ok(context),
      'running' => DshColors.brand(context),
      'failed' => DshColors.danger(context),
      _ => DshColors.ink3(context),
    };
    final icon = switch (step.state) {
      'done' => Icons.check_circle_outline,
      'running' => Icons.radio_button_checked,
      'failed' => Icons.error_outline,
      'skipped' => Icons.remove_circle_outline,
      _ => Icons.circle_outlined,
    };
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(icon, size: 12, color: color),
        const SizedBox(width: 3),
        Text(
          pluginStepLabel(step.key),
          style: TextStyle(fontSize: 11, color: color),
        ),
      ],
    );
  }
}

class _OperationResultBanner extends StatelessWidget {
  final PluginOperation operation;
  final bool restartSupported;
  final VoidCallback onRestart;
  final String? restartError;
  final VoidCallback onDismiss;
  const _OperationResultBanner({
    required this.operation,
    required this.restartSupported,
    required this.onRestart,
    required this.restartError,
    required this.onDismiss,
  });

  String _message() {
    if (operation.wasCancelled) {
      return L10n.t('已取消，未留下半安装', 'Cancelled; no partial installation remains');
    }
    if (operation.overridden) {
      return L10n.t(
        '已保存但被更高优先级覆盖，未生效',
        'Saved but overridden by a higher-priority setting; not applied',
      );
    }
    if (operation.succeeded) {
      final version = operation.version.isEmpty ? '' : ' v${operation.version}';
      final base = switch (operation.action) {
        'update' => L10n.t('升级完成$version', 'Updated$version'),
        'uninstall' => L10n.t(
          '已卸载 ${operation.name}',
          'Removed ${operation.name}',
        ),
        'toggle' =>
          operation.targetVersion == 'on'
              ? L10n.t('已启用 ${operation.name}', 'Enabled ${operation.name}')
              : L10n.t('已停用 ${operation.name}', 'Disabled ${operation.name}'),
        _ => L10n.t('安装完成$version', 'Installed$version'),
      };
      return operation.restartRequired
          ? L10n.t(
              '$base，需要重启电脑端宿主后生效（请在电脑端重启 DSH）',
              '$base; restart the desktop DSH host to apply it',
            )
          : base;
    }
    if (operation.outcomeUnknown) {
      return operation.action == 'uninstall'
          ? L10n.t(
              '卸载失败，是否留下半卸载未知；请刷新清单核对，必要时在电脑端检查',
              'Removal failed; a partial removal cannot be ruled out. Refresh and verify on the desktop.',
            )
          : L10n.t(
              '操作失败，结果未知；请刷新清单核对，必要时在电脑端检查',
              'Operation failed with an unknown outcome; refresh and verify on the desktop',
            );
    }
    if (operation.rollbackFailed) {
      return L10n.t(
        '升级失败，自动恢复旧版本也失败；请在电脑端检查插件状态',
        'Update failed and restoring the previous version also failed; check on the desktop',
      );
    }
    if (operation.rolledBack) {
      return operation.action == 'update'
          ? L10n.t(
              '升级失败，已自动恢复到 ${operation.fromVersion.isEmpty ? '旧版本' : 'v${operation.fromVersion}'}',
              'Update failed; restored ${operation.fromVersion.isEmpty ? 'the previous version' : 'v${operation.fromVersion}'}',
            )
          : L10n.t(
              '安装失败，已自动回滚，未留下半安装',
              'Install failed; rolled back with no partial installation',
            );
    }
    if (operation.unchanged) {
      return operation.action == 'toggle'
          ? L10n.t('启停失败，插件状态未变更', 'Toggle failed; plugin state is unchanged')
          : L10n.t(
              '升级失败，旧版本未变更',
              'Update failed; the previous version is unchanged',
            );
    }
    return L10n.t(
      '操作失败${operation.errorCode.isEmpty ? '' : '（${operation.errorCode}）'}',
      'Operation failed${operation.errorCode.isEmpty ? '' : ' (${operation.errorCode})'}',
    );
  }

  @override
  Widget build(BuildContext context) {
    final ok = operation.succeeded;
    final overridden = operation.overridden;
    final color = ok
        ? (operation.restartRequired
              ? DshColors.warn(context)
              : DshColors.ok(context))
        : overridden
            ? DshColors.warn(context)
            : DshColors.danger(context);
    return Container(
      margin: const EdgeInsets.only(top: 10),
      padding: const EdgeInsets.fromLTRB(12, 8, 4, 8),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: color.withValues(alpha: 0.5)),
      ),
      child: Row(
        children: [
          Icon(
            ok
                ? (operation.restartRequired
                      ? Icons.info_outline
                      : Icons.check_circle_outline)
                : overridden
                    ? Icons.info_outline
                    : Icons.error_outline,
            size: 17,
            color: color,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  _message(),
                  style: TextStyle(
                    fontSize: 12,
                    height: 1.4,
                    color: DshColors.ink2(context),
                  ),
                ),
                if (operation.restartRequired && restartSupported)
                  Padding(
                    padding: const EdgeInsets.only(top: 6),
                    child: OutlinedButton(
                      onPressed: onRestart,
                      child: Text(L10n.t('重启电脑端', 'Restart desktop')),
                    ),
                  ),
                if (restartError != null)
                  Text(
                    restartError!,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: DshColors.danger(context),
                    ),
                  ),
              ],
            ),
          ),
          IconButton(
            tooltip: L10n.t('关闭', 'Dismiss'),
            icon: const Icon(Icons.close, size: 16),
            onPressed: onDismiss,
          ),
        ],
      ),
    );
  }
}

class _InstallableRow extends StatelessWidget {
  final PluginInstallable item;
  final VoidCallback onInstall;
  const _InstallableRow({required this.item, required this.onInstall});

  @override
  Widget build(BuildContext context) {
    final version = item.version.isEmpty ? '' : 'v${item.version}';
    return Semantics(
      container: true,
      label: '${item.displayName}${version.isEmpty ? '' : '，$version'}，可安装',
      child: ExcludeSemantics(
        child: Container(
          constraints: const BoxConstraints(minHeight: 60),
          padding: const EdgeInsets.symmetric(vertical: 8),
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: DshColors.line(context))),
          ),
          child: Row(
            children: [
              Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  color: DshColors.brandSoft(context),
                  borderRadius: BorderRadius.circular(9),
                ),
                child: Icon(
                  Icons.download_outlined,
                  size: 18,
                  color: DshColors.brand(context),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.displayName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${item.name}${version.isEmpty ? '' : ' · $version'} · ${item.source.displayLabel}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: DshColors.ink3(context),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 6),
              TextButton(
                onPressed: onInstall,
                style: TextButton.styleFrom(minimumSize: const Size(44, 44)),
                child: Text(L10n.t('安装', 'Install')),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String pluginManagementReasonText(String code) {
  return switch (code.trim()) {
    '' || 'management-required' => L10n.t(
      '插件管理所需，不能停用或卸载',
      'Required for plugin management; cannot be disabled or removed',
    ),
    'not-removable' => L10n.t('当前插件不可卸载', 'This plugin cannot be removed'),
    'unaddressable' => L10n.t(
      '当前插件无法通过配置管理',
      'This plugin cannot be managed here',
    ),
    'entry-managed-desktop' => L10n.t(
      '独立配置条目请在电脑端管理',
      'Manage this standalone entry on the desktop',
    ),
    'permission' => L10n.t('没有写入权限', 'No write permission'),
    'stop-profile' => L10n.t(
      '需要先停止 profile',
      'The profile must be stopped first',
    ),
    'bundle-in-use' => L10n.t('插件正在使用中', 'The plugin is in use'),
    'stale-approval' => L10n.t('安装脚本授权已过期', 'Install approval has expired'),
    _ =>
      code.trim().isEmpty
          ? L10n.t('当前电脑端不支持该操作', 'This desktop does not support the operation')
          : code.trim(),
  };
}

class _PluginDetailSheet extends StatefulWidget {
  final PluginInfo plugin;
  final PluginInventoryActions actions;
  final Future<void> Function(PluginInfo plugin, PluginVersionInfo version)
  onUpgrade;
  final Future<void> Function(PluginInfo plugin, bool enabled) onToggle;
  final Future<void> Function(PluginInfo plugin) onUninstall;

  /// issue #174：列表侧「检查全部更新」已拿到的该插件结果（未扫描 → null）。
  /// 传进来后详情页直接显示升级入口，不必再点一次「检查更新」。
  final PluginUpdateCheckResult? scanResult;

  /// #279：当前连接插件升级等待中时禁用其检查/升级/启停/卸载入口。
  final bool currentUpgradeWaiting;

  const _PluginDetailSheet({
    required this.plugin,
    required this.actions,
    required this.onUpgrade,
    required this.onToggle,
    required this.onUninstall,
    this.scanResult,
    this.currentUpgradeWaiting = false,
  });

  @override
  State<_PluginDetailSheet> createState() => _PluginDetailSheetState();
}

class _PluginDetailSheetState extends State<_PluginDetailSheet> {
  bool _checking = false;
  PluginVersionCheck? _check;

  /// 由列表结果回灌的初始检查（null = 该插件尚未被扫描过）。
  PluginVersionCheck? _scanSeeded;
  String? _error;

  @override
  void initState() {
    super.initState();
    _scanSeeded = pluginVersionCheckFromScan(widget.scanResult);
    _check = _scanSeeded;
  }

  /// 本次详情是否直接复用了列表侧结果（用于给用户一个来源提示）。
  bool get _reusedScan => _scanSeeded != null && identical(_check, _scanSeeded);

  Future<void> _checkUpdates() async {
    if (widget.plugin.current && widget.currentUpgradeWaiting) return;
    setState(() {
      _checking = true;
      _error = null;
    });
    try {
      final result = await widget.actions.checkVersions(widget.plugin.name);
      if (!mounted) return;
      setState(() => _check = result);
    } catch (e) {
      if (!mounted) return;
      final code = e is ApiException ? (e.code ?? '') : '';
      setState(() => _error = pluginOperationErrorText(code));
    } finally {
      if (mounted) setState(() => _checking = false);
    }
  }

  Widget _fact(BuildContext context, String label, String value) => Padding(
    padding: const EdgeInsets.only(bottom: 8),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          width: 76,
          child: Text(
            label,
            style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
          ),
        ),
        Expanded(
          child: Text(
            value,
            style: const TextStyle(fontSize: 12.5, height: 1.4),
          ),
        ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) {
    final plugin = widget.plugin;
    final currentLocked = plugin.current && widget.currentUpgradeWaiting;
    final toggleEnabled = plugin.canToggle && !currentLocked;
    final currentLegacyReadOnly = plugin.current &&
        (!plugin.canUpdate || !widget.actions.supportsCurrentUpgrade);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (plugin.version.isNotEmpty)
          _fact(context, L10n.t('版本', 'Version'), plugin.version),
        _fact(context, L10n.t('包名', 'Package'), plugin.packageName),
        _fact(context, L10n.t('来源', 'Source'), plugin.source.displayLabel),
        _fact(
          context,
          L10n.t('启用状态', 'Enablement'),
          plugin.enabled ? L10n.t('已启用', 'Enabled') : L10n.t('已停用', 'Disabled'),
        ),
        _fact(
          context,
          L10n.t('健康', 'Health'),
          plugin.health.reasonText.isEmpty
              ? plugin.health.label
              : '${plugin.health.label} · ${plugin.health.reasonText}',
        ),
        _fact(
          context,
          L10n.t('兼容性', 'Compatibility'),
          plugin.compatibility.ok
              ? L10n.t('兼容', 'Compatible')
              : plugin.compatibility.isIncompatible
              ? L10n.t(
                  '不兼容${plugin.compatibility.requirements.isEmpty ? '' : '（${plugin.compatibility.requirements}）'}',
                  'Incompatible${plugin.compatibility.requirements.isEmpty ? '' : ' (${plugin.compatibility.requirements})'}',
                )
              : L10n.t('未知（宿主未提供判定）', 'Unknown (not reported by the host)'),
        ),
        if (plugin.current)
          _fact(
            context,
            L10n.t('当前连接', 'Current connection'),
            L10n.t('是', 'Yes'),
          ),
        if (plugin.current && !currentLegacyReadOnly)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(
              L10n.t(
                '这是当前手机连接所依赖的插件；升级会先卸载它，手机连接会断开，随后自动探测重连并核对运行版本。',
                'This plugin carries the current phone connection; updating removes it first, disconnects the phone, then probes for reconnection and verifies the running version.',
              ),
              style: TextStyle(
                fontSize: 11.5,
                height: 1.4,
                color: DshColors.ink2(context),
              ),
            ),
          ),
        if (currentLocked)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(
              L10n.t(
                '当前连接插件正在升级，请等待重连与版本核对完成。',
                'The current-connection plugin is updating; wait for reconnection and version verification.',
              ),
              style: TextStyle(
                fontSize: 11.5,
                height: 1.4,
                color: DshColors.warn(context),
              ),
            ),
          ),
        const Divider(height: 18),
        Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    plugin.enabled
                        ? L10n.t('已启用', 'Enabled')
                        : L10n.t('已停用', 'Disabled'),
                    style: const TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    currentLocked
                        ? L10n.t(
                            '正在升级当前连接插件，暂不可操作',
                            'Updating the current-connection plugin; temporarily unavailable',
                          )
                        : plugin.canToggle
                        ? L10n.t(
                            '切换后由宿主事务生效',
                            'The host transaction applies the change',
                          )
                        : pluginManagementReasonText(plugin.toggleReasonCode),
                    style: TextStyle(
                      fontSize: 11.5,
                      color: toggleEnabled
                          ? DshColors.ink3(context)
                          : DshColors.ink2(context),
                    ),
                  ),
                ],
              ),
            ),
            toggleEnabled
                ? Semantics(
                    container: true,
                    toggled: plugin.enabled,
                    label: plugin.enabled
                        ? L10n.t(
                            '已启用 ${plugin.displayName}',
                            'Enabled ${plugin.displayName}',
                          )
                        : L10n.t(
                            '已停用 ${plugin.displayName}',
                            'Disabled ${plugin.displayName}',
                          ),
                    child: ExcludeSemantics(
                      child: DshSwitch(
                        value: plugin.enabled,
                        onChanged: (value) {
                          Navigator.of(context).pop();
                          unawaited(widget.onToggle(plugin, value));
                        },
                      ),
                    ),
                  )
                : Opacity(
                    opacity: 0.45,
                    child: IgnorePointer(
                      child: DshSwitch(
                        value: plugin.enabled,
                        onChanged: (_) {},
                      ),
                    ),
                  ),
          ],
        ),
        const Divider(height: 18),
        if (currentLegacyReadOnly)
          Text(
            L10n.t(
              '当前电脑端不支持在手机上升级当前连接插件，请在电脑端 DSH 插件页更新。',
              'This desktop does not support updating the current-connection plugin from the phone; update it on the desktop DSH Plugins page.',
            ),
            style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
          )
        else if (plugin.updateKind == 'git')
          Text(
            L10n.t(
              'Git 来源的插件请在电脑端升级。',
              'Update this Git-sourced plugin on the desktop.',
            ),
            style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
          )
        else if (!plugin.canUpdate)
          Text(
            L10n.t(
              '当前插件不支持手机端升级（内置或非配置渠道）。',
              'This plugin cannot be updated from the phone (built-in or not from a configured source).',
            ),
            style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
          )
        else ...[
          if (_check == null)
            OutlinedButton.icon(
              onPressed: _checking || currentLocked ? null : _checkUpdates,
              icon: _checking
                  ? const SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.system_update_alt, size: 17),
              label: Text(
                _checking
                    ? L10n.t('检查中…', 'Checking…')
                    : L10n.t('检查更新', 'Check for updates'),
              ),
            )
          else if (_check!.status == 'refused')
            Text(
              L10n.t(
                '无法检查更新：${_check!.problem}${_check!.reason.isEmpty ? '' : '（${_check!.reason}）'}',
                'Could not check for updates: ${_check!.problem}${_check!.reason.isEmpty ? '' : ' (${_check!.reason})'}',
              ),
              style: TextStyle(fontSize: 12, color: DshColors.warn(context)),
            )
          else if (_check!.usableVersions.isEmpty)
            Text(
              L10n.t('已是最新版本', 'Already up to date'),
              style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
            )
          else ...[
            // issue #174：结果来自列表侧「检查全部更新」——直接给主按钮「升级到 vX」，
            // 不再列版本清单要求二次检查（列表只记一个 latest，本来也没有更多候选）。
            if (_reusedScan) ...[
              Align(
                alignment: Alignment.centerLeft,
                child: FilledButton.icon(
                  key: const ValueKey('plugin-detail-upgrade'),
                  onPressed: currentLocked ? null : () {
                    final target = _check!.usableVersions.first;
                    Navigator.of(context).pop();
                    unawaited(widget.onUpgrade(plugin, target));
                  },
                  icon: const Icon(Icons.system_update_alt, size: 17),
                  label: Text(
                    plugin.current
                        ? L10n.t('升级并重连', 'Update and reconnect')
                        : L10n.t(
                            '升级到 v${_check!.usableVersions.first.version}',
                            'Update to v${_check!.usableVersions.first.version}',
                          ),
                  ),
                ),
              ),
              const SizedBox(height: 2),
              Text(
                L10n.t(
                  '版本来自列表的「检查全部更新」，无需再次检查。',
                  'This version came from “Check all for updates”; no extra check needed.',
                ),
                style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
              ),
            ] else
              for (final version in _check!.versions.take(6))
                Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          'v${version.version}${version.prerelease ? L10n.t('（预发布）', ' (prerelease)') : ''}',
                          style: const TextStyle(fontSize: 12.5),
                        ),
                      ),
                      if (!version.usable)
                        Expanded(
                          child: Text(
                            version.incompatibleRequirements.isEmpty
                                ? L10n.t('不可用', 'Unavailable')
                                : L10n.t(
                                    '不兼容（${version.incompatibleRequirements}）',
                                    'Incompatible (${version.incompatibleRequirements})',
                                  ),
                            style: TextStyle(
                              fontSize: 11,
                              color: DshColors.danger(context),
                            ),
                          ),
                        )
                      else
                        Flexible(
                          child: TextButton(
                            onPressed: currentLocked ? null : () {
                              Navigator.of(context).pop();
                              unawaited(widget.onUpgrade(plugin, version));
                            },
                            child: Text(
                              plugin.current
                                  ? L10n.t('升级并重连', 'Update and reconnect')
                                  : L10n.t('升级', 'Update'),
                              textAlign: TextAlign.center,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
            TextButton(
              onPressed: _checking || currentLocked ? null : _checkUpdates,
              child: Text(L10n.t('重新检查', 'Check again')),
            ),
          ],
          if (_error != null)
            Text(
              _error!,
              style: TextStyle(fontSize: 12, color: DshColors.danger(context)),
            ),
        ],
        if (!plugin.current) ...[
          const SizedBox(height: 8),
          Text(
            L10n.t(
              '仅使用电脑端已配置的渠道；失败由宿主事务处理；重启必须显式确认，绝不自动重启。',
              'Only configured desktop sources are used; the host handles failures; restarts require explicit confirmation and never happen automatically.',
            ),
            style: TextStyle(
              fontSize: 11.5,
              height: 1.4,
              color: DshColors.ink3(context),
            ),
          ),
        ],
        const SizedBox(height: 12),
        TextButton(
          onPressed: plugin.canUninstall && !currentLocked
              ? () {
                  Navigator.of(context).pop();
                  unawaited(widget.onUninstall(plugin));
                }
              : null,
          style: TextButton.styleFrom(
            foregroundColor: DshColors.danger(context),
          ),
          child: Text(
            plugin.canUninstall
                ? L10n.t('卸载插件', 'Remove plugin')
                : L10n.t(
                    '不可卸载：${pluginManagementReasonText(plugin.toggleReasonCode)}',
                    'Cannot remove: ${pluginManagementReasonText(plugin.toggleReasonCode)}',
                  ),
          ),
        ),
      ],
    );
  }
}

String _officialCardsErrorKind(Object error) {
  if (error is ApiException) {
    final msg = '${error.code ?? ''} ${error.message}'.toLowerCase();
    if (error.status == 401 || msg.contains('unauthorized') || msg.contains('owner-required')) return 'auth';
    if (error.status == 403 || msg.contains('forbidden')) return 'forbidden';
  }
  return 'error';
}

String _officialCardTitle(Map<String, dynamic> card) => switch ('${card['id'] ?? ''}') {
      'subagent' => L10n.t('子智能体', 'Subagent'),
      'web-search' => L10n.t('网页搜索与获取', 'Web search & fetch'),
      'agent-loop' => L10n.t('Agent 循环', 'Agent loop'),
      'shell' => L10n.t('终端', 'Shell'),
      'session-log' => L10n.t('会话日志', 'Session log'),
      'action-cards' => L10n.t('交互卡片', 'Action cards'),
      _ => '${card['title'] ?? ''}',
    };

String _officialCardDescription(Map<String, dynamic> card) => switch ('${card['id'] ?? ''}') {
      'subagent' => L10n.t('委派子任务并聚合结果；安全字段可改，其余只读', 'Delegate subtasks and aggregate results; safe fields are editable, others read-only'),
      'web-search' => L10n.t('网页搜索与获取；模型与 token 上限可改，凭据仅显示状态', 'Web search and fetch; model and token cap are editable, credentials show status only'),
      'agent-loop' => L10n.t('Agent 运行循环与终止条件；并发上限可改，其余只读', 'Agent loop and stopping conditions; parallel cap is editable, others read-only'),
      'shell' => L10n.t('命令执行与沙箱偏好；超时与输出上限可按真实 schema 证明修改，其余只读', 'Shell execution and sandbox preferences; timeout and output limits are editable when proven by the real schema, the rest read-only'),
      'session-log' => L10n.t('使用官方模型 API 时上传会话日志；上传开关可按证明修改', 'Session log upload when using the official model API; the upload switch is editable when proven'),
      'action-cards' => L10n.t('会话交互卡片与推荐（启用开关可改）', 'Interactive cards and recommendations in sessions (enable switch is editable)'),
      _ => '${card['description'] ?? ''}',
    };

String _officialFieldLabel(Map<String, dynamic> field) {
  final label = L10n.lang == 'en'
      ? '${field['labelEn'] ?? field['label'] ?? field['key'] ?? ''}'
      : '${field['label'] ?? field['key'] ?? ''}';
  return label.isEmpty ? '${field['key'] ?? ''}' : label;
}

String _officialFormatValue(Object? value) {
  if (value is bool) {
    return value ? L10n.t('已启用', 'Enabled') : L10n.t('已停用', 'Disabled');
  }
  if (value == null) return L10n.t('未知', 'Unknown');
  return '$value';
}

String _officialFieldValueLabel(Map<String, dynamic> field) =>
    '${L10n.t('当前值', 'Current')}：${_officialFormatValue(field['value'])}';

String _officialFieldReadOnlyReason(Map<String, dynamic> field) {
  final reason = '${field['reason'] ?? ''}';
  return switch (reason) {
    'write-identity-unproven' =>
      L10n.t('无法证明可信来源，保持只读', 'Trusted source is not proven; read-only'),
    'schema-unverified' =>
      L10n.t('字段类型/来源未证明，保持只读', 'Field schema is not proven; read-only'),
    'field-unavailable' =>
      L10n.t('当前值不可用，保持只读', 'Current value is unavailable; read-only'),
    'settings-unavailable' =>
      L10n.t('电脑端配置暂不可用，保持只读', 'Desktop setting is unavailable; read-only'),
    'settings-not-writable' ||
    'capability-unavailable' ||
    'audit-unavailable' =>
      L10n.t('电脑端暂不可写，保持只读', 'Writing is currently unavailable; read-only'),
    _ => L10n.t('只读', 'Read-only'),
  };
}

String _officialKeyStatusLabel(String status) => switch (status) {
      'configured' => L10n.t('密钥已配置', 'Key configured'),
      'unconfigured' => L10n.t('密钥未配置', 'Key not configured'),
      _ => L10n.t('密钥状态未知', 'Key status unknown'),
    };

String _officialCardStateLabel(Map<String, dynamic> card) {
  final id = '${card['id'] ?? ''}';
  final state = '${card['state'] ?? ''}';
  if (state == 'desktop_only') return L10n.t('电脑端操作', 'On computer');
  if (id == 'web-search') {
    return _officialKeyStatusLabel('${card['keyStatus'] ?? state}');
  }
  if (state == 'configured') return L10n.t('密钥已配置', 'Key configured');
  if (state == 'unconfigured') return L10n.t('密钥未配置', 'Key not configured');
  if (state == 'unknown') return L10n.t('状态未知', 'Status unknown');
  return L10n.t('只读', 'Read-only');
}

class _OfficialBadge extends StatelessWidget {
  final String label;
  final Color? color;
  const _OfficialBadge({required this.label, this.color});
  @override
  Widget build(BuildContext context) {
    final tone = color ?? DshColors.brand(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(label, style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: tone)),
    );
  }
}

class _OfficialPluginCardsSection extends StatelessWidget {
  final Map<String, dynamic>? data;
  final bool loading;
  final bool failed;
  final String? errorKind;
  final VoidCallback onRetry;
  final ValueChanged<Map<String, dynamic>> onOpenCard;
  const _OfficialPluginCardsSection({
    required this.data,
    required this.loading,
    required this.failed,
    required this.errorKind,
    required this.onRetry,
    required this.onOpenCard,
  });

  @override
  Widget build(BuildContext context) {
    final cards = data?['cards'] is List
        ? (data!['cards'] as List).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
        : const <Map<String, dynamic>>[];
    final ink2 = DshColors.ink2(context);
    return Column(
      key: const ValueKey('plugin-official-cards'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(2, 8, 2, 8),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  L10n.t('官方插件配置', 'Official plugin configuration'),
                  style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700, color: ink2),
                ),
              ),
              _OfficialBadge(label: L10n.t('只读', 'Read-only')),
            ],
          ),
        ),
        if (loading && data == null)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 10),
            child: Row(
              children: [
                const SizedBox(height: 18, width: 18, child: CircularProgressIndicator(strokeWidth: 2)),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    L10n.t('正在读取官方插件配置…', 'Loading official plugin configuration…'),
                    style: TextStyle(fontSize: 12, color: ink2),
                  ),
                ),
              ],
            ),
          )
        else if (failed && data == null && (errorKind == 'auth' || errorKind == 'forbidden'))
          Semantics(
            liveRegion: true,
            container: true,
            child: Container(
              key: const ValueKey('plugin-official-cards-forbidden'),
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              decoration: BoxDecoration(
                color: DshColors.surface(context),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: DshColors.line(context)),
              ),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(Icons.lock_outline, size: 16, color: ink2),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      errorKind == 'auth'
                          ? L10n.t('当前连接未通过验证，请重新扫码连接后查看官方插件配置。', 'Authentication failed; reconnect from the QR code to view official plugin configuration.')
                          : L10n.t('当前连接无权查看官方插件配置。', 'This connection cannot view official plugin configuration.'),
                      style: TextStyle(fontSize: 12, height: 1.4, color: ink2),
                    ),
                  ),
                ],
              ),
            ),
          )
        else if (failed && data == null)
          Container(
            key: const ValueKey('plugin-official-cards-unavailable'),
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            decoration: BoxDecoration(
              color: DshColors.surface(context),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: DshColors.line(context)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(Icons.lock_outline, size: 16, color: ink2),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        L10n.t('官方插件配置暂不可用（只读）。请在电脑端查看，或重试读取。', 'Official plugin configuration is unavailable (read-only). View it on the computer or retry.'),
                        style: TextStyle(fontSize: 12, height: 1.4, color: ink2),
                      ),
                    ),
                  ],
                ),
                Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    key: const ValueKey('plugin-official-cards-retry'),
                    onPressed: onRetry,
                    child: Text(L10n.t('重试官方卡片', 'Retry official cards')),
                  ),
                ),
              ],
            ),
          )
        else if (cards.isEmpty)
          Text(
            L10n.t('当前电脑没有可显示官方配置卡片。', 'No official configuration cards are available on this computer.'),
            style: TextStyle(fontSize: 12, color: ink2),
          )
        else ...[
          if (failed)
            Container(
              key: const ValueKey('plugin-official-cards-stale'),
              margin: const EdgeInsets.only(bottom: 8),
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                color: DshColors.surface(context),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: DshColors.line(context)),
              ),
              child: Row(
                children: [
                  Expanded(child: Text(L10n.t('官方插件配置刷新失败，显示最近一次摘要。', 'Refreshing official plugin configuration failed; showing the last summary.'), style: TextStyle(fontSize: 12, color: ink2))),
                  TextButton(
                    key: const ValueKey('plugin-official-cards-retry'),
                    onPressed: onRetry,
                    child: Text(L10n.t('重试', 'Retry')),
                  ),
                ],
              ),
            ),
          Container(
            decoration: BoxDecoration(
              color: DshColors.surface(context),
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: DshColors.line(context)),
            ),
            child: Column(
              children: [
                for (var i = 0; i < cards.length; i += 1) ...[
                  if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                  InkWell(
                    key: ValueKey('plugin-official-card-${cards[i]['id'] ?? i}'),
                    borderRadius: BorderRadius.circular(14),
                    onTap: () => onOpenCard(cards[i]),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: 52),
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(14, 10, 12, 10),
                        child: Row(
                          children: [
                            Icon(Icons.extension_outlined, size: 18, color: ink2),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(_officialCardTitle(cards[i]), style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: DshColors.ink(context))),
                                  const SizedBox(height: 2),
                                  Text(_officialCardDescription(cards[i]), style: TextStyle(fontSize: 11.5, height: 1.35, color: ink2)),
                                  const SizedBox(height: 4),
                                  Wrap(
                                    spacing: 6,
                                    runSpacing: 4,
                                    children: [
                                      _OfficialBadge(
                                        label: _officialCardStateLabel(cards[i]),
                                        color: cards[i]['state'] == 'desktop_only' || cards[i]['state'] == 'unknown' ? ink2 : DshColors.brand(context),
                                      ),
                                    ],
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(width: 4),
                            Icon(Icons.chevron_right, size: 18, color: ink2),
                          ],
                        ),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ],
    );
  }
}

class _OfficialFieldEditDialog extends StatefulWidget {
  final Api api;
  final Map<String, dynamic> target;
  final String epoch;
  final int policyVersion;
  const _OfficialFieldEditDialog({
    required this.api,
    required this.target,
    required this.epoch,
    required this.policyVersion,
  });

  @override
  State<_OfficialFieldEditDialog> createState() =>
      _OfficialFieldEditDialogState();
}

class _OfficialFieldEditDialogState extends State<_OfficialFieldEditDialog> {
  late final TextEditingController _controller;
  bool _boolean = false;
  bool _busy = false;
  bool _unknown = false;
  String? _error;

  String get _kind => '${widget.target['kind'] ?? 'string'}';
  String get _label => _officialFieldLabel(widget.target);
  bool get _isTimeoutField {
    final key = '${widget.target['key'] ?? ''}';
    return key == 'bash.timeoutMs' || key == 'pwsh.timeoutMs' || key == 'timeoutMs';
  }

  @override
  void initState() {
    super.initState();
    _boolean = widget.target['value'] == true;
    _controller = TextEditingController(
      text: _kind == 'boolean' ? '' : '${widget.target['value'] ?? ''}',
    );
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  String _newRequestId() {
    final rnd = Random.secure();
    final bytes = List<int>.generate(16, (_) => rnd.nextInt(256));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    String hex(int from, int to) => bytes
        .sublist(from, to)
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join();
    return '${hex(0, 4)}-${hex(4, 6)}-${hex(6, 8)}-${hex(8, 10)}-${hex(10, 16)}';
  }

  String _validationText(Object? fieldErrors) {
    final codes = <String>{};
    if (fieldErrors is List) {
      for (final item in fieldErrors) {
        if (item is Map && item['code'] is String) {
          codes.add(item['code'] as String);
        }
      }
    }
    if (codes.contains('out-of-range')) {
      return L10n.t('数值超出允许范围，请检查后重试', 'The number is outside the allowed range');
    }
    if (codes.contains('invalid-type')) {
      return L10n.t('值类型不符合要求，请检查后重试', 'The value type is invalid');
    }
    if (codes.contains('too-long')) {
      return L10n.t('内容过长，请缩短后重试', 'The value is too long');
    }
    if (codes.contains('no-changes')) {
      return L10n.t('没有需要保存的变化', 'There are no changes to save');
    }
    return L10n.t('输入内容不符合要求，请检查后重试', 'Some fields are invalid; check and try again');
  }

  void _handleError(Object error, {required bool mutating}) {
    if (!mounted) return;
    final unknown = dedicatedUnknownOutcome(error, mutating: mutating);
    var message = L10n.t('保存失败，请稍后重试', 'Save failed; try again later');
    if (unknown) {
      message = L10n.t(
        '保存结果未知，请关闭并刷新核对；不会自动重试。',
        'Save outcome is unknown; close and refresh to verify. It will not retry automatically.',
      );
    } else if (error is ApiException) {
      final code = error.code ?? '';
      if (code == 'validation') {
        message = _validationText(error.body?['fieldErrors']);
      } else if (code == 'confirmation-required' || code == 'ticket-expired') {
        message = L10n.t('确认已失效，请重新确认。', 'Confirmation expired; confirm again.');
      } else if (code == 'revision-conflict' ||
          code == 'target-changed' ||
          code == 'epoch-changed' ||
          code == 'schema-changed') {
        message = L10n.t(
          '设置已变化，请关闭并刷新后重试。',
          'Settings changed; close, refresh and try again.',
        );
      } else if (code == 'auth-required' ||
          tokenErrorStatus(error.status)) {
        message = L10n.t(
          '当前连接无权修改或鉴权已失效。',
          'This connection cannot modify settings or authentication expired.',
        );
      }
    }
    setState(() {
      _busy = false;
      _unknown = unknown;
      _error = message;
    });
  }

  bool tokenErrorStatus(int? status) => status == 401 || status == 403;

  Future<void> _save() async {
    if (_busy || _unknown) return;
    Object value;
    if (_kind == 'boolean') {
      value = _boolean;
    } else if (_kind == 'number') {
      final text = _controller.text.trim();
      final limits = widget.target['limits'];
      final allowFloat = limits is Map && limits['allowFloat'] == true;
      final num? parsed;
      if (allowFloat) {
        final d = double.tryParse(text);
        parsed = (d == null || !d.isFinite) ? null : d;
      } else {
        parsed = int.tryParse(text);
      }
      if (parsed == null) {
        setState(() {
          _error = allowFloat
              ? L10n.t('请输入有效数字', 'Enter a valid number')
              : L10n.t('请输入整数', 'Enter a whole number');
        });
        return;
      }
      if (limits is Map) {
        final min = limits['min'];
        final max = limits['max'];
        if ((min is num && parsed < min) || (max is num && parsed > max)) {
          setState(() {
            _error = L10n.t('数值超出允许范围', 'The number is outside the allowed range');
          });
          return;
        }
      }
      value = parsed;
    } else {
      final text = _controller.text.trim();
      if (text.isEmpty) {
        setState(() {
          _error = L10n.t('请输入内容', 'Enter a value');
        });
        return;
      }
      value = text;
    }
    if (value == widget.target['value']) {
      setState(() {
        _error = L10n.t('没有需要保存的变化', 'There are no changes to save');
      });
      return;
    }
    final body = <String, dynamic>{
      'targetId': widget.target['targetId'],
      'epoch': widget.epoch,
      'policyVersion': widget.policyVersion,
      'expectedRevision': widget.target['revision'],
      'requestId': _newRequestId(),
      'action': 'setOfficialCardField',
      'payload': {'value': value},
    };
    setState(() {
      _busy = true;
      _error = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.api.dshSettingsDedicatedPrepare(
        'official-cards',
        body,
      );
    } catch (e) {
      _handleError(e, mutating: false);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t(
          '电脑端返回了无法识别的数据',
          'The computer returned unrecognized data',
        );
      });
      return;
    }
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        key: const ValueKey('plugin-official-confirm-dialog'),
        title: Text(
          L10n.t('确认修改官方插件字段', 'Confirm official plugin field change'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        content: Text(
          L10n.t(
            '$_label：${_officialFormatValue(widget.target['value'])} → ${_officialFormatValue(value)}\n\n将按可信策略校验来源与版本并写入修改记录，需要强确认。${_isTimeoutField ? '\n\n提示：若超过电脑端 maxTimeoutMs，实际生效超时会被截断到该上限。' : ''}',
            '$_label: ${_officialFormatValue(widget.target['value'])} → ${_officialFormatValue(value)}\n\nSource and revision are verified by trusted policy and the change is audited; strong confirmation is required.${_isTimeoutField ? '\n\nNote: if this exceeds the desktop maxTimeoutMs, the effective timeout is clamped to that upper bound.' : ''}',
          ),
          style: const TextStyle(fontSize: 13, height: 1.45),
        ),
        actions: [
          TextButton(
            key: const ValueKey('plugin-official-confirm-cancel'),
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(L10n.t('取消', 'Cancel')),
          ),
          FilledButton(
            key: const ValueKey('plugin-official-confirm-ok'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(L10n.t('确认', 'Confirm')),
          ),
        ],
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() => _busy = false);
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await widget.api.dshSettingsDedicatedMutate(
        'official-cards',
        {...body, 'ticket': ticket, 'confirmation': 'strong'},
      );
      if (!mounted) return;
      if (done['result'] == 'applied') {
        Navigator.of(context).pop(true);
        return;
      }
      setState(() {
        _busy = false;
        _unknown = true;
        _error = L10n.t(
          '保存结果未知，请关闭并刷新核对；不会自动重试。',
          'Save outcome is unknown; close and refresh to verify. It will not retry automatically.',
        );
      });
    } catch (e) {
      if (e is ApiException && e.body?['result'] == 'applied') {
        if (mounted) Navigator.of(context).pop(true);
        return;
      }
      _handleError(e, mutating: true);
      if (_unknown) {
        // 未知结果：主动回读目标（不重试），保留冻结态由用户刷新核对。
        try {
          await widget.api.dshSettingsDedicatedOfficialCards();
        } catch (_) {}
      }
    }
  }

  Future<void> _refreshAfterUnknown() async {
    if (_busy) return;
    try {
      await widget.api.dshSettingsDedicatedOfficialCards();
    } catch (_) {}
    if (mounted) Navigator.of(context).pop('refresh');
  }

  @override
  Widget build(BuildContext context) {
    final editable = !_busy && !_unknown;
    return AlertDialog(
      key: const ValueKey('plugin-official-edit-dialog'),
      title: Text(
        L10n.t('修改 $_label', 'Edit $_label'),
        style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
      ),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (_kind == 'boolean')
              SwitchListTile(
                key: const ValueKey('plugin-official-edit-value'),
                contentPadding: EdgeInsets.zero,
                title: Text(L10n.t('启用', 'Enabled')),
                value: _boolean,
                onChanged: editable
                    ? (value) => setState(() => _boolean = value)
                    : null,
              )
            else
              TextField(
                key: const ValueKey('plugin-official-edit-value'),
                controller: _controller,
                enabled: editable,
                keyboardType:
                    _kind == 'number' ? TextInputType.number : TextInputType.text,
                decoration: InputDecoration(
                  labelText: _label,
                  helperText: _kind == 'number'
                      ? (widget.target['limits'] is Map &&
                              widget.target['limits']['min'] != null &&
                              widget.target['limits']['max'] != null
                          ? L10n.t(
                              '范围 ${widget.target['limits']['min']}–${widget.target['limits']['max']}',
                              'Range ${widget.target['limits']['min']}–${widget.target['limits']['max']}',
                            )
                          : null)
                      : null,
                ),
              ),
            if (_isTimeoutField) ...[
              const SizedBox(height: 8),
              Text(
                L10n.t(
                  '若超过电脑端 maxTimeoutMs，实际命令超时会被截断到该上限。',
                  'If this exceeds the desktop maxTimeoutMs, the effective command timeout is clamped to that upper bound.',
                ),
                key: const ValueKey('plugin-official-edit-clamp-note'),
                style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(
                _error!,
                key: const ValueKey('plugin-official-edit-error'),
                style: TextStyle(fontSize: 12, color: DshColors.danger(context)),
              ),
            ],
            if (_unknown) ...[
              const SizedBox(height: 6),
              Text(
                L10n.t(
                  '结果未知时不会自动重试；请刷新核对官方卡片。',
                  'Unknown outcomes are never retried automatically; refresh to verify the official card.',
                ),
                style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
              ),
              const SizedBox(height: 4),
              Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton.icon(
                  key: const ValueKey('plugin-official-edit-refresh'),
                  onPressed: _busy ? null : _refreshAfterUnknown,
                  icon: const Icon(Icons.refresh, size: 16),
                  label: Text(L10n.t('刷新状态', 'Refresh status')),
                ),
              ),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(
          key: const ValueKey('plugin-official-edit-cancel'),
          onPressed: _busy
              ? null
              : () => Navigator.of(context).pop(_unknown ? 'refresh' : false),
          child: Text(L10n.t('取消', 'Cancel')),
        ),
        FilledButton(
          key: const ValueKey('plugin-official-edit-save'),
          onPressed: editable ? _save : null,
          child: _busy
              ? const SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Text(L10n.t('保存', 'Save')),
        ),
      ],
    );
  }
}

class _HostContextCard extends StatelessWidget {
  final AppStore store;
  final PluginInventoryHost host;
  const _HostContextCard({required this.store, required this.host});

  String get _address {
    final uri = Uri.tryParse(store.api.baseUrl);
    if (uri == null || uri.host.isEmpty) return store.api.baseUrl;
    final port = uri.hasPort ? ':${uri.port}' : '';
    return '${uri.host}$port';
  }

  @override
  Widget build(BuildContext context) {
    final connected = store.connState == 'connected';
    final stateText = connected
        ? L10n.t('已连接', 'Connected')
        : store.connState == 'connecting'
        ? L10n.t('重连中', 'Reconnecting')
        : L10n.t('离线', 'Offline');
    final stateColor = connected
        ? DshColors.ok(context)
        : DshColors.ink3(context);
    final hostId = host.id.isNotEmpty ? host.shortId : store.api.hostIdentity;
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 36,
            height: 36,
            decoration: BoxDecoration(
              color: DshColors.brandSoft(context),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Icon(
              Icons.computer_outlined,
              size: 20,
              color: DshColors.brand(context),
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  L10n.t('当前电脑', 'This computer'),
                  style: const TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  hostId.isEmpty ? _address : '$_address · $hostId',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11.5,
                    fontFamily: 'monospace',
                    color: DshColors.ink3(context),
                  ),
                ),
                const SizedBox(height: 4),
                Wrap(
                  spacing: 5,
                  runSpacing: 2,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Container(
                      width: 7,
                      height: 7,
                      decoration: BoxDecoration(
                        color: stateColor,
                        shape: BoxShape.circle,
                      ),
                    ),
                    Text(
                      stateText,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: stateColor,
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _SectionTitle extends StatelessWidget {
  final String title;
  final int count;
  const _SectionTitle({required this.title, required this.count});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Flexible(
            child: Text(
              title,
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: DshColors.ink2(context),
              ),
            ),
          ),
          const SizedBox(width: 6),
          Text(
            '$count',
            style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
          ),
        ],
      ),
    );
  }
}

class _PluginRow extends StatelessWidget {
  final PluginInfo plugin;
  final PluginInventoryActions actions;
  final Future<void> Function(PluginInfo plugin, PluginVersionInfo version)
  onUpgrade;
  final Future<void> Function(PluginInfo plugin, bool enabled) onToggle;
  final Future<void> Function(PluginInfo plugin) onUninstall;

  /// #153：本行的「检查全部更新」结果（未检查 → null）。
  final PluginUpdateCheckResult? scanResult;
  final ValueChanged<String>? onRetryScan;

  /// #279：当前插件升级等待中时禁用当前插件详情操作。
  final bool currentUpgradeWaiting;

  const _PluginRow({
    required this.plugin,
    required this.actions,
    required this.onUpgrade,
    required this.onToggle,
    required this.onUninstall,
    this.scanResult,
    this.onRetryScan,
    this.currentUpgradeWaiting = false,
  });

  String get _versionLabel => plugin.version.isEmpty
      ? L10n.t('版本未知', 'Version unknown')
      : 'v${plugin.version}';

  String _statusLabel() {
    if (plugin.compatibility.isIncompatible) {
      return L10n.t('不兼容', 'Incompatible');
    }
    return plugin.health.label;
  }

  Color _statusColor(BuildContext context) {
    final ink3 = DshColors.ink3(context);
    if (plugin.compatibility.isIncompatible || plugin.health.isFailed) {
      return DshColors.danger(context);
    }
    if (plugin.health.isOk) return DshColors.ok(context);
    if (plugin.health.isStarting) return DshColors.warn(context);
    return ink3;
  }

  String? _reasonLine() {
    if (plugin.compatibility.isIncompatible) {
      final req = plugin.compatibility.requirements;
      return req.isEmpty
          ? L10n.t('与当前 DSH 版本不兼容', 'Incompatible with this DSH version')
          : L10n.t(
              '与当前 DSH 版本不兼容（$req）',
              'Incompatible with this DSH version ($req)',
            );
    }
    if (plugin.health.isFailed) return plugin.health.reasonText;
    return null;
  }

  void _openDetail(BuildContext context) {
    showSheet(context, plugin.displayName, [
      _PluginDetailSheet(
        plugin: plugin,
        actions: actions,
        onUpgrade: onUpgrade,
        onToggle: onToggle,
        onUninstall: onUninstall,
        // issue #174：把本行已知的扫描结果带进详情页，避免再检查一次。
        scanResult: scanResult,
        currentUpgradeWaiting: currentUpgradeWaiting,
      ),
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final compact =
        MediaQuery.sizeOf(context).width <= 340 ||
        MediaQuery.textScalerOf(context).scale(14) >= 1.4;
    final statusColor = _statusColor(context);
    final statusLabel = _statusLabel();
    final reason = _reasonLine();
    final name = plugin.displayName;
    final versionLabel = _versionLabel;
    final sourceLabel = plugin.source.displayLabel;
    final categoryLabel = plugin.hasCategory
        ? plugin.category.displayLabel
        : '';
    final scanLabel = switch (scanResult?.state) {
      'available' => L10n.t('，可更新 v${scanResult!.latest}', '，v${scanResult!.latest} available'),
      'current' => L10n.t('，已是最新', '，up to date'),
      'skipped' => L10n.t('，跳过检查', '，check skipped'),
      'failed' => L10n.t('，检查失败', '，check failed'),
      _ => '',
    };
    final semantics =
        '$name，$versionLabel${categoryLabel.isEmpty ? '' : '，$categoryLabel'}，'
        '$statusLabel${plugin.current ? '，当前连接' : ''}$scanLabel';

    final rightStatus = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(color: statusColor, shape: BoxShape.circle),
        ),
        const SizedBox(width: 5),
        Text(
          statusLabel,
          style: TextStyle(
            fontSize: 11.5,
            fontWeight: FontWeight.w600,
            color: statusColor,
          ),
        ),
      ],
    );

    // #153：分类标签 + 检查结果标签（文字 + tone，不靠颜色区分）。
    final trailingTags = <Widget>[
      if (plugin.hasCategory) PluginCategoryTag(category: plugin.category),
      if (scanResult != null)
        PluginScanResultTag(
          result: scanResult!,
          compact: compact,
          onRetry: onRetryScan == null
              ? null
              : () => onRetryScan!.call(plugin.name),
        ),
    ];

    return Semantics(
      container: true,
      button: true,
      label: semantics,
      child: ExcludeSemantics(
        child: InkWell(
          onTap: () => _openDetail(context),
          child: Container(
            constraints: const BoxConstraints(minHeight: 64),
            padding: const EdgeInsets.symmetric(vertical: 10),
            decoration: BoxDecoration(
              border: Border(
                bottom: BorderSide(color: DshColors.line(context)),
              ),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  width: 36,
                  height: 36,
                  decoration: BoxDecoration(
                    color: DshColors.brandSoft(context),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Icon(
                    Icons.extension_outlined,
                    size: 20,
                    color: DshColors.brand(context),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                          if (!compact) ...[
                            const SizedBox(width: 6),
                            Text(
                              versionLabel,
                              style: TextStyle(
                                fontSize: 11.5,
                                fontFamily: 'monospace',
                                color: DshColors.ink2(context),
                              ),
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 2),
                      Text(
                        compact
                            ? '$versionLabel · $sourceLabel'
                            : '${plugin.packageName} · $sourceLabel',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: DshColors.ink3(context),
                        ),
                      ),
                      if (reason != null) ...[
                        const SizedBox(height: 3),
                        Text(
                          reason,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            color:
                                plugin.compatibility.ok &&
                                    plugin.health.isFailed
                                ? DshColors.danger(context)
                                : DshColors.ink2(context),
                          ),
                        ),
                      ],
                      if (compact) ...[
                        const SizedBox(height: 5),
                        Wrap(
                          spacing: 8,
                          runSpacing: 3,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            rightStatus,
                            ...trailingTags,
                            if (plugin.current) const _CurrentTag(),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
                if (!compact) ...[
                  const SizedBox(width: 8),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      if (trailingTags.isNotEmpty) ...[
                        Wrap(
                          spacing: 4,
                          runSpacing: 2,
                          alignment: WrapAlignment.end,
                          children: trailingTags,
                        ),
                        const SizedBox(height: 4),
                      ],
                      rightStatus,
                      if (plugin.current) ...[
                        const SizedBox(height: 4),
                        const _CurrentTag(),
                      ],
                    ],
                  ),
                  const SizedBox(width: 4),
                  Icon(
                    Icons.chevron_right,
                    size: 18,
                    color: DshColors.ink3(context),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _CurrentTag extends StatelessWidget {
  const _CurrentTag();
  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
    decoration: BoxDecoration(
      color: DshColors.brandSoft(context),
      borderRadius: BorderRadius.circular(6),
    ),
    child: Text(
      L10n.t('当前连接', 'Current'),
      style: TextStyle(
        fontSize: 11,
        fontWeight: FontWeight.w600,
        color: DshColors.brand(context),
      ),
    ),
  );
}

class _InlineNotice extends StatelessWidget {
  final IconData icon;
  final String text;
  final String actionLabel;
  final VoidCallback onAction;
  const _InlineNotice({
    required this.icon,
    required this.text,
    required this.actionLabel,
    required this.onAction,
  });

  @override
  Widget build(BuildContext context) => Container(
    margin: const EdgeInsets.only(top: 10),
    padding: const EdgeInsets.fromLTRB(12, 9, 8, 9),
    decoration: BoxDecoration(
      color: DshColors.brandSoft(context),
      borderRadius: BorderRadius.circular(10),
      border: Border.all(color: DshColors.line(context)),
    ),
    child: Row(
      children: [
        Icon(icon, size: 16, color: DshColors.warn(context)),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            text,
            style: TextStyle(
              fontSize: 12,
              height: 1.35,
              color: DshColors.ink2(context),
            ),
          ),
        ),
        TextButton(onPressed: onAction, child: Text(actionLabel)),
      ],
    ),
  );
}

class _EmptyState extends StatelessWidget {
  final VoidCallback onRetry;
  const _EmptyState({required this.onRetry});
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 36),
    child: Column(
      children: [
        Icon(
          Icons.extension_off_outlined,
          size: 30,
          color: DshColors.ink2(context),
        ),
        const SizedBox(height: 8),
        Text(
          L10n.t('未读取到插件', 'No plugins found'),
          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
        ),
        const SizedBox(height: 4),
        Text(
          L10n.t(
            '连接正常但清单为空，通常是异常；可重试。',
            'The connection is fine but the list is empty; retry.',
          ),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 12.5, color: DshColors.ink3(context)),
        ),
        const SizedBox(height: 8),
        TextButton(onPressed: onRetry, child: Text(L10n.t('重试', 'Retry'))),
      ],
    ),
  );
}

class _FailureState extends StatelessWidget {
  final String message;
  final VoidCallback onRetry;
  const _FailureState({required this.message, required this.onRetry});
  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.all(24),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(Icons.error_outline, size: 30, color: DshColors.danger(context)),
          const SizedBox(height: 8),
          Text(
            L10n.t('无法读取插件清单', 'Could not load plugins'),
            style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 4),
          Text(
            message,
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 12.5, color: DshColors.ink3(context)),
          ),
          const SizedBox(height: 10),
          FilledButton(onPressed: onRetry, child: Text(L10n.t('重试', 'Retry'))),
        ],
      ),
    ),
  );
}

class _UnsupportedState extends StatelessWidget {
  final VoidCallback onRetry;
  final String? error;
  final bool loading;
  const _UnsupportedState({
    required this.onRetry,
    this.error,
    this.loading = false,
  });
  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.all(24),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(
            Icons.extension_off_outlined,
            size: 30,
            color: DshColors.ink2(context),
          ),
          const SizedBox(height: 8),
          Text(
            L10n.t(
              '当前电脑端不支持手机端插件管理',
              'This desktop does not support mobile plugin management',
            ),
            textAlign: TextAlign.center,
            style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 6),
          Text(
            L10n.t(
              '请在电脑端 DSH 设置 → 插件中管理。',
              'Manage plugins in DSH on the desktop: Settings → Plugins.',
            ),
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 12.5,
              height: 1.4,
              color: DshColors.ink3(context),
            ),
          ),
          if (error != null) ...[
            const SizedBox(height: 8),
            Text(
              L10n.t('重新检测失败：$error', 'Check failed: $error'),
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: DshColors.danger(context)),
            ),
          ],
          const SizedBox(height: 10),
          OutlinedButton(
            onPressed: loading ? null : onRetry,
            child: loading
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text(L10n.t('重新检测', 'Check again')),
          ),
        ],
      ),
    ),
  );
}
