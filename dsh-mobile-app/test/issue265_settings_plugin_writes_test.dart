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
  final entryCalls = <(String, bool)>[];
  final bundleCalls = <(String, bool)>[];
  PluginOperation get _running => const PluginOperation(
    opId: 'op-1',
    action: 'toggle',
    name: 'dsh-entry-a',
    targetVersion: 'off',
    status: 'running',
    steps: [PluginOperationStep(key: 'save', state: 'running')],
  );
  PluginOperation get _done => const PluginOperation(
    opId: 'op-1',
    action: 'toggle',
    name: 'dsh-entry-a',
    targetVersion: 'off',
    status: 'succeeded',
    restartRequired: true,
    steps: [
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
    toggleEntry: (id, enabled) async {
      entryCalls.add((id, enabled));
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
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(fake.entryCalls, hasLength(1));
    expect(fake.entryCalls.single.$1, 'entry-a');
    expect(fake.entryCalls.single.$2, isFalse);
    expect(fake.bundleCalls, isEmpty);
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(find.textContaining('已停用 dsh-entry-a'), findsOneWidget);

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
}
