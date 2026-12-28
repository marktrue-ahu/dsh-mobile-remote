// #264 A2：模型列表编辑 + Agent 默认预设专用页最小安全写 UI（最小闭环）。
// 覆盖：写流程/确认/取消、409 保留草稿与重基、票过期重确认、未知冻结回读不重试、
// 只读降级/旧宿主无控件、英文/320dp/2.0x/深色布局，以及请求体不含 ns/path/ref。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/dsh_settings_center_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

Map<String, dynamic> _copy(Map<String, dynamic> source) =>
    (jsonDecode(jsonEncode(source)) as Map).cast<String, dynamic>();
List<Map<String, dynamic>> _copyList(List<Map<String, dynamic>> source) =>
    (jsonDecode(jsonEncode(source)) as List).cast<Map<String, dynamic>>();

Future<AppStore> _store() async {
  final store = AppStore();
  await store.loadPrefs();
  store.api.baseUrl = 'http://192.168.1.20:3080';
  return store;
}

Map<String, dynamic> _modelsTarget({
  int revision = 3,
  String targetId = 'tgt-models-3',
  bool canWrite = true,
  String flashName = 'DeepSeek Flash',
  List<String>? actions,
  Map<String, dynamic>? config,
  String? deleteReason,
  String providerId = 'deepseek-official',
  String name = 'DeepSeek API',
  Map<String, dynamic>? key,
  String? kind,
  Map<String, dynamic>? discovery,
}) => {
  'providerId': providerId,
  'name': name,
  if (kind != null) 'kind': kind,
  if (discovery != null) 'discovery': discovery,
  if (canWrite) 'targetId': targetId,
  if (canWrite) 'revision': revision,
  'canWrite': canWrite,
  if (!canWrite) 'reason': 'write-identity-unproven',
  if (canWrite && deleteReason != null) 'deleteReason': deleteReason,
  'actions': canWrite ? (actions ?? ['editModels']) : <String>[],
  'values': {
    'models': [
      {'id': 'deepseek-flash', 'name': flashName},
      {'id': 'deepseek-v4-pro'},
    ],
    if (config != null) 'config': config,
  },
  'limits': {
    'maxModels': 100,
    'modelIdMaxLength': 120,
    'modelNameMaxLength': 120,
  },
  'key': key ?? {
    'state': 'unknown',
    'canSet': false,
    'canUnset': false,
    'reason': 'credential-write-not-enabled',
  },
};

Map<String, dynamic> _defaultGeneralData() => {
  'ok': true,
  'available': true,
  'rows': [
    {
      'id': 'dsh-version',
      'group': 'about',
      'title': 'Version',
      'value': '0.3.0-rc.4',
      'status': 'available',
      'readOnly': true,
    },
  ],
};

Map<String, dynamic> _officialCardsData() => {
  'ok': true,
  'protocol': 1,
  'epoch': 'epoch-1',
  'policyVersion': 1,
  'targets': <Map<String, dynamic>>[],
};
Map<String, dynamic> _modelsDedicated({
  int revision = 3,
  String targetId = 'tgt-models-3',
  bool canWrite = true,
  String flashName = 'DeepSeek Flash',
  List<Map<String, dynamic>>? targets,
  List<Map<String, dynamic>> addTargets = const [],
  Map<String, dynamic>? credentialWrite,
}) => {
  'ok': true,
  'protocol': 1,
  'epoch': 'epoch-1',
  'policyVersion': 1,
  if (credentialWrite != null) 'credentialWrite': credentialWrite,
  'targets':
      targets ??
      [
        _modelsTarget(
          revision: revision,
          targetId: targetId,
          canWrite: canWrite,
          flashName: flashName,
        ),
      ],
  'addTargets': addTargets,
};

Map<String, dynamic> _agentTarget({
  int revision = 2,
  String targetId = 'tgt-agent-2',
  bool canWrite = true,
  String defaultId = 'standard',
  String? storedDefaultId,
  String? reason,
}) => {
  'canWrite': canWrite,
  if (canWrite) 'targetId': targetId,
  if (canWrite) 'revision': revision,
  if (!canWrite) 'reason': reason ?? 'write-identity-unproven',
  'actions': canWrite ? ['setAgentDefault'] : <String>[],
  'values': {
    'defaultId': defaultId,
    'effectiveDefaultId': defaultId,
    'storedDefaultId': storedDefaultId,
  },
  'choices': [
    {'choiceId': 'standard', 'label': 'Standard', 'disabled': false},
    {'choiceId': 'custom-review', 'label': 'Custom Review', 'disabled': false},
    {'choiceId': 'broken-one', 'label': 'Broken preset', 'disabled': true},
  ],
  'limits': {},
};

Map<String, dynamic> _permissionTarget({
  int revision = 4,
  String targetId = 'tgt-permission-4',
  bool canWrite = true,
  String defaultId = 'workspace-write',
  String? storedDefaultId,
  String? reason,
}) => {
  'canWrite': canWrite,
  if (canWrite) 'targetId': targetId,
  if (canWrite) 'revision': revision,
  if (!canWrite) 'reason': reason ?? 'permission-presets-unavailable',
  'actions': canWrite ? ['setPermissionDefault'] : <String>[],
  'values': {
    'defaultId': defaultId,
    'effectiveDefaultId': defaultId,
    'storedDefaultId': storedDefaultId,
  },
  'choices': [
    {
      'choiceId': 'read-only',
      'label': 'Read-only',
      'sandbox': 'read-only',
      'approval': 'ask',
      'disabled': false,
    },
    {
      'choiceId': 'workspace-write',
      'label': 'Workspace write',
      'sandbox': 'workspace-write',
      'approval': 'ask',
      'disabled': false,
    },
    {
      'choiceId': 'danger-full-access',
      'label': 'Full access',
      'sandbox': 'danger-full-access',
      'approval': 'never',
      'disabled': false,
    },
  ],
  'limits': {},
};

Map<String, dynamic> _agentDedicated({
  int revision = 2,
  String targetId = 'tgt-agent-2',
  bool canWrite = true,
  String defaultId = 'standard',
  bool permissionCanWrite = false,
  bool creatorAvailable = false,
  String? agentReason,
  String? permissionReason,
  String? storedAgentDefaultId,
  String? storedPermissionDefaultId,
}) => {
  'ok': true,
  'protocol': 1,
  'epoch': 'epoch-1',
  'policyVersion': 1,
  'agentDefault': _agentTarget(
    revision: revision,
    targetId: targetId,
    canWrite: canWrite,
    defaultId: defaultId,
    storedDefaultId: storedAgentDefaultId,
    reason: agentReason,
  ),
  'permissionDefault': _permissionTarget(
    canWrite: permissionCanWrite,
    defaultId: 'workspace-write',
    storedDefaultId: storedPermissionDefaultId,
    reason: permissionReason,
  ),
  'creator': creatorAvailable
      ? {'available': true, 'presetId': 'cordis'}
      : {'available': false, 'reason': 'cordis-unavailable'},
};

Map<String, dynamic> _presetsData({String defaultId = 'standard'}) => {
  'ok': true,
  'available': true,
  'defaultId': defaultId,
  'canRead': true,
  'presets': [
    {
      'id': 'standard',
      'name': 'Standard',
      'description': 'Default preset',
      'isDefault': defaultId == 'standard',
      'broken': false,
      'builtin': true,
    },
    {
      'id': 'custom-review',
      'name': 'Custom Review',
      'description': 'Custom preset',
      'isDefault': defaultId == 'custom-review',
      'broken': false,
      'builtin': false,
    },
    {
      'id': 'broken-one',
      'name': 'Broken preset',
      'description': 'Broken preset',
      'isDefault': defaultId == 'broken-one',
      'broken': true,
      'builtin': true,
    },
  ],
  'truncated': false,
};

List<Map<String, dynamic>> _providersData({
  String flashName = 'DeepSeek Flash',
}) => [
  {
    'id': 'deepseek-account',
    'name': 'DeepSeek Account',
    'dormant': false,
    'keyConfigured': false,
    'catalogModels': null,
  },
  {
    'id': 'deepseek-official',
    'name': 'DeepSeek API',
    'dormant': false,
    'keyStatus': 'configured',
    'baseURL': 'https://api.deepseek.com',
    'catalogModels': [
      {'id': 'deepseek-flash', 'name': flashName},
      {'id': 'deepseek-v4-pro'},
    ],
  },
];

Catalog _catalogData({String flashName = 'DeepSeek Flash'}) => Catalog(
  models: [
    CatalogModel(
      provider: 'deepseek-official',
      id: 'deepseek-flash',
      name: flashName,
      contextWindow: 128000,
    ),
  ],
  permissionPresets: const [],
  agentPresets: const [],
  defaults: const {},
  rechargeUrl: '',
  providers: const [],
);

class _FakeDedicatedSource
    implements DshSettingsCenterDataSource, DshSettingsDedicatedSource {
  Map<String, dynamic> modelsDedicated;
  Map<String, dynamic> agentDedicated;
  Map<String, dynamic> officialCards;
  Map<String, dynamic> general;
  Map<String, dynamic> presets;
  List<Map<String, dynamic>> providers;
  Catalog catalog;
  Object? modelsDedicatedError;
  Object? agentDedicatedError;
  Object? officialCardsError;
  Object? presetsError;
  Duration agentDedicatedDelay = Duration.zero;
  Future<Map<String, dynamic>?> Function(
    String domain,
    Map<String, dynamic> body,
  )?
  onPrepare;
  Future<Map<String, dynamic>?> Function(
    String domain,
    Map<String, dynamic> body,
  )?
  onMutate;

  int modelsDedicatedCalls = 0;
  int agentDedicatedCalls = 0;
  final List<String> catalogCandidateCalls = [];
  Object? catalogCandidatesError;
  Future<Map<String, dynamic>> Function(String providerId)? onCatalogCandidates;
  int credentialCalls = 0;
  final List<Map<String, dynamic>> credentialBodies = [];
  Future<Map<String, dynamic>> Function(Map<String, dynamic> body)? onCredential;
  int prepareCalls = 0;
  int mutateCalls = 0;
  final List<Map<String, dynamic>> prepareBodies = [];
  final List<Map<String, dynamic>> mutateBodies = [];

  _FakeDedicatedSource({
    Map<String, dynamic>? modelsDedicated,
    Map<String, dynamic>? agentDedicated,
    Map<String, dynamic>? officialCards,
    Map<String, dynamic>? general,
    Map<String, dynamic>? presets,
    List<Map<String, dynamic>>? providers,
    Catalog? catalog,
    this.modelsDedicatedError,
    this.agentDedicatedError,
    this.officialCardsError,
    this.presetsError,
  }) : modelsDedicated = modelsDedicated ?? _modelsDedicated(),
       agentDedicated = agentDedicated ?? _agentDedicated(),
       officialCards = officialCards ?? _officialCardsData(),
       general = general ?? _defaultGeneralData(),
       presets = presets ?? _presetsData(),
       providers = providers ?? _providersData(),
       catalog = catalog ?? _catalogData();

  @override
  Future<Map<String, dynamic>> fetchAccount({String locale = 'zh'}) async => {
    'ok': true,
    'available': true,
    'signedIn': true,
    'status': 'signed-in',
    'profileStatus': 'ready',
    'profile': {'name': 'Test User', 'contact': '138****0000'},
    'balanceStatus': 'ready',
    'balance': {'wallets': [], 'bonusWallets': []},
  };

  @override
  Future<Map<String, dynamic>> fetchGeneral({String locale = 'zh'}) async =>
      _copy(general);

  @override
  Future<Map<String, dynamic>> fetchRemote() async => {
    'ok': true,
    'available': true,
    'url': '',
    'availability': 'available',
  };

  @override
  Future<Map<String, dynamic>> fetchPluginCards() async => {
    'ok': true,
    'available': true,
    'cards': [],
  };

  @override
  Future<Map<String, dynamic>> fetchAgentPresets() async {
    if (presetsError != null) throw presetsError!;
    return _copy(presets);
  }

  @override
  Future<Map<String, dynamic>> fetchAgentPresetComposition(String id) async => {
    'ok': true,
    'available': true,
    'compositionAvailable': true,
    'id': id,
    'name': id,
    'content': 'preset: $id\n',
    'truncated': false,
    'copyAllowed': true,
    'redactedRows': 0,
  };

  @override
  Future<List<Map<String, dynamic>>> fetchProviders() async =>
      _copyList(providers);

  @override
  Future<Catalog> fetchCatalog() async => catalog;

  @override
  Future<Map<String, dynamic>> fetchDedicatedModels() async {
    modelsDedicatedCalls += 1;
    if (modelsDedicatedError != null) throw modelsDedicatedError!;
    return _copy(modelsDedicated);
  }

  @override
  Future<Map<String, dynamic>> fetchDedicatedAgentPresets() async {
    agentDedicatedCalls += 1;
    if (agentDedicatedDelay > Duration.zero) {
      await Future<void>.delayed(agentDedicatedDelay);
    }
    if (agentDedicatedError != null) throw agentDedicatedError!;
    return _copy(agentDedicated);
  }

  @override
  Future<Map<String, dynamic>> fetchDedicatedOfficialCards() async {
    if (officialCardsError != null) throw officialCardsError!;
    return _copy(officialCards);
  }

  @override
  Future<Map<String, dynamic>> fetchCatalogCandidates(String providerId) async {
    catalogCandidateCalls.add(providerId);
    if (catalogCandidatesError != null) throw catalogCandidatesError!;
    if (onCatalogCandidates != null) {
      return _copy(await onCatalogCandidates!(providerId));
    }
    return {
      'ok': true,
      'protocol': 1,
      'providerId': providerId,
      'mode': 'catalog-inventory',
      'candidates': <Map<String, dynamic>>[],
      'truncated': false,
    };
  }

  List<Map<String, dynamic>> _modelDiff(
    Map<String, dynamic> body,
    Map<String, dynamic> target,
  ) {
    final values = _asMap(target['values']);
    final current = _asList(values['models']);
    final desired = _asList(
      _asMap(_asMap(body['payload'])['changes'])['models'],
    );
    final currentById = {for (final item in current) '${item['id']}': item};
    final desiredIds = desired.map((item) => '${item['id']}').toSet();
    final out = <Map<String, dynamic>>[];
    for (final item in desired) {
      final id = '${item['id']}';
      final before = currentById[id];
      if (before == null) {
        out.add({'kind': 'add', 'id': id, 'name': '${item['name'] ?? ''}'});
      } else if ('${before['name'] ?? ''}' != '${item['name'] ?? ''}') {
        out.add({
          'kind': 'edit',
          'id': id,
          'before': '${before['name'] ?? ''}',
          'after': '${item['name'] ?? ''}',
        });
      }
    }
    for (final item in current) {
      final id = '${item['id']}';
      if (!desiredIds.contains(id)) {
        out.add({'kind': 'remove', 'id': id, 'name': '${item['name'] ?? ''}'});
      }
    }
    return out;
  }

  Map<String, dynamic> _defaultPrepare(
    String domain,
    Map<String, dynamic> body,
  ) {
    final requestId = '${body['requestId'] ?? ''}';
    if (domain == 'models') {
      final target = _asMap(_asList(modelsDedicated['targets']).first);
      return {
        'ok': true,
        'protocol': 1,
        'requestId': requestId,
        'ticket': 'TICKET-$prepareCalls',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['models-changed', 'strong-confirmation'],
        'diff': _modelDiff(body, target),
        'revision': target['revision'],
      };
    }
    final isPermission = body['action'] == 'setPermissionDefault';
    final target = _asMap(
      isPermission ? agentDedicated['permissionDefault'] : agentDedicated['agentDefault'],
    );
    final before = '${_asMap(target['values'])['effectiveDefaultId'] ?? _asMap(target['values'])['defaultId'] ?? ''}';
    final after = '${_asMap(body['payload'])['choiceId'] ?? ''}';
    Map<String, dynamic> effectOf(String id) {
      if (!isPermission) return const {};
      for (final choice in _asList(target['choices'])) {
        if ('${choice['choiceId'] ?? ''}' == id) {
          return {
            'sandbox': choice['sandbox'],
            'approval': choice['approval'],
          };
        }
      }
      return const {};
    }
    return {
      'ok': true,
      'protocol': 1,
      'requestId': requestId,
      'ticket': 'TICKET-$prepareCalls',
      'expiresAt': '2026-01-01T00:00:00.000Z',
      'requiredConfirmation': 'strong',
      'confirmationRequired': true,
      'riskReasons': isPermission
          ? ['permission-default-changed', 'strong-confirmation']
          : ['default-preset-changed', 'strong-confirmation'],
      'diff': [
        {
          'kind': 'edit',
          'field': isPermission ? 'defaultPreset' : 'selectedDefault',
          'before': before,
          'after': after,
          if (isPermission) 'beforeEffect': effectOf(before),
          if (isPermission) 'afterEffect': effectOf(after),
        },
      ],
      'revision': target['revision'],
    };
  }

  Map<String, dynamic> _defaultMutate(
    String domain,
    Map<String, dynamic> body,
  ) {
    final requestId = '${body['requestId'] ?? ''}';
    if (domain == 'models') {
      final target = _rawMap(_rawList(modelsDedicated['targets']).first);
      final desired = _asList(
        _asMap(_asMap(body['payload'])['changes'])['models'],
      );
      final revision = (target['revision'] as int) + 1;
      target['revision'] = revision;
      target['targetId'] = 'tgt-models-$revision';
      target['values'] = {'models': desired};
      final first = desired.isNotEmpty ? desired.first : null;
      final flashName = first == null ? '' : '${first['name'] ?? ''}';
      providers = _providersData(
        flashName: flashName.isEmpty ? 'DeepSeek Flash' : flashName,
      );
      catalog = _catalogData(
        flashName: flashName.isEmpty ? 'DeepSeek Flash' : flashName,
      );
      return {
        'ok': true,
        'protocol': 1,
        'requestId': requestId,
        'result': 'applied',
        'revision': revision,
        'view': _copy(target),
      };
    }
    final isPermission = body['action'] == 'setPermissionDefault';
    final target = _rawMap(
      isPermission ? agentDedicated['permissionDefault'] : agentDedicated['agentDefault'],
    );
    final choiceId = '${_asMap(body['payload'])['choiceId'] ?? ''}';
    final revision = (target['revision'] as int) + 1;
    target['revision'] = revision;
    target['targetId'] = isPermission
        ? 'tgt-permission-$revision'
        : 'tgt-agent-$revision';
    target['values'] = {
      ..._asMap(target['values']),
      'defaultId': choiceId,
      'effectiveDefaultId': choiceId,
    };
    if (!isPermission) presets = _presetsData(defaultId: choiceId);
    return {
      'ok': true,
      'protocol': 1,
      'requestId': requestId,
      'result': 'applied',
      'revision': revision,
      'view': _copy(target),
    };
  }

  @override
  Future<Map<String, dynamic>> prepareDedicated(
    String domain,
    Map<String, dynamic> body,
  ) async {
    prepareCalls += 1;
    final copy = _copy(body);
    prepareBodies.add(copy);
    final custom = onPrepare == null ? null : await onPrepare!(domain, copy);
    if (custom != null) return custom;
    return _defaultPrepare(domain, copy);
  }

  @override
  Future<Map<String, dynamic>> mutateDedicated(
    String domain,
    Map<String, dynamic> body,
  ) async {
    mutateCalls += 1;
    final copy = _copy(body);
    mutateBodies.add(copy);
    final custom = onMutate == null ? null : await onMutate!(domain, copy);
    if (custom != null) return custom;
    return _defaultMutate(domain, copy);
  }

  @override
  Future<Map<String, dynamic>> writeModelCredential(
    Map<String, dynamic> body,
  ) async {
    credentialCalls += 1;
    final copy = _copy(body);
    credentialBodies.add(copy);
    final custom = onCredential == null ? null : await onCredential!(copy);
    if (custom != null) return custom;
    return {
      'ok': true,
      'protocol': 1,
      'requestId': body['requestId'],
      'result': 'applied',
      'configured': true,
      'effect': 'replaced',
    };
  }
}

Map<String, dynamic> _asMap(Object? value) => value is Map
    ? value.map((key, val) => MapEntry('$key', val))
    : <String, dynamic>{};
