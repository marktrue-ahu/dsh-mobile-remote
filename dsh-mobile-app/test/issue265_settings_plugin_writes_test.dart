// #265 C1：官方插件卡片安全字段写入、Plugins entry 级启停、第三方 schema 设置入口。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/plugin_inventory.dart';
import 'package:dsh_mobile_app/screens/host_settings_v2_screen.dart';
import 'package:dsh_mobile_app/screens/plugin_inventory_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

Map<String, dynamic> _copy(Map<String, dynamic> source) =>
    (jsonDecode(jsonEncode(source)) as Map).cast<String, dynamic>();

http.Response _json(Object body, {int status = 200}) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

PluginInventory _inventory(List<PluginInfo> plugins) => PluginInventory(
  supported: true,
  complete: true,
  host: const PluginInventoryHost(
    id: 'host-1',
    pluginVersion: '3.5.0',
    restartSupported: true,
  ),
  plugins: plugins,
);

PluginInfo _entryPlugin() => const PluginInfo(
  id: 'entry-a',
  name: 'dsh-entry-a',
  packageName: 'dsh-entry-a',
  version: '',
  source: PluginSource(kind: 'entry', label: '配置条目'),
  enabled: true,
  health: PluginHealth(state: 'ok'),
  canToggle: true,
  toggleReasonCode: '',
  category: PluginCategory(
    kind: 'unclassified',
    label: '',
    reason: 'independent-entry',
  ),
  hasCategory: true,
);

class _FakeActions {
  final entryCalls = <(String, bool, bool?, bool?)>[];
  final bundleCalls = <(String, bool)>[];
  bool overridden = false;
  Object? toggleEntryError;
  PluginOperation get _running => const PluginOperation(
    opId: 'op-1',
    action: 'toggle',
    name: 'dsh-entry-a',
    targetVersion: 'off',
    status: 'running',
    steps: [PluginOperationStep(key: 'save', state: 'running')],
  );
  PluginOperation get _done => PluginOperation(
    opId: 'op-1',
    action: 'toggle',
    name: 'dsh-entry-a',
    targetVersion: 'off',
    status: overridden ? 'overridden' : 'succeeded',
    restartRequired: !overridden,
    steps: const [
      PluginOperationStep(key: 'save', state: 'done'),
      PluginOperationStep(key: 'apply', state: 'done'),
    ],
  );
  PluginInventoryActions get actions => PluginInventoryActions(
    checkVersions: (_) async => const PluginVersionCheck(status: 'refused'),
    install: (_) async => _running,
    upgrade: (_, _) async => _running,
    uninstall: (_) async => _running,
    toggle: (name, enabled) async {
      bundleCalls.add((name, enabled));
      return _running;
    },
    toggleEntry: (id, enabled, {expectedEnabled, confirm}) async {
      entryCalls.add((id, enabled, expectedEnabled, confirm));
      if (toggleEntryError != null) throw toggleEntryError!;
      return _running;
    },
    restartHost: () async => 'respawn',
    poll: (_) async => _done,
    cancel: (_) async => 'not-running',
  );
}

