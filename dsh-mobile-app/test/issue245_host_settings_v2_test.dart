// #231 / #245：电脑端设置 v2 只读发现 —— 模型/Widget 验收。
//
// 覆盖：
//   - 模型 fail-closed：secret/credential/hidden/业务对象/未知形状丢弃值；搜索不搜值；
//   - 握手：能力缺失/旧宿主回退旧只读页；401/网络/5xx 不伪装成旧宿主；
//   - 列表：第三方命名空间（含 autoGenerate:false）可见、read-only 徽标、目标电脑、
//     搜索/筛选/空态/错误/离线过期、自定义页已知标注 + 未知通用提示；
//   - 详情：字段、来源/默认、secret 只显示状态、复杂字段递归，无任何写控件；
//   - 320dp / 深色 / 2.0x 不溢出。
import 'dart:async';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/host_settings.dart';
import 'package:dsh_mobile_app/host_settings_v2.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/screens/host_settings_v2_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

Future<AppStore> _store() async {
  SharedPreferences.setMockInitialValues({});
  final store = AppStore();
  await store.loadPrefs();
  store.api.baseUrl = 'http://192.168.1.20:3080';
  return store;
}

HostSettingV2Capabilities _caps({
  bool dynamicRead = true,
  bool anyWrite = false,
  String epoch = 'epoch-1',
  String dshVersion = '0.3.0-rc.4',
}) => HostSettingV2Capabilities(
  valid: true,
  contractVersion: 2,
  epoch: epoch,
  policyVersion: 1,
  dynamicRead: dynamicRead,
  scalarWrite: anyWrite,
  structuredWrite: anyWrite,
  secretWrite: anyWrite,
  credentialWrite: false,
  auditRead: false,
  reasons: dynamicRead ? const {} : const {'dynamicRead': 'settings-describe-unavailable'},
  dshVersion: dshVersion,
  pluginVersion: '3.5.0',
);

HostSettingV2Namespace _ns(
  String ns, {
  String title = '',
  String editor = 'dynamic',
  String desktopUi = 'unknown',
  String pluginId = '',
  bool writable = false,
  bool autoGenerate = false,
  int fieldCount = 2,
  int overrideCount = 0,
  int deltaCount = 0,
  String readOnlyReason = '',
  bool builtin = false,
}) => HostSettingV2Namespace(
  ns: ns,
  title: title.isEmpty ? ns : title,
  revision: 3,
  autoGenerate: autoGenerate,
  applies: 'reportedLive',
  editor: editor,
  desktopUi: desktopUi,
  builtin: builtin,
  pluginId: pluginId,
  writable: writable,
  readOnlyReason: readOnlyReason,
  fieldCount: fieldCount,
  overrideCount: overrideCount,
  deltaCount: deltaCount,
);

HostSettingV2Field _field({
  String fieldId = 'f_1',
  List<String> path = const ['title'],
  String title = '标题',
  HostSettingV2FieldKind kind = HostSettingV2FieldKind.string,
  String role = 'plain',
  bool hidden = false,
  bool businessObject = false,
  bool readable = true,
  Object? value,
  bool hasValue = true,
  Object? defaultValue,
  bool hasDefaultValue = false,
  Object? inheritedValue,
  bool hasInheritedValue = false,
  HostSettingV2Source source = HostSettingV2Source.schemaDefault,
  bool? hasUserOverride,
  String readOnlyReason = 'write-unavailable',
  bool? configured,
  List<HostSettingV2Field> children = const [],
  String description = '',
}) => HostSettingV2Field(
  fieldId: fieldId,
  path: path,
  title: title,
  description: description,
  kind: kind,
  role: role,
  hidden: hidden,
  businessObject: businessObject,
  readable: readable,
  writable: false,
  allowedOps: const [],
  value: value,
  hasValue: hasValue,
  defaultValue: defaultValue,
  hasDefaultValue: hasDefaultValue,
  inheritedValue: inheritedValue,
  hasInheritedValue: hasInheritedValue,
  source: source,
  hasUserOverride: hasUserOverride,
  readOnlyReason: readOnlyReason,
  configured: configured,
  children: children,
);

HostSettingV2View _view(
  String ns, {
  String title = '',
  List<HostSettingV2Field> fields = const [],
  bool complete = true,
  String editor = 'dynamic',
  String desktopUi = 'unknown',
}) => HostSettingV2View(
  epoch: 'epoch-1',
  policyVersion: 1,
  ns: ns,
  title: title.isEmpty ? ns : title,
  revision: 3,
  autoGenerate: false,
  applies: 'reportedLive',
  editor: editor,
  desktopUi: desktopUi,
  complete: complete,
  fields: fields,
);

