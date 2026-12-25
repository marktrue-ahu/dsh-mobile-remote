// issue #145：设置 → 插件管理（只读）验收。
//
// 覆盖：清单/版本/来源/启停/健康/兼容；无写入口；旧宿主降级；空/加载/失败/重试；
// 320 / 深色 / 1.5x；Semantics 行播报。
import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/plugin_inventory.dart';
import 'package:dsh_mobile_app/screens/plugin_inventory_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

PluginInfo plugin(
  String name, {
  String version = '1.2.3',
  PluginSource source = const PluginSource(kind: 'registry', label: '配置渠道'),
  bool enabled = true,
  bool current = false,
  PluginHealth health = const PluginHealth(state: 'ok'),
  PluginCompatibility compatibility = const PluginCompatibility(),
  Object? title,
}) => PluginInfo(
  id: name,
  name: name,
  title: title,
  packageName: name,
  version: version,
  source: source,
  enabled: enabled,
  current: current,
  health: health,
  compatibility: compatibility,
);

PluginInventory supported(List<PluginInfo> plugins) => PluginInventory(
  supported: true,
  complete: true,
  host: const PluginInventoryHost(
    id: 'host-1234567890',
    pluginVersion: '3.3.0',
  ),
  plugins: plugins,
);

Future<AppStore> makeStore() async {
  SharedPreferences.setMockInitialValues({});
  final store = AppStore();
  await store.loadPrefs();
  store.api.baseUrl = 'http://192.168.1.20:3080';
  store.api.hostIdentity = 'host-1234567890';
  store.connState = 'connected';
  return store;
}