List<Map<String, dynamic>> _asList(Object? value) => value is List
    ? value.whereType<Map>().map((item) => _asMap(item)).toList()
    : <Map<String, dynamic>>[];
Map<String, dynamic> _rawMap(Object? value) =>
    (value as Map).cast<String, dynamic>();
List<Map<String, dynamic>> _rawList(Object? value) =>
    (value as List).cast<Map<String, dynamic>>();

Future<void> _pumpCenter(
  WidgetTester tester,
  DshSettingsCenterDataSource source, {
  Size size = const Size(390, 844),
  TextScaler scaler = TextScaler.noScaling,
  ThemeData? theme,
  DshSettingsSection initialSection = DshSettingsSection.models,
  AppStore? store,
}) async {
  tester.view.devicePixelRatio = 1.0;
  tester.view.physicalSize = size;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final resolvedStore = store ?? await _store();
  await tester.pumpWidget(
    MaterialApp(
      key: UniqueKey(),
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: scaler),
        child: DshSettingsCenterScreen(
          store: resolvedStore,
          dataSource: source,
          initialSection: initialSection,
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 80));
  await tester.pump(const Duration(milliseconds: 80));
}

Future<void> _openEditSheet(WidgetTester tester) async {
  final provider = find.byKey(
    const ValueKey('dsh-models-provider-deepseek-official'),
  );
  final modelsList = find.byKey(
    const PageStorageKey<String>('dsh-settings-models'),
  );
  final modelsScroll = find
      .descendant(of: modelsList, matching: find.byType(Scrollable))
      .first;
  await tester.scrollUntilVisible(provider, 200, scrollable: modelsScroll);
  await Scrollable.ensureVisible(
    tester.element(provider),
    alignment: 0.5,
    duration: Duration.zero,
  );
  await tester.pumpAndSettle();
  await tester.tap(provider);
  await tester.pumpAndSettle();
  expect(find.byType(DshModelProviderDetailPage), findsOneWidget);
  final edit = find.byKey(const ValueKey('dsh-models-edit'));
  await tester.ensureVisible(edit);
  await tester.tap(edit);
  await tester.pumpAndSettle();
  expect(find.byKey(const ValueKey('dsh-model-edit-save')), findsOneWidget);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });

  testWidgets(
    '模型列表写闭环：改显示名/删/加 → prepare 差异 → 强确认 mutate → 刷新；请求体无 ns/path/ref',
    (tester) async {
      final source = _FakeDedicatedSource();
      await _pumpCenter(tester, source);
      await _openEditSheet(tester);
      await tester.enterText(
        find.byKey(const ValueKey('dsh-model-edit-name-0')),
        'DeepSeek Flash 2',
      );
      await tester.tap(find.byKey(const ValueKey('dsh-model-edit-remove-1')));
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('dsh-model-edit-add')));
      await tester.pump();
      await tester.enterText(
        find.byKey(const ValueKey('dsh-model-edit-id-1')),
        'new-model',
      );
      await tester.enterText(
        find.byKey(const ValueKey('dsh-model-edit-name-1')),
        'New Model',
      );
      await tester.ensureVisible(
        find.byKey(const ValueKey('dsh-model-edit-save')),
      );
      await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
      await tester.pumpAndSettle();
      // 先 prepare，弹确认；尚未 mutate
      expect(source.prepareCalls, 1);
      expect(source.mutateCalls, 0);
      expect(
        find.byKey(const ValueKey('dsh-dedicated-confirm-ok')),
        findsOneWidget,
      );
      expect(find.textContaining('修改显示名：deepseek-flash'), findsOneWidget);
      expect(find.textContaining('新增模型：new-model'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
      await tester.pumpAndSettle();
      expect(source.mutateCalls, 1);
      expect(find.byType(BottomSheet), findsNothing);
      expect(find.byType(DshModelProviderDetailPage), findsNothing);
      expect(
        source.modelsDedicatedCalls,
        greaterThanOrEqualTo(2),
        reason: '保存成功后应刷新列表与专用目标',
      );
      final prep = source.prepareBodies.single;
      expect(prep['action'], 'editModels');
      expect(prep['targetId'], 'tgt-models-3');
      expect(prep['epoch'], 'epoch-1');
      expect(prep['policyVersion'], 1);
      expect(prep['expectedRevision'], 3);
      final requestId = '${prep['requestId']}';
      expect(
        RegExp(
          r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
        ).hasMatch(requestId),
        isTrue,
      );
      final payload = _asMap(prep['payload']);
      expect(_asList(_asMap(payload['changes'])['models']), [
        {'id': 'deepseek-flash', 'name': 'DeepSeek Flash 2'},
        {'id': 'new-model', 'name': 'New Model'},
      ]);
      for (final forbidden in [
        'ns',
        'path',
        'ref',
        'ops',
        'baseURL',
        'apiKey',
      ]) {
        expect(prep.containsKey(forbidden), isFalse);
        expect(payload.containsKey(forbidden), isFalse);
      }
      final mutation = source.mutateBodies.single;
      expect(mutation['action'], 'editModels');
      expect(mutation['targetId'], prep['targetId']);
      expect(mutation['requestId'], requestId);
      expect(mutation['expectedRevision'], 3);
      expect(mutation['ticket'], 'TICKET-1');
      expect(mutation['confirmation'], 'strong');
      for (final forbidden in ['ns', 'path', 'ref', 'ops']) {
        expect(mutation.containsKey(forbidden), isFalse);
      }
      expect(source.prepareCalls, 1);
      expect(source.mutateCalls, 1);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('模型编辑取消与本地校验：取消不保存；重复/空 ID 不请求 prepare', (tester) async {
    final source = _FakeDedicatedSource();
    await _pumpCenter(tester, source);
    await _openEditSheet(tester);
    // 本地校验：添加空 ID 后保存不发请求
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-add')));
    await tester.pump();
    await tester.ensureVisible(
      find.byKey(const ValueKey('dsh-model-edit-save')),
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pump();
    expect(source.prepareCalls, 0);
    expect(find.textContaining('模型 ID 需为'), findsOneWidget);
    // 重复 ID 也不发请求
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-id-2')),
      'deepseek-flash',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pump();
    expect(source.prepareCalls, 0);
    expect(find.text('模型 ID 不能重复'), findsOneWidget);
    // 修好 ID 后 prepare 成功，但取消确认 → 不 mutate
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-id-2')),
      'added-model',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-remove-1')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 1);
    await tester.tap(
      find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')),
    );
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 0);
    expect(find.textContaining('已取消确认'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-model-edit-save')), findsOneWidget);
  });

  testWidgets('模型 409 冲突：保留草稿并载入最新 view/revision，手动重基后新 ID 新票保存', (
    tester,
  ) async {
    final source = _FakeDedicatedSource();
    source.onPrepare = (domain, body) async {
      // 模拟外部已改动：revision 3→4，目标句柄更新
      source.modelsDedicated = _modelsDedicated(
        revision: 4,
        targetId: 'tgt-models-4',
      );
      throw ApiException(
        'conflict',
        status: 409,
        code: 'revision-conflict',
        body: {
          'error': 'revision-conflict',
          'latestRevision': 4,
          'view': _modelsTarget(revision: 4, targetId: 'tgt-models-4'),
        },
      );
    };
    await _pumpCenter(tester, source);
    await _openEditSheet(tester);
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-name-0')),
      'Kept Draft',
    );
    await tester.ensureVisible(
      find.byKey(const ValueKey('dsh-model-edit-save')),
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 1);
    expect(source.mutateCalls, 0);
    expect(find.textContaining('草稿已保留'), findsWidgets);
    expect(
      find.textContaining('Kept Draft'),
      findsOneWidget,
      reason: '冲突后草稿内容必须保留',
    );
    // 手动重基：同草稿再次保存，使用新 targetId/revision/requestId
    source.onPrepare = null;
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 2);
    expect(
      find.byKey(const ValueKey('dsh-dedicated-confirm-ok')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1);
    final second = source.prepareBodies[1];
    final first = source.prepareBodies[0];
    expect(second['targetId'], 'tgt-models-4');
    expect(second['expectedRevision'], 4);
    expect(second['requestId'], isNot(first['requestId']));
    expect(_asList(_asMap(_asMap(second['payload'])['changes'])['models']), [
      {'id': 'deepseek-flash', 'name': 'Kept Draft'},
      {'id': 'deepseek-v4-pro'},
    ]);
    expect(source.mutateBodies.single['targetId'], 'tgt-models-4');
  });

  testWidgets('模型目标在编辑中变为只读：冲突后刷新目标、保留草稿但禁用保存并提示只读', (tester) async {
    final source = _FakeDedicatedSource();
    source.onPrepare = (domain, body) async {
      source.modelsDedicated = _modelsDedicated(canWrite: false);
      throw ApiException(
        'conflict',
        status: 409,
        code: 'revision-conflict',
        body: {
          'error': 'revision-conflict',
          'view': _modelsTarget(canWrite: false),
        },
      );
    };
    await _pumpCenter(tester, source);
    await _openEditSheet(tester);
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-name-0')),
      'Still Drafted',
    );
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 1);
    expect(source.mutateCalls, 0);
    expect(find.textContaining('当前提供商配置已变为只读'), findsOneWidget);
    expect(find.textContaining('Still Drafted'), findsOneWidget);
    final save = tester.widget<FilledButton>(
      find.byKey(const ValueKey('dsh-model-edit-save')),
    );
    expect(save.onPressed, isNull, reason: '目标变为只读后必须禁用保存');
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pump();
    expect(source.prepareCalls, 1);
    expect(tester.takeException(), isNull);
  });

  testWidgets('票过期/确认失效：保留草稿、不自动重试；再次保存重新 prepare/确认后成功', (tester) async {
    final source = _FakeDedicatedSource();
    source.onMutate = (domain, body) async {
      throw ApiException(
        'expired',
        status: 409,
        code: 'ticket-expired',
        body: {'error': 'ticket-expired'},
      );
    };
    await _pumpCenter(tester, source);
    await _openEditSheet(tester);
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-name-0')),
      'After Expiry',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1);
    expect(source.prepareCalls, 1);
    expect(find.textContaining('确认已过期'), findsOneWidget);
    expect(find.textContaining('请重新点击保存并确认'), findsOneWidget);
    expect(find.textContaining('After Expiry'), findsOneWidget);
    // 未自动重试
    await tester.pump(const Duration(seconds: 1));
    expect(source.mutateCalls, 1);
    expect(source.prepareCalls, 1);
    source.onMutate = null;
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 2);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 2);
    expect(source.mutateBodies[1]['ticket'], 'TICKET-2');
    expect(source.mutateBodies[0]['ticket'], 'TICKET-1');
  });

  testWidgets('未知结果：冻结草稿、回读目标、不自动重试；刷新状态后返回列表', (tester) async {
    final source = _FakeDedicatedSource();
    source.onMutate = (domain, body) async {
      throw ApiException(
        'unknown',
        status: 503,
        code: 'outcome-unknown',
        body: {'error': 'outcome-unknown', 'result': 'unknown'},
      );
    };
    await _pumpCenter(tester, source);
    await _openEditSheet(tester);
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-name-0')),
      'Maybe Saved',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1);
    expect(source.prepareCalls, 1);
    expect(find.textContaining('保存结果未知'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('dsh-model-edit-refresh')),
      findsOneWidget,
    );
    expect(
      source.modelsDedicatedCalls,
      greaterThanOrEqualTo(2),
      reason: 'unknown 后应回读目标但不能推断成功',
    );
    final saveButton = tester.widget<FilledButton>(
      find.byKey(const ValueKey('dsh-model-edit-save')),
    );
    expect(saveButton.onPressed, isNull, reason: '未知结果必须冻结保存');
    await tester.pump(const Duration(seconds: 1));
    expect(source.mutateCalls, 1, reason: '未知结果不得自动重试');
    expect(source.prepareCalls, 1);
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-refresh')));
    await tester.pumpAndSettle();
    expect(find.byType(BottomSheet), findsNothing);
    expect(find.byType(DshModelProviderDetailPage), findsNothing);
    expect(source.mutateCalls, 1);
  });

  testWidgets('未知结果分类：mutate 阶段 500/502/504/HTTP200 畸形体冻结回读不自动重试；503 capability 保持已知失败可重试', (tester) async {
    for (final status in [500, 502, 504, 200]) {
      final source = _FakeDedicatedSource();
      source.onMutate = (domain, body) async {
        throw ApiException('mutate failed', status: status, body: null);
      };
      await _pumpCenter(tester, source);
      await _openEditSheet(tester);
      await tester.enterText(
        find.byKey(const ValueKey('dsh-model-edit-name-0')),
        'Unknown-$status',
      );
      await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
      await tester.pumpAndSettle();
      expect(source.mutateCalls, 1, reason: 'status=$status');
      expect(
        find.textContaining('保存结果未知'),
        findsOneWidget,
        reason: 'status=$status 必须按未知冻结',
      );
      expect(
        find.byKey(const ValueKey('dsh-model-edit-refresh')),
        findsOneWidget,
        reason: 'status=$status 应提供刷新核对',
      );
      final save = tester.widget<FilledButton>(
        find.byKey(const ValueKey('dsh-model-edit-save')),
      );
      expect(save.onPressed, isNull, reason: 'status=$status 未知后禁用保存');
      expect(
        source.modelsDedicatedCalls,
        greaterThanOrEqualTo(2),
        reason: 'status=$status 未知后应回读目标',
      );
      await tester.pump(const Duration(seconds: 1));
      expect(source.mutateCalls, 1, reason: 'status=$status 不自动重试');
      expect(source.prepareCalls, 1);
      await tester.tap(find.byKey(const ValueKey('dsh-model-edit-refresh')));
      await tester.pumpAndSettle();
      expect(find.byType(BottomSheet), findsNothing);
    }
    // 503 capability-unavailable 是已知失败：不冻结、不清空草稿，允许用户再次保存
    final known = _FakeDedicatedSource();
    known.onMutate = (domain, body) async {
      throw ApiException(
        'capability unavailable',
        status: 503,
        code: 'capability-unavailable',
        body: {'error': 'capability-unavailable'},
      );
    };
    await _pumpCenter(tester, known);
    await _openEditSheet(tester);
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-name-0')),
      'Known Fail',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(known.mutateCalls, 1);
    expect(find.textContaining('保存结果未知'), findsNothing);
    expect(find.byKey(const ValueKey('dsh-model-edit-refresh')), findsNothing);
    expect(find.textContaining('电脑端暂时无法保存'), findsOneWidget);
    expect(find.textContaining('Known Fail'), findsOneWidget);
    final save = tester.widget<FilledButton>(
      find.byKey(const ValueKey('dsh-model-edit-save')),
    );
    expect(save.onPressed, isNotNull, reason: '503 capability 已知失败可修正后重试');
    expect(tester.takeException(), isNull);
  });

  testWidgets('清除显示名：确认 diff 与提示明确恢复继承/默认，提交不再携带 name', (tester) async {
    final source = _FakeDedicatedSource();
    await _pumpCenter(tester, source);
    await _openEditSheet(tester);
    expect(
      find.textContaining('清除显示名会恢复继承/默认显示名（若没有则留空）'),
      findsOneWidget,
    );
    await tester.enterText(
      find.byKey(const ValueKey('dsh-model-edit-name-0')),
      '',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(find.textContaining('清除显示名：deepseek-flash'), findsOneWidget);
    expect(
      find.text('清除显示名：deepseek-flash（DeepSeek Flash → 恢复继承/默认或留空）'),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1);
    final desired = _asList(
      _asMap(_asMap(source.mutateBodies.single['payload'])['changes'])['models'],
    );
    expect(desired.first, {'id': 'deepseek-flash'});
    expect(desired.first.containsKey('name'), isFalse);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Agent 默认预设写闭环：仅可选/未损坏/非当前预设显示按钮；确认后强确认保存并刷新默认', (tester) async {
    final source = _FakeDedicatedSource();
    await _pumpCenter(
      tester,
      source,
      initialSection: DshSettingsSection.agentPresets,
    );
    expect(
      find.byKey(const ValueKey('dsh-agent-set-default-standard')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('dsh-agent-set-default-broken-one')),
      findsNothing,
    );
    expect(find.textContaining('可在手机上按证明设置默认 Agent 预设'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
    );
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 1);
    expect(source.mutateCalls, 0);
    expect(
      find.textContaining('默认预设：standard → custom-review'),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1);
    final prep = source.prepareBodies.single;
    expect(prep['action'], 'setAgentDefault');
    expect(prep['targetId'], 'tgt-agent-2');
    expect(prep['expectedRevision'], 2);
    expect(prep['epoch'], 'epoch-1');
    expect(prep['policyVersion'], 1);
    expect(_asMap(prep['payload']), {'choiceId': 'custom-review'});
    for (final forbidden in ['ns', 'path', 'ref', 'ops']) {
      expect(prep.containsKey(forbidden), isFalse);
      expect(_asMap(prep['payload']).containsKey(forbidden), isFalse);
    }
    final mutation = source.mutateBodies.single;
    expect(mutation['ticket'], 'TICKET-1');
    expect(mutation['confirmation'], 'strong');
    expect(mutation['requestId'], prep['requestId']);
    // 刷新后新默认生效：默认胶囊移到 custom-review，standard 可重新设为默认
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('dsh-agent-card-custom-review')),
        matching: find.text('默认'),
      ),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('dsh-agent-set-default-standard')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
      findsNothing,
    );
    expect(find.text('设为默认'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Agent 冲突保留所选预设并可重试；未知冻结不自动重试；损坏/同值不显示写入口', (tester) async {
    final source = _FakeDedicatedSource();
    source.onPrepare = (domain, body) async {
      source.agentDedicated = _agentDedicated(
        revision: 3,
        targetId: 'tgt-agent-3',
        defaultId: 'standard',
      );
      throw ApiException(
        'conflict',
        status: 409,
        code: 'revision-conflict',
        body: {
          'error': 'revision-conflict',
          'latestRevision': 3,
          'view': _agentTarget(revision: 3, targetId: 'tgt-agent-3'),
        },
      );
    };
    await _pumpCenter(
      tester,
      source,
      initialSection: DshSettingsSection.agentPresets,
    );
    await tester.tap(
      find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
    );
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 1);
    expect(find.textContaining('已保留选择的预设'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('dsh-agent-retry-default')),
      findsOneWidget,
    );
    // 手动重基并重试
    source.onPrepare = null;
    await tester.tap(find.byKey(const ValueKey('dsh-agent-retry-default')));
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 2);
    expect(
      find.byKey(const ValueKey('dsh-dedicated-confirm-ok')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1);
    expect(source.prepareBodies[1]['targetId'], 'tgt-agent-3');
    expect(source.prepareBodies[1]['expectedRevision'], 3);

    // 未知结果：冻结、不弹重试、回读，不自动重试
    final unknown = _FakeDedicatedSource();
    unknown.onMutate = (domain, body) async {
      throw ApiException(
        'unknown',
        status: 503,
        code: 'outcome-unknown',
        body: {'error': 'outcome-unknown', 'result': 'unknown'},
      );
    };
    await _pumpCenter(
      tester,
      unknown,
      initialSection: DshSettingsSection.agentPresets,
    );
    await tester.tap(
      find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(unknown.mutateCalls, 1);
    expect(find.textContaining('保存结果未知'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('dsh-agent-refresh-status')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('dsh-agent-retry-default')), findsNothing);
    expect(unknown.agentDedicatedCalls, greaterThanOrEqualTo(2));
    await tester.pump(const Duration(seconds: 1));
    expect(unknown.mutateCalls, 1);
    await tester.tap(find.byKey(const ValueKey('dsh-agent-refresh-status')));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
      findsOneWidget,
    );

    // 损坏当前默认：只读，不显示写入口
    final broken = _FakeDedicatedSource(
      agentDedicated: {
        ..._agentDedicated(),
        'agentDefault':
            {
                ..._agentTarget(),
                'canWrite': false,
                'actions': <String>[],
                'reason': 'default-preset-unavailable',
              }
              ..remove('targetId')
              ..remove('revision'),
      },
    );
    await _pumpCenter(
      tester,
      broken,
      initialSection: DshSettingsSection.agentPresets,
    );
    expect(
      find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
      findsNothing,
    );
    expect(find.text('设为默认'), findsNothing);
    expect(find.textContaining('当前版本暂不支持在手机上修改默认预设'), findsOneWidget);
  });

  testWidgets('只读降级：专用端点 404/不可写或旧源无能力时保持 A1 只读，无编辑控件', (tester) async {
    final oldHost = _FakeDedicatedSource(
      modelsDedicatedError: ApiException(
        'not-found',
        status: 404,
        code: 'not-found',
      ),
      agentDedicatedError: ApiException(
        'not-found',
        status: 404,
        code: 'not-found',
      ),
    );
    await _pumpCenter(tester, oldHost);
    expect(find.textContaining('当前版本暂不支持在手机上修改'), findsOneWidget);
    expect(find.textContaining('只读：添加或修改提供商'), findsOneWidget);
    final provider = find.byKey(
      const ValueKey('dsh-models-provider-deepseek-official'),
    );
    await tester.ensureVisible(provider);
    await tester.tap(provider);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-models-edit')), findsNothing);
    expect(find.textContaining('只读：修改模型配置'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-model-detail-back')));
    await tester.pumpAndSettle();

    final notWritable = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(canWrite: false),
      agentDedicated: _agentDedicated(canWrite: false),
    );
    await _pumpCenter(
      tester,
      notWritable,
      initialSection: DshSettingsSection.agentPresets,
    );
    expect(find.textContaining('当前版本暂不支持在手机上修改默认预设'), findsOneWidget);
    expect(find.text('设为默认'), findsNothing);
    await _pumpCenter(tester, notWritable);
    expect(find.textContaining('当前版本暂不支持在手机上修改'), findsOneWidget);
    expect(find.textContaining('只读：添加或修改提供商'), findsOneWidget);
  });

  testWidgets('英文/320dp/2.0x/深色：模型弹层与确认对话框、Agent 确认可用且无溢出/无中文', (tester) async {
    final enStore = await _store();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [
        _modelsTarget(kind: 'catalog', discovery: {'mode': 'catalog-inventory'}),
      ]),
    );
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      store: enStore,
    );
    await _openEditSheet(tester);
    expect(find.text('Edit model list'), findsWidgets);
    expect(find.text('Save'), findsOneWidget);
    expect(find.text('Cancel'), findsOneWidget);
    expect(tester.takeException(), isNull);
    final sheetTexts = find
        .descendant(of: find.byType(BottomSheet), matching: find.byType(Text))
        .evaluate()
        .map((element) => (element.widget as Text).data ?? '')
        .join(' ');
    expect(
      RegExp(r'[\u4e00-\u9fff]').hasMatch(sheetTexts),
      isFalse,
      reason: '英文弹层不得夹带中文: $sheetTexts',
    );
    await tester.ensureVisible(
      find.byKey(const ValueKey('dsh-model-edit-save')),
    );
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(
      find.byKey(const ValueKey('dsh-dedicated-confirm-ok')),
      findsOneWidget,
    );
    final dialogTexts = find
        .descendant(of: find.byType(AlertDialog), matching: find.byType(Text))
        .evaluate()
        .map((element) => (element.widget as Text).data ?? '')
        .join(' ');
    expect(
      RegExp(r'[\u4e00-\u9fff]').hasMatch(dialogTexts),
      isFalse,
      reason: '英文确认框不得夹带中文: $dialogTexts',
    );
    await tester.tap(
      find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')),
    );
    await tester.pumpAndSettle();
    // 关闭弹层后单独渲染 Agent 预设计页面并确认弹框不溢出
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-close')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-model-detail-back')));
    await tester.pumpAndSettle();
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      initialSection: DshSettingsSection.agentPresets,
      store: enStore,
    );
    final setDefault = find.byKey(
      const ValueKey('dsh-agent-set-default-custom-review'),
    );
    final presetList = find.byKey(
      const PageStorageKey<String>('dsh-settings-agent-presets'),
    );
    final presetScroll = find
        .descendant(of: presetList, matching: find.byType(Scrollable))
        .first;
    await tester.scrollUntilVisible(setDefault, 200, scrollable: presetScroll);
    await Scrollable.ensureVisible(
      tester.element(setDefault),
      alignment: 0.5,
      duration: Duration.zero,
    );
    await tester.pumpAndSettle();
    await tester.tap(setDefault);
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('dsh-dedicated-confirm-ok')),
      findsOneWidget,
    );
    expect(find.textContaining('Default preset'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(
      find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')),
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });


  testWidgets('权限默认预设与 Creator：独立动作/强确认/CAS；Creator 仅打开草稿不自动创建；只读降级', (tester) async {
    final source = _FakeDedicatedSource(
      agentDedicated: _agentDedicated(
        permissionCanWrite: true,
        creatorAvailable: true,
      ),
    );
    final store = await _store();
    store.catalog = _catalogData();
    store.workspaces = [
      {'path': '/work'},
    ];
    await _pumpCenter(
      tester,
      source,
      initialSection: DshSettingsSection.agentPresets,
      store: store,
    );
    await tester.pumpAndSettle();
    final list = find.byKey(
      const PageStorageKey<String>('dsh-settings-agent-presets'),
    );
    final scroll = find
        .descendant(of: list, matching: find.byType(Scrollable))
        .first;
    final permissionSet = find.byKey(
      const ValueKey('dsh-permission-set-read-only'),
    );
    await tester.scrollUntilVisible(permissionSet, 200, scrollable: scroll);
    await Scrollable.ensureVisible(
      tester.element(permissionSet),
      alignment: 0.5,
      duration: Duration.zero,
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('当前生效：workspace-write'), findsOneWidget);
    await tester.tap(permissionSet);
    await tester.pumpAndSettle();
    expect(source.prepareCalls, 1);
    final prep = source.prepareBodies.single;
    expect(prep['targetId'], 'tgt-permission-4');
    expect(prep['expectedRevision'], 4);
    expect(prep['action'], 'setPermissionDefault');
    expect(prep['payload'], {'choiceId': 'read-only'});
    expect(
      find.textContaining(
        '默认权限预设：workspace-write（沙箱：工作区写入 / 审批：每次询问） → read-only（沙箱：只读 / 审批：每次询问）',
      ),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1);
    final mutated = source.mutateBodies.single;
    expect(mutated['action'], 'setPermissionDefault');
    expect(mutated['targetId'], 'tgt-permission-4');
    expect(mutated['confirmation'], 'strong');
    expect(find.textContaining('默认权限预设已更新'), findsOneWidget);
    expect(find.textContaining('当前生效：read-only'), findsOneWidget);
    // Agent 默认未受影响
    expect(source.agentDedicated['agentDefault']['values']['defaultId'], 'standard');
    // Creator：只打开新会话草稿，不自动创建/发送
    final creator = find.byKey(const ValueKey('dsh-agent-creator-draft'));
    await tester.scrollUntilVisible(creator, -200, scrollable: scroll);
    await Scrollable.ensureVisible(
      tester.element(creator),
      alignment: 0.5,
      duration: Duration.zero,
    );
    await tester.pumpAndSettle();
    await tester.tap(creator);
    await tester.pumpAndSettle();
    expect(find.text('新建会话'), findsOneWidget);
    expect(find.text('创建会话'), findsOneWidget);
    expect(source.mutateCalls, 1);
    expect(tester.takeException(), isNull);
  });

  testWidgets('权限默认只读降级：不可证明时不显示写入口与 Creator，并说明原因', (tester) async {
    final source = _FakeDedicatedSource(
      agentDedicated: _agentDedicated(
        permissionCanWrite: false,
        creatorAvailable: false,
      ),
    );
    await _pumpCenter(
      tester,
      source,
      initialSection: DshSettingsSection.agentPresets,
    );
    await tester.pumpAndSettle();
    final list = find.byKey(
      const PageStorageKey<String>('dsh-settings-agent-presets'),
    );
    final scroll = find
        .descendant(of: list, matching: find.byType(Scrollable))
        .first;
    final readonly = find.byKey(
      const ValueKey('dsh-permission-default-readonly'),
    );
    await tester.scrollUntilVisible(readonly, 200, scrollable: scroll);
    expect(find.textContaining('电脑端权限预设服务不可用'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-permission-set-read-only')), findsNothing);
    expect(find.byKey(const ValueKey('dsh-agent-creator-draft')), findsNothing);
    expect(source.prepareCalls, 0);
    expect(tester.takeException(), isNull);
  });


  testWidgets('权限卡脱离 Agent roster 独立渲染；dedicated 401/403 显式鉴权错误不吞为不支持', (tester) async {
    // roster 不可用（available:false）但权限目标可写 → 权限卡与按钮仍渲染可操作
    final rosterUnavailable = _FakeDedicatedSource(
      presets: {
        'ok': true,
        'available': false,
        'defaultId': null,
        'canRead': false,
        'presets': <dynamic>[],
        'truncated': false,
      },
      agentDedicated: _agentDedicated(permissionCanWrite: true),
    );
    await _pumpCenter(
      tester,
      rosterUnavailable,
      initialSection: DshSettingsSection.agentPresets,
    );
    await tester.pumpAndSettle();
    final list = find.byKey(
      const PageStorageKey<String>('dsh-settings-agent-presets'),
    );
    final scroll = find
        .descendant(of: list, matching: find.byType(Scrollable))
        .first;
    final setButton = find.byKey(const ValueKey('dsh-permission-set-read-only'));
    await tester.scrollUntilVisible(setButton, 200, scrollable: scroll);
    expect(setButton, findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-permission-default-card')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-agent-error')), findsNothing);

    // Agent roster 请求失败（离线）但 dedicated 权限可写 → 仍显示权限卡 + roster 提示
    final rosterError = _FakeDedicatedSource(
      presetsError: ApiException('offline', status: null),
      agentDedicated: _agentDedicated(permissionCanWrite: true),
    );
    await _pumpCenter(
      tester,
      rosterError,
      initialSection: DshSettingsSection.agentPresets,
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-agent-roster-error')), findsOneWidget);
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey('dsh-permission-set-read-only')),
      200,
      scrollable: find.descendant(
        of: find.byKey(const PageStorageKey<String>('dsh-settings-agent-presets')),
        matching: find.byType(Scrollable),
      ).first,
    );
    expect(find.byKey(const ValueKey('dsh-permission-set-read-only')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-agent-error')), findsNothing);

    // dedicated GET 401/403 必须显式提示鉴权/无权限，不吞成“不支持”或普通只读
    for (final entry in [
      [401, ApiException('unauthorized', status: 401, code: 'auth-required'), '401'],
      [403, ApiException('forbidden', status: 403, code: 'forbidden'), '403'],
    ]) {
      final status = entry[0] as int;
      final error = entry[1] as ApiException;
      final source = _FakeDedicatedSource(agentDedicatedError: error);
      await _pumpCenter(
        tester,
        source,
        initialSection: DshSettingsSection.agentPresets,
      );
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('dsh-agent-dedicated-auth')),
        findsOneWidget,
        reason: 'status=$status 必须显示专用写入口鉴权错误',
      );
      expect(find.textContaining('$status'), findsWidgets);
      expect(find.byKey(const ValueKey('dsh-agent-error')), findsNothing);
      expect(
        find.byKey(const ValueKey('dsh-permission-set-read-only')),
        findsNothing,
        reason: 'status=$status 时不显示写控件',
      );
      expect(
        find.byKey(const ValueKey('dsh-agent-set-default-custom-review')),
        findsNothing,
      );
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('权限默认与 Creator 英文/320dp/2.0x/深色：语义标签与按钮无溢出', (tester) async {
    final source = _FakeDedicatedSource(
      agentDedicated: _agentDedicated(
        permissionCanWrite: true,
        creatorAvailable: true,
        storedPermissionDefaultId: 'workspace-write',
      ),
    );
    final store = await _store();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    store.catalog = _catalogData();
    store.workspaces = [
      {'path': '/work'},
    ];
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      initialSection: DshSettingsSection.agentPresets,
      store: store,
    );
    await tester.pumpAndSettle();
    final list = find.byKey(
      const PageStorageKey<String>('dsh-settings-agent-presets'),
    );
    final scroll = find
        .descendant(of: list, matching: find.byType(Scrollable))
        .first;
    final creatorButton = find.byKey(const ValueKey('dsh-agent-creator-draft'));
    await tester.scrollUntilVisible(creatorButton, 100, scrollable: scroll);
    expect(find.text('New Creator session draft'), findsOneWidget);
    final permissionCard = find.byKey(
      const ValueKey('dsh-permission-default-card'),
    );
    await tester.scrollUntilVisible(permissionCard, 200, scrollable: scroll);
    await tester.pumpAndSettle();
    expect(find.textContaining('Current effective:'), findsOneWidget);
    expect(find.textContaining('Sandbox:'), findsWidgets);
    expect(find.textContaining('Approval:'), findsWidgets);
    expect(find.textContaining('Default permission preset'), findsOneWidget);
    expect(find.textContaining('默认权限预设'), findsNothing);
    expect(
      find.text('Stored: workspace-write (effective: workspace-write)'),
      findsOneWidget,
    );
    // 权限确认弹层：英文/320dp/2.0x/深色展示旧→新权限效果且无溢出
    final setReadOnly = find.byKey(
      const ValueKey('dsh-permission-set-read-only'),
    );
    await tester.scrollUntilVisible(setReadOnly, 100, scrollable: scroll);
    await tester.pumpAndSettle();
    await tester.tap(setReadOnly);
    await tester.pumpAndSettle();
    expect(find.text('Set as default permission preset'), findsOneWidget);
    expect(
      find.textContaining(
        'Default permission preset: workspace-write (Sandbox: Workspace write / Approval: Ask) → read-only (Sandbox: Read-only / Approval: Ask)',
      ),
      findsOneWidget,
    );
    expect(find.textContaining('默认权限预设'), findsNothing);
    expect(tester.takeException(), isNull);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('Agent 默认只读原因在 App 卡片显示，中英文均可读', (tester) async {
    final source = _FakeDedicatedSource(
      agentDedicated: _agentDedicated(
        canWrite: false,
        permissionCanWrite: false,
        agentReason: 'schema-unverified',
      ),
    );
    final store = await _store();
    await _pumpCenter(
      tester,
      source,
      initialSection: DshSettingsSection.agentPresets,
      store: store,
    );
    await tester.pumpAndSettle();
    final scroll = find
        .descendant(
          of: find.byKey(
            const PageStorageKey<String>('dsh-settings-agent-presets'),
          ),
          matching: find.byType(Scrollable),
        )
        .first;
    final reason = find.byKey(const ValueKey('dsh-agent-default-readonly'));
    await tester.scrollUntilVisible(reason, 120, scrollable: scroll);
    await tester.pumpAndSettle();
    expect(find.text('默认 Agent 预设 schema 未通过验证，当前只读。'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-agent-set-default-custom-review')), findsNothing);
    expect(tester.takeException(), isNull);

    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      initialSection: DshSettingsSection.agentPresets,
      store: store,
    );
    await tester.pumpAndSettle();
    final enScroll = find
        .descendant(
          of: find.byKey(
            const PageStorageKey<String>('dsh-settings-agent-presets'),
          ),
          matching: find.byType(Scrollable),
        )
        .first;
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey('dsh-agent-default-readonly')),
      120,
      scrollable: enScroll,
    );
    await tester.pumpAndSettle();
    expect(
      find.text('The default Agent preset schema could not be verified; read-only.'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });


  Map<String, dynamic> c2aConfig() => {
    'sameOriginOnly': true,
    'apiBaseOrigin': 'https://api.deepseek.com',
    'apiBaseEditable': true,
    'reasoning': {
      'value': 'high',
      'choices': ['off', 'low', 'high', 'max'],
    },
    'retry': {
      'values': {
        'mode': 'normal',
        'maxRetries': 5,
        'initialDelayMs': 500,
        'maxDelayMs': 10000,
        'jitterRatio': 0.1,
      },
      'editable': ['maxRetries', 'initialDelayMs', 'maxDelayMs', 'jitterRatio'],
      'mode': {
        'value': 'normal',
        'choices': ['normal', 'always'],
      },
    },
  };

  testWidgets('C2a 提供商配置编辑：同源 baseURL 与 retry 定点提交、确认 diff、请求体无 ns/path/ref', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
      deleteReason: 'provider-builtin',
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [target]),
    );
    source.onPrepare = (domain, body) async {
      final action = '${body['action'] ?? ''}';
      if (action != 'editProvider') return null;
      final changes = _asMap(_asMap(body['payload'])['changes']);
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-EDIT-CONFIG',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['provider-config-changed', 'strong-confirmation'],
        'diff': [
          {
            'kind': 'edit',
            'field': 'apiBase',
            'before': 'https://api.deepseek.com',
            'after': changes['baseURL'],
            'sameOrigin': true,
          },
          {'kind': 'edit', 'field': 'retry.maxRetries', 'before': 5, 'after': 3},
        ],
        'revision': target['revision'],
      };
    };
    source.onMutate = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'editProvider') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'revision': 4,
        'view': _modelsTarget(
          revision: 4,
          targetId: 'tgt-models-4',
          actions: ['editModels', 'editProvider'],
          config: c2aConfig(),
          deleteReason: 'provider-builtin',
        ),
      };
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-models-edit-provider')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-models-delete-provider')), findsNothing);
    expect(find.text('内置提供商不可删除'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit-provider')));
    await tester.pumpAndSettle();
    expect(find.textContaining('当前源：https://api.deepseek.com'), findsWidgets);
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-edit-baseurl')),
      'https://api.deepseek.com/anthropic/v2',
    );
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-edit-retry-maxRetries')),
      '3',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    expect(find.text('确认修改提供商配置'), findsOneWidget);
    expect(find.textContaining('API 地址（仅允许同源'), findsOneWidget);
    expect(find.textContaining('重试策略 maxRetries：5 → 3'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(1));
    final body = source.prepareBodies.single;
    expect(body.keys.toSet(), {
      'targetId',
      'epoch',
      'policyVersion',
      'expectedRevision',
      'requestId',
      'action',
      'payload',
    });
    expect(body['action'], 'editProvider');
    final changes = _asMap(_asMap(body['payload'])['changes']);
    expect(changes['baseURL'], 'https://api.deepseek.com/anthropic/v2');
    expect(changes['retry'], {'maxRetries': 3});
    expect(body.toString().contains('apiKeyEnv'), isFalse);
    expect(body.toString().contains('ns'), isFalse);
    expect(source.mutateBodies, hasLength(1));
    expect(source.mutateBodies.single['confirmation'], 'strong');
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a 添加提供商：自定义关闭只读；目录模板仅用默认端点、无任意 baseURL/密钥提交，确认含 ambient 说明', (tester) async {
    final custom = <String, dynamic>{
      'kind': 'custom',
      'providerId': '',
      'name': '自定义提供商',
      'canWrite': false,
      'reason': 'custom-provider-disabled',
      'actions': <String>[],
      'values': {'config': {'sameOriginOnly': true, 'custom': false}},
      'limits': <String, dynamic>{},
    };
    final catalog = <String, dynamic>{
      'kind': 'catalog',
      'providerId': 'catalog-openai',
      'name': 'Catalog OpenAI',
      'canWrite': true,
      'targetId': 'tgt-add-catalog-1',
      'revision': 5,
      'actions': ['addCatalogProvider'],
      'values': {
        'config': {
          'sameOriginOnly': true,
          'defaultApiOrigin': 'https://api.openai.example',
          'nativeAuthMayApply': true,
        },
      },
      'limits': <String, dynamic>{},
    };
    final noEndpoint = <String, dynamic>{
      'kind': 'catalog',
      'providerId': 'no-endpoint',
      'name': 'No Endpoint',
      'canWrite': false,
      'reason': 'default-endpoint-unavailable',
      'actions': <String>[],
      'values': {'config': {'sameOriginOnly': true, 'defaultApiOrigin': null}},
      'limits': <String, dynamic>{},
    };
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(addTargets: [custom, catalog, noEndpoint]),
    );
    source.onPrepare = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'addCatalogProvider') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-ADD',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['provider-added', 'strong-confirmation'],
        'diff': [
          {
            'kind': 'add-provider',
            'provider': 'catalog-openai',
            'name': 'Catalog OpenAI',
            'apiBase': 'https://api.openai.example/v1',
            'models': 1,
            'credentialsCopied': false,
            'credentialRefWritten': false,
            'nativeAuthMayApply': true,
            'defaultEndpoint': true,
          },
        ],
        'revision': 5,
      };
    };
    source.onMutate = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'addCatalogProvider') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'revision': 6,
      };
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-add-provider')));
    await tester.pumpAndSettle();
    final customTile = find.byKey(const ValueKey('dsh-add-target-custom-'));
    expect(customTile, findsOneWidget);
    expect(find.text('当前宿主或策略未开放自定义提供商添加'), findsOneWidget);
    expect(
      find.text('目录未声明受信任的默认端点，不能安全添加'),
      findsOneWidget,
    );
    // 只读模板不可选
    await tester.tap(customTile);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-add-provider-submit')), findsNothing);
    await tester.tap(
      find.byKey(const ValueKey('dsh-add-target-catalog-catalog-openai')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('dsh-add-provider-default-endpoint')),
      findsOneWidget,
    );
    expect(
      find.textContaining('采用目录声明的默认端点：https://api.openai.example'),
      findsOneWidget,
    );
    expect(
      find.textContaining('本操作不写入也不复制凭据引用'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('dsh-add-provider-baseurl')), findsNothing);
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-id')), 'gpt-x');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-name')), 'GPT X');
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    expect(find.text('确认添加模型提供商'), findsOneWidget);
    expect(
      find.textContaining('新增模型提供商：catalog-openai'),
      findsOneWidget,
    );
    expect(
      find.textContaining('原生环境/账号认证如适用将由宿主用于此默认端点'),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(1));
    final body = source.prepareBodies.single;
    expect(body['action'], 'addCatalogProvider');
    expect(_asMap(body['payload']), {
      'models': [
        {'id': 'gpt-x', 'name': 'GPT X'},
      ],
    });
    expect(body.toString().contains('baseURL'), isFalse);
    expect(body.toString().contains('apiKeyEnv'), isFalse);
    expect(source.mutateBodies, hasLength(1));
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a 删除提供商：确认含凭据保留提示；请求仅 deleteProvider 空 payload', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'deleteProvider'],
      config: c2aConfig(),
      providerId: 'custom-del',
      name: 'Custom Del',
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [target]),
      providers: [
        ..._providersData(),
        {
          'id': 'custom-del',
          'name': 'Custom Del',
          'dormant': false,
          'keyStatus': 'configured',
          'baseURL': 'https://custom.example/v1',
        },
      ],
    );
    source.onPrepare = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'deleteProvider') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-DEL',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['provider-removed', 'strong-confirmation'],
        'diff': [
          {
            'kind': 'remove-provider',
            'provider': 'custom-del',
            'name': 'Custom Del',
            'credentialsRetained': true,
          },
        ],
        'revision': 3,
      };
    };
    source.onMutate = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'deleteProvider') return null;
      source.modelsDedicated = _modelsDedicated(targets: [
        _modelsTarget(providerId: 'deepseek-official'),
      ]);
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'revision': 4,
      };
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-custom-del')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-delete-provider')));
    await tester.pumpAndSettle();
    expect(find.text('确认删除模型提供商'), findsOneWidget);
    expect(find.textContaining('不删除凭据'), findsWidgets);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(1));
    expect(source.prepareBodies.single['action'], 'deleteProvider');
    expect(_asMap(source.prepareBodies.single['payload']), isEmpty);
    expect(source.mutateBodies, hasLength(1));
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a 冲突/未知：editProvider 冲突保留草稿并载入最新目标；unknown 冻结不自动重试', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [target]),
    );
    var conflictOnce = true;
    source.onPrepare = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'editProvider') return null;
      if (conflictOnce) {
        conflictOnce = false;
        throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {
            'ok': false,
            'error': 'revision-conflict',
            'latestRevision': 4,
            'view': _modelsTarget(
              revision: 4,
              targetId: 'tgt-models-4',
              actions: ['editModels', 'editProvider'],
              config: c2aConfig(),
            ),
          },
        );
      }
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-EDIT',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['provider-config-changed', 'strong-confirmation'],
        'diff': [
          {
            'kind': 'edit',
            'field': 'apiBase',
            'before': 'https://api.deepseek.com',
            'after': _asMap(_asMap(body['payload'])['changes'])['baseURL'],
            'sameOrigin': true,
          },
        ],
        'revision': 4,
      };
    };
    source.onMutate = (domain, body) async {
      throw ApiException(
        'outcome-unknown',
        status: 503,
        code: 'outcome-unknown',
        body: {'ok': false, 'error': 'outcome-unknown', 'result': 'unknown'},
      );
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit-provider')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-edit-baseurl')),
      'https://api.deepseek.com/anthropic/v2',
    );
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-edit-retry-maxRetries')),
      '2',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-reasoning')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('max').last);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    expect(find.textContaining('配置已在电脑端或其他设备上变化'), findsOneWidget);
    expect(find.textContaining('已载入最新版本，草稿值保留'), findsOneWidget);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-edit-baseurl')))
          .controller!
          .text,
      'https://api.deepseek.com/anthropic/v2',
    );
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-edit-retry-maxRetries')))
          .controller!
          .text,
      '2',
      reason: '冲突重载不得覆盖 retry 草稿',
    );
    expect(find.text('max'), findsOneWidget, reason: '冲突重载不得覆盖 reasoning 草稿');
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    expect(find.text('确认修改提供商配置'), findsOneWidget);
    expect(source.prepareBodies, hasLength(2));
    final retriedChanges = _asMap(
      _asMap(source.prepareBodies[1]['payload'])['changes'],
    );
    expect(retriedChanges['baseURL'], 'https://api.deepseek.com/anthropic/v2');
    expect(retriedChanges['reasoning'], 'max');
    expect(retriedChanges['retry'], {'maxRetries': 2});
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.textContaining('保存结果未知'), findsOneWidget);
    final save = tester.widget<FilledButton>(
      find.byKey(const ValueKey('dsh-provider-edit-save')),
    );
    expect(save.onPressed, isNull, reason: 'unknown 后冻结保存');
    final callsBefore = source.mutateCalls;
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, callsBefore, reason: '不自动重试');
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a HTTP200 非 applied：不关闭弹层、冻结保存、回读目标、不自动重试', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [target]),
    );
    source.onPrepare = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'editProvider') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-200',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['provider-config-changed', 'strong-confirmation'],
        'diff': [
          {
            'kind': 'edit',
            'field': 'apiBase',
            'before': 'https://api.deepseek.com',
            'after': 'https://api.deepseek.com/v2',
            'sameOrigin': true,
          },
        ],
        'revision': 3,
      };
    };
    source.onMutate = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'editProvider') return null;
      // HTTP 200 但 result 非 applied：必须视为未确认/失败，不得成功关闭
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'pending',
        'revision': 3,
      };
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit-provider')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-edit-baseurl')),
      'https://api.deepseek.com/v2',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-provider-edit-save')), findsOneWidget);
    expect(find.text('确认修改提供商配置'), findsNothing);
    expect(find.textContaining('保存结果未确认（非 applied）'), findsOneWidget);
    final save = tester.widget<FilledButton>(
      find.byKey(const ValueKey('dsh-provider-edit-save')),
    );
    expect(save.onPressed, isNull, reason: '非 applied 必须冻结保存');
    final callsBefore = source.mutateCalls;
    final getsBefore = source.modelsDedicatedCalls;
    expect(getsBefore, greaterThanOrEqualTo(2), reason: 'HTTP200 非 applied 后应回读目标');
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, callsBefore, reason: '不自动重试');
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a 删除 readback：prepare 409 刷新目标并展示；mutate unknown 回读冻结不自动重试', (tester) async {
    final targetV3 = _modelsTarget(
      actions: ['editModels', 'deleteProvider'],
      config: c2aConfig(),
      providerId: 'custom-del',
      name: 'Custom Del',
      revision: 3,
      targetId: 'tgt-del-3',
    );
    final targetV4 = _modelsTarget(
      actions: ['editModels', 'deleteProvider'],
      config: c2aConfig(),
      providerId: 'custom-del',
      name: 'Custom Del',
      revision: 4,
      targetId: 'tgt-del-4',
    );
    final customProvider = {
      'id': 'custom-del',
      'name': 'Custom Del',
      'dormant': false,
      'keyStatus': 'configured',
      'baseURL': 'https://custom.example/v1',
    };
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [targetV3]),
      providers: [..._providersData(), customProvider],
    );
    var prepareCount = 0;
    source.onPrepare = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'deleteProvider') return null;
      prepareCount += 1;
      if (prepareCount == 1) {
        // 模拟远端已更新到 revision4：客户端需回读最新目标并展示
        source.modelsDedicated = _modelsDedicated(targets: [targetV4]);
        throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {'ok': false, 'error': 'revision-conflict', 'latestRevision': 4},
        );
      }
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-DEL',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['provider-removed', 'strong-confirmation'],
        'diff': [
          {
            'kind': 'remove-provider',
            'provider': 'custom-del',
            'name': 'Custom Del',
            'credentialsRetained': true,
          },
        ],
        'revision': 4,
      };
    };
    source.onMutate = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'deleteProvider') return null;
      // 保持目标仍存在，便于验证 unknown 后回读并冻结
      throw ApiException(
        'outcome-unknown',
        status: 503,
        code: 'outcome-unknown',
        body: {'ok': false, 'error': 'outcome-unknown', 'result': 'unknown'},
      );
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-custom-del')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-delete-provider')));
    await tester.pumpAndSettle();
    expect(find.textContaining('配置已在电脑端或其他设备上变化'), findsOneWidget);
    expect(find.textContaining('已载入最新目标'), findsOneWidget);
    final getsAfterConflict = source.modelsDedicatedCalls;
    expect(getsAfterConflict, greaterThanOrEqualTo(2), reason: 'prepare 409 后回读目标');
    // 新目标已刷新（revision4），可再次删除
    await tester.tap(find.byKey(const ValueKey('dsh-models-delete-provider')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies[1]['expectedRevision'], 4);
    expect(find.text('确认删除模型提供商'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.textContaining('删除结果未确认'), findsOneWidget);
    expect(find.textContaining('已刷新目标'), findsOneWidget);
    expect(source.mutateCalls, 1);
    expect(source.modelsDedicatedCalls, greaterThan(getsAfterConflict), reason: 'mutate unknown 后回读目标');
    // 删除按钮冻结/禁用；不自动重试
    final deleteButton = tester.widget<OutlinedButton>(
      find.byKey(const ValueKey('dsh-models-delete-provider')),
    );
    expect(deleteButton.onPressed, isNull, reason: 'unknown 后冻结删除按钮');
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(source.mutateCalls, 1, reason: '不自动重试');
    expect(find.byKey(const ValueKey('dsh-models-provider-custom-del')), findsNothing,
        reason: '仍停留在详情页，未误报删除成功返回列表');
    expect(tester.takeException(), isNull);
  });

  Map<String, dynamic> c2aConfigVariant({
    String reasoning = 'high',
    List<String> reasoningChoices = const ['off', 'low', 'high', 'max'],
    int maxRetries = 5,
    String failureReason = 'current-invalid',
  }) {
    final base = c2aConfig();
    final retry = _asMap(base['retry']);
    return {
      ...base,
      'reasoning': {'value': reasoning, 'choices': reasoningChoices},
      'retry': {
        ...retry,
        'values': {
          ..._asMap(retry['values']),
          'maxRetries': maxRetries,
        },
      },
    };
  }

  testWidgets('C2a 409 只保留用户实际修改字段：未编辑的 reasoning/retry 采用新 view 基线，不把旧预填值当草稿', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfigVariant(reasoning: 'high', maxRetries: 5),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [target]),
    );
    var conflictOnce = true;
    source.onPrepare = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'editProvider') return null;
      if (conflictOnce) {
        conflictOnce = false;
        throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {
            'ok': false,
            'error': 'revision-conflict',
            'latestRevision': 4,
            'view': _modelsTarget(
              revision: 4,
              targetId: 'tgt-models-4',
              actions: ['editModels', 'editProvider'],
              config: c2aConfigVariant(reasoning: 'low', maxRetries: 7),
            ),
          },
        );
      }
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-ONLY-BASE',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['provider-config-changed', 'strong-confirmation'],
        'diff': [
          {
            'kind': 'edit',
            'field': 'apiBase',
            'before': 'https://api.deepseek.com',
            'after': 'https://api.deepseek.com/v2',
            'sameOrigin': true,
          },
        ],
        'revision': 4,
      };
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit-provider')));
    await tester.pumpAndSettle();
    // 只编辑 baseURL；不触碰预填的 reasoning/retry
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-edit-baseurl')),
      'https://api.deepseek.com/v2',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    expect(find.textContaining('已载入最新版本，草稿值保留'), findsOneWidget);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-edit-baseurl')))
          .controller!
          .text,
      'https://api.deepseek.com/v2',
    );
    // 未编辑的 reasoning/retry 更新为最新 view 基线，而不是保留旧预填 high/5 作为草稿
    expect(
      tester
          .widget<DropdownButton<String?>>(
            find.byKey(const ValueKey('dsh-provider-edit-reasoning')),
          )
          .value,
      'low',
    );
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-edit-retry-maxRetries')))
          .controller!
          .text,
      '7',
    );
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(2));
    final changes = _asMap(_asMap(source.prepareBodies[1]['payload'])['changes']);
    expect(changes, {'baseURL': 'https://api.deepseek.com/v2'},
        reason: '未编辑的预填 reasoning/retry 不得作为草稿提交');
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-config-close')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a 409 已编辑 reasoning 不在新 choices：保留草稿但拒绝提交并提示重选', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfigVariant(
        reasoning: 'high',
        reasoningChoices: const ['off', 'low', 'high', 'max'],
      ),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [target]),
    );
    var conflictOnce = true;
    source.onPrepare = (domain, body) async {
      if ('${body['action'] ?? ''}' != 'editProvider') return null;
      if (conflictOnce) {
        conflictOnce = false;
        throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {
            'ok': false,
            'error': 'revision-conflict',
            'latestRevision': 4,
            'view': _modelsTarget(
              revision: 4,
              targetId: 'tgt-models-4',
              actions: ['editModels', 'editProvider'],
              config: c2aConfigVariant(
                reasoning: 'low',
                reasoningChoices: const ['off', 'low', 'high'],
              ),
            ),
          },
        );
      }
      throw StateError('should not prepare with stale reasoning draft');
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit-provider')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-reasoning')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('max').last);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    expect(find.textContaining('已载入最新版本，草稿值保留'), findsOneWidget);
    // 草稿 max 仍保留，但已不在新 choices；再次保存必须本地拒绝、不调用 prepare
    await tester.tap(find.byKey(const ValueKey('dsh-provider-edit-save')));
    await tester.pumpAndSettle();
    expect(
      find.textContaining('保留的推理等级已不在最新可选范围，请重新选择'),
      findsOneWidget,
    );
    expect(source.prepareBodies, hasLength(1), reason: '无效 reasoning 草稿不得提交');
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a 添加按钮：无任何可写模板时隐藏并说明，不提供自定义添加入口', (tester) async {
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        addTargets: [
          {
            'kind': 'custom',
            'providerId': '',
            'name': 'Custom provider',
            'canWrite': false,
            'reason': 'custom-provider-disabled',
            'actions': <String>[],
            'values': {'config': {'sameOriginOnly': true, 'custom': false}},
            'limits': <String, dynamic>{},
          },
          {
            'kind': 'catalog',
            'providerId': 'no-endpoint',
            'name': 'No Endpoint',
            'canWrite': false,
            'reason': 'default-endpoint-unavailable',
            'actions': <String>[],
            'values': {'config': {'sameOriginOnly': true}},
            'limits': <String, dynamic>{},
          },
        ],
      ),
    );
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-models-add-provider')), findsNothing);
    expect(find.byKey(const ValueKey('dsh-models-add-unavailable')), findsOneWidget);
    expect(
      find.textContaining('当前没有可安全添加的模型提供商模板'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('C2a 英文/320dp/2.0x/深色：添加/编辑/删除与确认弹层、只读原因均无溢出', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider', 'deleteProvider'],
      config: c2aConfig(),
      providerId: 'custom-del',
      name: 'Custom Del',
      revision: 3,
      targetId: 'tgt-del-3',
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        targets: [target],
        addTargets: [
          {
            'kind': 'catalog',
            'providerId': 'catalog-openai',
            'name': 'Catalog OpenAI',
            'canWrite': true,
            'targetId': 'tgt-add-1',
            'revision': 5,
            'actions': ['addCatalogProvider'],
            'values': {
              'config': {
                'sameOriginOnly': true,
                'defaultApiOrigin': 'https://api.openai.example',
                'nativeAuthMayApply': true,
              },
            },
            'limits': <String, dynamic>{},
          },
          {
            'kind': 'catalog',
            'providerId': 'no-endpoint',
            'name': 'No Endpoint',
            'canWrite': false,
            'reason': 'default-endpoint-unavailable',
            'actions': <String>[],
            'values': {'config': {'sameOriginOnly': true}},
            'limits': <String, dynamic>{},
          },
          {
            'kind': 'custom',
            'providerId': '',
            'name': 'Custom provider',
            'canWrite': false,
            'reason': 'custom-provider-disabled',
            'actions': <String>[],
            'values': {'config': {'sameOriginOnly': true, 'custom': false}},
            'limits': <String, dynamic>{},
          },
        ],
      ),
      providers: [
        ..._providersData(),
        {
          'id': 'custom-del',
          'name': 'Custom Del',
          'dormant': false,
          'keyStatus': 'configured',
          'baseURL': 'https://custom.example/v1',
        },
      ],
    );
    source.onPrepare = (domain, body) async {
      final action = '${body['action'] ?? ''}';
      if (action == 'addCatalogProvider') {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-ADD',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['provider-added', 'strong-confirmation'],
          'diff': [
            {
              'kind': 'add-provider',
              'provider': 'catalog-openai',
              'name': 'Catalog OpenAI',
              'apiBase': 'https://api.openai.example/v1',
              'models': 1,
              'credentialsCopied': false,
              'credentialRefWritten': false,
              'nativeAuthMayApply': true,
              'defaultEndpoint': true,
            },
          ],
          'revision': 5,
        };
      }
      if (action == 'deleteProvider') {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-DEL',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['provider-removed', 'strong-confirmation'],
          'diff': [
            {
              'kind': 'remove-provider',
              'provider': 'custom-del',
              'name': 'Custom Del',
              'credentialsRetained': true,
            },
          ],
          'revision': 3,
        };
      }
      return null;
    };
    final store = await _store();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      store: store,
    );
    await tester.pumpAndSettle();
    final modelsList = find.byKey(
      const PageStorageKey<String>('dsh-settings-models'),
    );
    // 添加弹层（英文/320dp/2.0x/深色）：只读模板原因 + 目录默认端点确认弹层
    final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
    await tester.dragUntilVisible(addButton, modelsList, const Offset(0, -160), maxIteration: 80);
    await tester.pumpAndSettle();
    await tester.tap(addButton);
    await tester.pumpAndSettle();
    expect(find.text('Add model provider'), findsWidgets);
    final addScroll = find.byType(Scrollable).last;
    final customTile = find.byKey(const ValueKey('dsh-add-target-custom-'));
    await tester.scrollUntilVisible(customTile, 100, scrollable: addScroll);
    await tester.pumpAndSettle();
    expect(
      find.textContaining('Custom provider add is not enabled by the current host or policy'),
      findsOneWidget,
    );
    final noEndpointTile = find.byKey(const ValueKey('dsh-add-target-catalog-no-endpoint'));
    await tester.scrollUntilVisible(noEndpointTile, 100, scrollable: addScroll);
    await tester.pumpAndSettle();
    expect(
      find.textContaining('The directory declares no trusted default endpoint'),
      findsOneWidget,
    );
    final catalogTile = find.byKey(
      const ValueKey('dsh-add-target-catalog-catalog-openai'),
    );
    await tester.scrollUntilVisible(
      catalogTile,
      100,
      scrollable: addScroll,
    );
    await tester.tap(catalogTile);
    await tester.pumpAndSettle();
    expect(
      find.textContaining('Uses the directory-declared default endpoint: https://api.openai.example'),
      findsOneWidget,
    );
    expect(
      find.textContaining('This catalog provider declares native env/account auth'),
      findsOneWidget,
    );
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey('dsh-add-provider-model-id')),
      100,
      scrollable: find.byType(Scrollable).last,
    );
    await tester.enterText(
      find.byKey(const ValueKey('dsh-add-provider-model-id')),
      'gpt-x',
    );
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey('dsh-add-provider-submit')),
      100,
      scrollable: find.byType(Scrollable).last,
    );
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    expect(find.text('Confirm adding a model provider'), findsOneWidget);
    expect(
      find.textContaining('uses the directory-declared default endpoint'),
      findsOneWidget,
    );
    expect(
      find.textContaining('native env/account auth, if any, applies at this default endpoint'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-close')));
    await tester.pumpAndSettle();
    // 详情页：编辑配置弹层 + 删除确认弹层（含凭据保留提示）
    final providerRow = find.byKey(const ValueKey('dsh-models-provider-custom-del'));
    await tester.dragUntilVisible(providerRow, modelsList, const Offset(0, 160), maxIteration: 80);
    await tester.pumpAndSettle();
    await tester.tap(providerRow);
    await tester.pumpAndSettle();
    expect(find.text('Edit API/reasoning/retry'), findsOneWidget);
    expect(find.text('Remove provider config'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit-provider')));
    await tester.pumpAndSettle();
    expect(find.text('Edit provider configuration'), findsOneWidget);
    expect(find.textContaining('Current origin: https://api.deepseek.com'), findsOneWidget);
    expect(find.textContaining('默认权限预设'), findsNothing);
    expect(tester.takeException(), isNull);
    await tester.tap(find.byKey(const ValueKey('dsh-provider-config-close')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-delete-provider')));
    await tester.pumpAndSettle();
    expect(find.text('Confirm removing the model provider'), findsOneWidget);
    expect(
      find.textContaining('credentials are not deleted and stored credentials or environment values may remain'),
      findsOneWidget,
    );
    expect(
      find.textContaining('clear the API key on the detail page first'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
    await tester.pumpAndSettle();
  });

Map<String, dynamic> _keyMap({
  String state = 'missing',
  bool canSet = true,
  bool canUnset = false,
  bool canBind = false,
  String? reason,
  String? unsetReason,
  int sharedBuiltinConsumers = 0,
  List<String> sharedBuiltinKinds = const [],
}) => {
  'state': state,
  'canSet': canSet,
  'canUnset': canUnset,
  if (canBind) 'canBind': canBind,
  if (reason != null) 'reason': reason,
  if (unsetReason != null) 'unsetReason': unsetReason,
  if (sharedBuiltinConsumers > 0) 'sharedBuiltinConsumers': sharedBuiltinConsumers,
  if (sharedBuiltinConsumers > 0) 'sharedBuiltinKinds': sharedBuiltinKinds,
};

testWidgets('C2b DeepSeek API Key：输入初始为空/留空不写、只写替换与独立清除确认、每次清空、状态回读', (tester) async {
  var key = _keyMap(state: 'missing', canSet: true, canUnset: false);
  final target = _modelsTarget(
    actions: ['editModels', 'editProvider'],
    config: c2aConfig(),
    key: key,
  );
  final source = _FakeDedicatedSource(
    modelsDedicated: _modelsDedicated(
      targets: [target],
      credentialWrite: {
        'available': true,
        'reason': '',
        'optedIn': false,
        'secureTransport': true,
        'transport': 'loopback',
      },
    ),
  );
  source.onCredential = (body) async {
    final action = '${body['action'] ?? ''}';
    final payload = _asMap(body['payload']);
    if (body.containsKey('ticket')) {
      if (action == 'setKey') {
        expect(payload['value'], 'KEY-SECRET-SENTINEL');
        key = _keyMap(state: 'configured', canSet: true, canUnset: true, unsetReason: 'credential-not-managed');
        source.modelsDedicated = _modelsDedicated(targets: [
          _modelsTarget(actions: ['editModels', 'editProvider'], config: c2aConfig(), key: key),
        ]);
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'result': 'applied',
          'configured': true,
          'effect': 'replaced',
        };
      }
      expect(payload, isEmpty);
      key = _keyMap(state: 'missing', canSet: true, canUnset: false);
      source.modelsDedicated = _modelsDedicated(targets: [
        _modelsTarget(actions: ['editModels', 'editProvider'], config: c2aConfig(), key: key),
      ]);
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'configured': false,
        'effect': 'managedRemoved',
      };
    }
    return {
      'ok': true,
      'protocol': 1,
      'requestId': body['requestId'],
      'ticket': 'T-KEY-$action',
      'expiresAt': '2026-01-01T00:00:00.000Z',
      'requiredConfirmation': 'strong',
      'confirmationRequired': true,
      'riskReasons': action == 'setKey' ? ['credential-replaced'] : ['credential-removed'],
      'action': action,
      'credential': {
        'state': action == 'setKey' ? 'missing' : 'configured',
        'effect': action == 'setKey' ? 'replaced' : 'managedRemoved',
      },
    };
  };
  await _pumpCenter(tester, source);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
  await tester.pumpAndSettle();
  expect(find.byKey(const ValueKey('dsh-provider-key-input')), findsOneWidget);
  final input = tester.widget<TextField>(
    find.byKey(const ValueKey('dsh-provider-key-input')),
  );
  expect(input.controller!.text, isEmpty, reason: '输入框每次初始为空');
  expect(input.obscureText, true);
  final emptySave = tester.widget<FilledButton>(
    find.byKey(const ValueKey('dsh-provider-key-save')),
  );
  expect(emptySave.onPressed, isNull, reason: '留空不写入/保存禁用');
  await tester.enterText(
    find.byKey(const ValueKey('dsh-provider-key-input')),
    'KEY-SECRET-SENTINEL',
  );
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
  await tester.pumpAndSettle();
  expect(source.credentialBodies, hasLength(1));
  final preflight = source.credentialBodies[0];
  expect(preflight['action'], 'setKey');
  expect(_asMap(preflight['payload']), isEmpty, reason: '预检不发密钥值');
  expect(preflight.toString().contains('KEY-SECRET-SENTINEL'), isFalse);
  expect(find.text('确认替换模型 API Key'), findsOneWidget);
  expect(
    find.textContaining('只写替换、不回显、不保存到本机'),
    findsOneWidget,
  );
  // 取消不写入；密钥输入已清空（每次为空）
  await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
  await tester.pumpAndSettle();
  expect(source.credentialBodies, hasLength(1));
  expect(
    tester
        .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
        .controller!
        .text,
    isEmpty,
    reason: '取消后输入仍为空（每次重新输入）',
  );
  await tester.enterText(
    find.byKey(const ValueKey('dsh-provider-key-input')),
    'KEY-SECRET-SENTINEL',
  );
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
  await tester.pumpAndSettle();
  expect(source.credentialBodies, hasLength(3));
  final commit = source.credentialBodies[2];
  expect(commit['action'], 'setKey');
  expect(_asMap(commit['payload']), {'value': 'KEY-SECRET-SENTINEL'});
  expect(commit['confirmation'], 'strong');
  expect(commit['ticket'], 'T-KEY-setKey');
  expect(commit.toString().contains('DEEPSEEK_API_KEY'), isFalse);
  expect(
    tester
        .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
        .controller!
        .text,
    isEmpty,
    reason: '提交后立即清空输入',
  );
  expect(find.textContaining('API Key 已替换'), findsOneWidget);
  expect(find.textContaining('密钥状态：已设置'), findsOneWidget);
  expect(find.byKey(const ValueKey('dsh-provider-key-clear')), findsOneWidget);
  // 独立清除确认
  await tester.tap(find.byKey(const ValueKey('dsh-provider-key-clear')));
  await tester.pumpAndSettle();
  expect(source.credentialBodies, hasLength(4));
  expect(source.credentialBodies[3]['action'], 'unsetKey');
  expect(_asMap(source.credentialBodies[3]['payload']), isEmpty);
  expect(find.text('确认清除模型 API Key'), findsOneWidget);
  expect(
    find.textContaining('环境/项目环境中的 ambient 凭据不受影响'),
    findsOneWidget,
  );
  await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
  await tester.pumpAndSettle();
  expect(source.credentialBodies, hasLength(5));
  expect(source.credentialBodies[4]['action'], 'unsetKey');
  expect(_asMap(source.credentialBodies[4]['payload']), isEmpty);
  expect(find.textContaining('受管 API Key 已清除'), findsOneWidget);
  expect(find.textContaining('密钥状态：未设置'), findsOneWidget);
  expect(tester.takeException(), isNull);
});

testWidgets('C2b 风险 opt-in 横幅与确认文案；只读原因（共享引用/自定义 ref）不显示输入与写按钮', (tester) async {
  final target = _modelsTarget(
    actions: ['editModels', 'editProvider'],
    config: c2aConfig(),
    key: _keyMap(state: 'missing', canSet: true, canUnset: false),
  );
  final source = _FakeDedicatedSource(
    modelsDedicated: _modelsDedicated(
      targets: [target],
      credentialWrite: {
        'available': true,
        'reason': '',
        'optedIn': true,
        'secureTransport': false,
        'transport': 'insecure-opt-in',
      },
    ),
  );
  source.onCredential = (body) async => {
    'ok': true,
    'protocol': 1,
    'requestId': body['requestId'],
    'ticket': 'T-RISK',
    'expiresAt': '2026-01-01T00:00:00.000Z',
    'requiredConfirmation': 'strong',
    'confirmationRequired': true,
    'riskReasons': ['credential-replaced', 'insecure-transport'],
    'action': 'setKey',
    'credential': {'state': 'missing', 'effect': 'replaced'},
  };
  await _pumpCenter(tester, source);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
  await tester.pumpAndSettle();
  expect(find.byKey(const ValueKey('dsh-provider-key-insecure-banner')), findsOneWidget);
  expect(find.textContaining('风险提示：当前为 LAN 明文连接'), findsOneWidget);
  await tester.enterText(
    find.byKey(const ValueKey('dsh-provider-key-input')),
    'RISK-SECRET-1',
  );
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
  await tester.pumpAndSettle();
  expect(find.textContaining('不安全传输（LAN 明文 opt-in）'), findsOneWidget);
  await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
  await tester.pumpAndSettle();
  expect(source.credentialBodies, hasLength(1), reason: '取消后未提交密钥');
  expect(source.credentialBodies.toString().contains('RISK-SECRET-1'), isFalse);
  // 只读共享引用
  final readonly = _FakeDedicatedSource(
    modelsDedicated: _modelsDedicated(
      targets: [
        _modelsTarget(
          actions: ['editModels', 'editProvider'],
          config: c2aConfig(),
          key: _keyMap(
            state: 'unknown',
            canSet: false,
            canUnset: false,
            reason: 'credential-shared-ref',
          ),
        ),
      ],
    ),
  );
  await _pumpCenter(tester, readonly);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
  await tester.pumpAndSettle();
  expect(find.byKey(const ValueKey('dsh-provider-key-input')), findsNothing);
  expect(find.byKey(const ValueKey('dsh-provider-key-save')), findsNothing);
  expect(find.byKey(const ValueKey('dsh-provider-key-clear')), findsNothing);
  expect(
    find.textContaining('仍被其它配置/功能共享；为避免影响其它用途，拒绝写入或清除'),
    findsOneWidget,
  );
  expect(tester.takeException(), isNull);
});

testWidgets('C2b 缺省 apiKeyEnv 绑定流：先配置 CAS 绑定（独立确认，无密钥），成功后显示输入；绑定未知不写 key', (tester) async {
  var bound = false;
  final missingTarget = _modelsTarget(
    actions: ['editModels', 'editProvider', 'bindCredentialRef'],
    config: c2aConfig(),
    key: _keyMap(
      state: 'unknown',
      canSet: false,
      canUnset: false,
      canBind: true,
      reason: 'credential-ref-missing',
    ),
  );
  final boundTarget = _modelsTarget(
    actions: ['editModels', 'editProvider'],
    config: c2aConfig(),
    key: _keyMap(state: 'missing', canSet: true, canUnset: false),
  );
  final source = _FakeDedicatedSource(
    modelsDedicated: _modelsDedicated(
      targets: [missingTarget],
      credentialWrite: {
        'available': true,
        'reason': '',
        'optedIn': false,
        'secureTransport': true,
        'transport': 'loopback',
      },
    ),
  );
  source.onPrepare = (domain, body) async {
    if ('${body['action'] ?? ''}' != 'bindCredentialRef') return null;
    return {
      'ok': true,
      'protocol': 1,
      'requestId': body['requestId'],
      'ticket': 'T-BIND',
      'expiresAt': '2026-01-01T00:00:00.000Z',
      'requiredConfirmation': 'strong',
      'confirmationRequired': true,
      'riskReasons': ['credential-ref-bound', 'strong-confirmation'],
      'diff': [
        {
          'kind': 'bind-credential-ref',
          'provider': 'deepseek-official',
          'effect': 'derived',
          'sharedBuiltinConsumers': 1,
          'sharedBuiltinKinds': ['web-search-deepseek'],
        },
      ],
      'revision': 3,
    };
  };
  source.onMutate = (domain, body) async {
    if ('${body['action'] ?? ''}' != 'bindCredentialRef') return null;
    bound = true;
    source.modelsDedicated = _modelsDedicated(
      targets: [boundTarget],
      credentialWrite: {
        'available': true,
        'reason': '',
        'optedIn': false,
        'secureTransport': true,
        'transport': 'loopback',
      },
    );
    return {
      'ok': true,
      'protocol': 1,
      'requestId': body['requestId'],
      'result': 'applied',
      'revision': 4,
    };
  };
  await _pumpCenter(tester, source);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
  await tester.pumpAndSettle();
  expect(find.byKey(const ValueKey('dsh-provider-key-input')), findsNothing);
  expect(find.byKey(const ValueKey('dsh-provider-key-bind')), findsOneWidget);
  expect(find.textContaining('尚未绑定凭据引用'), findsOneWidget);
  await tester.tap(find.byKey(const ValueKey('dsh-provider-key-bind')));
  await tester.pumpAndSettle();
  expect(source.prepareBodies, hasLength(1));
  expect(source.prepareBodies[0]['action'], 'bindCredentialRef');
  expect(_asMap(source.prepareBodies[0]['payload']), isEmpty);
  expect(find.text('确认绑定凭据引用'), findsOneWidget);
  expect(
    tester
        .widget<Text>(find.byKey(const ValueKey('dsh-dedicated-confirm-message')))
        .data,
    contains('此密钥被 1 个内置功能共用（DeepSeek 网页搜索）'),
  );
  await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
  await tester.pumpAndSettle();
  expect(source.mutateBodies, hasLength(1));
  expect(source.mutateBodies[0]['action'], 'bindCredentialRef');
  expect(source.mutateBodies[0]['confirmation'], 'strong');
  expect(source.credentialCalls, 0, reason: '绑定阶段不写 key');
  expect(bound, true);
  expect(find.textContaining('尚未写入 API Key'), findsOneWidget);
  expect(find.byKey(const ValueKey('dsh-provider-key-input')), findsOneWidget);
  expect(
    tester
        .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
        .controller!
        .text,
    isEmpty,
  );

  // 绑定结果未知：不显示输入、不写 key、不自动重试
  final unknownSource = _FakeDedicatedSource(
    modelsDedicated: _modelsDedicated(
      targets: [missingTarget],
      credentialWrite: {
        'available': true,
        'reason': '',
        'optedIn': false,
        'secureTransport': true,
        'transport': 'loopback',
      },
    ),
  );
  unknownSource.onPrepare = (domain, body) async {
    if ('${body['action'] ?? ''}' != 'bindCredentialRef') return null;
    return {
      'ok': true,
      'protocol': 1,
      'requestId': body['requestId'],
      'ticket': 'T-BIND-U',
      'expiresAt': '2026-01-01T00:00:00.000Z',
      'requiredConfirmation': 'strong',
      'confirmationRequired': true,
      'riskReasons': ['credential-ref-bound', 'strong-confirmation'],
      'diff': [
        {'kind': 'bind-credential-ref', 'provider': 'deepseek-official', 'effect': 'derived'},
      ],
      'revision': 3,
    };
  };
  unknownSource.onMutate = (domain, body) async {
    if ('${body['action'] ?? ''}' != 'bindCredentialRef') return null;
    throw ApiException('outcome-unknown', status: 503, code: 'outcome-unknown', body: {
      'ok': false,
      'error': 'outcome-unknown',
      'result': 'unknown',
    });
  };
  await _pumpCenter(tester, unknownSource);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-provider-key-bind')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
  await tester.pumpAndSettle();
  expect(unknownSource.credentialCalls, 0);
  expect(unknownSource.mutateCalls, 1);
  expect(find.textContaining('配置可能已保存，但不会自动重试，也不会继续写入密钥'), findsOneWidget);
  expect(find.byKey(const ValueKey('dsh-provider-key-input')), findsNothing);
  final bindButton = tester.widget<OutlinedButton>(
    find.byKey(const ValueKey('dsh-provider-key-bind')),
  );
  expect(bindButton.onPressed, isNull, reason: '绑定未知后冻结');
  expect(tester.takeException(), isNull);
});

testWidgets('C2b 密钥未知/HTTP200 非 applied/只读错误：输入清空、冻结不自动重试、保留提示', (tester) async {
  Future<void> runUnknown({
    required bool useHttp200,
  }) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
      key: _keyMap(state: 'missing', canSet: true, canUnset: false),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        targets: [target],
        credentialWrite: {
          'available': true,
          'reason': '',
          'optedIn': false,
          'secureTransport': true,
          'transport': 'loopback',
        },
      ),
    );
    source.onCredential = (body) async {
      if (!_asMap(body['payload']).containsKey('value')) {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-UNK',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['credential-replaced'],
          'action': 'setKey',
          'credential': {'state': 'missing', 'effect': 'replaced'},
        };
      }
      if (useHttp200) {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'result': 'pending',
          'configured': true,
          'effect': 'replaced',
        };
      }
      throw ApiException('outcome-unknown', status: 503, code: 'outcome-unknown', body: {
        'ok': false,
        'error': 'outcome-unknown',
        'result': 'unknown',
      });
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-key-input')),
      'UNKNOWN-KEY-SENTINEL',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.credentialCalls, 2);
    expect(source.credentialBodies[1]['payload'], {'value': 'UNKNOWN-KEY-SENTINEL'});
    expect(find.textContaining('未确认'), findsOneWidget);
    expect(find.textContaining('不会自动重试'), findsOneWidget);
    expect(find.textContaining('已设置'), findsNothing, reason: '未知不得显示写入成功');
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
          .controller!
          .text,
      isEmpty,
    );
    final input = tester.widget<TextField>(
      find.byKey(const ValueKey('dsh-provider-key-input')),
    );
    expect(input.enabled, false, reason: '未知后冻结输入');
    final save = tester.widget<FilledButton>(
      find.byKey(const ValueKey('dsh-provider-key-save')),
    );
    expect(save.onPressed, isNull);
    final callsBefore = source.credentialCalls;
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(source.credentialCalls, callsBefore, reason: '不得自动重试');
    expect(tester.takeException(), isNull);
  }

  await runUnknown(useHttp200: false);
  await runUnknown(useHttp200: true);
});


  testWidgets('C2b 英文/320dp/2.0x/深色：API Key 卡片、风险横幅、替换/清除确认弹层无溢出', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
      key: _keyMap(
        state: 'configured',
        canSet: true,
        canUnset: true,
        unsetReason: 'credential-not-managed',
        sharedBuiltinConsumers: 1,
        sharedBuiltinKinds: const ['web-search-deepseek'],
      ),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        targets: [target],
        credentialWrite: {
          'available': true,
          'reason': '',
          'optedIn': true,
          'secureTransport': false,
          'transport': 'insecure-opt-in',
        },
      ),
    );
    source.onCredential = (body) async => {
      'ok': true,
      'protocol': 1,
      'requestId': body['requestId'],
      'ticket': 'T-KEY-EN',
      'expiresAt': '2026-01-01T00:00:00.000Z',
      'requiredConfirmation': 'strong',
      'confirmationRequired': true,
      'riskReasons': ['credential-replaced', 'credential-ambient-overridden', 'shared-builtin-credential', 'insecure-transport'],
      'action': body['action'],
      'sharedBuiltinConsumers': 1,
      'sharedBuiltinKinds': ['web-search-deepseek'],
      'credential': {'state': 'configured', 'effect': 'replaced'},
    };
    final store = await _store();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      store: store,
    );
    await tester.pumpAndSettle();
    final modelsList = find.byKey(
      const PageStorageKey<String>('dsh-settings-models'),
    );
    final providerRow = find.byKey(const ValueKey('dsh-models-provider-deepseek-official'));
    await tester.dragUntilVisible(providerRow, modelsList, const Offset(0, -160), maxIteration: 80);
    await tester.pumpAndSettle();
    await tester.tap(providerRow);
    await tester.pumpAndSettle();
    final detailScroll = find.byType(ListView).last;
    final keyInput = find.byKey(const ValueKey('dsh-provider-key-input'));
    await tester.dragUntilVisible(keyInput, detailScroll, const Offset(0, -180), maxIteration: 80);
    await tester.pumpAndSettle();
    expect(find.textContaining('Key state: Configured'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-provider-key-insecure-banner')), findsOneWidget);
    expect(find.textContaining('Risk: this is a plain LAN connection'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-provider-key-shared-warning')), findsOneWidget);
    expect(
      find.textContaining('this key is shared by 1 built-in feature(s) (DeepSeek web search)'),
      findsOneWidget,
    );
    expect(
      tester.widget<TextField>(keyInput).controller!.text,
      isEmpty,
      reason: '英文/窄屏输入框初始为空',
    );
    final emptySave = tester.widget<FilledButton>(
      find.byKey(const ValueKey('dsh-provider-key-save')),
    );
    expect(emptySave.onPressed, isNull);
    await tester.enterText(keyInput, 'EN-KEY-SECRET');
    await tester.pump();
    final saveButton = find.byKey(const ValueKey('dsh-provider-key-save'));
    await tester.dragUntilVisible(saveButton, detailScroll, const Offset(0, -120), maxIteration: 40);
    await tester.pumpAndSettle();
    await tester.tap(saveButton);
    await tester.pumpAndSettle();
    expect(find.text('Confirm replacing the model API key'), findsOneWidget);
    expect(find.textContaining('explicitly opted-in insecure LAN transport'), findsOneWidget);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('dsh-dedicated-confirm-message')))
          .data,
      contains('changing or clearing it will affect all of them'),
    );
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('dsh-dedicated-confirm-message')))
          .data,
      contains('An ambient environment/project credential is currently in effect'),
    );
    expect(tester.takeException(), isNull);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
    await tester.pumpAndSettle();
    await tester.dragUntilVisible(
      find.byKey(const ValueKey('dsh-provider-key-clear')),
      detailScroll,
      const Offset(0, -160),
      maxIteration: 80,
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-key-clear')));
    await tester.pumpAndSettle();
    expect(find.text('Confirm clearing the model API key'), findsOneWidget);
    expect(find.textContaining('Ambient environment/project credentials are unaffected'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-cancel')));
    await tester.pumpAndSettle();
    expect(find.textContaining('模型'), findsNothing);
    expect(tester.takeException(), isNull);
  });


  testWidgets('C2b 共享内置警告/确认；refreshRequired 成功不显示已设置；403 业务码优先；invalid-value 仅密钥上下文', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
      key: _keyMap(
        state: 'missing',
        canSet: true,
        canUnset: false,
        sharedBuiltinConsumers: 1,
        sharedBuiltinKinds: const ['web-search-deepseek'],
      ),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        targets: [target],
        credentialWrite: {
          'available': true,
          'reason': '',
          'optedIn': false,
          'secureTransport': true,
          'transport': 'loopback',
        },
      ),
    );
    var writes = 0;
    source.onCredential = (body) async {
      if (!body.containsKey('ticket')) {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-SHARE',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['credential-replaced', 'shared-builtin-credential'],
          'action': body['action'],
          'sharedBuiltinConsumers': 1,
          'sharedBuiltinKinds': ['web-search-deepseek'],
          'credential': {'state': 'missing', 'effect': 'replaced'},
        };
      }
      writes += 1;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'configured': true,
        'effect': 'replaced',
        'sharedBuiltinConsumers': 1,
        'sharedBuiltinKinds': ['web-search-deepseek'],
        'refreshRequired': true,
      };
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-provider-key-shared-warning')), findsOneWidget);
    expect(
      find.textContaining('此密钥被 1 个内置功能共用（DeepSeek 网页搜索）'),
      findsOneWidget,
    );
    await tester.enterText(
      find.byKey(const ValueKey('dsh-provider-key-input')),
      'SHARED-APP-KEY',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
    await tester.pumpAndSettle();
    expect(find.text('确认替换模型 API Key'), findsOneWidget);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('dsh-dedicated-confirm-message')))
          .data,
      contains('修改或清除将影响全部这些功能'),
    );
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(writes, 1);
    expect(
      find.textContaining('密钥操作已提交并可能已生效，但电脑端状态需刷新核对，当前生效状态未知'),
      findsOneWidget,
    );
    expect(find.textContaining('API Key 已替换（已设置）'), findsNothing);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
          .controller!
          .text,
      isEmpty,
    );

    // 403 业务码先于无权限兜底；invalid-value 仅密钥上下文显示密钥值无效
    final target2 = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
      key: _keyMap(state: 'missing', canSet: true, canUnset: false),
    );
    final source2 = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        targets: [target2],
        credentialWrite: {
          'available': true,
          'reason': '',
          'optedIn': false,
          'secureTransport': true,
          'transport': 'loopback',
        },
      ),
    );
    var phase = 0;
    source2.onCredential = (body) async {
      if (!body.containsKey('ticket')) {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-PHASE-$phase',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['credential-replaced'],
          'action': 'setKey',
          'credential': {'state': 'missing', 'effect': 'replaced'},
        };
      }
      phase += 1;
      if (phase == 1) {
        throw ApiException('credential-shared-ref', status: 403, code: 'credential-shared-ref', body: {
          'ok': false,
          'error': 'credential-shared-ref',
        });
      }
      throw ApiException('validation', status: 422, code: 'validation', body: {
        'ok': false,
        'error': 'validation',
        'fieldErrors': [
          {'field': 'key', 'code': 'invalid-value'},
        ],
      });
    };
    await _pumpCenter(tester, source2);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('dsh-provider-key-input')), 'BAD-403-KEY');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.textContaining('该凭据引用仍被其它配置/功能共享；为避免影响其它用途，拒绝写入或清除'), findsOneWidget);
    expect(find.textContaining('当前连接无权执行此修改'), findsNothing);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
          .controller!
          .text,
      isEmpty,
    );
    await tester.pump(const Duration(milliseconds: 100));
    await tester.enterText(find.byKey(const ValueKey('dsh-provider-key-input')), 'BAD-VALUE-KEY');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.textContaining('密钥值无效：仅允许可见 ASCII 字符'), findsOneWidget);
    expect(find.textContaining('输入内容不符合要求'), findsNothing);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
          .controller!
          .text,
      isEmpty,
    );
    expect(tester.takeException(), isNull);
  });


  testWidgets('C2b ambient 覆盖确认说明；成功响应 action→effect 不符按未确认未知冻结', (tester) async {
    final target = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
      key: _keyMap(state: 'missing', canSet: true, canUnset: false),
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        targets: [target],
        credentialWrite: {
          'available': true,
          'reason': '',
          'optedIn': false,
          'secureTransport': true,
          'transport': 'loopback',
        },
      ),
    );
    source.onCredential = (body) async {
      if (!body.containsKey('ticket')) {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-AMBIENT',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['credential-replaced', 'credential-ambient-overridden'],
          'action': 'setKey',
          'credential': {'state': 'configured', 'effect': 'replaced'},
        };
      }
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'configured': true,
        'effect': 'replaced',
        'overriddenAmbient': true,
      };
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('dsh-provider-key-input')), 'AMBIENT-NEW-KEY');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
    await tester.pumpAndSettle();
    expect(find.text('确认替换模型 API Key'), findsOneWidget);
    final ambientDialog = tester
        .widget<Text>(find.byKey(const ValueKey('dsh-dedicated-confirm-message')))
        .data;
    expect(ambientDialog, contains('当前已有环境/项目环境（ambient）凭据生效'));
    expect(ambientDialog, contains('覆盖该 ambient 来源'));
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.textContaining('已覆盖 ambient 来源'), findsOneWidget);

    // 成功响应 effect 与 action 不匹配（setKey 却 managedRemoved）→ 未确认冻结，不显示成功
    final badTarget = _modelsTarget(
      actions: ['editModels', 'editProvider'],
      config: c2aConfig(),
      key: _keyMap(state: 'missing', canSet: true, canUnset: false),
    );
    final badSource = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(
        targets: [badTarget],
        credentialWrite: {
          'available': true,
          'reason': '',
          'optedIn': false,
          'secureTransport': true,
          'transport': 'loopback',
        },
      ),
    );
    badSource.onCredential = (body) async {
      if (!body.containsKey('ticket')) {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-BAD-EFFECT',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['credential-replaced'],
          'action': 'setKey',
          'credential': {'state': 'missing', 'effect': 'replaced'},
        };
      }
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'configured': true,
        'effect': 'managedRemoved',
      };
    };
    await _pumpCenter(tester, badSource);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-provider-deepseek-official')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('dsh-provider-key-input')), 'BAD-EFFECT-KEY');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-provider-key-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.textContaining('操作结果未确认（未知/非 applied）'), findsOneWidget);
    expect(find.textContaining('API Key 已替换（已设置）'), findsNothing);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('dsh-provider-key-input')))
          .enabled,
      false,
      reason: 'effect 不符按未知冻结',
    );
    final badCalls = badSource.credentialCalls;
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(badSource.credentialCalls, badCalls, reason: '不自动重试');
    expect(tester.takeException(), isNull);
  });


  Map<String, dynamic> c3GeneralRows({bool code = true, bool log = true}) => {
    'ok': true,
    'available': true,
    'rows': [
      {'id': 'default-permission', 'group': 'session', 'title': '会话默认权限', 'value': 'Accept Edits', 'status': 'available', 'readOnly': true},
      {'id': 'code-work-view', 'group': 'session', 'title': '显示代码工作视图', 'value': code ? '已开启' : '已关闭', 'status': 'available', 'readOnly': true},
      {'id': 'session-log-upload', 'group': 'data', 'title': '使用官方模型 API 时上传 Session Log', 'value': log ? '已开启' : '已关闭', 'status': 'available', 'readOnly': true},
      {'id': 'dsh-version', 'group': 'about', 'title': '当前版本', 'value': '0.3.0-rc.4', 'status': 'available', 'readOnly': true},
    ],
  };

  Map<String, dynamic> c3BoolTarget({
    required String fieldId,
    required String cardId,
    required String key,
    required bool value,
    required String targetId,
    required int revision,
    bool canWrite = true,
    String? reason,
  }) => {
    'cardId': cardId,
    'fieldId': fieldId,
    'key': key,
    'label': key == 'code-work-view' ? '显示代码工作视图' : '上传会话日志',
    'labelEn': key == 'code-work-view' ? 'Show code work view' : 'Upload session log',
    'kind': 'boolean',
    'value': canWrite ? value : null,
    'canWrite': canWrite,
    if (canWrite) 'targetId': targetId,
    if (canWrite) 'revision': revision,
    'actions': canWrite ? ['setOfficialCardField'] : <String>[],
    if (!canWrite) 'reason': reason ?? 'write-identity-unproven',
    'limits': <String, dynamic>{},
  };

  Map<String, dynamic> c3OfficialCards({bool codeCanWrite = true, bool codeValue = true, int codeRev = 3, bool logValue = true, int logRev = 13}) => {
    'ok': true,
    'protocol': 1,
    'epoch': 'e1',
    'policyVersion': 1,
    'targets': [
      c3BoolTarget(fieldId: 'general:code-work-view', cardId: 'general', key: 'code-work-view', value: codeValue, targetId: 'tgt-cw-$codeRev', revision: codeRev, canWrite: codeCanWrite),
      c3BoolTarget(fieldId: 'session-log:enabled', cardId: 'session-log', key: 'enabled', value: logValue, targetId: 'tgt-sl-$logRev', revision: logRev),
    ],
  };

  testWidgets('C3 通用设置宿主行：开关/保存/强确认/通用页回读；default-permission 深链 Agent 预设权限位置，dsh-version 只读', (tester) async {
    var code = true;
    var log = true;
    var codeRev = 3;
    var logRev = 13;
    final source = _FakeDedicatedSource(
      general: c3GeneralRows(),
      officialCards: c3OfficialCards(),
    );
    source.onPrepare = (domain, body) async {
      if (domain != 'official-cards') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-GEN',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['official-card-changed', 'strong-confirmation'],
        'revision': body['expectedRevision'],
      };
    };
    source.onMutate = (domain, body) async {
      if (domain != 'official-cards') return null;
      final value = _asMap(body['payload'])['value'] == true;
      if ('${body['targetId']}' == 'tgt-cw-$codeRev') {
        code = value;
        codeRev += 1;
      } else {
        log = value;
        logRev += 1;
      }
      source.officialCards = c3OfficialCards(codeValue: code, codeRev: codeRev, logValue: log, logRev: logRev);
      source.general = c3GeneralRows(code: code, log: log);
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'revision': codeRev,
      };
    };
    await _pumpCenter(tester, source, initialSection: DshSettingsSection.general);
    await tester.pumpAndSettle();
    expect(find.text('已开启'), findsNWidgets(2));
    // 代码工作视图：打开弹层，开关关闭，保存并确认
    await tester.tap(find.byKey(const ValueKey('dsh-general-row-code-work-view')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-general-edit-switch')), findsOneWidget);
    final saveButton = find.byKey(const ValueKey('dsh-general-edit-save'));
    expect(tester.widget<FilledButton>(saveButton).onPressed, isNull, reason: '无变化禁用保存');
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-switch')));
    await tester.pump();
    expect(tester.widget<FilledButton>(saveButton).onPressed, isNotNull);
    await tester.tap(saveButton);
    await tester.pumpAndSettle();
    expect(find.text('确认修改通用设置'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-general-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(1));
    expect(source.prepareBodies.single['action'], 'setOfficialCardField');
    expect(source.prepareBodies.single['targetId'], 'tgt-cw-3');
    expect(_asMap(source.prepareBodies.single['payload']), {'value': false});
    expect(source.mutateBodies, hasLength(1));
    expect(source.mutateBodies.single['confirmation'], 'strong');
    expect(source.mutateBodies.single['ticket'], 'T-GEN');
    expect(code, false);
    expect(find.text('已关闭'), findsNWidgets(1));
    // Session Log 开关：经同一协议映射到 session-log:enabled
    await tester.tap(find.byKey(const ValueKey('dsh-general-row-session-log-upload')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-switch')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(2));
    expect(source.prepareBodies[1]['targetId'], 'tgt-sl-13');
    expect(_asMap(source.prepareBodies[1]['payload']), {'value': false});
    expect(log, false);
    expect(find.text('已关闭'), findsNWidgets(2));
    // dsh-version 只读，不出现编辑入口
    expect(find.text('0.3.0-rc.4'), findsOneWidget);
    // default-permission 深链到中心 Agent 预设权限位置
    await tester.tap(find.byKey(const ValueKey('dsh-general-row-default-permission')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-permission-default-card')), findsOneWidget);
    expect(find.text('默认权限预设'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-general-row-code-work-view')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('C3 通用设置只读原因/409 刷新重试/未知冻结不自动重试', (tester) async {
    // 只读：无可信证明不显示编辑
    final readonlySource = _FakeDedicatedSource(
      general: c3GeneralRows(),
      officialCards: c3OfficialCards(codeCanWrite: false),
    );
    await _pumpCenter(tester, readonlySource, initialSection: DshSettingsSection.general);
    await tester.pumpAndSettle();
    final cwRow = find.byKey(const ValueKey('dsh-general-row-code-work-view'));
    expect(find.descendant(of: cwRow, matching: find.textContaining('无法证明可信来源')), findsOneWidget);
    await tester.ensureVisible(cwRow);
    await tester.pumpAndSettle();
    await tester.tap(cwRow);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-general-edit-switch')), findsNothing);

    // 409：刷新最新值与 revision 后保留开关草稿，重试成功
    var rev = 3;
    var value = true;
    final conflictSource = _FakeDedicatedSource(
      general: c3GeneralRows(),
      officialCards: c3OfficialCards(codeRev: rev, codeValue: value),
    );
    conflictSource.onPrepare = (domain, body) async {
      if (domain != 'official-cards') return null;
      if (body['expectedRevision'] != rev) {
        throw ApiException('revision-conflict', status: 409, code: 'revision-conflict', body: {
          'ok': false,
          'error': 'revision-conflict',
          'latestRevision': rev,
        });
      }
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-CONFLICT',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['official-card-changed', 'strong-confirmation'],
        'revision': rev,
      };
    };
    conflictSource.onMutate = (domain, body) async {
      if (domain != 'official-cards') return null;
      value = _asMap(body['payload'])['value'] == true;
      rev += 1;
      conflictSource.officialCards = c3OfficialCards(codeRev: rev, codeValue: value);
      conflictSource.general = c3GeneralRows(code: value);
      return {'ok': true, 'result': 'applied', 'revision': rev};
    };
    await _pumpCenter(tester, conflictSource, initialSection: DshSettingsSection.general);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-row-code-work-view')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-switch')));
    await tester.pump();
    // 外部推进 revision，模拟 409
    rev = 4;
    conflictSource.officialCards = c3OfficialCards(codeRev: rev, codeValue: true);
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-save')));
    await tester.pumpAndSettle();
    expect(find.textContaining('设置已变化，已刷新最新值与版本'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-general-edit-switch')), findsOneWidget);
    // 草稿开关仍为关闭 → 可直接重试，新票使用新 revision
    final retrySave = find.byKey(const ValueKey('dsh-general-edit-save'));
    expect(tester.widget<FilledButton>(retrySave).onPressed, isNotNull);
    await tester.tap(retrySave);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-confirm-ok')));
    await tester.pumpAndSettle();
    expect(conflictSource.prepareBodies.last['expectedRevision'], 4);
    expect(value, false);
    expect(find.text('已关闭'), findsOneWidget);

    // 未知：冻结、提示、不自动重试；不误报新值
    final unknownSource = _FakeDedicatedSource(
      general: c3GeneralRows(),
      officialCards: c3OfficialCards(),
    );
    unknownSource.onPrepare = (domain, body) async {
      if (domain != 'official-cards') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-UNKNOWN',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['official-card-changed', 'strong-confirmation'],
        'revision': body['expectedRevision'],
      };
    };
    unknownSource.onMutate = (domain, body) async {
      if (domain != 'official-cards') return null;
      throw ApiException('outcome-unknown', status: 503, code: 'outcome-unknown', body: {
        'ok': false,
        'error': 'outcome-unknown',
        'result': 'unknown',
      });
    };
    await _pumpCenter(tester, unknownSource, initialSection: DshSettingsSection.general);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-row-code-work-view')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-switch')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-save')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.textContaining('保存结果未知'), findsOneWidget);
    final frozenSave = tester.widget<FilledButton>(find.byKey(const ValueKey('dsh-general-edit-save')));
    expect(frozenSave.onPressed, isNull, reason: '未知后冻结保存');
    final frozenSwitch = tester.widget<SwitchListTile>(find.byKey(const ValueKey('dsh-general-edit-switch')));
    expect(frozenSwitch.onChanged, isNull, reason: '未知后冻结开关');
    final calls = unknownSource.mutateCalls;
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(unknownSource.mutateCalls, calls, reason: '不自动重试');
    expect(find.text('已开启'), findsNWidgets(2), reason: '未确认不得显示新值');
    expect(tester.takeException(), isNull);
  });

  testWidgets('C3 通用设置弹层英文/320dp/2.0x/深色：真实 modal 2.0x 无溢出、保存按钮可见可点、确认可读', (tester) async {
    final source = _FakeDedicatedSource(
      general: c3GeneralRows(),
      officialCards: c3OfficialCards(),
    );
    source.onPrepare = (domain, body) async {
      if (domain != 'official-cards') return null;
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'ticket': 'T-EN',
        'expiresAt': '2026-01-01T00:00:00.000Z',
        'requiredConfirmation': 'strong',
        'confirmationRequired': true,
        'riskReasons': ['official-card-changed', 'strong-confirmation'],
        'revision': body['expectedRevision'],
      };
    };
    final store = await _store();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    // 真正作用于 Navigator overlay/modal 路由的 2.0x（platformDispatcher），而不是仅 home 子树。
    tester.platformDispatcher.textScaleFactorTestValue = 2.0;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      store: store,
      initialSection: DshSettingsSection.general,
    );
    await tester.pumpAndSettle();
    final row = find.byKey(const ValueKey('dsh-general-row-code-work-view'));
    await tester.scrollUntilVisible(row, 120, scrollable: find.byType(Scrollable).last);
    await tester.pumpAndSettle();
    await tester.tap(row);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-general-edit-switch')), findsOneWidget);
    expect(find.text('Save and confirm'), findsOneWidget);
    expect(tester.takeException(), isNull, reason: '弹层在 modal 2.0x 下不得溢出');
    final save = find.byKey(const ValueKey('dsh-general-edit-save'));
    final saveRect = tester.getRect(save);
    expect(saveRect.bottom, lessThanOrEqualTo(640), reason: '保存按钮必须在视口内可见');
    expect(saveRect.top, greaterThanOrEqualTo(0));
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-switch')));
    await tester.pump();
    expect(tester.widget<FilledButton>(save).onPressed, isNotNull);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(find.text('Confirm general setting change'), findsOneWidget);
    expect(find.textContaining('Enabled → Disabled'), findsOneWidget);
    expect(tester.takeException(), isNull, reason: '确认弹层在 modal 2.0x 下不得溢出');
    await tester.tap(find.byKey(const ValueKey('dsh-general-confirm-cancel')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-general-edit-cancel')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('C3 default-permission 深链：异步加载完成后滚动权限卡进入 320dp/2x 视口', (tester) async {
    final source = _FakeDedicatedSource(
      general: c3GeneralRows(),
      officialCards: c3OfficialCards(),
    );
    source.agentDedicatedDelay = const Duration(milliseconds: 120);
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      initialSection: DshSettingsSection.general,
    );
    await tester.pumpAndSettle();
    final permissionRow = find.byKey(const ValueKey('dsh-general-row-default-permission'));
    await tester.scrollUntilVisible(permissionRow, 120, scrollable: find.byType(Scrollable).last);
    await tester.pumpAndSettle();
    await tester.tap(permissionRow);
    await tester.pump();
    // 首帧权限数据尚未加载完成；等待异步加载后由 post-frame 滚动到权限卡。
    await tester.pump(const Duration(milliseconds: 160));
    await tester.pumpAndSettle();
    final card = find.byKey(const ValueKey('dsh-permission-default-card'));
    expect(card, findsOneWidget);
    final rect = tester.getRect(card);
    expect(rect.top, greaterThanOrEqualTo(0), reason: '权限卡顶部必须在视口内');
    expect(rect.top, lessThan(640), reason: '权限卡必须已滚动进入视口');
    expect(rect.bottom, greaterThan(0));
    expect(tester.takeException(), isNull);
  });

  testWidgets('C3 通用页专用 GET 鉴权/旧宿主错误不吞：401/403 权限提示、404/405 不支持、其它读取失败原因', (tester) async {
    for (final scenario in [
      [ApiException('auth-required', status: 401, code: 'auth-required'), '重新扫码连接'],
      [ApiException('forbidden', status: 403, code: 'forbidden'), '无权使用专用写入（403）'],
      [ApiException('not-found', status: 404, code: 'not-found'), '当前电脑版本不支持在手机上修改这些通用设置'],
      [ApiException('method-not-allowed', status: 405, code: 'method-not-allowed'), '当前电脑版本不支持在手机上修改这些通用设置'],
      [ApiException('server', status: 500, code: 'server'), '读取专用写入目标失败'],
    ]) {
      final error = scenario[0] as ApiException;
      final expected = scenario[1] as String;
      final source = _FakeDedicatedSource(
        general: c3GeneralRows(),
        officialCardsError: error,
      );
      await _pumpCenter(tester, source, initialSection: DshSettingsSection.general);
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('dsh-general-write-error')), findsOneWidget, reason: '${error.status}');
      expect(find.textContaining(expected), findsWidgets, reason: '${error.status}');
      expect(find.textContaining('读取代码工作视图'), findsNothing);
      final row = find.byKey(const ValueKey('dsh-general-row-code-work-view'));
      expect(find.descendant(of: row, matching: find.textContaining(expected)), findsOneWidget, reason: '${error.status} 行原因');
      await tester.ensureVisible(row);
      await tester.pumpAndSettle();
      await tester.tap(row);
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('dsh-general-edit-switch')), findsNothing, reason: '${error.status} 不得可写');
      // 通用页自身数据仍可见
      expect(find.textContaining('显示代码工作视图'), findsOneWidget);
    }
  });

  testWidgets('C4a 自定义 provider 添加：服务端生成 id/ref、无客户端 id/ref/key 字段、可选 key 独立确认；英文/320dp/2.0x/深色', (tester) async {
    final customId = 'custom-${'ab' * 16}';
    final customTarget = {
      'providerId': customId,
      'kind': 'custom',
      'name': 'My Custom API',
      'canWrite': true,
      'targetId': 'tgt-custom-6',
      'revision': 6,
      'actions': ['editModels', 'editProvider', 'deleteProvider'],
      'values': {
        'models': [
          {'id': 'm1', 'name': 'M1'},
        ],
        'config': {
          'sameOriginOnly': true,
          'apiBaseOrigin': 'https://api.example.com',
          'nativeAuthMayApply': false,
        },
      },
      'limits': {'providerIdMaxLength': 64, 'baseUrlMaxLength': 512, 'maxModels': 100},
      'key': {'state': 'missing', 'canSet': true, 'canUnset': false},
    };
    final addTarget = {
      'kind': 'custom',
      'providerId': '',
      'name': '自定义提供商',
      'canWrite': true,
      'targetId': 'tgt-add-custom-1',
      'revision': 5,
      'actions': ['addCustomProvider'],
      'values': {
        'config': {
          'sameOriginOnly': true,
          'custom': true,
          'protocols': ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
          'staticDestinationOnly': true,
          'keyWrittenSeparately': true,
        },
      },
      'limits': {'displayNameMaxLength': 80, 'baseUrlMaxLength': 512, 'maxModels': 100},
    };
    final source = _FakeDedicatedSource(modelsDedicated: _modelsDedicated(targets: [], addTargets: [addTarget]));
    source.onPrepare = (domain, body) async {
      if (domain != 'models') return null;
      if ('${body['action']}' == 'addCustomProvider') {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-CUSTOM-ADD',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['provider-added', 'custom-provider', 'custom-destination-static-only', 'strong-confirmation'],
          'diff': [
            {
              'kind': 'add-provider',
              'provider': customId,
              'name': 'My Custom API',
              'api': 'openai-completions',
              'apiBase': 'https://api.example.com/v1/chat',
              'apiBaseOrigin': 'https://api.example.com',
              'models': 1,
              'credentialsCopied': false,
              'credentialRefWritten': true,
              'keyWrittenSeparately': true,
              'staticDestinationOnly': true,
            },
          ],
          'revision': 5,
        };
      }
      return null;
    };
    source.onMutate = (domain, body) async {
      if (domain != 'models' || '${body['action']}' != 'addCustomProvider') return null;
      source.modelsDedicated = _modelsDedicated(targets: [customTarget], addTargets: [addTarget]);
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'refreshRequired': true,
      };
    };
    source.onCredential = (body) async {
      if ('${body['action']}' != 'setKey') throw StateError('unexpected credential action');
      if (body['ticket'] == null) {
        return {
          'ok': true,
          'protocol': 1,
          'requestId': body['requestId'],
          'ticket': 'T-KEY',
          'expiresAt': '2026-01-01T00:00:00.000Z',
          'requiredConfirmation': 'strong',
          'confirmationRequired': true,
          'riskReasons': ['credential-replaced', 'custom-provider-credential'],
        };
      }
      return {
        'ok': true,
        'protocol': 1,
        'requestId': body['requestId'],
        'result': 'applied',
        'configured': true,
        'effect': 'replaced',
      };
    };
    final store = await _store();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await _pumpCenter(
      tester,
      source,
      size: const Size(320, 640),
      scaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      store: store,
    );
    await tester.pumpAndSettle();
    final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
    await tester.scrollUntilVisible(addButton, 120, scrollable: find.byType(Scrollable).last);
    await tester.pumpAndSettle();
    await tester.tap(addButton);
    await tester.pumpAndSettle();
    final customTile = find.byKey(const ValueKey('dsh-add-target-custom-'));
    await tester.scrollUntilVisible(customTile, 100, scrollable: find.byType(Scrollable).last);
    await tester.pumpAndSettle();
    await tester.tap(customTile);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-add-provider-display-name')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-add-provider-api')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-add-provider-base-url')), findsOneWidget);
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-display-name')), 'My Custom API');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-base-url')), 'https://api.example.com/v1/chat');
    Future<void> scrollSheetTo(Finder target) async {
      for (var i = 0; i < 12 && target.evaluate().isEmpty; i++) {
        await tester.drag(find.byType(ListView).last, const Offset(0, -260));
        await tester.pumpAndSettle();
      }
    }
    await scrollSheetTo(find.byKey(const ValueKey('dsh-add-provider-api-key')));
    expect(find.byKey(const ValueKey('dsh-add-provider-api-key')), findsOneWidget);
    expect(find.textContaining('Provider ID'), findsNothing);
    expect(find.textContaining('API Key（可选'), findsNothing);
    expect(find.textContaining('API key (optional'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-add-provider-static-warning')), findsOneWidget);
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-api-key')), 'CUSTOM-KEY-SECRET');
    await scrollSheetTo(find.byKey(const ValueKey('dsh-add-provider-model-id')));
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-id')), 'm1');
    await scrollSheetTo(find.byKey(const ValueKey('dsh-add-provider-model-name')));
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-name')), 'M1');
    await scrollSheetTo(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    expect(find.text('Confirm adding a model provider'), findsOneWidget);
    expect(find.textContaining('statically validated only'), findsWidgets);
    expect(find.textContaining('DNS'), findsWidgets);
    expect(find.textContaining(customId), findsOneWidget);
    expect(find.textContaining('DSH_CUSTOM_'), findsNothing);
    expect(find.textContaining('CUSTOM-KEY-SECRET'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    // 配置 payload 仅 displayName/api/baseURL/models；无 id/ref/apiKeyEnv/key
    expect(source.prepareBodies, hasLength(1));
    final addBody = source.prepareBodies.single;
    expect(addBody['action'], 'addCustomProvider');
    expect(_asMap(addBody['payload']).keys.toSet(), {'displayName', 'api', 'baseURL', 'models'});
    expect(addBody.toString().contains('CUSTOM-KEY-SECRET'), isFalse);
    expect(addBody.toString().contains('apiKeyEnv'), isFalse);
    expect(addBody.toString().contains('DSH_CUSTOM_'), isFalse);
    // 独立 key 强确认
    expect(find.text('Confirm writing the new API key'), findsOneWidget);
    expect(find.textContaining('https://api.example.com'), findsWidgets);
    expect(source.credentialBodies, hasLength(1));
    expect(source.credentialBodies.single['action'], 'setKey');
    expect(_asMap(source.credentialBodies.single['payload']), <String, dynamic>{});
    expect(source.credentialBodies.single['ticket'], isNull);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.credentialBodies, hasLength(2));
    expect(source.credentialBodies[1]['ticket'], 'T-KEY');
    expect(source.credentialBodies[1]['confirmation'], 'strong');
    expect(_asMap(source.credentialBodies[1]['payload']), {'value': 'CUSTOM-KEY-SECRET'});
    expect(find.byKey(const ValueKey('dsh-add-provider-submit')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('C4a 可选 key 留空不写；配置成功但 key 403/未知明确部分成功且不自动重试；配置未知不尝试 key', (tester) async {
    L10n.lang = 'zh';
    final customId = 'custom-${'cd' * 16}';
    final addTarget = {
      'kind': 'custom', 'providerId': '', 'name': '自定义提供商', 'canWrite': true,
      'targetId': 'tgt-add-custom-2', 'revision': 5, 'actions': ['addCustomProvider'],
      'values': {'config': {'sameOriginOnly': true, 'custom': true, 'protocols': ['openai-completions', 'anthropic-messages'], 'staticDestinationOnly': true, 'keyWrittenSeparately': true}},
      'limits': {'displayNameMaxLength': 80, 'baseUrlMaxLength': 512, 'maxModels': 100},
    };
    final customTarget = {
      'providerId': customId, 'kind': 'custom', 'name': 'Partial API', 'canWrite': true,
      'targetId': 'tgt-custom-2', 'revision': 6, 'actions': ['editModels', 'editProvider', 'deleteProvider'],
      'values': {'models': [{'id': 'm1'}], 'config': {'sameOriginOnly': true, 'apiBaseOrigin': 'https://api.example.com'}},
      'limits': {'providerIdMaxLength': 64, 'baseUrlMaxLength': 512, 'maxModels': 100},
      'key': {'state': 'missing', 'canSet': true, 'canUnset': false},
    };
    Future<_FakeDedicatedSource> makeSource({bool configUnknown = false, bool keyAmbient = false, bool keyUnknown = false}) async {
      final source = _FakeDedicatedSource(modelsDedicated: _modelsDedicated(targets: [], addTargets: [addTarget]));
      source.onPrepare = (domain, body) async {
        if (domain != 'models' || '${body['action']}' != 'addCustomProvider') return null;
        return {
          'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'ticket': 'T-ADD-2',
          'expiresAt': '2026-01-01T00:00:00.000Z', 'requiredConfirmation': 'strong', 'confirmationRequired': true,
          'riskReasons': ['provider-added', 'custom-provider', 'custom-destination-static-only', 'strong-confirmation'],
          'diff': [{'kind': 'add-provider', 'provider': customId, 'name': 'Partial API', 'api': 'openai-completions', 'apiBase': 'https://api.example.com/v1', 'apiBaseOrigin': 'https://api.example.com', 'models': 1, 'credentialsCopied': false, 'credentialRefWritten': true, 'keyWrittenSeparately': true, 'staticDestinationOnly': true}],
          'revision': 5,
        };
      };
      source.onMutate = (domain, body) async {
        if (domain != 'models' || '${body['action']}' != 'addCustomProvider') return null;
        if (configUnknown) {
          throw ApiException('outcome-unknown', status: 503, code: 'outcome-unknown', body: {'ok': false, 'error': 'outcome-unknown', 'result': 'unknown'});
        }
        source.modelsDedicated = _modelsDedicated(targets: [customTarget], addTargets: [addTarget]);
        return {'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'result': 'applied', 'refreshRequired': true};
      };
      source.onCredential = (body) async {
        if ('${body['action']}' != 'setKey') throw StateError('unexpected credential action');
        if (keyAmbient) {
          throw ApiException('credential-ambient-present', status: 403, code: 'credential-ambient-present', body: {'ok': false, 'error': 'credential-ambient-present'});
        }
        if (body['ticket'] == null) {
          return {'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'ticket': 'T-KEY-2', 'expiresAt': '2026-01-01T00:00:00.000Z', 'requiredConfirmation': 'strong', 'confirmationRequired': true, 'riskReasons': ['credential-replaced', 'custom-provider-credential']};
        }
        if (keyUnknown) {
          throw ApiException('outcome-unknown', status: 503, code: 'outcome-unknown', body: {'ok': false, 'error': 'outcome-unknown', 'result': 'unknown'});
        }
        return {'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'result': 'applied', 'configured': true, 'effect': 'replaced'};
      };
      return source;
    }
    Future<void> openAndFill(_FakeDedicatedSource source, {String? key}) async {
      await _pumpCenter(tester, source);
      await tester.pumpAndSettle();
      final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
      await tester.scrollUntilVisible(addButton, 120, scrollable: find.byType(Scrollable).last);
      await tester.pumpAndSettle();
      await tester.tap(addButton);
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('dsh-add-target-custom-')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-display-name')), 'Partial API');
      await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-base-url')), 'https://api.example.com/v1');
      if (key != null) {
        await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-api-key')), key);
      }
      await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-id')), 'm1');
      await tester.ensureVisible(find.byKey(const ValueKey('dsh-add-provider-submit')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('dsh-add-provider-submit')));
      await tester.pumpAndSettle();
      expect(find.text('确认添加模型提供商'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
      await tester.pumpAndSettle();
    }
    // 留空：不发起 key 预检/写入
    {
      final source = await makeSource();
      await openAndFill(source);
      expect(source.credentialCalls, 0);
      expect(source.mutateBodies, hasLength(1));
      expect(find.byKey(const ValueKey('dsh-add-provider-submit')), findsNothing);
    }
    // key 预检 403 ambient：配置已应用，明确部分成功；关闭后不再重试
    {
      final source = await makeSource(keyAmbient: true);
      await openAndFill(source, key: 'PARTIAL-KEY-SECRET');
      expect(find.byKey(const ValueKey('dsh-add-key-partial-dialog')), findsOneWidget);
      expect(find.text('提供商已添加，API Key 未完成'), findsOneWidget);
      expect(find.textContaining('环境/非受管凭据'), findsOneWidget);
      expect(find.textContaining('PARTIAL-KEY-SECRET'), findsNothing);
      expect(source.credentialCalls, 1);
      expect(source.prepareBodies, hasLength(1));
      await tester.tap(find.byKey(const ValueKey('dsh-add-key-partial-close')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('dsh-add-provider-submit')), findsNothing);
      expect(source.credentialCalls, 1, reason: '部分成功不得自动重试');
    }
    // key 提交 unknown：部分成功/未知提示，冻结不重试
    {
      final source = await makeSource(keyUnknown: true);
      await openAndFill(source, key: 'UNKNOWN-KEY-SECRET');
      expect(find.text('确认写入新的 API Key'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('dsh-add-key-partial-dialog')), findsOneWidget);
      expect(find.textContaining('结果未知'), findsOneWidget);
      expect(find.textContaining('UNKNOWN-KEY-SECRET'), findsNothing);
      expect(source.credentialCalls, 2);
      await tester.tap(find.byKey(const ValueKey('dsh-add-key-partial-close')));
      await tester.pumpAndSettle();
      expect(source.credentialCalls, 2, reason: 'key 未知不得自动重试');
      await tester.pump(const Duration(seconds: 1));
      expect(source.credentialCalls, 2);
    }
    // 配置写 unknown：不进入 key 流程，冻结且输入清空
    {
      final source = await makeSource(configUnknown: true);
      await openAndFill(source, key: 'CONFIG-UNKNOWN-KEY');
      expect(source.credentialCalls, 0);
      expect(find.byKey(const ValueKey('dsh-add-key-partial-dialog')), findsNothing);
      expect(find.textContaining('保存结果未知'), findsOneWidget);
      expect(find.textContaining('CONFIG-UNKNOWN-KEY'), findsNothing);
      final keyField = tester.widget<TextField>(find.byKey(const ValueKey('dsh-add-provider-api-key')));
      expect(keyField.controller?.text, isEmpty);
    }
  });


  testWidgets('C4a 添加 409 冲突：刷新目标并保留提示，不写配置/不写 key', (tester) async {
    L10n.lang = 'zh';
    final addTarget = {
      'kind': 'custom', 'providerId': '', 'name': '自定义提供商', 'canWrite': true,
      'targetId': 'tgt-add-custom-3', 'revision': 5, 'actions': ['addCustomProvider'],
      'values': {'config': {'sameOriginOnly': true, 'custom': true, 'protocols': ['openai-completions'], 'staticDestinationOnly': true, 'keyWrittenSeparately': true}},
      'limits': {'displayNameMaxLength': 80, 'baseUrlMaxLength': 512, 'maxModels': 100},
    };
    final source = _FakeDedicatedSource(modelsDedicated: _modelsDedicated(targets: [], addTargets: [addTarget]));
    source.onPrepare = (domain, body) async {
      if (domain == 'models' && '${body['action']}' == 'addCustomProvider') {
        throw ApiException('revision-conflict', status: 409, code: 'revision-conflict', body: {'ok': false, 'error': 'revision-conflict', 'latestRevision': 6});
      }
      return null;
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
    await tester.scrollUntilVisible(addButton, 120, scrollable: find.byType(Scrollable).last);
    await tester.pumpAndSettle();
    await tester.tap(addButton);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-target-custom-')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-display-name')), 'Conflict API');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-base-url')), 'https://api.example.com/v1');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-api-key')), 'CONFLICT-KEY');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-id')), 'm1');
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    expect(find.textContaining('配置已在电脑端或其他设备上变化'), findsOneWidget);
    expect(find.textContaining('已刷新目标'), findsOneWidget);
    expect(source.prepareBodies, hasLength(1));
    expect(source.mutateBodies, isEmpty);
    expect(source.credentialCalls, 0);
    expect(find.textContaining('CONFLICT-KEY'), findsNothing);
  });


  testWidgets('C4a 配置 applied 响应缺 provider id 且填写 key：部分成功提示，不静默丢 key/不报成功', (tester) async {
    L10n.lang = 'zh';
    final addTarget = {
      'kind': 'custom', 'providerId': '', 'name': '自定义提供商', 'canWrite': true,
      'targetId': 'tgt-add-custom-4', 'revision': 5, 'actions': ['addCustomProvider'],
      'values': {'config': {'sameOriginOnly': true, 'custom': true, 'protocols': ['openai-completions'], 'staticDestinationOnly': true, 'keyWrittenSeparately': true}},
      'limits': {'displayNameMaxLength': 80, 'baseUrlMaxLength': 512, 'maxModels': 100},
    };
    final source = _FakeDedicatedSource(modelsDedicated: _modelsDedicated(targets: [], addTargets: [addTarget]));
    source.onPrepare = (domain, body) async {
      if (domain != 'models' || '${body['action']}' != 'addCustomProvider') return null;
      return {
        'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'ticket': 'T-ADD-4',
        'expiresAt': '2026-01-01T00:00:00.000Z', 'requiredConfirmation': 'strong', 'confirmationRequired': true,
        'riskReasons': ['provider-added', 'custom-provider', 'custom-destination-static-only', 'strong-confirmation'],
        'diff': [{'kind': 'add-provider', 'name': 'Missing Id API', 'api': 'openai-completions', 'apiBase': 'https://api.example.com/v1', 'models': 1, 'credentialsCopied': false, 'credentialRefWritten': true, 'keyWrittenSeparately': true, 'staticDestinationOnly': true}],
        'revision': 5,
      };
    };
    source.onMutate = (domain, body) async {
      if (domain != 'models' || '${body['action']}' != 'addCustomProvider') return null;
      return {'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'result': 'applied', 'refreshRequired': true};
    };
    source.onCredential = (body) async => throw StateError('key must not be attempted without provider id');
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
    await tester.scrollUntilVisible(addButton, 120, scrollable: find.byType(Scrollable).last);
    await tester.pumpAndSettle();
    await tester.tap(addButton);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-target-custom-')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-display-name')), 'Missing Id API');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-base-url')), 'https://api.example.com/v1');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-api-key')), 'MISSING-ID-KEY');
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-id')), 'm1');
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-submit')));
    await tester.pumpAndSettle();
    expect(find.text('确认添加模型提供商'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-add-key-partial-dialog')), findsOneWidget);
    expect(find.textContaining('无法识别新提供商 ID'), findsOneWidget);
    expect(find.textContaining('API Key 未写入'), findsOneWidget);
    expect(find.textContaining('MISSING-ID-KEY'), findsNothing);
    expect(source.credentialCalls, 0);
    await tester.tap(find.byKey(const ValueKey('dsh-add-key-partial-close')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-add-provider-submit')), findsNothing);
    expect(source.mutateBodies, hasLength(1));
    expect(source.credentialCalls, 0);
    expect(tester.takeException(), isNull);
  });


  testWidgets('C4b 目录离线候选：从内置目录选择仅加入添加草稿，保存仍强确认/CAS；custom 不显示获取按钮；英文/320dp/2.0x/深色', (tester) async {
    final catalog = {
      'kind': 'catalog', 'providerId': 'catalog-openai', 'name': 'Catalog OpenAI', 'canWrite': true,
      'targetId': 'tgt-add-cat-1', 'revision': 5, 'actions': ['addCatalogProvider'],
      'discovery': {'mode': 'catalog-inventory'},
      'values': {'config': {'sameOriginOnly': true, 'defaultApiOrigin': 'https://api.openai.example', 'nativeAuthMayApply': false}},
      'limits': <String, dynamic>{},
    };
    final custom = {
      'kind': 'custom', 'providerId': '', 'name': '自定义提供商', 'canWrite': true,
      'targetId': 'tgt-add-custom-b', 'revision': 5, 'actions': ['addCustomProvider'],
      'discovery': {'mode': 'desktop-only', 'reason': 'network-discovery-unproven'},
      'values': {'config': {'sameOriginOnly': true, 'custom': true, 'protocols': ['openai-completions'], 'staticDestinationOnly': true, 'keyWrittenSeparately': true}},
      'limits': <String, dynamic>{},
    };
    final source = _FakeDedicatedSource(modelsDedicated: _modelsDedicated(targets: [], addTargets: [custom, catalog]));
    source.onCatalogCandidates = (providerId) async => {
      'ok': true, 'protocol': 1, 'providerId': providerId, 'mode': 'catalog-inventory',
      'candidates': [
        {'id': 'gpt-a', 'name': 'GPT A'},
        {'id': 'gpt-b', 'name': 'GPT B'},
        {'id': 'gpt-c'},
      ],
      'truncated': false,
    };
    source.onPrepare = (domain, body) async {
      if (domain != 'models' || '${body['action']}' != 'addCatalogProvider') return null;
      return {
        'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'ticket': 'T-C4B-ADD',
        'expiresAt': '2026-01-01T00:00:00.000Z', 'requiredConfirmation': 'strong', 'confirmationRequired': true,
        'riskReasons': ['provider-added', 'strong-confirmation'],
        'diff': [{
          'kind': 'add-provider', 'provider': 'catalog-openai', 'name': 'Catalog OpenAI',
          'apiBase': 'https://api.openai.example/v1', 'models': 3, 'credentialsCopied': false,
          'credentialRefWritten': false, 'nativeAuthMayApply': false, 'defaultEndpoint': true,
        }],
        'revision': 5,
      };
    };
    source.onMutate = (domain, body) async {
      if (domain != 'models' || '${body['action']}' != 'addCatalogProvider') return null;
      return {'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'result': 'applied', 'revision': 6};
    };
    final store = await _store();
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    await _pumpCenter(tester, source, size: const Size(320, 640), scaler: const TextScaler.linear(2.0), theme: DshTheme.dark(), store: store);
    await tester.pumpAndSettle();
    final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
    await tester.scrollUntilVisible(addButton, 120, scrollable: find.byType(Scrollable).last);
    await tester.pumpAndSettle();
    await tester.tap(addButton);
    await tester.pumpAndSettle();
    final addSheetScroll = find.byType(Scrollable).last;
    final customTile = find.byKey(const ValueKey('dsh-add-target-custom-'));
    await tester.scrollUntilVisible(customTile, 100, scrollable: addSheetScroll);
    await tester.ensureVisible(customTile);
    await tester.pumpAndSettle();
    await tester.tap(customTile);
    await tester.pumpAndSettle();
    for (var i = 0; i < 12 && find.byKey(const ValueKey('dsh-add-provider-discovery-desktop')).evaluate().isEmpty; i++) {
      await tester.drag(find.byType(ListView).last, const Offset(0, -240));
      await tester.pumpAndSettle();
    }
    expect(find.byKey(const ValueKey('dsh-add-provider-discovery-desktop')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')), findsNothing);
    expect(find.textContaining('read-only and does not probe'), findsOneWidget);
    final back = find.byKey(const ValueKey('dsh-add-provider-back'));
    for (var i = 0; i < 12 && back.evaluate().isEmpty; i++) {
      await tester.drag(find.byType(ListView).last, const Offset(0, -240));
      await tester.pumpAndSettle();
    }
    await tester.ensureVisible(back);
    await tester.pumpAndSettle();
    await tester.tap(back);
    await tester.pumpAndSettle();
    final catalogTile = find.byKey(const ValueKey('dsh-add-target-catalog-catalog-openai'));
    await tester.scrollUntilVisible(catalogTile, 100, scrollable: addSheetScroll);
    await tester.ensureVisible(catalogTile);
    await tester.pumpAndSettle();
    await tester.tap(catalogTile);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')), findsOneWidget);
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.pumpAndSettle();
    // 候选弹层：搜索/全选，仅选入草稿，不自动保存
    expect(find.byKey(const ValueKey('dsh-catalog-candidates-search')), findsOneWidget);
    await tester.enterText(find.byKey(const ValueKey('dsh-catalog-candidates-search')), 'b');
    await tester.pump();
    expect(find.byKey(const ValueKey('dsh-catalog-candidate-gpt-b')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-catalog-candidate-gpt-a')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-select-all')));
    await tester.pump();
    await tester.enterText(find.byKey(const ValueKey('dsh-catalog-candidates-search')), '');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-select-all')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-confirm')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, isEmpty, reason: '候选选择不得自动保存');
    expect(source.mutateBodies, isEmpty);
    expect(source.catalogCandidateCalls, ['catalog-openai']);
    expect(find.byKey(const ValueKey('dsh-add-provider-candidate-gpt-a')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-add-provider-candidate-gpt-b')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-add-provider-candidate-gpt-c')), findsOneWidget);
    final submit = find.byKey(const ValueKey('dsh-add-provider-submit'));
    for (var i = 0; i < 12 && submit.evaluate().isEmpty; i++) {
      await tester.drag(find.byType(ListView).last, const Offset(0, -240));
      await tester.pumpAndSettle();
    }
    await tester.ensureVisible(submit);
    await tester.pumpAndSettle();
    await tester.tap(submit);
    await tester.pumpAndSettle();
    expect(find.text('Confirm adding a model provider'), findsOneWidget);
    expect(find.textContaining('3 model(s)'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(1));
    expect(source.prepareBodies.single['action'], 'addCatalogProvider');
    expect(_asMap(source.prepareBodies.single['payload']), {
      'models': [
        {'id': 'gpt-a', 'name': 'GPT A'},
        {'id': 'gpt-b', 'name': 'GPT B'},
        {'id': 'gpt-c'},
      ],
    });
    expect(source.mutateBodies.single['confirmation'], 'strong');
    expect(tester.takeException(), isNull);
  });


  testWidgets('C4b 已配置目录 provider 编辑：从目录候选加入草稿并仍走 editModels 强确认；custom/declared 不显示联网获取', (tester) async {
    L10n.lang = 'zh';
    final catalogId = 'opencode-go';
    final customId = 'custom-${'ef' * 16}';
    final catalog = _modelsTarget(
      providerId: catalogId, name: 'OpenCode Go', revision: 5, targetId: 'tgt-open-5',
      actions: ['editModels', 'editProvider'], kind: 'catalog', discovery: {'mode': 'catalog-inventory'},
    );
    final custom = _modelsTarget(
      providerId: customId, name: 'Custom Provider', revision: 5, targetId: 'tgt-custom-5',
      actions: ['editModels', 'deleteProvider'], kind: 'custom',
      discovery: {'mode': 'desktop-only', 'reason': 'network-discovery-unproven'},
    );
    final source = _FakeDedicatedSource(
      modelsDedicated: _modelsDedicated(targets: [catalog, custom]),
      providers: [
        ..._providersData(),
        {'id': catalogId, 'name': 'OpenCode Go', 'dormant': false, 'keyStatus': 'configured', 'baseURL': 'https://pi.example', 'catalogModels': []},
        {'id': customId, 'name': 'Custom Provider', 'dormant': false, 'keyStatus': 'unknown', 'baseURL': 'https://custom.example', 'catalogModels': []},
      ],
    );
    source.onCatalogCandidates = (providerId) async {
      expect(providerId, catalogId);
      return {
        'ok': true, 'protocol': 1, 'providerId': providerId, 'mode': 'catalog-inventory',
        'candidates': [
          {'id': 'new-a', 'name': 'New A'},
          {'id': 'deepseek-flash', 'name': 'Existing One'},
        ],
        'truncated': false,
      };
    };
    source.onPrepare = (domain, body) async {
      if (domain != 'models' || '${body['action']}' != 'editModels') return null;
      return {
        'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'ticket': 'T-C4B-EDIT',
        'expiresAt': '2026-01-01T00:00:00.000Z', 'requiredConfirmation': 'strong', 'confirmationRequired': true,
        'riskReasons': ['models-changed', 'strong-confirmation'],
        'diff': [{'kind': 'add', 'id': 'new-a', 'name': 'New A'}],
        'revision': 5,
      };
    };
    source.onMutate = (domain, body) async {
      if (domain != 'models' || '${body['action']}' != 'editModels') return null;
      return {'ok': true, 'protocol': 1, 'requestId': body['requestId'], 'result': 'applied', 'revision': 6};
    };
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    final catalogRow = find.byKey(ValueKey('dsh-models-provider-$catalogId'));
    await tester.scrollUntilVisible(catalogRow, 120, scrollable: find.byType(Scrollable).last);
    await tester.ensureVisible(catalogRow);
    await tester.pumpAndSettle();
    await tester.tap(catalogRow);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-model-edit-catalog-candidates')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-catalog-candidates')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-catalog-candidate-new-a')), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-catalog-candidate-deepseek-flash')), findsNothing, reason: '已在草稿中的模型不再作为候选');
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidate-new-a')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-confirm')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, isEmpty, reason: '候选仅加入草稿，不自动保存');
    expect(find.byKey(const ValueKey('dsh-model-edit-id-2')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-model-edit-save')));
    await tester.pumpAndSettle();
    expect(find.text('确认保存模型列表'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('dsh-dedicated-confirm-ok')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, hasLength(1));
    expect(source.prepareBodies.single['action'], 'editModels');
    final models = _asMap(source.prepareBodies.single['payload'])['changes'] is Map
        ? _asMap(_asMap(source.prepareBodies.single['payload'])['changes'])['models']
        : null;
    expect(models, [
      {'id': 'deepseek-flash', 'name': 'DeepSeek Flash'},
      {'id': 'deepseek-v4-pro'},
      {'id': 'new-a', 'name': 'New A'},
    ]);
    expect(source.mutateBodies.single['confirmation'], 'strong');
    // custom/declared：编辑弹层不显示联网候选按钮，仅电脑端说明
    final customRow = find.byKey(ValueKey('dsh-models-provider-$customId'));
    await tester.scrollUntilVisible(customRow, 120, scrollable: find.byType(Scrollable).last);
    await tester.ensureVisible(customRow);
    await tester.pumpAndSettle();
    await tester.tap(customRow);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-models-edit')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-model-edit-catalog-candidates')), findsNothing);
    expect(find.byKey(const ValueKey('dsh-model-edit-discovery-desktop')), findsOneWidget);
    expect(find.textContaining('手机端只读，不发起探测'), findsOneWidget);
    expect(source.catalogCandidateCalls, [catalogId]);
    expect(tester.takeException(), isNull);
  });

  testWidgets('C4b 目录候选失败/为空：显示稳定提示、保留手输与草稿、不自动重试', (tester) async {
    L10n.lang = 'zh';
    final catalog = {
      'kind': 'catalog', 'providerId': 'catalog-openai', 'name': 'Catalog OpenAI', 'canWrite': true,
      'targetId': 'tgt-add-cat-c', 'revision': 5, 'actions': ['addCatalogProvider'],
      'discovery': {'mode': 'catalog-inventory'},
      'values': {'config': {'sameOriginOnly': true, 'defaultApiOrigin': 'https://api.openai.example', 'nativeAuthMayApply': false}},
      'limits': <String, dynamic>{},
    };
    final source = _FakeDedicatedSource(modelsDedicated: _modelsDedicated(targets: [], addTargets: [catalog]));
    source.catalogCandidatesError = ApiException('catalog-unavailable', status: 503, code: 'catalog-unavailable');
    await _pumpCenter(tester, source);
    await tester.pumpAndSettle();
    final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
    await tester.scrollUntilVisible(addButton, 120, scrollable: find.byType(Scrollable).last);
    await tester.ensureVisible(addButton);
    await tester.pumpAndSettle();
    await tester.tap(addButton);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-target-catalog-catalog-openai')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-catalog-candidates-error')), findsOneWidget);
    expect(find.textContaining('暂未取得内置目录候选'), findsOneWidget);
    expect(source.catalogCandidateCalls, hasLength(1));
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-cancel')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-add-provider-model-id')), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    expect(source.catalogCandidateCalls, hasLength(1), reason: '失败不得自动重试');
    // 空候选
    source.catalogCandidatesError = null;
    source.onCatalogCandidates = (providerId) async {
      return {'ok': true, 'protocol': 1, 'providerId': providerId, 'mode': 'catalog-inventory', 'candidates': <Map<String, dynamic>>[], 'truncated': false};
    };
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-catalog-candidates-empty')), findsOneWidget);
    expect(find.textContaining('内置目录暂无候选'), findsOneWidget);
    expect(source.catalogCandidateCalls, hasLength(2));
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-cancel')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-add-provider-model-id')), findsOneWidget);
    // 200 空候选但 reason=catalog-unavailable（全部候选被安全过滤）：显示暂未取得，不当作“暂无候选”，可手动重试
    source.onCatalogCandidates = (providerId) async {
      return {'ok': true, 'protocol': 1, 'providerId': providerId, 'mode': 'catalog-inventory', 'candidates': <Map<String, dynamic>>[], 'truncated': true, 'reason': 'catalog-unavailable'};
    };
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-catalog-candidates-error')), findsOneWidget);
    expect(find.textContaining('暂未取得内置目录候选'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-catalog-candidates-empty')), findsNothing);
    expect(find.byKey(const ValueKey('dsh-catalog-candidates-retry')), findsOneWidget);
    expect(source.catalogCandidateCalls, hasLength(3));
    await tester.pump(const Duration(seconds: 1));
    expect(source.catalogCandidateCalls, hasLength(3), reason: '200 空候选也不自动重试');
    source.onCatalogCandidates = (providerId) async {
      return {'ok': true, 'protocol': 1, 'providerId': providerId, 'mode': 'catalog-inventory', 'candidates': [ {'id': 'retry-ok', 'name': 'Retry OK'} ], 'truncated': false};
    };
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-retry')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('dsh-catalog-candidate-retry-ok')), findsOneWidget);
    expect(source.catalogCandidateCalls, hasLength(4));
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-dismiss')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets('C4b 添加候选上限扣除手输模型（100 上限）：已有手输模型时最多再选 99 个', (tester) async {
    L10n.lang = 'zh';
    final catalog = {
      'kind': 'catalog', 'providerId': 'catalog-openai', 'name': 'Catalog OpenAI', 'canWrite': true,
      'targetId': 'tgt-add-cat-limit', 'revision': 5, 'actions': ['addCatalogProvider'],
      'discovery': {'mode': 'catalog-inventory'},
      'values': {'config': {'sameOriginOnly': true, 'defaultApiOrigin': 'https://api.openai.example', 'nativeAuthMayApply': false}},
      'limits': <String, dynamic>{},
    };
    final source = _FakeDedicatedSource(modelsDedicated: _modelsDedicated(targets: [], addTargets: [catalog]));
    source.onCatalogCandidates = (providerId) async {
      return {'ok': true, 'protocol': 1, 'providerId': providerId, 'mode': 'catalog-inventory', 'candidates': [ {'id': 'cand-a', 'name': 'Cand A'} ], 'truncated': false};
    };
    final store = await _store();
    L10n.lang = 'zh';
    await _pumpCenter(tester, source, store: store);
    await tester.pumpAndSettle();
    final addButton = find.byKey(const ValueKey('dsh-models-add-provider'));
    await tester.scrollUntilVisible(addButton, 120, scrollable: find.byType(Scrollable).last);
    await tester.ensureVisible(addButton);
    await tester.pumpAndSettle();
    await tester.tap(addButton);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-target-catalog-catalog-openai')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('dsh-add-provider-model-id')), 'manual-model');
    await tester.ensureVisible(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('dsh-add-provider-catalog-candidates')));
    await tester.pumpAndSettle();
    expect(find.textContaining('0/99'), findsOneWidget);
    expect(find.byKey(const ValueKey('dsh-catalog-candidate-manual-model')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('dsh-catalog-candidates-cancel')));
    await tester.pumpAndSettle();
    expect(source.prepareBodies, isEmpty);
  });

}