class _FakeV2 implements HostSettingV2DataSource {
  Future<HostSettingV2Capabilities> Function()? capsHandler;
  Future<HostSettingV2Page> Function(int limit, String? cursor)? namespacesHandler;
  Future<HostSettingV2View> Function(String ns)? describeHandler;
  int capsCalls = 0;
  int namespacesCalls = 0;
  int describeCalls = 0;

  _FakeV2({
    HostSettingV2Capabilities? caps,
    List<HostSettingV2Namespace> namespaces = const [],
    Map<String, HostSettingV2View> views = const {},
  }) {
    capsHandler = () async => caps ?? _caps();
    namespacesHandler = (limit, cursor) async => HostSettingV2Page(
      epoch: (caps ?? _caps()).epoch,
      items: namespaces,
    );
    describeHandler = (ns) async => views[ns] ?? _view(ns);
  }

  @override
  Future<HostSettingV2Capabilities> fetchCapabilities() {
    capsCalls += 1;
    return capsHandler!();
  }

  @override
  Future<HostSettingV2Page> fetchNamespaces({int limit = 50, String? cursor}) {
    namespacesCalls += 1;
    return namespacesHandler!(limit, cursor);
  }

  @override
  Future<HostSettingV2View> fetchDescribe(String ns) {
    describeCalls += 1;
    return describeHandler!(ns);
  }

  @override
  Future<Map<String, dynamic>> prepare(Map<String, dynamic> body) async {
    throw UnimplementedError('prepare');
  }

  @override
  Future<Map<String, dynamic>> mutate(Map<String, dynamic> body) async {
    throw UnimplementedError('mutate');
  }
}

Future<void> _pump(
  WidgetTester tester,
  _FakeV2 fake, {
  Future<HostSettingsView> Function()? legacyLoader,
  Size size = const Size(390, 844),
  TextScaler scaler = TextScaler.noScaling,
  ThemeData? theme,
  bool thirdPartyOnly = false,
}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final store = await _store();
  await tester.pumpWidget(
    MaterialApp(
      key: UniqueKey(),
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: scaler),
        child: HostSettingsV2Screen(
          store: store,
          dataSource: fake,
          legacyLoader: legacyLoader,
          thirdPartyOnly: thirdPartyOnly,
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 50));
}

