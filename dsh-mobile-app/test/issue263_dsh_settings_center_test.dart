// #263 A1：DSH 设置中心只读壳 + 5 分区 + Plugins 入口 + 旧入口收口 + 高级编辑器降级。
import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/dsh_settings_center_screen.dart';
import 'package:dsh_mobile_app/screens/host_settings_audit_screen.dart';
import 'package:dsh_mobile_app/screens/host_settings_v2_screen.dart';
import 'package:dsh_mobile_app/screens/providers_screen.dart';
import 'package:dsh_mobile_app/screens/settings_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

Future<AppStore> _store() async {
  final store = AppStore();
  await store.loadPrefs();
  store.api.baseUrl = 'http://192.168.1.20:3080';
  return store;
}

class _FakeSource implements DshSettingsCenterDataSource {
  Map<String, dynamic> account;
  Map<String, dynamic> general;
  Map<String, dynamic> remote;
  Map<String, dynamic> cards;
  Map<String, dynamic> presets;
  Map<String, Map<String, dynamic>> compositions;
  List<Map<String, dynamic>> providers;
  Catalog catalog;
  Object? accountError;
  Object? generalError;
  Object? presetsError;
  Object? compositionError;
  Object? providersError;
  Object? catalogError;
  int accountCalls = 0;

  _FakeSource({
    Map<String, dynamic>? account,
    Map<String, dynamic>? general,
    Map<String, dynamic>? remote,
    Map<String, dynamic>? cards,
    Map<String, dynamic>? presets,
    Map<String, Map<String, dynamic>>? compositions,
    List<Map<String, dynamic>>? providers,
    Catalog? catalog,
    this.accountError,
    this.generalError,
    this.presetsError,
    this.compositionError,
    this.providersError,
    this.catalogError,
  })  : account = account ?? _signedInAccount(),
        general = general ?? _generalData(),
        remote = remote ?? _remoteData(),
        cards = cards ?? _cardsData(),
        presets = presets ?? _presetsData(),
        compositions = compositions ?? {
          'standard': {'ok': true, 'available': true, 'compositionAvailable': true, 'id': 'standard', 'name': '标准模式', 'content': 'plugins:\n  - id: standard\n', 'truncated': false},
        },
        providers = providers ?? _providersData(),
        catalog = catalog ?? _catalogData();

  Future<T> _maybe<T>(Object? error, T value) async {
    if (error != null) throw error;
    return value;
  }

  @override
  Future<Map<String, dynamic>> fetchAccount({String locale = 'zh'}) async {
    accountCalls += 1;
    final res = await _maybe(accountError, account);
    return res;
  }

  @override
  Future<Map<String, dynamic>> fetchGeneral() => _maybe(generalError, general);
  @override
  Future<Map<String, dynamic>> fetchRemote() => _maybe(null, remote);
  @override
  Future<Map<String, dynamic>> fetchPluginCards() async => cards;
  @override
  Future<Map<String, dynamic>> fetchAgentPresets() => _maybe(presetsError, presets);
  @override
  Future<Map<String, dynamic>> fetchAgentPresetComposition(String id) async {
    if (compositionError != null) throw compositionError!;
    final c = compositions[id];
    if (c == null) throw ApiException('not-found', status: 404, code: 'agent-preset-not-found');
    return c;
  }

  @override
  Future<List<Map<String, dynamic>>> fetchProviders() => _maybe(providersError, providers);
  @override
  Future<Catalog> fetchCatalog() => _maybe(catalogError, catalog);
}

Map<String, dynamic> _signedInAccount() => {
      'ok': true,
      'available': true,
      'signedIn': true,
      'status': 'signed-in',
      'profileStatus': 'ready',
      'profile': {'name': '测试用户', 'contact': '138****0000'},
      'balanceStatus': 'ready',
      'balance': {
        'wallets': [
          {'currency': 'CNY', 'balance': '12.34'},
        ],
        'bonusWallets': [
          {'currency': 'CNY', 'balance': '0.50'},
        ],
      },
    };