Future<void> pumpScreen(
  WidgetTester tester, {
  required Future<PluginInventory> Function() loader,
  Size size = const Size(390, 844),
  Brightness brightness = Brightness.light,
  double textScale = 1.0,
}) async {
  final store = await makeStore();
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    MaterialApp(
      theme: DshTheme.forSkin(DshSkin.dsh, brightness),
      home: MediaQuery(
        data: MediaQueryData(
          size: size,
          textScaler: TextScaler.linear(textScale),
        ),
        child: PluginInventoryScreen(store: store, loader: loader),
      ),
    ),
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  test('旧插件 404 → unsupported；新端点字段可解析', () async {
    final old = Api(
      client: MockClient(
        (_) async => http.Response('{"error":"not-found"}', 404),
      ),
    )..baseUrl = 'http://127.0.0.1:1';
    final oldInventory = await old.pluginInventory();
    expect(oldInventory.supported, isFalse);
    expect(oldInventory.reason, 'endpoint-missing');

    final fresh = Api(
      client: MockClient(
        (_) async => http.Response(
          '{"ok":true,"supported":true,"host":{"id":"h1","pluginVersion":"3.3.0","restartSupported":true},"plugins":[{"name":"dsh-x","packageName":"dsh-x","version":"2.0.0","source":{"kind":"registry","label":"配置渠道"},"enabled":true,"health":{"state":"ok"},"compatibility":{"ok":true}}]}',
          200,
          headers: {'content-type': 'application/json'},
        ),
      ),
    )..baseUrl = 'http://127.0.0.1:1';
    final freshInventory = await fresh.pluginInventory();
    expect(freshInventory.supported, isTrue);
    expect(freshInventory.host.id, 'h1');
    expect(freshInventory.host.restartSupported, isTrue);
    expect(oldInventory.host.restartSupported, isFalse);
    expect(freshInventory.plugins.single.version, '2.0.0');
    expect(freshInventory.plugins.single.health.label, '运行中');
  });

  testWidgets('清单与宿主事实一致，且没有安装/升级/卸载/启停/重启入口', (tester) async {
    final semantics = tester.ensureSemantics();
    await pumpScreen(
      tester,
      loader: () async => supported([
        plugin(
          '@marktrue/dsh-mobile-remote',
          version: '3.3.0',
          title: {'zh': '移动端', 'en': 'Mobile Remote'},
          current: true,
          source: const PluginSource(kind: 'builtin', label: '内置'),
        ),
        plugin(
          'dsh-extra',
          version: '2.0.0',
          enabled: false,
          health: const PluginHealth(state: 'disabled'),
          source: const PluginSource(kind: 'git', label: 'Git'),
        ),
        plugin(
          'dsh-bad',
          version: '0.1.0',
          health: const PluginHealth(
            state: 'failed',
            reasonCode: 'incompatible-version',
          ),
          compatibility: const PluginCompatibility(
            state: 'incompatible',
            requirements: 'engines.dsh: >=0.3.0',
          ),
        ),
      ]),
    );
    await tester.pumpAndSettle();

    expect(find.text('当前电脑'), findsOneWidget);
    expect(find.text('移动端'), findsOneWidget);
    expect(find.textContaining('v3.3.0'), findsOneWidget);
    expect(find.textContaining('内置'), findsOneWidget);
    expect(find.text('当前连接'), findsOneWidget);
    expect(find.text('已停用'), findsOneWidget);
    expect(find.text('不兼容'), findsOneWidget);
    expect(find.text('运行中'), findsOneWidget);
    expect(find.textContaining('engines.dsh'), findsOneWidget);
    // 只读：没有任何写操作按钮。
    for (final label in ['安装', '升级', '更新', '卸载', '启用', '停用', '重启']) {
      expect(
        find.widgetWithText(ElevatedButton, label),
        findsNothing,
        reason: '不得出现 $label 按钮',
      );
      expect(find.widgetWithText(OutlinedButton, label), findsNothing);
      expect(find.widgetWithText(TextButton, label), findsNothing);
    }
    // 行 Semantics 同时播报名、版本与状态，不只是颜色/图标。
    expect(
      find.bySemanticsLabel(RegExp(r'移动端，v3\.3\.0，运行中，当前连接')),
      findsOneWidget,
    );

    await tester.tap(find.text('dsh-bad'));
    await tester.pumpAndSettle();
    expect(
      find.text('仅使用电脑端已配置的渠道；失败由宿主事务处理；重启必须显式确认，绝不自动重启。'),
      findsOneWidget,
    );
    semantics.dispose();
  });

  testWidgets('旧宿主/缺能力：整页降级且无写入口', (tester) async {
    await pumpScreen(
      tester,
      loader: () async => const PluginInventory(
        supported: false,
        reason: 'host-plugin-manager-unavailable',
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('当前电脑端不支持手机端插件管理'), findsOneWidget);
    expect(find.textContaining('电脑端 DSH 设置 → 插件'), findsOneWidget);
    expect(find.text('重新检测'), findsOneWidget);
    for (final label in ['安装', '升级', '卸载', '启用', '停用', '重启']) {
      expect(find.widgetWithText(TextButton, label), findsNothing);
    }
  });

  testWidgets('加载中显示 spinner；失败可重试；空清单有独立空态', (tester) async {
    var calls = 0;
    await pumpScreen(
      tester,
      loader: () async {
        calls += 1;
        if (calls == 1) {
          await Future<void>.delayed(const Duration(milliseconds: 200));
          throw Exception('offline');
        }
        return supported([plugin('dsh-ok')]);
      },
    );
    expect(find.byType(CircularProgressIndicator), findsWidgets);
    await tester.pump(const Duration(milliseconds: 250));
    await tester.pumpAndSettle();
    expect(find.text('无法读取插件清单'), findsOneWidget);
    await tester.tap(find.text('重试'));
    await tester.pumpAndSettle();
    expect(find.text('dsh-ok'), findsOneWidget);

    // 空清单（连接正常）不显示安装 CTA。
    await tester.pumpWidget(const MaterialApp(home: SizedBox()));
    await pumpScreen(tester, loader: () async => supported([]));
    await tester.pumpAndSettle();
    expect(find.text('未读取到插件'), findsOneWidget);
    expect(find.text('重试'), findsOneWidget);
  });

  testWidgets('运行态/兼容未知不冒充健康：starting/unknown 有明确文字', (tester) async {
    await pumpScreen(
      tester,
      loader: () async => supported([
        plugin('dsh-starting', health: const PluginHealth(state: 'starting')),
        plugin('dsh-unknown', health: const PluginHealth(state: 'unknown')),
        plugin(
          'dsh-compat-unknown',
          health: const PluginHealth(state: 'ok'),
          compatibility: const PluginCompatibility(),
        ),
      ]),
    );
    await tester.pumpAndSettle();
    expect(find.text('启动中'), findsOneWidget);
    expect(find.text('未知'), findsWidgets);
    expect(find.text('运行中'), findsOneWidget);
    // 兼容未知只在详情里显示“未知”，行状态不冒充“兼容”。
    await tester.tap(find.text('dsh-compat-unknown'));
    await tester.pumpAndSettle();
    expect(find.text('未知（宿主未提供判定）'), findsOneWidget);
  });

  test('来源标签按 L10n 本地化：真实端点形状 + English 模式不显示中文', () async {
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    final api = Api(
      client: MockClient(
        (_) async => http.Response(
          '{"ok":true,"supported":true,"complete":true,"plugins":['
          '{"name":"dsh-builtin","packageName":"dsh-builtin","version":"1.0.0","source":{"kind":"builtin","label":"内置"},"health":{"state":"ok"},"compatibility":{"state":"unknown","ok":null}},'
          '{"name":"dsh-entry","packageName":"dsh-entry","version":"","source":{"kind":"entry","label":"配置条目"},"health":{"state":"unknown"},"compatibility":{"state":"unknown","ok":null}}'
          ']}',
          200,
          headers: {'content-type': 'application/json'},
        ),
      ),
    )..baseUrl = 'http://127.0.0.1:1';
    final inventory = await api.pluginInventory();
    expect(inventory.plugins[0].source.displayLabel, 'Built-in');
    expect(inventory.plugins[1].source.displayLabel, 'Configured entry');
    expect(inventory.plugins[0].source.displayLabel, isNot(contains('内置')));
    // 未知 kind 才回退服务端 label。
    final unknown = PluginSource.fromJson({
      'kind': 'future-kind',
      'label': '未来来源',
    });
    expect(unknown.displayLabel, '未来来源');
  });

  testWidgets('清单不完整：部分数据仍显示，并有明确降级提示', (tester) async {
    await pumpScreen(
      tester,
      loader: () async => PluginInventory(
        supported: false,
        complete: false,
        degraded: true,
        plugins: [
          plugin(
            'dsh-standalone',
            health: const PluginHealth(state: 'unknown'),
          ),
        ],
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('清单不完整'), findsOneWidget);
    expect(find.text('dsh-standalone'), findsOneWidget);
  });

  testWidgets('旧宿主降级后刷新失败：错误与重试结果可见，不只显示旧“不支持”', (tester) async {
    var calls = 0;
    await pumpScreen(
      tester,
      loader: () async {
        calls += 1;
        if (calls == 1) {
          return const PluginInventory(
            supported: false,
            reason: 'host-plugin-manager-unavailable',
          );
        }
        throw Exception('offline');
      },
    );
    await tester.pumpAndSettle();
    expect(find.text('当前电脑端不支持手机端插件管理'), findsOneWidget);
    await tester.tap(find.byType(OutlinedButton));
    await tester.pumpAndSettle();
    expect(find.textContaining('重新检测失败'), findsOneWidget);
    expect(find.text('重新检测'), findsOneWidget);
  });

  testWidgets('320 / 深色 / 1.5x：不溢出，版本与状态仍可读', (tester) async {
    await pumpScreen(
      tester,
      size: const Size(320, 700),
      brightness: Brightness.dark,
      textScale: 1.5,
      loader: () async => supported([
        plugin(
          'dsh-very-long-plugin-name-that-needs-ellipsis',
          version: '9.9.9',
          current: true,
          health: const PluginHealth(
            state: 'failed',
            reasonCode: 'runtime-start-failed',
          ),
        ),
      ]),
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(find.textContaining('v9.9.9'), findsOneWidget);
    expect(find.text('当前连接'), findsOneWidget);
    // 紧凑行仍可点开详情。
    await tester.tap(
      find.text('dsh-very-long-plugin-name-that-needs-ellipsis'),
    );
    await tester.pumpAndSettle();
    expect(find.text('包名'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
  testWidgets('#263 A1 官方插件配置卡片：只读摘要/顺序/密钥仅状态/弹层/失败降级；320dp+2.0x+深色', (tester) async {
    final store = await makeStore();
    Future<Map<String, dynamic>> cards() async => {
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
    await tester.binding.setSurfaceSize(const Size(320, 640));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(
      theme: DshTheme.dark(),
      home: MediaQuery(
        data: const MediaQueryData(size: Size(320, 640), textScaler: TextScaler.linear(2.0)),
        child: PluginInventoryScreen(
          store: store,
          loader: () async => supported([plugin('dsh-example')]),
          officialCardsLoader: cards,
        ),
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('plugin-official-cards')), findsOneWidget);
    for (final id in ['subagent', 'web-search', 'agent-loop', 'shell', 'session-log']) {
      expect(find.byKey(ValueKey('plugin-official-card-$id')), findsOneWidget);
    }
    expect(find.text('密钥已配置'), findsWidgets);
    expect(find.byType(TextField), findsNothing);
    expect(tester.takeException(), isNull);
    final web = find.byKey(const ValueKey('plugin-official-card-web-search'));
    await tester.ensureVisible(web);
    await tester.pumpAndSettle();
    await tester.tap(web);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('plugin-official-card-dialog')), findsOneWidget);
    expect(find.textContaining('只读摘要'), findsWidgets);
    expect(find.text('密钥已配置'), findsWidgets);
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);

    // 官方卡片失败不阻塞插件清单，并明确只读/电脑端操作降级
    await tester.pumpWidget(MaterialApp(
      home: PluginInventoryScreen(
        store: store,
        loader: () async => supported([plugin('dsh-example')]),
        officialCardsLoader: () async => throw ApiException('boom', status: 503),
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('plugin-official-cards-unavailable')), findsOneWidget);
    expect(find.byKey(const ValueKey('plugin-official-cards')), findsOneWidget);
    expect(find.text('dsh-example', findRichText: true), findsWidgets);
    expect(tester.takeException(), isNull);
  });

  testWidgets('#263 A1 复核：Web Search 密钥三态不显示使用默认；失败可重试且不清空已有卡片；英文 L10n', (tester) async {
    final store = await makeStore();
    var cardCalls = 0;
    final cards = [
      {'id': 'web-search', 'title': '网页搜索与获取', 'description': 'x', 'state': 'unconfigured', 'readOnly': true, 'keyStatus': 'unconfigured'},
      {'id': 'shell', 'title': '终端', 'description': 'x', 'state': 'read_only', 'readOnly': true},
    ];
    Future<Map<String, dynamic>> loader() async {
      cardCalls += 1;
      if (cardCalls == 1 || cardCalls == 3) throw ApiException('boom', status: 503);
      if (cardCalls == 5) throw ApiException('unauthorized', status: 401, code: 'unauthorized');
      return {'ok': true, 'available': true, 'cards': cards};
    }
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(
      theme: DshTheme.light(),
      home: PluginInventoryScreen(
        store: store,
        loader: () async => supported([plugin('dsh-example')]),
        officialCardsLoader: loader,
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('plugin-official-cards-unavailable')), findsOneWidget);
    expect(find.byKey(const ValueKey('plugin-official-cards-retry')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-official-cards-retry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('plugin-official-card-web-search')), findsOneWidget);
    expect(find.textContaining('密钥未配置'), findsWidgets);
    expect(tester.takeException(), isNull, reason: 'unconfigured 卡片阶段溢出');
    expect(find.textContaining('使用默认'), findsNothing);
    expect(find.textContaining('密钥状态未知'), findsNothing);

    // 刷新失败：保留已有卡片并显示重试，不清空
    await tester.tap(find.byKey(const ValueKey('plugin-refresh')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(cardCalls, 3);
    expect(find.byKey(const ValueKey('plugin-official-card-web-search')), findsOneWidget, reason: '刷新失败不得清空已有官方卡片');
    expect(find.byKey(const ValueKey('plugin-official-cards-stale')), findsOneWidget);
    expect(find.byKey(const ValueKey('plugin-official-cards-retry')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-official-cards-retry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('plugin-official-cards-stale')), findsNothing);
    expect(find.byKey(const ValueKey('plugin-official-card-web-search')), findsOneWidget);

    // Web Search 弹层只显示一个密钥状态药丸（不与额外重复）
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-web-search')));
    await tester.pumpAndSettle();
    final dialog = find.byKey(const ValueKey('plugin-official-card-dialog'));
    expect(dialog, findsOneWidget);
    expect(find.descendant(of: dialog, matching: find.text('密钥未配置')), findsOneWidget, reason: '弹层密钥药丸去重');
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();

    // 401 刷新：清空卡片并显示权限态（不是普通 stale/retry）
    await tester.tap(find.byKey(const ValueKey('plugin-refresh')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(cardCalls, 5);
    expect(find.byKey(const ValueKey('plugin-official-cards-forbidden')), findsOneWidget);
    expect(find.textContaining('重新扫码'), findsOneWidget);
    expect(find.byKey(const ValueKey('plugin-official-card-web-search')), findsNothing, reason: '401 必须清空旧卡片');
    expect(find.byKey(const ValueKey('plugin-official-cards-stale')), findsNothing);
    expect(find.byKey(const ValueKey('plugin-official-cards-retry')), findsNothing);

    // unknown 三态：状态未知，不是未配置/使用默认
    await tester.pumpWidget(MaterialApp(
      key: UniqueKey(),
      home: PluginInventoryScreen(
        store: store,
        loader: () async => supported([plugin('dsh-example')]),
        officialCardsLoader: () async => {
          'ok': true, 'available': true,
          'cards': [
            {'id': 'web-search', 'state': 'unknown', 'keyStatus': 'unknown', 'readOnly': true},
          ],
        },
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(tester.takeException(), isNull, reason: 'unknown 卡片阶段溢出');
    expect(find.textContaining('密钥状态未知'), findsWidgets);
    expect(find.textContaining('密钥未配置'), findsNothing);
    expect(find.textContaining('使用默认'), findsNothing);

    // 英文 L10n
    final enStore = await makeStore();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await tester.pumpWidget(MaterialApp(
      key: UniqueKey(),
      home: MediaQuery(
        data: const MediaQueryData(size: Size(390, 844)),
        child: PluginInventoryScreen(
          store: enStore,
          loader: () async => supported([plugin('dsh-example')]),
          officialCardsLoader: () async => {
            'ok': true, 'available': true,
            'cards': [
              {'id': 'subagent', 'state': 'read_only', 'readOnly': true},
              {'id': 'web-search', 'state': 'configured', 'keyStatus': 'configured', 'readOnly': true},
            ],
          },
        ),
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('Official plugin configuration'), findsOneWidget);
    expect(find.text('Subagent'), findsOneWidget);
    expect(find.text('Web search & fetch'), findsOneWidget);
    expect(find.textContaining('Key configured'), findsWidgets);
    expect(find.textContaining('子智能体'), findsNothing);
    expect(find.textContaining('只读'), findsNothing);
    expect(tester.takeException(), isNull, reason: '英文阶段溢出');
  });

  testWidgets('#263 A1 三轮：英文 320dp/2.0x 官方卡片不溢出且无中文；插件错误横幅在官方卡片前', (tester) async {
    final store = await makeStore();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await tester.pumpWidget(MaterialApp(
      key: UniqueKey(),
      theme: DshTheme.dark(),
      home: MediaQuery(
        data: const MediaQueryData(size: Size(320, 640), textScaler: TextScaler.linear(2.0)),
        child: PluginInventoryScreen(
          store: store,
          loader: () async => supported([plugin('dsh-example')]),
          officialCardsLoader: () async => {
            'ok': true, 'available': true,
            'cards': [
              {'id': 'subagent', 'state': 'read_only', 'readOnly': true},
              {'id': 'web-search', 'state': 'unknown', 'keyStatus': 'unknown', 'readOnly': true},
            ],
          },
        ),
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('Official plugin configuration'), findsOneWidget);
    expect(find.text('Subagent'), findsOneWidget);
    expect(find.text('Web search & fetch'), findsOneWidget);
    expect(find.textContaining('Key status unknown'), findsWidgets);
    expect(find.textContaining('子智能体'), findsNothing);
    expect(find.textContaining('密钥状态未知'), findsNothing);
    expect(tester.takeException(), isNull, reason: '英文 320dp/2.0x 不得溢出');
  });

  testWidgets('#263 A1 三轮：插件错误/状态横幅位于官方卡片之前', (tester) async {
    final store = await makeStore();
    var inventoryCalls = 0;
    await tester.pumpWidget(MaterialApp(
      key: UniqueKey(),
      home: PluginInventoryScreen(
        store: store,
        loader: () async {
          inventoryCalls += 1;
          if (inventoryCalls > 1) throw ApiException('list down', status: 503);
          return supported([plugin('dsh-example')]);
        },
        officialCardsLoader: () async => {
          'ok': true, 'available': true,
          'cards': [
            {'id': 'shell', 'state': 'read_only', 'readOnly': true},
            {'id': 'web-search', 'state': 'configured', 'keyStatus': 'configured', 'readOnly': true},
          ],
        },
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byKey(const ValueKey('plugin-official-card-shell')), findsOneWidget);
    // 刷新清单失败：保留旧清单 + 错误横幅；官方卡片仍成功读取
    await tester.tap(find.byKey(const ValueKey('plugin-refresh')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    final errorBanner = find.textContaining('下面可能不是最新清单');
    expect(errorBanner, findsOneWidget);
    final cards = find.byKey(const ValueKey('plugin-official-cards'));
    expect(cards, findsOneWidget);
    expect(tester.getTopLeft(errorBanner).dy, lessThan(tester.getTopLeft(cards).dy), reason: '错误/状态横幅必须排在官方卡片之前');
    expect(find.byKey(const ValueKey('plugin-official-card-web-search')), findsOneWidget);
    expect(find.descendant(of: find.byKey(const ValueKey('plugin-official-card-web-search')), matching: find.textContaining('密钥已配置')), findsWidgets);
    expect(tester.takeException(), isNull);
  });

}