HostSettingsView _legacyView({bool supported = true}) => HostSettingsView(
  supported: supported,
  complete: supported,
  reason: supported ? '' : 'settings-describe-unavailable',
  whitelistVersion: 1,
  generatedAt: '2026-12-23T00:00:00.000Z',
  dshVersion: '0.2.2-rc.5',
  pluginVersion: '3.4.2-alpha.2',
  groups: const [HostSettingGroup(id: 'model-routing', title: '模型与路由')],
  namespaces: [
    HostSettingNamespace(
      ns: 'web-search-deepseek',
      title: '联网搜索',
      groupId: 'model-routing',
      revision: 1,
      complete: true,
      fields: [
        HostSettingField(
          ns: 'web-search-deepseek',
          keyPath: 'model',
          title: '搜索模型',
          groupId: 'model-routing',
          valueText: 'deepseek-v4-flash',
          source: HostSettingSource.schema,
          schemaLayer: true,
        ),
      ],
    ),
  ],
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => L10n.lang = 'zh');

  group('模型 fail-closed', () {
    test('capabilities：非 v2/缺 epoch 无效；有效时解析 features/limits/host', () {
      final invalid = HostSettingV2Capabilities.fromJson({'ok': true, 'contractVersion': 3});
      expect(invalid.valid, isFalse);
      final parsed = HostSettingV2Capabilities.fromJson({
        'ok': true,
        'contractVersion': 2,
        'epoch': 'e1',
        'policyVersion': 1,
        'features': {
          'dynamicRead': true,
          'scalarWrite': false,
          'structuredWrite': false,
          'secretWrite': false,
          'credentialWrite': false,
          'auditRead': false,
        },
        'reasons': <String, dynamic>{},
        'limits': {'maxOps': 64, 'maxBodyBytes': 65536, 'maxDepth': 12},
        'host': {'dshVersion': '0.3.0', 'pluginVersion': '3.5.0'},
      });
      expect(parsed.valid, isTrue);
      expect(parsed.dynamicRead, isTrue);
      expect(parsed.anyWrite, isFalse);
      expect(parsed.dshVersion, '0.3.0');
      expect(parsed.maxDepth, 12);
    });

    test('secret/credential-ref：即使宿主误带值/默认/子项也全部丢弃', () {
      final field = HostSettingV2Field.fromJson({
        'fieldId': 'f_secret',
        'path': ['apiKey'],
        'title': 'API 密钥',
        'kind': 'string',
        'role': 'secret',
        'readable': true,
        'configured': true,
        'value': 'sk-must-not-leak',
        'defaultValue': 'sk-default-leak',
        'inheritedValue': 'sk-inherited-leak',
        'source': 'user',
        'hasUserOverride': true,
        'children': [
          {'fieldId': 'f_child', 'path': ['apiKey', 'x'], 'title': 'x', 'kind': 'string', 'readable': true, 'value': 'leak'},
        ],
      });
      expect(field, isNotNull);
      expect(field!.isSecret, isTrue);
      expect(field.configured, isTrue);
      expect(field.hasValue, isFalse);
      expect(field.value, isNull);
      expect(field.hasDefaultValue, isFalse);
      expect(field.hasInheritedValue, isFalse);
      expect(field.children, isEmpty);
      expect(field.source, HostSettingV2Source.unknown);
      expect(field.hasUserOverride, isNull);
      expect(field.matchesQuery('sk-must-not-leak', ns: 'x'), isFalse);
    });

    test('hidden / 业务对象 / 未知角色 / 坏形状：清值或丢弃；搜索不匹配值', () {
      final hidden = HostSettingV2Field.fromJson({
        'fieldId': 'f_hidden',
        'path': ['headers'],
        'title': 'Headers',
        'kind': 'dict',
        'role': 'plain',
        'hidden': true,
        'readable': false,
        'readOnlyReason': 'hidden',
        'value': 'secret-hdr',
      });
      expect(hidden!.hidden, isTrue);
      expect(hidden.hasValue, isFalse);
      expect(hidden.value, isNull);
      expect(HostSettingV2Field.fromJson({'path': ['x'], 'title': 'x', 'kind': 'string'}), isNull);
      expect(HostSettingV2Field.fromJson({'fieldId': 'f', 'path': 'x', 'title': 'x'}), isNull);
      final rich = HostSettingV2Field.fromJson({
        'fieldId': 'f_rich',
        'path': ['title'],
        'title': '标题',
        'kind': 'string',
        'role': 'plain',
        'readable': true,
        'value': 'visible-value',
        'source': 'user',
        'hasUserOverride': true,
      })!;
      expect(rich.matchesQuery('标题', ns: 'ns'), isTrue);
      expect(rich.matchesQuery('visible-value', ns: 'ns'), isFalse, reason: '搜索绝不匹配值');
      expect(rich.matchesFilter(HostSettingV2Filter.overridden), isTrue);
    });

    test('模型先判 hidden/业务对象/不可读再进 secret 分支：清 description/configured，保留标志', () {
      final hiddenSecret = HostSettingV2Field.fromJson({
        'fieldId': 'f_hidden_secret',
        'path': ['secretHidden'],
        'title': 'API 密钥',
        'description': 'sk-DESC-LEAK',
        'kind': 'string',
        'role': 'secret',
        'hidden': true,
        'readable': true,
        'configured': true,
        'value': 'sk-VALUE-LEAK',
        'defaultValue': 'sk-DEFAULT-LEAK',
        'inheritedValue': 'sk-INHERITED-LEAK',
        'source': 'user',
        'hasUserOverride': true,
        'children': [
          {'fieldId': 'f_child', 'path': ['secretHidden', 'x'], 'title': 'x', 'kind': 'string', 'readable': true},
        ],
        'options': [
          {'value': 'x', 'label': 'x'},
        ],
      })!;
      expect(hiddenSecret.hidden, isTrue);
      expect(hiddenSecret.readable, isFalse);
      expect(hiddenSecret.description, '');
      expect(hiddenSecret.configured, isNull);
      expect(hiddenSecret.value, isNull);
      expect(hiddenSecret.hasValue, isFalse);
      expect(hiddenSecret.hasDefaultValue, isFalse);
      expect(hiddenSecret.hasInheritedValue, isFalse);
      expect(hiddenSecret.children, isEmpty);
      expect(hiddenSecret.options, isEmpty);
      expect(hiddenSecret.source, HostSettingV2Source.unknown);
      expect(hiddenSecret.hasUserOverride, isNull);
      expect(hiddenSecret.isSecret, isFalse);

      final unreadableSecret = HostSettingV2Field.fromJson({
        'fieldId': 'f_unreadable_secret',
        'path': ['clientSecret'],
        'title': 'Client Secret',
        'description': 'CLIENT-DESC-LEAK',
        'kind': 'string',
        'role': 'secret',
        'readable': false,
        'configured': false,
        'value': 'sk-UNREADABLE-LEAK',
      })!;
      expect(unreadableSecret.readable, isFalse);
      expect(unreadableSecret.description, '');
      expect(unreadableSecret.configured, isNull);
      expect(unreadableSecret.value, isNull);
      expect(unreadableSecret.isSecret, isFalse);

      final bizSecret = HostSettingV2Field.fromJson({
        'fieldId': 'f_biz_secret',
        'path': ['accounts'],
        'title': 'Accounts',
        'description': 'BIZ-DESC-LEAK',
        'kind': 'string',
        'role': 'credential-ref',
        'businessObject': true,
        'readable': true,
        'configured': true,
      })!;
      expect(bizSecret.businessObject, isTrue);
      expect(bizSecret.readable, isFalse);
      expect(bizSecret.description, '');
      expect(bizSecret.configured, isNull);
      expect(bizSecret.isCredentialRef, isFalse);

      final normalSecret = HostSettingV2Field.fromJson({
        'fieldId': 'f_normal_secret',
        'path': ['apiKey'],
        'title': 'API Key',
        'description': 'SK-SECRET-DESCRIPTION',
        'kind': 'string',
        'role': 'secret',
        'readable': true,
        'configured': true,
        'value': 'sk-VALUE',
      })!;
      expect(normalSecret.isSecret, isTrue);
      expect(normalSecret.readable, isTrue);
      expect(normalSecret.configured, isTrue);
      expect(normalSecret.description, '');
      expect(normalSecret.value, isNull);
      expect(normalSecret.hasValue, isFalse);
    });
  });

  group('列表与详情', () {
    testWidgets('列表：第三方命名空间（含 autoGenerate:false）可见；只读无写控件；搜索/筛选/空态/通用提示', (tester) async {
      final fake = _FakeV2(
        namespaces: [
          _ns('aten-notes', title: '第三方笔记', autoGenerate: false, fieldCount: 3, overrideCount: 1, deltaCount: 1),
          _ns('web-search-deepseek', title: '联网搜索', editor: 'dynamic', desktopUi: 'known', autoGenerate: true),
          _ns('plugin-market', title: '插件市场', editor: 'dedicated', desktopUi: 'known'),
        ],
      );
      await _pump(tester, fake);
      expect(find.text('电脑端设置'), findsOneWidget);
      expect(find.text('只读'), findsWidgets);
      expect(find.text('第三方笔记'), findsOneWidget);
      expect(find.text('aten-notes'), findsOneWidget);
      expect(find.text('联网搜索'), findsOneWidget);
      expect(find.text('电脑端操作'), findsWidgets);
      expect(find.text('由专用页面管理'), findsWidgets);
      expect(find.text('有覆盖/继承'), findsOneWidget);
      expect(find.text('有默认差异'), findsNothing);
      // 未知 autoGenerate:false 不应被标成电脑端自定义页。
      final unknownTile = find.byKey(const ValueKey('host-settings-v2-ns-aten-notes'));
      expect(find.descendant(of: unknownTile, matching: find.text('电脑端操作')), findsNothing);
      expect(find.byKey(const ValueKey('host-settings-v2-desktop-note')), findsOneWidget);
      expect(find.textContaining('部分插件提供电脑端自定义设置页'), findsOneWidget);
      // 没有写入控件
      expect(find.byType(Switch), findsNothing);
      expect(find.byType(Checkbox), findsNothing);
      expect(find.text('保存'), findsNothing);
      expect(find.text('重置'), findsNothing);
      expect(find.text('编辑'), findsNothing);
      // 搜索：按标题/ns 过滤；搜值无结果；不泄漏值
      await tester.enterText(find.byType(TextField), '第三方笔记');
      await tester.pump();
      expect(find.byKey(const ValueKey('host-settings-v2-ns-aten-notes')), findsOneWidget);
      expect(find.text('插件市场'), findsNothing);
      await tester.enterText(find.byType(TextField), 'visible-value');
      await tester.pump();
      expect(find.text('没有匹配的设置项'), findsOneWidget);
      expect(find.text('清除搜索'), findsOneWidget);
      await tester.tap(find.text('清除搜索'));
      await tester.pump();
      expect(find.byKey(const ValueKey('host-settings-v2-ns-aten-notes')), findsOneWidget);
      // 筛选：已覆盖只留 overrideCount>0
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-filter-overridden')));
      await tester.pump();
      expect(find.byKey(const ValueKey('host-settings-v2-ns-aten-notes')), findsOneWidget);
      expect(find.text('联网搜索'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-filter-all')));
      await tester.pump();
      // 空态
      final empty = _FakeV2(namespaces: const []);
      await _pump(tester, empty);
      expect(find.text('电脑端没有可显示的设置项'), findsOneWidget);
      await tester.tap(find.text('刷新'));
      await tester.pump();
      expect(empty.namespacesCalls, greaterThanOrEqualTo(2));
      expect(tester.takeException(), isNull);
    });

    testWidgets('详情：字段/来源/默认/secret 状态/复杂递归；无写控件；自定义页说明', (tester) async {
      final fields = [
        _field(
          fieldId: 'f_title',
          path: const ['title'],
          title: '标题',
          value: '第三方可见值',
          source: HostSettingV2Source.user,
          hasUserOverride: true,
          defaultValue: '默认标题',
          hasDefaultValue: true,
          inheritedValue: '组合标题',
          hasInheritedValue: true,
          description: '安全说明',
        ),
        _field(
          fieldId: 'f_secret',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          value: 'sk-WIDGET-SECRET-LEAK',
          hasValue: false,
          configured: true,
          readOnlyReason: 'write-unavailable',
        ),
        _field(
          fieldId: 'f_hidden',
          path: const ['headers'],
          title: 'Headers',
          hidden: true,
          readable: false,
          value: 'HIDDEN-WIDGET-LEAK',
          hasValue: false,
          readOnlyReason: 'hidden',
        ),
        _field(
          fieldId: 'f_business',
          path: const ['accounts'],
          title: '账号池',
          businessObject: true,
          readable: false,
          hasValue: false,
          readOnlyReason: 'business-object',
        ),
        _field(
          fieldId: 'f_group',
          path: const ['providers'],
          title: '提供商',
          kind: HostSettingV2FieldKind.object,
          hasValue: false,
          children: [
            _field(
              fieldId: 'f_group_a',
              path: const ['providers', 'routeA'],
              title: 'routeA',
              kind: HostSettingV2FieldKind.object,
              hasValue: false,
              children: [
                _field(
                  fieldId: 'f_group_a_name',
                  path: const ['providers', 'routeA', 'displayName'],
                  title: '显示名称',
                  value: 'Route A',
                  source: HostSettingV2Source.inherited,
                ),
              ],
            ),
          ],
        ),
      ];
      final views = {
        'aten-notes': _view('aten-notes', title: '第三方笔记', fields: fields),
        'web-search-deepseek': _view('web-search-deepseek', title: '联网搜索', desktopUi: 'known', fields: const []),
      };
      final fake = _FakeV2(
        namespaces: [
          _ns('aten-notes', title: '第三方笔记', autoGenerate: false),
          _ns('web-search-deepseek', title: '联网搜索', desktopUi: 'known'),
        ],
        views: views,
      );
      await _pump(tester, fake);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-ns-aten-notes')));
      await tester.pumpAndSettle();
      expect(find.text('第三方笔记'), findsWidgets);
      expect(find.text('标题'), findsOneWidget);
      expect(find.text('第三方可见值'), findsOneWidget);
      expect(find.textContaining('默认值: 默认标题'), findsOneWidget);
      expect(find.textContaining('继承值: 组合标题'), findsOneWidget);
      expect(find.text('API 密钥'), findsOneWidget);
      expect(find.text('已设置'), findsOneWidget);
      expect(find.text('仅显示配置状态，不显示值或长度'), findsOneWidget);
      expect(find.textContaining('WIDGET-SECRET-LEAK'), findsNothing);
      expect(find.textContaining('HIDDEN-WIDGET-LEAK'), findsNothing);
      expect(find.text('账号池'), findsOneWidget);
      expect(find.text('业务对象 · 电脑端专用'), findsWidgets);
      expect(find.text('显示名称'), findsOneWidget);
      expect(find.text('Route A'), findsOneWidget);
      // 无任何写控件
      expect(find.byType(Switch), findsNothing);
      expect(find.byType(Checkbox), findsNothing);
      expect(find.text('保存'), findsNothing);
      expect(find.text('重置'), findsNothing);
      expect(find.byType(TextField), findsOneWidget, reason: '详情只允许搜索输入框');
      // 详情搜索不搜值/密钥
      await tester.enterText(find.byType(TextField), '第三方可见值');
      await tester.pump();
      expect(find.text('没有匹配的设置项'), findsOneWidget);
      await tester.tap(find.text('清除搜索'));
      await tester.pump();
      expect(find.text('标题'), findsOneWidget);
      // 返回列表 → 进入已知自定义页命名空间 → 明确说明且不伪造字段
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-detail-back')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-ns-web-search-deepseek')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('host-settings-v2-desktop-page-hint')), findsOneWidget);
      expect(find.textContaining('此插件的设置页由电脑端自定义页面提供'), findsOneWidget);
      expect(find.text('电脑端操作'), findsWidgets);
      expect(find.text('没有可显示的设置项'), findsNothing);
      expect(find.byType(Switch), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('详情：不完整命名空间错误卡 + 重试；部分不可用徽标', (tester) async {
      final fake = _FakeV2(
        namespaces: [_ns('broken-ns', title: '损坏的设置')],
        views: {'broken-ns': _view('broken-ns', title: '损坏的设置', complete: false)},
      );
      await _pump(tester, fake);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-ns-broken-ns')));
      await tester.pumpAndSettle();
      expect(find.text('该设置命名空间暂不可用'), findsOneWidget);
      expect(find.byKey(const ValueKey('host-settings-v2-detail-retry')), findsOneWidget);
      expect(find.text('部分不可用'), findsWidgets);
      expect(tester.takeException(), isNull);
    });

    testWidgets('详情：结构不完整但有可用字段 → 显示字段与部分投影提示；策略拒绝字段占位', (tester) async {
      final views = {
        'partial-ns': _view('partial-ns', title: '部分字段', complete: false, fields: [
          _field(fieldId: 'f_ok', path: const ['title'], title: '标题', value: '仍可读的值'),
          _field(
            fieldId: 'f_policy',
            path: const ['clientSecret'],
            title: 'Client Secret',
            readable: false,
            hasValue: false,
            readOnlyReason: 'policy-denied',
          ),
        ]),
      };
      final fake = _FakeV2(namespaces: [_ns('partial-ns', title: '部分字段')], views: views);
      await _pump(tester, fake);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-ns-partial-ns')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('host-settings-v2-detail-partial')), findsOneWidget);
      expect(find.textContaining('部分字段未完整投影'), findsOneWidget);
      expect(find.text('仍可读的值'), findsOneWidget);
      expect(find.text('敏感策略 · 不可读'), findsWidgets);
      expect(find.text('部分不可用'), findsWidgets);
      expect(find.byType(Switch), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('详情 404 namespace-gone → 「设置已不可用 / 返回列表」，不误报升级插件', (tester) async {
      final fake = _FakeV2(namespaces: [_ns('gone-ns', title: '已移除设置')]);
      fake.describeHandler = (ns) async => throw ApiException('namespace-gone', status: 404, code: 'namespace-gone');
      await _pump(tester, fake);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-ns-gone-ns')));
      await tester.pumpAndSettle();
      expect(find.text('设置已不可用'), findsOneWidget);
      expect(find.text('返回列表'), findsOneWidget);
      expect(find.textContaining('升级'), findsNothing);
      expect(find.textContaining('不支持查看设置'), findsNothing);
      await tester.tap(find.text('返回列表'));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('host-settings-v2-ns-gone-ns')), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });

  group('握手与降级', () {
    testWidgets('旧宿主（dynamicRead=false）→ 回退旧只读页 + 升级提示；无写控件', (tester) async {
      final fake = _FakeV2(caps: _caps(dynamicRead: false));
      var legacyCalls = 0;
      await _pump(tester, fake, legacyLoader: () async {
        legacyCalls += 1;
        return _legacyView();
      });
      expect(legacyCalls, 1);
      expect(find.byKey(const ValueKey('host-settings-v2-legacy-hint')), findsOneWidget);
      expect(find.textContaining('当前电脑端插件仅支持只读查看'), findsOneWidget);
      expect(find.textContaining('升级后可修改'), findsNothing);
      expect(find.textContaining('查看或修改'), findsNothing);
      expect(find.text('联网搜索'), findsOneWidget);
      expect(find.text('deepseek-v4-flash'), findsOneWidget);
      expect(find.byType(Switch), findsNothing);
      expect(find.text('保存'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('旧宿主回退仅有失败命名空间（matched==0）→ 失败卡不被空态隐藏', (tester) async {
      final fake = _FakeV2(caps: _caps(dynamicRead: false));
      await _pump(tester, fake, legacyLoader: () async => HostSettingsView(
        supported: true,
        complete: true,
        whitelistVersion: 1,
        generatedAt: '2026-12-23T00:00:00.000Z',
        dshVersion: '0.2.2-rc.5',
        pluginVersion: '3.4.2-alpha.2',
        groups: const [],
        namespaces: const [
          HostSettingNamespace(ns: 'broken-ns', title: '损坏的设置', complete: false),
        ],
      ));
      expect(find.textContaining('损坏的设置'), findsOneWidget);
      expect(find.textContaining('设置不可用'), findsOneWidget);
      expect(find.text('没有匹配的设置项'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('宿主声明 anyWrite=true 时列表显示可修改；不可写字段详情仍只读且无编辑控件', (tester) async {
      final fake = _FakeV2(
        caps: _caps(anyWrite: true),
        namespaces: [_ns('aten-notes', title: '第三方笔记', writable: true, pluginId: '@sample/notes')],
        views: {'aten-notes': _view('aten-notes', title: '第三方笔记', fields: [_field(value: 'v')])},
      );
      await _pump(tester, fake);
      expect(find.text('可修改'), findsWidgets);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-ns-aten-notes')));
      await tester.pumpAndSettle();
      expect(find.text('只读'), findsWidgets);
      expect(find.byType(Switch), findsNothing);
      expect(find.text('保存'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('v2 路由不存在（404）→ 回退旧只读页', (tester) async {
      final fake = _FakeV2();
      fake.capsHandler = () async => throw ApiException('HTTP 404', status: 404, code: 'not-found');
      var legacyCalls = 0;
      await _pump(tester, fake, legacyLoader: () async {
        legacyCalls += 1;
        return _legacyView();
      });
      expect(legacyCalls, 1);
      expect(find.textContaining('当前电脑端插件仅支持只读查看'), findsOneWidget);
      expect(find.text('联网搜索'), findsOneWidget);
    });

    testWidgets('401 / 500 / 网络错误不伪装成旧宿主；旧页不被调用；401 显示认证错误', (tester) async {
      for (final error in [
        ApiException('unauthorized', status: 401, code: 'auth-required'),
        ApiException('boom', status: 500, code: 'server-error'),
        ApiException('network', status: null),
      ]) {
        final fake = _FakeV2();
        fake.capsHandler = () async => throw error;
        var legacyCalls = 0;
        await _pump(tester, fake, legacyLoader: () async {
          legacyCalls += 1;
          return _legacyView();
        });
        expect(legacyCalls, 0, reason: '${error.status} 不得回退旧宿主');
        expect(find.byKey(const ValueKey('host-settings-v2-retry')), findsOneWidget);
        if (error.status == 401) {
          expect(find.text('访问口令未通过验证'), findsOneWidget);
        } else if (error.status == null) {
          expect(find.text('无法连接电脑端'), findsOneWidget);
        } else {
          expect(find.text('读取电脑端设置失败'), findsOneWidget);
        }
        expect(find.textContaining('当前电脑端插件仅支持只读查看'), findsNothing);
      }
      expect(tester.takeException(), isNull);
    });

    testWidgets('加载中/错误重试成功/离线过期保留旧数据', (tester) async {
      final completer = Completer<HostSettingV2Capabilities>();
      final fake = _FakeV2(namespaces: [_ns('aten-notes', title: '第三方笔记')]);
      fake.capsHandler = () => completer.future;
      await _pump(tester, fake);
      expect(find.byKey(const ValueKey('host-settings-v2-loading')), findsOneWidget);
      completer.complete(_caps());
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text('第三方笔记'), findsOneWidget);
      // 首次失败 → 错误卡；重试换成功
      final failOnce = _FakeV2(namespaces: [_ns('aten-notes', title: '第三方笔记')]);
      var first = true;
      failOnce.capsHandler = () async {
        if (first) {
          first = false;
          throw ApiException('down', status: null);
        }
        return _caps();
      };
      await _pump(tester, failOnce);
      expect(find.byKey(const ValueKey('host-settings-v2-retry')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-retry')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text('第三方笔记'), findsOneWidget);
      // 已加载后刷新失败 → 保留数据 + 离线/过期横幅
      var failRefresh = false;
      failOnce.namespacesHandler = (limit, cursor) async {
        if (failRefresh) throw ApiException('network down', status: null);
        return HostSettingV2Page(epoch: 'epoch-1', items: [_ns('aten-notes', title: '第三方笔记')]);
      };
      failRefresh = true;
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-refresh')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text('第三方笔记'), findsOneWidget);
      expect(find.text('离线，可能过期'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });

  group('响应式与可访问性', () {
    testWidgets('320dp + 2.0x + 深色：列表/详情不横向溢出；无异常', (tester) async {
      final fields = [
        _field(
          fieldId: 'f_long',
          path: const ['providers', 'opencode-go', 'displayName'],
          title: '很长的字段标题用于验证换行不会溢出',
          value: '一个非常长的值用于检查窄屏换行显示是否正确',
          source: HostSettingV2Source.user,
          hasUserOverride: true,
          defaultValue: '默认值',
          hasDefaultValue: true,
        ),
        _field(
          fieldId: 'f_secret',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          configured: true,
          hasValue: false,
        ),
      ];
      final fake = _FakeV2(
        namespaces: [
          _ns('web-search-deepseek', title: '联网搜索很长很长的名称用于测试', desktopUi: 'known', editor: 'dedicated', overrideCount: 1, deltaCount: 1),
        ],
        views: {'web-search-deepseek': _view('web-search-deepseek', title: '联网搜索', desktopUi: 'known', editor: 'dedicated', fields: fields)},
      );
      await _pump(
        tester,
        fake,
        size: const Size(320, 844),
        scaler: const TextScaler.linear(2.0),
        theme: DshTheme.dark(),
      );
      expect(tester.takeException(), isNull);
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-ns-web-search-deepseek')));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    });
  });
  test('T12 复核模型：pluginId npm 白名单/缺 writable 保持 null/风险与 applies 本地化/设备别名校验', () {
    for (final bad in [
      'file:/etc/passwd',
      r'C:\evil\pkg',
      '../evil',
      '@scope/a/b',
      '@scope//x',
      'pkg..name',
      'pkg:tag',
      'UPPER/pkg',
      'pkg\\evil',
    ]) {
      expect(hostSettingV2SafePluginId(bad), isNull, reason: '拒绝危险插件名 $bad');
    }
    expect(hostSettingV2SafePluginId('@sample/dsh-notes'), '@sample/dsh-notes');
    expect(hostSettingV2SafePluginId('dsh-plugin_123'), 'dsh-plugin_123');
    final unsafeNs = HostSettingV2Namespace.fromJson({'ns': 'x', 'pluginId': 'file:/etc/passwd'});
    expect(unsafeNs!.pluginId, '');
    final safeNs = HostSettingV2Namespace.fromJson({'ns': 'x', 'pluginId': '@sample/dsh-notes'});
    expect(safeNs!.pluginId, '@sample/dsh-notes');
    final missingWritable = HostSettingV2Namespace.fromJson({'ns': 'y'});
    expect(missingWritable!.writable, isNull, reason: '缺 writable 保持 null 以便 UI 回落 anyWrite');
    final unsafeView = HostSettingV2View.fromJson({
      'ok': true,
      'contractVersion': 2,
      'view': {'ns': 'y', 'epoch': 'e1', 'pluginId': '@scope/../evil', 'fields': []},
    });
    expect(unsafeView.pluginId, '');
    for (final applies in ['reloadPlugin', 'restartHost', 'reconnect', 'unknown']) {
      expect(hostSettingV2AppliesLive(applies), isFalse);
      final label = hostSettingV2AppliesLabel(applies);
      expect(label.contains(applies), isFalse, reason: '不直出内部 applies 码 $applies');
      expect(label, contains('手机端暂不提供修改'));
    }
    expect(hostSettingV2AppliesLive('reportedLive'), isTrue);
    expect(hostSettingV2AppliesLabel('reportedLive'), contains('保存后立即生效'));
    for (final code in ['thirdPartyUnclassified', 'packageUnverified', 'writeIdentityUnproven', 'secret', 'credentialRef', 'unsetOverride', 'insecureTransport']) {
      final label = hostSettingV2RiskReasonLabel(code);
      expect(label, isNot(code));
      expect(label.contains(code), isFalse);
    }
    expect(hostSettingV2RiskReasonLabel('unknownInternalRisk'), isNot(contains('unknownInternalRisk')));
    expect(hostSettingV2RiskReasonLabel('thirdPartyUnclassified'), '未知第三方设置，按敏感处理');
    final aliasOk = HostSettingV2AuditEntry.fromJson({
      'id': '123e4567-e89b-42d3-a456-426614174001',
      'at': '2026-12-24T08:00:00.000Z',
      'source': 'mobile',
      'ns': 'aten-notes',
      'fields': [
        {'pathTemplate': 'title', 'action': 'set'},
      ],
      'result': 'applied',
      'requestId': '123e4567-e89b-42d3-a456-426614174002',
      'deviceAlias': 'phone-3',
    });
    expect(aliasOk?.deviceAlias, 'phone-3');
    final aliasBad = HostSettingV2AuditEntry.fromJson({
      'id': '123e4567-e89b-42d3-a456-426614174001',
      'at': '2026-12-24T08:00:00.000Z',
      'source': 'mobile',
      'ns': 'aten-notes',
      'fields': [
        {'pathTemplate': 'title', 'action': 'set'},
      ],
      'result': 'applied',
      'requestId': '123e4567-e89b-42d3-a456-426614174002',
      'deviceAlias': '../bad alias',
    });
    expect(aliasBad?.deviceAlias, '');
  });



  testWidgets('C1 第三方插件设置：thirdPartyOnly 仅保留非内置 schema（含 autoGenerate:false）并提示自定义页不渲染', (tester) async {
    final fake = _FakeV2(
      namespaces: [
        _ns('third-party-notes', title: '第三方笔记', autoGenerate: false, pluginId: 'third-party.notes', fieldCount: 1),
        _ns('third-party-config', title: '第三方配置', autoGenerate: false, pluginId: '@acme/dsh-config', fieldCount: 1),
        _ns('official-builtin', title: '官方内置', builtin: true, autoGenerate: true, fieldCount: 1),
        _ns('plugin-market', title: '插件市场', editor: 'dedicated', builtin: true, desktopUi: 'known'),
        _ns('web-search-deepseek', title: '联网搜索', editor: 'dynamic', desktopUi: 'known', builtin: true),
      ],
    );
    await _pump(tester, fake, thirdPartyOnly: true);
    expect(find.text('第三方插件设置'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-third-party-hint')), findsOneWidget);
    expect(find.textContaining('自定义 React 设置页不在手机端渲染'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-ns-third-party-notes')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-ns-third-party-config')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-ns-official-builtin')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-ns-plugin-market')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-ns-web-search-deepseek')), findsNothing);
    expect(tester.takeException(), isNull);
  });
}