Map<String, dynamic> _generalData() => {
      'ok': true,
      'available': true,
      'rows': [
        {'id': 'default-permission', 'group': 'session', 'title': '会话默认权限', 'value': 'Accept Edits', 'status': 'available', 'readOnly': true},
        {'id': 'code-work-view', 'group': 'session', 'title': '显示代码工作视图', 'value': '已开启', 'status': 'available', 'readOnly': true},
        {'id': 'session-log-upload', 'group': 'data', 'title': '使用官方模型 API 时上传 Session Log', 'value': '已关闭', 'status': 'available', 'readOnly': true},
        {'id': 'dsh-version', 'group': 'about', 'title': '当前版本', 'value': '0.3.0-rc.4', 'status': 'available', 'readOnly': true},
      ],
    };

Map<String, dynamic> _remoteData() => {
      'ok': true,
      'available': true,
      'url': 'https://dsh.example:3080/',
      'loopbackOnly': false,
      'availability': 'available',
      'loginUrlAllowed': true,
    };

Map<String, dynamic> _cardsData() => {
      'ok': true,
      'available': true,
      'cards': [
        {'id': 'subagent', 'title': '子智能体', 'description': '委派子任务并聚合结果', 'state': 'read_only', 'readOnly': true},
        {'id': 'web-search', 'title': '网页搜索与获取', 'description': '为 Agent 提供网页搜索与抓取', 'state': 'configured', 'readOnly': true, 'keyStatus': 'configured'},
        {'id': 'agent-loop', 'title': 'Agent 循环', 'description': 'Agent 运行循环与终止条件', 'state': 'read_only', 'readOnly': true},
        {'id': 'shell', 'title': '终端', 'description': '命令执行与沙箱偏好', 'state': 'read_only', 'readOnly': true},
        {'id': 'session-log', 'title': '会话日志', 'description': '使用官方模型 API 时的会话日志上传', 'state': 'read_only', 'readOnly': true},
      ],
    };

Map<String, dynamic> _presetsData() => {
      'ok': true,
      'available': true,
      'defaultId': 'standard',
      'canRead': true,
      'presets': [
        {'id': 'standard', 'name': '标准模式', 'description': '默认预设说明', 'isDefault': true, 'broken': false, 'builtin': true},
        {'id': 'custom-review', 'name': '自定义审查', 'description': '自定义说明', 'isDefault': false, 'broken': false, 'builtin': false},
        {'id': 'broken-one', 'name': '损坏预设', 'description': '损坏说明', 'isDefault': false, 'broken': true, 'builtin': true},
      ],
    };

List<Map<String, dynamic>> _providersData() => [
      {'id': 'third-party', 'name': '第三方模型', 'dormant': false, 'keyConfigured': false, 'catalogModels': [], 'baseURL': 'https://third.example/v1?token=SECRET-QUERY', 'apiKeyRef': 'SHOULD-NOT-APPEAR-REF'},
      {'id': 'deepseek-official', 'name': 'DeepSeek API', 'dormant': false, 'keyConfigured': true, 'baseURL': 'https://api.deepseek.com/anthropic', 'catalogModels': []},
      {'id': 'deepseek-account', 'name': 'deepseek-account', 'dormant': false, 'keyConfigured': false, 'catalogModels': null},
      {'id': 'dormant-one', 'name': '未配置提供商', 'dormant': true, 'keyConfigured': false, 'catalogModels': null},
    ];

Catalog _catalogData() => Catalog(
      models: [
        CatalogModel(
          provider: 'deepseek-official',
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          description: '通用模型',
          contextWindow: 128000,
          imageSupported: true,
          reasoning: const ModelReasoning(efforts: [ReasoningEffort(id: 'high', name: 'High')]),
        ),
        CatalogModel(provider: 'third-party', id: 'tp-model', name: 'TP Model'),
      ],
      permissionPresets: const [],
      agentPresets: const [],
      defaults: const {},
      rechargeUrl: '',
      providers: const [],
    );