Future<AppStore> _store(Api api) async {
  SharedPreferences.setMockInitialValues({});
  final store = AppStore(apiClient: api);
  await store.loadPrefs();
  api.baseUrl = 'http://127.0.0.1:1';
  api.token = '1234567890123456';
  store.connState = 'connected';
  return store;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });

  testWidgets('官方卡片安全字段：逐项编辑/强确认/版本更新/本地范围与未知不重试；只读/Shell 摘要', (tester) async {
    final prepares = <Map<String, dynamic>>[];
    final mutates = <Map<String, dynamic>>[];
    var failMutate = false;
    final cards = <String, dynamic>{
      'ok': true,
      'available': true,
      'cards': [
        {'id': 'web-search', 'title': '网页搜索与获取', 'description': 'x', 'state': 'configured', 'keyStatus': 'configured'},
        {'id': 'agent-loop', 'title': 'Agent 循环', 'description': 'x', 'state': 'read_only'},
        {'id': 'shell', 'title': '终端', 'description': 'x', 'state': 'read_only'},
        {'id': 'action-cards', 'title': '交互卡片', 'description': 'x', 'state': 'read_only'},
      ],
    };
    final targets = <String, dynamic>{
      'ok': true,
      'protocol': 1,
      'epoch': 'e1',
      'policyVersion': 1,
      'targets': [
        {
          'cardId': 'web-search',
          'fieldId': 'web-search:model',
          'key': 'model',
          'label': '搜索模型',
          'labelEn': 'Search model',
          'kind': 'string',
          'value': 'deepseek-chat',
          'canWrite': true,
          'targetId': 'tgt-model-7',
          'revision': 7,
          'actions': ['setOfficialCardField'],
          'limits': <String, dynamic>{},
        },
        {
          'cardId': 'web-search',
          'fieldId': 'web-search:maxTokens',
          'key': 'maxTokens',
          'label': '回复 token 上限',
          'labelEn': 'Max reply tokens',
          'kind': 'number',
          'value': 4096,
          'canWrite': true,
          'targetId': 'tgt-tok-7',
          'revision': 7,
          'actions': ['setOfficialCardField'],
          'limits': {'min': 1, 'max': 1000000},
        },
        {
          'cardId': 'action-cards',
          'fieldId': 'action-cards:enabled',
          'key': 'enabled',
          'label': '启用交互卡片',
          'labelEn': 'Enable action cards',
          'kind': 'boolean',
          'value': true,
          'canWrite': true,
          'targetId': 'tgt-ac-9',
          'revision': 9,
          'actions': ['setOfficialCardField'],
          'limits': <String, dynamic>{},
        },
        {
          'cardId': 'agent-loop',
          'fieldId': 'agent-loop:maxParallelToolCalls',
          'key': 'maxParallelToolCalls',
          'label': '最大并行工具调用',
          'labelEn': 'Max parallel tool calls',
          'kind': 'number',
          'value': 4,
          'canWrite': false,
          'reason': 'write-identity-unproven',
          'actions': <String>[],
          'limits': {'min': 1, 'max': 64},
        },
      ],
    };
    final api = Api(
      client: MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/dsh-settings/dedicated/v1/official-cards/prepare')) {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          prepares.add(body);
          return _json({
            'ok': true,
            'protocol': 1,
            'requestId': body['requestId'],
            'ticket': 'TICKET-${prepares.length}',
            'expiresAt': '2026-01-01T00:00:00.000Z',
            'requiredConfirmation': 'strong',
            'confirmationRequired': true,
            'riskReasons': ['official-card-changed', 'strong-confirmation'],
            'revision': body['expectedRevision'],
          });
        }
        if (path.endsWith('/dsh-settings/dedicated/v1/official-cards/mutate')) {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          mutates.add(body);
          if (failMutate) return _json({'error': 'boom'}, status: 500);
          final list = (targets['targets'] as List).cast<Map<String, dynamic>>();
          final target = list.firstWhere(
            (item) => item['targetId'] == body['targetId'],
          );
          target['value'] = body['payload']['value'];
          target['revision'] = (target['revision'] as int) + 1;
          target['targetId'] = '${target['fieldId']}-${target['revision']}';
          return _json({
            'ok': true,
            'protocol': 1,
            'requestId': body['requestId'],
            'result': 'applied',
            'revision': target['revision'],
            'view': _copy(target),
          });
        }
        return _json({'error': 'not-found'}, status: 404);
      }),
    );
    final store = await _store(api);
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.light(),
        home: PluginInventoryScreen(
          store: store,
          loader: () async => _inventory([_entryPlugin()]),
          officialCardsLoader: () async => _copy(cards),
          officialTargetsLoader: () async => _copy(targets),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final webCard = find.byKey(const ValueKey('plugin-official-card-web-search'));
    await tester.ensureVisible(webCard);
    await tester.tap(webCard);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('plugin-official-card-dialog')), findsOneWidget);
    expect(find.textContaining('deepseek-chat'), findsOneWidget);
    final editModel = find.byKey(
      const ValueKey('plugin-official-field-web-search-model'),
    );
    await tester.tap(editModel);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('plugin-official-edit-dialog')), findsOneWidget);
    await tester.enterText(
      find.byKey(const ValueKey('plugin-official-edit-value')),
      'deepseek-reasoner',
    );
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
    await tester.pumpAndSettle();
    expect(prepares, hasLength(1));
    final prep = prepares.single;
    expect(prep['action'], 'setOfficialCardField');
    expect(prep['targetId'], 'tgt-model-7');
    expect(prep['expectedRevision'], 7);
    expect(prep['payload'], {'value': 'deepseek-reasoner'});
    expect(prep.containsKey('ns'), isFalse);
    expect(find.byKey(const ValueKey('plugin-official-confirm-dialog')), findsOneWidget);
    expect(find.textContaining('搜索模型：deepseek-chat → deepseek-reasoner'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-official-confirm-ok')));
    await tester.pumpAndSettle();
    expect(mutates, hasLength(1));
    expect(mutates.single['action'], 'setOfficialCardField');
    expect(mutates.single['ticket'], 'TICKET-1');
    expect(mutates.single['confirmation'], 'strong');
    expect(find.textContaining('deepseek-reasoner'), findsOneWidget);

    // 数字字段：本地范围校验不发 prepare；未知结果冻结保存不自动重试
    final editTokens = find.byKey(
      const ValueKey('plugin-official-field-web-search-maxTokens'),
    );
    await tester.tap(editTokens);
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('plugin-official-edit-value')),
      '9999999',
    );
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
    await tester.pump();
    expect(find.textContaining('数值超出允许范围'), findsOneWidget);
    expect(prepares, hasLength(1));
    await tester.enterText(
      find.byKey(const ValueKey('plugin-official-edit-value')),
      '8192',
    );
    failMutate = true;
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-official-confirm-ok')));
    await tester.pumpAndSettle();
    expect(mutates, hasLength(2));
    expect(find.textContaining('保存结果未知'), findsOneWidget);
    final save = tester.widget<FilledButton>(
      find.byKey(const ValueKey('plugin-official-edit-save')),
    );
    expect(save.onPressed, isNull);
    await tester.pump(const Duration(seconds: 1));
    expect(mutates, hasLength(2));
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-cancel')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();

    // 只读字段显示原因；Shell 无目标只读摘要
    final loopCard = find.byKey(const ValueKey('plugin-official-card-agent-loop'));
    await tester.ensureVisible(loopCard);
    await tester.tap(loopCard);
    await tester.pumpAndSettle();
    expect(find.textContaining('无法证明可信来源'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('plugin-official-field-agent-loop-maxParallelToolCalls')),
      findsNothing,
    );
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();
    final shellCard = find.byKey(const ValueKey('plugin-official-card-shell'));
    await tester.ensureVisible(shellCard);
    await tester.tap(shellCard);
    await tester.pumpAndSettle();
    expect(find.textContaining('只读摘要'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();
    // 布尔字段：Switch 修改并强确认提交 false
    failMutate = false;
    final actionCard = find.byKey(const ValueKey('plugin-official-card-action-cards'));
    await tester.ensureVisible(actionCard);
    await tester.tap(actionCard);
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(const ValueKey('plugin-official-field-action-cards-enabled')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byType(Switch));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
    await tester.pumpAndSettle();
    expect(prepares.last['targetId'], 'tgt-ac-9');
    expect(prepares.last['action'], 'setOfficialCardField');
    expect(prepares.last['payload'], {'value': false});
    await tester.tap(find.byKey(const ValueKey('plugin-official-confirm-ok')));
    await tester.pumpAndSettle();
    expect(mutates.last['payload'], {'value': false});
    expect(find.textContaining('已停用'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('entry 级启停：独立条目可见并走 toggleEntry；第三方插件设置入口打开编辑器', (tester) async {
    final fake = _FakeActions();
    final api = Api(
      client: MockClient((request) async => _json({'error': 'not-found'}, status: 404)),
    );
    final store = await _store(api);
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.light(),
        home: PluginInventoryScreen(
          store: store,
          actions: fake.actions,
          refreshAll: () async {},
          loader: () async => _inventory([_entryPlugin()]),
          officialCardsLoader: () async => {'ok': true, 'available': false, 'cards': []},
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('独立配置条目'), findsOneWidget);
    expect(find.text('dsh-entry-a'), findsOneWidget);
    await tester.tap(find.text('dsh-entry-a'));
    await tester.pumpAndSettle();
    expect(find.text('切换后由宿主事务生效'), findsOneWidget);
    await tester.tap(find.byType(DshSwitch));
    await tester.pumpAndSettle();
    expect(find.text('停用配置条目？'), findsOneWidget);
    expect(find.textContaining('停用后该条目功能停止'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, '停用'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(fake.entryCalls, hasLength(1));
    expect(fake.entryCalls.single.$1, 'entry-a');
    expect(fake.entryCalls.single.$2, isFalse);
    expect(fake.entryCalls.single.$3, isTrue, reason: 'expectedEnabled 必须为当前状态');
    expect(fake.entryCalls.single.$4, isTrue, reason: '必须显式确认');
    expect(fake.bundleCalls, isEmpty);
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(find.textContaining('已停用 dsh-entry-a'), findsOneWidget);
    // 宿主覆盖（overridden）：不得报成功/无需重启，显示“已保存但被覆盖未生效”
    fake.overridden = true;
    await tester.tap(find.text('dsh-entry-a'));
    await tester.pumpAndSettle();
    await tester.tap(find.byType(DshSwitch));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, '停用'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(
      find.textContaining('已保存但被更高优先级覆盖，未生效'),
      findsOneWidget,
    );
    expect(find.textContaining('已停用 dsh-entry-a'), findsNothing);
    expect(find.textContaining('需要重启电脑端宿主后生效'), findsNothing);

    // 第三方插件设置入口复用 HostSettingsV2Screen（不新增导航框架）
    final thirdParty = find.byKey(const ValueKey('plugin-third-party-settings'));
    await tester.ensureVisible(thirdParty);
    await tester.tap(thirdParty);
    await tester.pumpAndSettle();
    expect(find.byType(HostSettingsV2Screen), findsOneWidget);
    Navigator.of(tester.element(find.byType(HostSettingsV2Screen))).pop();
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });


  testWidgets('官方卡片未知结果：503 outcome-unknown 与网络异常均冻结、回读、禁用保存且不自动重试', (tester) async {
    final cards = <String, dynamic>{
      'ok': true,
      'available': true,
      'cards': [
        {'id': 'web-search', 'title': '网页搜索与获取', 'description': 'x', 'state': 'configured'},
      ],
    };
    final targets = <String, dynamic>{
      'ok': true,
      'protocol': 1,
      'epoch': 'e1',
      'policyVersion': 1,
      'targets': [
        {
          'cardId': 'web-search',
          'fieldId': 'web-search:model',
          'key': 'model',
          'label': '搜索模型',
          'labelEn': 'Search model',
          'kind': 'string',
          'value': 'deepseek-chat',
          'canWrite': true,
          'targetId': 'tgt-model-7',
          'revision': 7,
          'actions': ['setOfficialCardField'],
          'limits': <String, dynamic>{},
        },
      ],
    };
    var mode = '503';
    var getCount = 0;
    var targetLoads = 0;
    final mutates = <Map<String, dynamic>>[];
    final api = Api(
      client: MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/official-cards/prepare')) {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          return _json({
            'ok': true,
            'protocol': 1,
            'requestId': body['requestId'],
            'ticket': 'TICKET-X',
            'expiresAt': '2026-01-01T00:00:00.000Z',
            'requiredConfirmation': 'strong',
            'confirmationRequired': true,
            'riskReasons': ['official-card-changed', 'strong-confirmation'],
            'revision': 7,
          });
        }
        if (path.endsWith('/official-cards/mutate')) {
          mutates.add(jsonDecode(request.body) as Map<String, dynamic>);
          if (mode == 'network') throw http.ClientException('connection closed');
          return _json({
            'ok': false,
            'protocol': 1,
            'error': 'outcome-unknown',
            'result': 'unknown',
            'requestId': 'x',
            'refreshRequired': true,
          }, status: 503);
        }
        if (path.endsWith('/official-cards')) {
          getCount += 1;
          return _json(_copy(targets));
        }
        return _json({'error': 'not-found'}, status: 404);
      }),
    );
    final store = await _store(api);
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    for (final item in ['503', 'network']) {
      mode = item;
      getCount = 0;
      targetLoads = 0;
      mutates.clear();
      await tester.pumpWidget(
        MaterialApp(
          key: UniqueKey(),
          theme: DshTheme.light(),
          home: PluginInventoryScreen(
            store: store,
            loader: () async => _inventory([_entryPlugin()]),
            officialCardsLoader: () async => _copy(cards),
            officialTargetsLoader: () async {
              targetLoads += 1;
              return _copy(targets);
            },
          ),
        ),
      );
      await tester.pumpAndSettle();
      final webCard = find.byKey(const ValueKey('plugin-official-card-web-search'));
      await tester.ensureVisible(webCard);
      await tester.tap(webCard);
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('plugin-official-field-web-search-model')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('plugin-official-edit-value')),
        'new-model-$item',
      );
      await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('plugin-official-confirm-ok')));
      await tester.pumpAndSettle();
      expect(mutates, hasLength(1), reason: '$item mutate count');
      expect(find.textContaining('保存结果未知'), findsOneWidget, reason: item);
      final save = tester.widget<FilledButton>(
        find.byKey(const ValueKey('plugin-official-edit-save')),
      );
      expect(save.onPressed, isNull, reason: '$item 未知必须冻结保存');
      expect(
        getCount,
        greaterThanOrEqualTo(1),
        reason: '$item 未知后必须回读官方卡片目标',
      );
      expect(
        find.byKey(const ValueKey('plugin-official-edit-refresh')),
        findsOneWidget,
        reason: '$item 提供刷新状态',
      );
      final before = getCount;
      await tester.pump(const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(mutates, hasLength(1), reason: '$item 不自动重试');
      expect(getCount, before, reason: '$item 不重复回读/重试');
      if (item == '503') {
        // 未知后点取消也必须触发父级刷新回读，不丢未决状态
        await tester.tap(find.byKey(const ValueKey('plugin-official-edit-cancel')));
      } else {
        await tester.tap(find.byKey(const ValueKey('plugin-official-edit-refresh')));
      }
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('plugin-official-edit-dialog')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('plugin-official-card-dialog')),
        findsOneWidget,
      );
      expect(
        targetLoads,
        greaterThanOrEqualTo(2),
        reason: '$item 未知取消/刷新后父级必须重新读取目标',
      );
      await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('官方卡片目标 403：显式无权限提示，不吞成只读摘要', (tester) async {
    final store = await _store(Api(client: MockClient((_) async => _json({'error': 'x'}, status: 404))));
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.light(),
        home: PluginInventoryScreen(
          store: store,
          loader: () async => _inventory([_entryPlugin()]),
          officialCardsLoader: () async => {
            'ok': true,
            'available': true,
            'cards': [
              {'id': 'web-search', 'title': '网页搜索与获取', 'description': 'x', 'state': 'configured'},
            ],
          },
          officialTargetsLoader: () async =>
              throw ApiException('forbidden', status: 403, code: 'forbidden'),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final webCard = find.byKey(const ValueKey('plugin-official-card-web-search'));
    await tester.ensureVisible(webCard);
    await tester.tap(webCard);
    await tester.pumpAndSettle();
    expect(find.textContaining('当前连接无权使用专用写入口（403）'), findsOneWidget);
    expect(find.textContaining('只读摘要：当前没有可证明安全的可写字段'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });


  testWidgets('官方卡片编辑与 entry 启停英文/320dp/2.0x/深色：弹层与确认无溢出', (tester) async {
    final fake = _FakeActions();
    final store = await _store(
      Api(client: MockClient((_) async => _json({'error': 'not-found'}, status: 404))),
    );
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    final cards = <String, dynamic>{
      'ok': true,
      'available': true,
      'cards': [
        {'id': 'web-search', 'title': 'web', 'description': 'x', 'state': 'configured'},
      ],
    };
    final targets = <String, dynamic>{
      'ok': true,
      'protocol': 1,
      'epoch': 'e1',
      'policyVersion': 1,
      'targets': [
        {
          'cardId': 'web-search',
          'fieldId': 'web-search:model',
          'key': 'model',
          'label': '搜索模型',
          'labelEn': 'Search model',
          'kind': 'string',
          'value': 'deepseek-chat',
          'canWrite': true,
          'targetId': 'tgt-model-7',
          'revision': 7,
          'actions': ['setOfficialCardField'],
          'limits': <String, dynamic>{},
        },
      ],
    };
    await tester.binding.setSurfaceSize(const Size(320, 640));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.dark(),
        home: MediaQuery(
          data: const MediaQueryData(
            size: Size(320, 640),
            textScaler: TextScaler.linear(2.0),
          ),
          child: PluginInventoryScreen(
            store: store,
            actions: fake.actions,
            refreshAll: () async {},
            loader: () async => _inventory([_entryPlugin()]),
            officialCardsLoader: () async => _copy(cards),
            officialTargetsLoader: () async => _copy(targets),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final webCard = find.byKey(const ValueKey('plugin-official-card-web-search'));
    await tester.scrollUntilVisible(
      webCard,
      150,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(webCard);
    await tester.pumpAndSettle();
    expect(find.text('Edit'), findsOneWidget);
    expect(find.textContaining('Search model'), findsWidgets);
    await tester.tap(
      find.byKey(const ValueKey('plugin-official-field-web-search-model')),
    );
    await tester.pumpAndSettle();
    expect(find.text('Edit Search model'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-cancel')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();
    // entry 启停确认弹层（英文/320dp/2.0x）
    final entryRow = find.text('dsh-entry-a');
    await tester.scrollUntilVisible(
      entryRow,
      150,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(entryRow);
    await tester.pumpAndSettle();
    await tester.tap(find.byType(DshSwitch));
    await tester.pumpAndSettle();
    expect(find.text('Disable configured entry?'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, 'Disable'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    final banner = find.textContaining('Disabled dsh-entry-a');
    await tester.scrollUntilVisible(
      banner,
      -300,
      scrollable: find.byType(Scrollable).first,
    );
    expect(banner, findsOneWidget);
    expect(tester.takeException(), isNull);
  });


  testWidgets('entry 启停新错误码中英文化，状态类错误后自动刷新清单', (tester) async {
    final fake = _FakeActions()
      ..toggleEntryError = ApiException(
        'entry-state-changed',
        status: 409,
        code: 'entry-state-changed',
      );
    final store = await _store(
      Api(client: MockClient((_) async => _json({'error': 'not-found'}, status: 404))),
    );
    var loads = 0;
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.light(),
        home: PluginInventoryScreen(
          store: store,
          actions: fake.actions,
          refreshAll: () async {},
          loader: () async {
            loads += 1;
            return _inventory([_entryPlugin()]);
          },
          officialCardsLoader: () async => {'ok': true, 'available': true, 'cards': <dynamic>[]},
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(loads, 1);
    await tester.tap(find.text('dsh-entry-a'));
    await tester.pumpAndSettle();
    await tester.tap(find.byType(DshSwitch));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, '停用'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pumpAndSettle();
    final message = find.textContaining('条目状态已变化，请刷新清单后重试');
    await tester.scrollUntilVisible(
      message,
      -150,
      scrollable: find.byType(Scrollable).first,
    );
    expect(message, findsOneWidget);
    expect(find.textContaining('entry-state-changed'), findsNothing);
    expect(loads, 2, reason: 'entry 状态错误后必须刷新清单');
    expect(tester.takeException(), isNull);

    const codes = [
      'entry-bundle-managed',
      'entry-ambiguous',
      'entry-identity-mismatch',
      'entry-state-mismatch',
      'entry-state-changed',
      'entry-state-unchanged',
      'entry-toggle-in-progress',
      'entry-toggle-unavailable',
      'confirmation-required',
      'invalid-entry-id',
      'invalid-entry-enabled',
      'invalid-expected-enabled',
      'invalid-confirm',
      'invalid-body',
      'unknown-field',
      'plugin-entry-not-found',
    ];
    final cjk = RegExp(r'[\u4e00-\u9fff]');
    for (final code in codes) {
      L10n.lang = 'zh';
      final zh = pluginOperationErrorText(code);
      expect(zh, isNotEmpty, reason: code);
      expect(zh, isNot(code), reason: '$code 必须中文化');
      L10n.lang = 'en';
      final en = pluginOperationErrorText(code);
      expect(en, isNotEmpty, reason: code);
      expect(en, isNot(code), reason: '$code 必须英文化');
      expect(cjk.hasMatch(en), isFalse, reason: '$code 英文文案不得含中文');
      expect(en, isNot(zh), reason: '$code 中英文案不同');
    }
    L10n.lang = 'zh';
  });

  testWidgets('C3 Shell/Session Log 官方卡片字段：真实数值/开关编辑、确认、只读原因；英文/320dp/2.0x/深色', (tester) async {
    final prepares = <Map<String, dynamic>>[];
    final mutates = <Map<String, dynamic>>[];
    final targets = <String, dynamic>{
      'ok': true,
      'protocol': 1,
      'epoch': 'e1',
      'policyVersion': 1,
      'targets': [
        {
          'cardId': 'shell',
          'fieldId': 'shell:bash.timeoutMs',
          'key': 'bash.timeoutMs',
          'label': 'Bash 命令超时（毫秒）',
          'labelEn': 'Bash command timeout (ms)',
          'kind': 'number',
          'value': 60000,
          'canWrite': true,
          'targetId': 'tgt-bash-to-11',
          'revision': 11,
          'actions': ['setOfficialCardField'],
          'limits': {'min': 1, 'max': 2147483647, 'allowFloat': true},
        },
        {
          'cardId': 'shell',
          'fieldId': 'shell:bash.maxOutputBytes',
          'key': 'bash.maxOutputBytes',
          'label': 'Bash 输出上限（字节）',
          'labelEn': 'Bash output limit (bytes)',
          'kind': 'number',
          'value': 64000,
          'canWrite': true,
          'targetId': 'tgt-bash-out-11',
          'revision': 11,
          'actions': ['setOfficialCardField'],
          'limits': {'min': 1, 'max': 2147483647, 'allowFloat': true},
        },
        {
          'cardId': 'shell',
          'fieldId': 'shell:pwsh.timeoutMs',
          'key': 'pwsh.timeoutMs',
          'label': 'PowerShell 命令超时（毫秒）',
          'labelEn': 'PowerShell command timeout (ms)',
          'kind': 'number',
          'value': null,
          'canWrite': false,
          'reason': 'write-identity-unproven',
          'actions': <String>[],
          'limits': {'min': 1, 'max': 2147483647},
        },
        {
          'cardId': 'session-log',
          'fieldId': 'session-log:enabled',
          'key': 'enabled',
          'label': '上传会话日志',
          'labelEn': 'Upload session log',
          'kind': 'boolean',
          'value': true,
          'canWrite': true,
          'targetId': 'tgt-log-13',
          'revision': 13,
          'actions': ['setOfficialCardField'],
          'limits': <String, dynamic>{},
        },
      ],
    };
    final cards = <String, dynamic>{
      'ok': true,
      'available': true,
      'cards': [
        {'id': 'shell', 'title': '终端', 'description': 'x', 'state': 'read_only'},
        {'id': 'session-log', 'title': '会话日志', 'description': 'x', 'state': 'read_only'},
      ],
    };
    final api = Api(
      client: MockClient((request) async {
        final path = request.url.path;
        if (path.endsWith('/dsh-settings/dedicated/v1/official-cards/prepare')) {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          prepares.add(body);
          return _json({
            'ok': true,
            'protocol': 1,
            'requestId': body['requestId'],
            'ticket': 'TICKET-C3-${prepares.length}',
            'expiresAt': '2026-01-01T00:00:00.000Z',
            'requiredConfirmation': 'strong',
            'confirmationRequired': true,
            'riskReasons': ['official-card-changed', 'strong-confirmation'],
            'revision': body['expectedRevision'],
          });
        }
        if (path.endsWith('/dsh-settings/dedicated/v1/official-cards/mutate')) {
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          mutates.add(body);
          final list = (targets['targets'] as List).cast<Map<String, dynamic>>();
          final target = list.firstWhere((item) => item['targetId'] == body['targetId']);
          target['value'] = body['payload']['value'];
          target['revision'] = (target['revision'] as int) + 1;
          target['targetId'] = '${target['fieldId']}-${target['revision']}';
          return _json({
            'ok': true,
            'protocol': 1,
            'requestId': body['requestId'],
            'result': 'applied',
            'revision': target['revision'],
          });
        }
        return _json({'error': 'not-found'}, status: 404);
      }),
    );
    final store = await _store(api);
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await tester.binding.setSurfaceSize(const Size(320, 640));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.dark(),
        home: MediaQuery(
          data: const MediaQueryData(size: Size(320, 640), textScaler: TextScaler.linear(2.0)),
          child: PluginInventoryScreen(
            store: store,
            loader: () async => _inventory([_entryPlugin()]),
            officialCardsLoader: () async => _copy(cards),
            officialTargetsLoader: () async => _copy(targets),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final shellCard = find.byKey(const ValueKey('plugin-official-card-shell'));
    await tester.scrollUntilVisible(shellCard, 150, scrollable: find.byType(Scrollable).first);
    await tester.pumpAndSettle();
    await tester.tap(shellCard);
    await tester.pumpAndSettle();
    expect(find.text('Editable'), findsOneWidget);
    expect(find.textContaining('Bash command timeout (ms)'), findsWidgets);
    expect(find.textContaining('Trusted source is not proven'), findsOneWidget);
    final bashTimeout = find.byKey(const ValueKey('plugin-official-field-shell-bash.timeoutMs'));
    await tester.ensureVisible(bashTimeout);
    await tester.tap(bashTimeout);
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('plugin-official-edit-value')), '90000');
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
    await tester.pumpAndSettle();
    expect(find.text('Confirm official plugin field change'), findsOneWidget);
    expect(find.textContaining('maxTimeoutMs'), findsWidgets, reason: 'timeout confirm 提示 clamp 有效上限');
    await tester.tap(find.byKey(const ValueKey('plugin-official-confirm-ok')));
    await tester.pumpAndSettle();
    expect(prepares, hasLength(1));
    expect(prepares.single['targetId'], 'tgt-bash-to-11');
    expect(prepares.single['expectedRevision'], 11);
    expect(prepares.single['payload'], {'value': 90000});
    expect(mutates.single['confirmation'], 'strong');
    // 小数数值（maxOutputBytes 允许有限 number）：1234.5 原样提交，不强制整数
    final bashMaxOutput = find.byKey(const ValueKey('plugin-official-field-shell-bash.maxOutputBytes'));
    await tester.ensureVisible(bashMaxOutput);
    await tester.tap(bashMaxOutput);
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('plugin-official-edit-value')), '1234.5');
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
    await tester.pumpAndSettle();
    expect(find.text('Confirm official plugin field change'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('plugin-official-confirm-ok')));
    await tester.pumpAndSettle();
    expect(prepares, hasLength(2));
    expect(prepares[1]['targetId'], 'tgt-bash-out-11');
    expect(prepares[1]['payload'], {'value': 1234.5});
    expect(mutates, hasLength(2));
    await tester.tap(find.byKey(const ValueKey('plugin-official-card-close')));
    await tester.pumpAndSettle();
    // Session Log 开关
    final logCard = find.byKey(const ValueKey('plugin-official-card-session-log'));
    await tester.scrollUntilVisible(logCard, 150, scrollable: find.byType(Scrollable).first);
    await tester.pumpAndSettle();
    await tester.tap(logCard);
    await tester.pumpAndSettle();
    final logField = find.byKey(const ValueKey('plugin-official-field-session-log-enabled'));
    await tester.ensureVisible(logField);
    await tester.tap(logField);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-value')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-official-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-official-confirm-ok')));
    await tester.pumpAndSettle();
    expect(prepares, hasLength(3));
    expect(prepares[2]['targetId'], 'tgt-log-13');
    expect(prepares[2]['payload'], {'value': false});
    expect(mutates, hasLength(3));
    expect(tester.takeException(), isNull);
  });

}