Future<void> _pumpCenter(
  WidgetTester tester,
  DshSettingsCenterDataSource source, {
  Size size = const Size(390, 844),
  TextScaler scaler = TextScaler.noScaling,
  ThemeData? theme,
  DshSettingsSection? initialSection,
  WidgetBuilder? pluginsBuilder,
  AppStore? store,
}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final s = store ?? await _store();
  await tester.pumpWidget(
    MaterialApp(
      key: UniqueKey(),
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: scaler),
        child: DshSettingsCenterScreen(
          store: s,
          dataSource: source,
          initialSection: initialSection,
          pluginsBuilder: pluginsBuilder,
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 50));
}

Future<void> _popBack(WidgetTester tester, String key) async {
  final custom = find.byKey(ValueKey(key));
  if (custom.evaluate().isNotEmpty) {
    await tester.tap(custom);
  } else {
    final back = find.byType(BackButton);
    if (back.evaluate().isNotEmpty) {
      await tester.tap(back.last);
    } else {
      final nav = tester.state<NavigatorState>(find.byType(Navigator).first);
      nav.pop();
    }
  }
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    L10n.lang = 'zh';
  });

  testWidgets('A1 中心壳：5 分区标签横向滚动、默认模型、记住上次分区、Plugins 入口同一页', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final source = _FakeSource();
    var pluginOpened = 0;
    await _pumpCenter(
      tester,
      source,
      pluginsBuilder: (_) {
        pluginOpened += 1;
        return Scaffold(appBar: AppBar(), body: const Center(child: Text('FAKE_PLUGINS_PAGE')));
      },
    );
    for (final label in ['账户', '通用设置', '模型', 'Agent 预设', '远程连接']) {
      expect(find.text(label), findsWidgets, reason: '顶部分区应包含 $label');
    }
    for (final id in ['account', 'general', 'models', 'agent-presets', 'remote']) {
      expect(find.byKey(ValueKey('dsh-settings-tab-$id')), findsOneWidget);
    }
    // 默认模型分区
    expect(find.text('模型提供商'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-models-provider-deepseek-account')), findsOneWidget);

    // AppBar 插件入口 → 同一 Plugins 页
    await tester.tap(find.byKey(const ValueKey('dsh-settings-plugins')));
    await tester.pumpAndSettle();
    expect(find.text('FAKE_PLUGINS_PAGE'), findsOneWidget);
    await _popBack(tester, 'dsh-settings-back');
    await tester.pumpAndSettle();

    // 切到通用设置：插件行与高级入口存在
    await tester.tap(find.byKey(const ValueKey('dsh-settings-tab-general')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('dsh-settings-general-plugins')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-settings-advanced-editor')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-settings-advanced-audit')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-settings-general-plugins')));
    await tester.pumpAndSettle();
    expect(find.text('FAKE_PLUGINS_PAGE'), findsOneWidget);
    expect(pluginOpened, 2);
    await _popBack(tester, 'dsh-settings-back');
    await tester.pumpAndSettle();

    // 记住上次分区（通用设置）
    await tester.pumpWidget(const SizedBox());
    await _pumpCenter(
      tester,
      source,
      pluginsBuilder: (_) => Scaffold(appBar: AppBar(), body: const Text('FAKE_PLUGINS_PAGE')),
    );
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('dsh-settings-general-plugins')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('A1 模型只读：排序/密钥仅状态/详情/高级只读；无 apiKeyRef/明文/编辑控件；空/旧宿主/离线/目录缺失', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final source = _FakeSource();
    await _pumpCenter(tester, source, initialSection: DshSettingsSection.models);
    final account = find.byKey(const ValueKey('dsh-models-provider-deepseek-account'));
    final official = find.byKey(const ValueKey('dsh-models-provider-deepseek-official'));
    final third = find.byKey(const ValueKey('dsh-models-provider-third-party'));
    expect(account, findsOneWidget);
    expect(official, findsOneWidget);
    expect(third, findsOneWidget);
    expect(tester.getTopLeft(account).dy, lessThan(tester.getTopLeft(official).dy));
    expect(tester.getTopLeft(official).dy, lessThan(tester.getTopLeft(third).dy));
    expect(find.descendant(of: account, matching: find.text('账号')), findsOneWidget);
    expect(find.descendant(of: official, matching: find.textContaining('密钥已配置')), findsWidgets);
    expect(find.descendant(of: third, matching: find.textContaining('密钥未配置')), findsWidgets);
    for (final leak in ['SHOULD-NOT-APPEAR-REF', 'SECRET-QUERY', 'apiKeyRef']) {
      expect(find.textContaining(leak), findsNothing, reason: '模型列表不得泄漏 $leak');
    }
    expect(find.byType(TextField), findsNothing);
    expect(find.textContaining('保存'), findsNothing);
    // 未配置折叠组
    expect(find.byKey(const ValueKey('dsh-models-provider-dormant-one')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('dsh-models-dormant-toggle')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-models-provider-dormant-one')), findsOneWidget);

    // 详情：模型列表、上下文、推理等级、脱敏 baseURL、高级只读说明
    await tester.ensureVisible(official);
    await tester.tap(official);
    await tester.pumpAndSettle();
    expect(find.byType(DshModelProviderDetailPage), findsOneWidget);
    expect(find.text('DeepSeek Chat'), findsOneWidget);
    expect(find.textContaining('上下文 128000'), findsOneWidget);
    expect(find.textContaining('推理等级：High'), findsOneWidget);
    expect(find.textContaining('只读：修改模型配置'), findsOneWidget);
    expect(find.textContaining('重试策略与推理等级'), findsOneWidget);
    expect(find.byType(TextField), findsNothing);
    expect(find.text('保存'), findsNothing);
    await _popBack(tester, 'dsh-model-detail-back');
    await tester.pumpAndSettle();

    // third-party baseURL query 应被清理，不显示 token
    await tester.ensureVisible(third);
    await tester.tap(third);
    await tester.pumpAndSettle();
    expect(find.textContaining('https://third.example/v1'), findsOneWidget);
    expect(find.textContaining('SECRET-QUERY'), findsNothing);
    await _popBack(tester, 'dsh-model-detail-back');
    await tester.pumpAndSettle();

    // 空
    final empty = _FakeSource(providers: [], catalog: Catalog(models: const [], permissionPresets: const [], agentPresets: const [], defaults: const {}, rechargeUrl: '', providers: const []));
    await _pumpCenter(tester, empty, initialSection: DshSettingsSection.models);
    expect(find.byKey(const ValueKey('dsh-models-empty')), findsOneWidget);

    // 旧宿主 404
    final old = _FakeSource(providersError: ApiException('not-found', status: 404, code: 'not-found'));
    await _pumpCenter(tester, old, initialSection: DshSettingsSection.models);
    expect(find.textContaining('当前电脑的 DSH 版本不支持模型设置'), findsOneWidget);
    expect(find.byType(OutlinedButton), findsNothing, reason: '旧宿主不支持不提供假重试');

    // 离线可重试
    final offline = _FakeSource(providersError: ApiException('offline', status: null, code: 'offline'));
    await _pumpCenter(tester, offline, initialSection: DshSettingsSection.models);
    expect(find.textContaining('无法连接电脑端'), findsOneWidget);
    expect(find.text('重试'), findsOneWidget);

    // 目录失败但 providers 可用
    final noCatalog = _FakeSource(catalogError: ApiException('catalog', status: 503));
    await _pumpCenter(tester, noCatalog, initialSection: DshSettingsSection.models);
    expect(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-models-catalog-unavailable')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('A1 Agent 预设只读：内置/自定义/默认/异常、查看配置、无写按钮；空/不支持/错误/组合失败', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final source = _FakeSource();
    await _pumpCenter(tester, source, initialSection: DshSettingsSection.agentPresets);
    expect(find.text('内置'), findsOneWidget);
    expect(find.text('自定义'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-agent-card-standard')), findsOneWidget);
    expect(find.descendant(of: find.byKey(const ValueKey('dsh-agent-card-standard')), matching: find.text('默认')), findsOneWidget);
    expect(find.descendant(of: find.byKey(const ValueKey('dsh-agent-card-broken-one')), matching: find.text('异常')), findsOneWidget);
    expect(find.text('设为默认'), findsNothing);
    expect(find.byType(TextField), findsNothing);
    await tester.tap(find.byKey(const ValueKey('dsh-agent-view-standard')));
    await tester.pumpAndSettle();
    expect(find.byType(DshAgentPresetCompositionScreen), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-agent-composition-content')), findsOneWidget);
    expect(tester.widget<SelectableText>(find.byKey(const ValueKey('dsh-agent-composition-content'))).data, contains('plugins:'));
    expect(find.text('只读'), findsWidgets);
    await _popBack(tester, 'dsh-agent-composition-back');
    await tester.pumpAndSettle();

    // 空
    await _pumpCenter(tester, _FakeSource(presets: {'ok': true, 'available': true, 'canRead': true, 'presets': []}), initialSection: DshSettingsSection.agentPresets);
    expect(find.text('电脑端没有可用的 Agent 预设'), findsOneWidget);

    // 不支持
    await _pumpCenter(tester, _FakeSource(presets: {'ok': true, 'available': false, 'presets': []}), initialSection: DshSettingsSection.agentPresets);
    expect(find.byKey(const ValueKey('dsh-agent-unavailable')), findsOneWidget);

    // 离线错误可重试
    await _pumpCenter(tester, _FakeSource(presetsError: ApiException('offline', status: null)), initialSection: DshSettingsSection.agentPresets);
    expect(find.text('重试'), findsOneWidget);

    // 组合读取失败
    final compFail = _FakeSource(compositionError: ApiException('boom', status: 503));
    await _pumpCenter(tester, compFail, initialSection: DshSettingsSection.agentPresets);
    await tester.tap(find.byKey(const ValueKey('dsh-agent-view-standard')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-agent-composition-error')), findsOneWidget);
    expect(find.textContaining('读取预设配置失败'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('A1 账户只读：未登录/已登录资料余额/独立失败/无权限/不可用；无登录按钮/token/链接', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final source = _FakeSource();
    await _pumpCenter(tester, source, initialSection: DshSettingsSection.account);
    expect(find.text('测试用户'), findsOneWidget);
    expect(find.text('138****0000'), findsOneWidget);
    expect(find.textContaining('CNY 12.34'), findsOneWidget);
    expect(find.textContaining('CNY 0.50'), findsOneWidget);
    for (final key in ['dsh-account-action-signin', 'dsh-account-action-signout', 'dsh-account-action-topup']) {
      expect(find.byKey(ValueKey(key)), findsOneWidget);
      expect(find.descendant(of: find.byKey(ValueKey(key)), matching: find.text('电脑端操作')), findsOneWidget);
    }
    expect(find.widgetWithText(FilledButton, '登录'), findsNothing);
    expect(find.byType(TextField), findsNothing);

    // 未登录
    final signedOut = _FakeSource(account: {'ok': true, 'available': true, 'signedIn': false, 'status': 'signed-out'});
    await _pumpCenter(tester, signedOut, initialSection: DshSettingsSection.account);
    expect(find.byKey(const ValueKey('dsh-account-signed-out')), findsOneWidget);
    expect(find.text('登录'), findsNothing, reason: '未登录不提供登录按钮');

    // 资料失败但余额可用
    final partial = _FakeSource(account: {
      'ok': true,
      'available': true,
      'signedIn': true,
      'profileStatus': 'failed',
      'profile': null,
      'balanceStatus': 'ready',
      'balance': {'wallets': [{'currency': 'USD', 'balance': '1.00'}], 'bonusWallets': []},
    });
    await _pumpCenter(tester, partial, initialSection: DshSettingsSection.account);
    expect(find.byKey(const ValueKey('dsh-account-profile-unavailable')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-account-balance-failed')), findsNothing);
    expect(find.textContaining('USD 1.00'), findsOneWidget);

    // 余额失败但资料可用
    final balanceFail = _FakeSource(account: {
      'ok': true,
      'available': true,
      'signedIn': true,
      'profileStatus': 'ready',
      'profile': {'name': 'N', 'contact': 'c'},
      'balanceStatus': 'failed',
      'balance': null,
    });
    await _pumpCenter(tester, balanceFail, initialSection: DshSettingsSection.account);
    expect(find.byKey(const ValueKey('dsh-account-balance-failed')), findsOneWidget);
    expect(find.text('N'), findsOneWidget);

    // 不可用
    await _pumpCenter(tester, _FakeSource(account: {'ok': true, 'available': false, 'reason': 'account-unavailable'}), initialSection: DshSettingsSection.account);
    expect(find.byKey(const ValueKey('dsh-account-unavailable')), findsOneWidget);

    // 无权限 403
    await _pumpCenter(tester, _FakeSource(accountError: ApiException('forbidden', status: 403, code: 'account-forbidden')), initialSection: DshSettingsSection.account);
    expect(find.text('当前连接无权查看'), findsOneWidget);
    expect(find.text('重试'), findsNothing, reason: '无权限不提供假重试');
    expect(tester.takeException(), isNull);
  });

  testWidgets('A1 通用/远程只读与高级入口；无 namespace 字段树；插件/审计/编辑器可达', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final source = _FakeSource();
    var pluginsOpened = 0;
    await _pumpCenter(
      tester,
      source,
      initialSection: DshSettingsSection.general,
      pluginsBuilder: (_) {
        pluginsOpened += 1;
        return Scaffold(appBar: AppBar(), body: const Text('PLUGINS'));
      },
    );
    expect(find.text('会话默认权限'), findsOneWidget);
    expect(find.text('Accept Edits'), findsOneWidget);
    expect(find.text('显示代码工作视图'), findsOneWidget);
    expect(find.text('已开启'), findsOneWidget);
    expect(find.text('使用官方模型 API 时上传 Session Log'), findsOneWidget);
    expect(find.text('0.3.0-rc.4'), findsOneWidget);
    expect(find.textContaining('ui-settings'), findsNothing);
    expect(find.textContaining('session-log-deepseek'), findsNothing);

    // 高级编辑器
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-settings-advanced-editor')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-settings-advanced-editor')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byType(HostSettingsV2Screen), findsOneWidget);
    expect(find.textContaining('电脑端设置'), findsWidgets);
    await _popBack(tester, 'host-settings-v2-back');
    await tester.pumpAndSettle();

    // 修改记录
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-settings-advanced-audit')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-settings-advanced-audit')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byType(HostSettingsAuditScreen), findsOneWidget);
    await _popBack(tester, 'host-settings-v2-audit-back');
    await tester.pumpAndSettle();

    // 通用 → 插件行
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-settings-general-plugins')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-settings-general-plugins')));
    await tester.pumpAndSettle();
    expect(find.text('PLUGINS'), findsOneWidget);
    expect(pluginsOpened, 1);
    await _popBack(tester, 'dsh-settings-back');
    await tester.pumpAndSettle();

    // 通用空行仍保留扩展/高级
    final empty = _FakeSource(general: {'ok': true, 'available': true, 'rows': []});
    await _pumpCenter(tester, empty, initialSection: DshSettingsSection.general);
    expect(find.byKey(const ValueKey('dsh-general-empty')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-settings-general-plugins')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-settings-advanced-editor')), findsOneWidget);

    // 通用错误
    await _pumpCenter(tester, _FakeSource(generalError: ApiException('offline', status: null)), initialSection: DshSettingsSection.general);
    expect(find.text('无法连接电脑端'), findsOneWidget);

    // 远程
    await _pumpCenter(tester, source, initialSection: DshSettingsSection.remote);
    expect(find.textContaining('https://dsh.example:3080/'), findsOneWidget);
    for (final key in ['dsh-remote-action-qr', 'dsh-remote-action-link', 'dsh-remote-action-pairing', 'dsh-remote-action-logout']) {
      expect(find.byKey(ValueKey(key)), findsOneWidget);
    }
    expect(find.byType(TextField), findsNothing);
    // loopback
    await _pumpCenter(tester, _FakeSource(remote: {'ok': true, 'available': true, 'url': 'http://127.0.0.1:3080/', 'loopbackOnly': true, 'availability': 'untrusted-host', 'loginUrlAllowed': false}), initialSection: DshSettingsSection.remote);
    expect(find.text('当前访问地址仅本机可用'), findsOneWidget);
    expect(find.textContaining('127.0.0.1'), findsNothing);
    // 不支持
    await _pumpCenter(tester, _FakeSource(remote: {'ok': true, 'available': false}), initialSection: DshSettingsSection.remote);
    expect(find.byKey(const ValueKey('dsh-remote-unavailable')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('A1 320dp + 2.0x + 深色：中心壳/5 分区切换无溢出；不换行截断标签可横滑', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final source = _FakeSource();
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
    );
    for (final id in ['account', 'general', 'models', 'agent-presets', 'remote']) {
      final tab = find.byKey(ValueKey('dsh-settings-tab-$id'));
      await tester.ensureVisible(tab);
      await tester.tap(tab);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 80));
      expect(tester.takeException(), isNull, reason: '320dp/2.0x/深色下 $id 分区不应溢出');
    }
    expect(find.byType(SingleChildScrollView), findsWidgets);
    expect(tester.takeException(), isNull);
  });

  testWidgets('A1 App 设置只保留 DSH 设置中心入口；旧三入口不再出现', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final store = await _store();
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(
      theme: DshTheme.light(),
      home: MediaQuery(
        data: const MediaQueryData(size: Size(390, 844)),
        child: Scaffold(body: SettingsScreen(store: store, onReconfigure: () async {})),
      ),
    ));
    for (var i = 0; i < 6; i += 1) {
      await tester.pump(const Duration(milliseconds: 50));
    }
    final generalTab = find.descendant(of: find.byType(TabBar), matching: find.text('通用'));
    await tester.tap(generalTab);
    for (var i = 0; i < 12; i += 1) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(find.byKey(const Key('settings-dsh-settings-center')), findsOneWidget);
    expect(find.text('DSH 设置中心'), findsWidgets);
    expect(find.text('电脑端设置'), findsNothing);
    expect(find.text('默认权限预设'), findsNothing);
    expect(find.text('默认 Agent 预设'), findsNothing);
    expect(find.text('模型提供商'), findsNothing);
    await tester.tap(find.byKey(const Key('settings-dsh-settings-center')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byType(DshSettingsCenterScreen), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
  testWidgets('A1 旧 openProviders 深链到设置中心模型分区，不再打开独立 ProvidersScreen', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final store = await _store();
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(
      theme: DshTheme.light(),
      home: Builder(
        builder: (context) => Scaffold(
          body: Center(
            child: ElevatedButton(
              key: const ValueKey('legacy-open-providers'),
              onPressed: () => openProviders(context, store),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.byKey(const ValueKey('legacy-open-providers')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byType(DshSettingsCenterScreen), findsOneWidget);
    expect(find.byType(ProvidersScreen), findsNothing);
    // 默认进入模型分区；无真实宿主时显示读取失败/旧宿主降级而不是空白。
    expect(find.byKey(const ValueKey('dsh-models-error')), findsOneWidget);
  });

}
