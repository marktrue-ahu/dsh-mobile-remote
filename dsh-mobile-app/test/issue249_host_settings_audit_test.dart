// #249 T11：电脑端设置「修改记录」页与单一入口 App 验收。
import 'dart:async';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/host_settings.dart';
import 'package:dsh_mobile_app/host_settings_v2.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/screens/plugin_market_screen.dart';
import 'package:dsh_mobile_app/screens/host_settings_audit_screen.dart';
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

HostSettingV2Capabilities _caps({bool auditRead = true, bool anyWrite = false, bool dynamicRead = true}) => HostSettingV2Capabilities(
  valid: true,
  contractVersion: 2,
  epoch: 'epoch-1',
  policyVersion: 6,
  dynamicRead: dynamicRead,
  scalarWrite: anyWrite,
  structuredWrite: anyWrite,
  secretWrite: false,
  credentialWrite: false,
  auditRead: auditRead,
  dshVersion: '0.3.0-rc.4',
  pluginVersion: '3.5.0',
);

HostSettingV2Namespace _ns(
  String ns, {
  bool? writable = false,
  String pluginId = '',
  String editor = 'dynamic',
  String desktopUi = 'unknown',
  String applies = 'reportedLive',
  String readOnlyReason = '',
}) => HostSettingV2Namespace(
  ns: ns,
  title: ns,
  revision: 1,
  autoGenerate: false,
  applies: applies,
  readOnlyReason: readOnlyReason,
  editor: editor,
  desktopUi: desktopUi,
  pluginId: pluginId,
  writable: writable,
  fieldCount: 1,
  overrideCount: 0,
  deltaCount: 0,
);

HostSettingV2AuditEntry _entry(
  String id, {
  String result = 'applied',
  String at = '2026-12-24T08:00:00.000Z',
  String source = 'mobile',
  String ns = 'aten-notes',
  String requestId = '123e4567-e89b-42d3-a456-426614174001',
  List<HostSettingV2AuditField> fields = const [HostSettingV2AuditField(pathTemplate: 'title', action: 'set')],
  int? revisionBefore = 1,
  int? revisionAfter = 2,
  String reasonCode = '',
  String deviceAlias = '',
}) => HostSettingV2AuditEntry(
  id: id,
  at: at,
  source: source,
  ns: ns,
  fields: fields,
  result: result,
  requestId: requestId,
  revisionBefore: revisionBefore,
  revisionAfter: revisionAfter,
  deviceAlias: deviceAlias,
  reasonCode: reasonCode,
);

HostSettingV2AuditPage _page(List<HostSettingV2AuditEntry> items, {String? nextCursor}) =>
    HostSettingV2AuditPage(items: items, nextCursor: nextCursor, maxRecords: 500, maxDays: 90);

class _FakeV2 implements HostSettingV2DataSource, HostSettingV2AuditSource {
  HostSettingV2Capabilities caps;
  List<HostSettingV2Namespace> namespaces;
  Future<HostSettingV2Page> Function()? pageHandler;
  Future<HostSettingV2AuditPage> Function(int limit, String? cursor)? auditHandler;
  int auditCalls = 0;
  final List<String?> auditCursors = [];

  _FakeV2({
    HostSettingV2Capabilities? caps,
    this.namespaces = const [],
    this.auditHandler,
  }) : caps = caps ?? _caps();

  @override
  Future<HostSettingV2Capabilities> fetchCapabilities() async => caps;

  @override
  Future<HostSettingV2Page> fetchNamespaces({int limit = 50, String? cursor}) async {
    if (pageHandler != null) return pageHandler!();
    return HostSettingV2Page(epoch: caps.epoch, items: namespaces);
  }

  @override
  Future<HostSettingV2View> fetchDescribe(String ns) async =>
      HostSettingV2View(epoch: 'epoch-1', policyVersion: 6, ns: ns, title: ns, revision: 1, complete: true, fields: const []);

  @override
  Future<Map<String, dynamic>> prepare(Map<String, dynamic> body) async => throw UnimplementedError('prepare');

  @override
  Future<Map<String, dynamic>> mutate(Map<String, dynamic> body) async => throw UnimplementedError('mutate');

  @override
  Future<HostSettingV2AuditPage> fetchAudit({int limit = 50, String? cursor, String? ns, String? requestId}) async {
    auditCalls += 1;
    auditCursors.add(cursor);
    return auditHandler!(limit, cursor);
  }
}

Future<void> _pumpAudit(
  WidgetTester tester,
  _FakeV2 fake, {
  Size size = const Size(390, 844),
  TextScaler scaler = TextScaler.noScaling,
  ThemeData? theme,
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
        child: HostSettingsAuditScreen(store: store, dataSource: fake),
      ),
    ),
  );
}

Future<void> _pumpList(
  WidgetTester tester,
  _FakeV2 fake, {
  Future<HostSettingsView> Function()? legacyLoader,
}) async {
  await tester.binding.setSurfaceSize(const Size(390, 844));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final store = await _store();
  await tester.pumpWidget(
    MaterialApp(
      key: UniqueKey(),
      theme: DshTheme.light(),
      home: MediaQuery(
        data: const MediaQueryData(size: Size(390, 844)),
        child: HostSettingsV2Screen(store: store, dataSource: fake, auditSource: fake, legacyLoader: legacyLoader),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 50));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => L10n.lang = 'zh');

  test('T11 审计模型：六态+旧 failed 解析/标签；未知字段忽略；非法响应 fail-closed', () {
    for (final result in ['pending', 'unknown', 'applied', 'conflict', 'validation-failed', 'rejected', 'failed']) {
      final parsed = HostSettingV2AuditEntry.fromJson({
        'id': 'id-$result',
        'at': '2026-12-24T08:00:00.000Z',
        'source': 'mobile',
        'ns': 'aten-notes',
        'fields': [
          {'pathTemplate': 'title', 'action': 'set', 'value': 'LEAK-VALUE'},
        ],
        'result': result,
        'requestId': '123e4567-e89b-42d3-a456-426614174001',
        'value': 'LEAK-VALUE',
        'secret': 'LEAK-SECRET',
        'ref': 'DEEPSEEK_API_KEY',
      });
      expect(parsed, isNotNull);
      expect(parsed!.result, result);
      expect(hostSettingV2AuditResultLabel(result), isNotEmpty);
      expect(parsed.fields.single.pathTemplate, 'title');
      expect(parsed.toString().contains('LEAK-VALUE'), isFalse);
    }
    expect(hostSettingV2AuditResultLabel('failed'), contains('旧记录'));
    expect(hostSettingV2AuditResultLabel('unknown'), contains('结果未知'));
    expect(HostSettingV2AuditEntry.fromJson({'id': 'x', 'at': 'bad-time'}), isNull);
    expect(HostSettingV2AuditEntry.fromJson({'id': 'x', 'result': 'not-a-result'}), isNull);
    final futureResult = HostSettingV2AuditEntry.fromJson({
      'id': 'future-entry',
      'at': '2026-12-24T08:00:00.000Z',
      'source': 'mobile',
      'ns': 'aten-notes',
      'fields': [
        {'pathTemplate': 'title', 'action': 'set'},
      ],
      'result': 'future-state',
      'requestId': '123e4567-e89b-42d3-a456-426614174001',
    });
    expect(futureResult, isNotNull, reason: '未知 result 枚举不得整页 fail-closed');
    expect(futureResult!.result, 'future-state');
    expect(hostSettingV2AuditResultLabel(futureResult.result), '未知');
    expect(() => HostSettingV2AuditPage.fromJson({'ok': true, 'contractVersion': 2, 'items': [], 'nextCursor': null}), throwsFormatException);
    final page = HostSettingV2AuditPage.fromJson({
      'ok': true,
      'contractVersion': 2,
      'items': [],
      'nextCursor': null,
      'retention': {'maxRecords': 500, 'maxDays': 90},
    });
    expect(page.maxRecords, 500);
    expect(page.maxDays, 90);
  });

  testWidgets('T11 列表入口：auditRead=true 显示修改记录入口并可进入；auditRead=false 不显示', (tester) async {
    final fake = _FakeV2(
      caps: _caps(auditRead: true, anyWrite: true),
      namespaces: [_ns('aten-notes', writable: true)],
      auditHandler: (limit, cursor) async => _page([_entry('a1')]),
    );
    await _pumpList(tester, fake);
    expect(find.text('可修改'), findsWidgets);
    final entry = find.byKey(const ValueKey('host-settings-v2-audit-entry'));
    await tester.scrollUntilVisible(entry, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(entry);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-audit-retention')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-audit-item-a1')), findsOneWidget);
    expect(fake.auditCalls, 1);

    final noAudit = _FakeV2(caps: _caps(auditRead: false), namespaces: [_ns('aten-notes')]);
    await _pumpList(tester, noAudit);
    expect(find.byKey(const ValueKey('host-settings-v2-audit-entry')), findsNothing);
  });

  testWidgets('T11 auditRead=true 且 dynamicRead=false：旧只读页仍可达修改记录入口', (tester) async {
    final fake = _FakeV2(
      caps: _caps(auditRead: true, dynamicRead: false),
      auditHandler: (limit, cursor) async => _page([_entry('legacy-entry')]),
    );
    await _pumpList(tester, fake, legacyLoader: () async => const HostSettingsView(
      supported: true,
      complete: true,
      whitelistVersion: 1,
      generatedAt: '2026-12-24T08:00:00.000Z',
      dshVersion: '0.2.2',
      pluginVersion: '3.5.0',
      groups: [],
      namespaces: [],
    ));
    final entry = find.byKey(const ValueKey('host-settings-v2-audit-entry'));
    expect(entry, findsOneWidget, reason: '动态发现关闭但审计可读时入口仍需可达');
    await tester.scrollUntilVisible(entry, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(entry);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-legacy-entry')), findsOneWidget);
    expect(fake.auditCalls, 1);
  });

  testWidgets('T11 修改记录页：加载/空/503失败重试/刷新；说明含 500/90 且无值', (tester) async {
    final completer = Completer<HostSettingV2AuditPage>();
    final fake = _FakeV2(auditHandler: (limit, cursor) => completer.future);
    await _pumpAudit(tester, fake);
    expect(find.byKey(const ValueKey('host-settings-v2-audit-loading')), findsOneWidget);
    completer.complete(_page(const []));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-audit-empty')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-audit-retention')), findsOneWidget);
    expect(find.textContaining('500'), findsWidgets);
    expect(find.textContaining('90'), findsWidgets);

    var calls = 0;
    final retryFake = _FakeV2(auditHandler: (limit, cursor) async {
      calls += 1;
      if (calls == 1) {
        throw ApiException('audit unavailable', status: 503, code: 'audit-unavailable', body: const {'error': 'audit-unavailable'});
      }
      return _page([_entry('r1', requestId: '123e4567-e89b-42d3-a456-426614174002')]);
    });
    await _pumpAudit(tester, retryFake);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-audit-error')), findsOneWidget);
    expect(find.textContaining('修改记录暂不可用'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-audit-retry')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-r1')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-audit-error')), findsNothing);
    // 刷新按钮重新加载
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-audit-refresh')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(retryFake.auditCalls, 3);
  });

  testWidgets('T11 修改记录分页/加载更多去重/过期游标自动刷新/展开详情/仅 applied 成功语义', (tester) async {
    var pageNo = 0;
    final fake = _FakeV2(auditHandler: (limit, cursor) async {
      pageNo += 1;
      if (pageNo == 1) {
        return _page([
          _entry('a1', result: 'applied'),
          _entry('a2', result: 'pending'),
        ], nextCursor: 'cur-1');
      }
      if (pageNo == 2) {
        return _page([
          _entry('a2', result: 'pending'), // 重复 id 去重
          _entry('a3', result: 'unknown', requestId: '123e4567-e89b-42d3-a456-426614174003'),
          _entry('a4', result: 'failed', reasonCode: 'host-error'),
          _entry('a5', result: 'future-state'),
        ]);
      }
      if (pageNo == 3) {
        throw ApiException('expired', status: 410, code: 'cursor-expired', body: const {'error': 'cursor-expired'});
      }
      return _page([_entry('fresh', result: 'conflict')]);
    });
    await _pumpAudit(tester, fake);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-a1')), findsOneWidget);
    expect(find.text('已应用'), findsOneWidget);
    expect(find.textContaining('待确认'), findsOneWidget);
    expect(find.textContaining('未覆盖'), findsNothing, reason: '仅 applied/明确结果，不把 pending 当成功');
    final more = find.byKey(const ValueKey('host-settings-v2-audit-load-more'));
    await tester.scrollUntilVisible(more, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(more);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-a2')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-audit-item-a3')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-audit-item-a4')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-audit-item-a5')), findsOneWidget);
    expect(find.textContaining('旧记录'), findsOneWidget);
    expect(find.text('未知'), findsOneWidget, reason: '未知 result 枚举保守显示未知，不整页失败');
    expect(find.byKey(const ValueKey('host-settings-v2-audit-load-more')), findsNothing);
    // 展开详情显示来源/请求ID/结果码，不含值
    final a3 = find.byKey(const ValueKey('host-settings-audit-item-a3'));
    await tester.scrollUntilVisible(a3, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(a3);
    await tester.pump();
    expect(find.textContaining('来源：手机端'), findsOneWidget);
    expect(find.textContaining('123e4567-e89b-42d3-a456-426614174003'), findsOneWidget);
    expect(find.textContaining('结果未知：不自动重试'), findsOneWidget);
    // 过期游标：自动回首页刷新替换
    var expiredCalls = 0;
    final expiredFake = _FakeV2(auditHandler: (limit, cursor) async {
      expiredCalls += 1;
      if (expiredCalls == 1) return _page([_entry('old')], nextCursor: 'cur-x');
      if (expiredCalls == 2) throw ApiException('expired', status: 410, code: 'cursor-expired', body: const {'error': 'cursor-expired'});
      return _page([_entry('fresh', result: 'conflict')]);
    });
    await _pumpAudit(tester, expiredFake);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final more2 = find.byKey(const ValueKey('host-settings-v2-audit-load-more'));
    await tester.scrollUntilVisible(more2, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(more2);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-fresh')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-audit-item-old')), findsNothing);
    expect(expiredFake.auditCursors.last, isNull, reason: '过期游标刷新必须从头请求');
    expect(tester.takeException(), isNull);
  });

  test('T11 App 专用页旧写入入口关闭：PluginMarketActions.fromApi 不注入 saveIndexes', () {
    final actions = PluginMarketActions.fromApi(Api());
    expect(actions.saveIndexes, isNull);
    expect(actions.canWrite, isFalse);
    expect(actions.loadIndexes, isNotNull);
  });

  testWidgets('T11 修改记录请求序号/generation：刷新忽略过期加载更多响应；400 invalid-cursor 自动从头刷新', (tester) async {
    // 1) 加载更多挂起期间刷新：旧响应不得覆盖新列表，也不得合并旧项
    var calls = 0;
    final slowMore = Completer<HostSettingV2AuditPage>();
    final fake = _FakeV2(auditHandler: (limit, cursor) {
      calls += 1;
      if (calls == 1) return Future.value(_page([_entry('initial')], nextCursor: 'cursor-1'));
      if (cursor != null) return slowMore.future;
      return Future.value(_page([_entry('fresh-after-refresh')]));
    });
    await _pumpAudit(tester, fake);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final more = find.byKey(const ValueKey('host-settings-v2-audit-load-more'));
    await tester.scrollUntilVisible(more, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(more);
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-audit-refresh')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-fresh-after-refresh')), findsOneWidget);
    slowMore.complete(_page([_entry('stale-more')]));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-stale-more')), findsNothing, reason: '过期加载更多响应必须被 generation 忽略');
    expect(find.byKey(const ValueKey('host-settings-audit-item-fresh-after-refresh')), findsOneWidget);
    // 2) 加载更多遇到 400 invalid-cursor：自动从首页刷新替换（不整页报错）
    final invalidFake = _FakeV2(auditHandler: (limit, cursor) async {
      calls += 1;
      if (cursor != null) {
        throw ApiException('invalid cursor', status: 400, code: 'invalid-cursor', body: const {'error': 'invalid-cursor'});
      }
      if (calls <= 2) return _page([_entry('old-page')], nextCursor: 'cursor-bad');
      return _page([_entry('refreshed-after-400')]);
    });
    calls = 0;
    await _pumpAudit(tester, invalidFake);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final more2 = find.byKey(const ValueKey('host-settings-v2-audit-load-more'));
    await tester.scrollUntilVisible(more2, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(more2);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-refreshed-after-400')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-audit-item-old-page')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-audit-error')), findsNothing);
    expect(invalidFake.auditCursors.last, isNull, reason: 'invalid-cursor 也必须从首页刷新');
    expect(tester.takeException(), isNull);
  });

  testWidgets('T11 修改记录 320dp + 2.0x + 深色：长字段/结果说明不溢出', (tester) async {
    final fake = _FakeV2(auditHandler: (limit, cursor) async => _page([
      _entry('long', result: 'validation-failed', fields: const [
        HostSettingV2AuditField(pathTemplate: 'providers.deepseek.models.models', action: 'set'),
        HostSettingV2AuditField(pathTemplate: 'webSearch.maxContentChars', action: 'unset'),
      ], requestId: '123e4567-e89b-42d3-a456-426614174004', reasonCode: 'validation'),
      _entry('unknown', result: 'unknown'),
    ]));
    await _pumpAudit(tester, fake, size: const Size(320, 640), scaler: const TextScaler.linear(2.0), theme: DshTheme.dark());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-audit-item-long')), findsOneWidget);
    final longCard = find.byKey(const ValueKey('host-settings-audit-item-long'));
    await tester.scrollUntilVisible(longCard, 200, scrollable: find.byType(Scrollable).first);
    await tester.pump();
    await tester.tap(longCard);
    await tester.pump();
    expect(tester.takeException(), isNull);
  });
  testWidgets('T12 G2 列表徽标按实际 anyWrite/字段可写显示；行级可修改/只读/专用/电脑端与插件归属', (tester) async {
    final fake = _FakeV2(
      caps: _caps(auditRead: false, anyWrite: true),
      namespaces: [
        _ns('notes', writable: true, pluginId: '@sample/dsh-notes'),
        _ns('readonly-ns'),
        _ns('dedicated-ns', editor: 'dedicated', desktopUi: 'known', pluginId: '@sample/dsh-dedicated'),
      ],
    );
    await _pumpList(tester, fake);
    expect(find.text('可修改'), findsWidgets, reason: '有可写字段且 anyWrite true 时列表徽标/行徽标显示可修改');
    final notes = find.byKey(const ValueKey('host-settings-v2-ns-notes'));
    expect(find.descendant(of: notes, matching: find.text('可修改')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-plugin-notes')), findsOneWidget);
    expect(find.textContaining('@sample/dsh-notes'), findsOneWidget);
    final readonly = find.byKey(const ValueKey('host-settings-v2-ns-readonly-ns'));
    expect(find.descendant(of: readonly, matching: find.text('只读')), findsOneWidget);
    final dedicated = find.byKey(const ValueKey('host-settings-v2-ns-dedicated-ns'));
    expect(find.descendant(of: dedicated, matching: find.text('由专用页面管理')), findsOneWidget);
    expect(find.descendant(of: dedicated, matching: find.text('电脑端操作')), findsOneWidget);
    expect(find.descendant(of: dedicated, matching: find.text('可修改')), findsNothing);

    // anyWrite=false 即使目录项带 writable 也不显示可修改
    final readOnly = _FakeV2(
      caps: _caps(auditRead: false, anyWrite: false),
      namespaces: [_ns('notes', writable: true, pluginId: '@sample/dsh-notes')],
    );
    await _pumpList(tester, readOnly);
    expect(find.text('只读'), findsWidgets);
    expect(find.text('可修改'), findsNothing);
  });

  testWidgets('T12 复核 G2 徽标回落/部分不可用/非 live/专用只读', (tester) async {
    // 旧宿主/缺 writable 时回落 anyWrite（列表顶部 + 行级）
    final legacy = _FakeV2(
      caps: _caps(auditRead: false, anyWrite: true),
      namespaces: [_ns('legacy-missing', writable: null)],
    );
    await _pumpList(tester, legacy);
    final badge = find.byKey(const ValueKey('host-settings-v2-badge'));
    expect(find.descendant(of: badge, matching: find.text('可修改')), findsOneWidget);
    final legacyTile = find.byKey(const ValueKey('host-settings-v2-ns-legacy-missing'));
    expect(find.descendant(of: legacyTile, matching: find.text('可修改')), findsOneWidget);

    // 缺 writable 且 anyWrite=false → 只读
    final legacyNoWrite = _FakeV2(
      caps: _caps(auditRead: false, anyWrite: false),
      namespaces: [_ns('legacy-missing', writable: null)],
    );
    await _pumpList(tester, legacyNoWrite);
    expect(find.descendant(of: find.byKey(const ValueKey('host-settings-v2-badge')), matching: find.text('只读')), findsOneWidget);
    expect(find.text('可修改'), findsNothing);

    // 行级投影失败/非 live/专用/电脑端：只读与非 live 仅电脑端，顶部反映部分不可用
    final mixed = _FakeV2(
      caps: _caps(auditRead: false, anyWrite: true),
      namespaces: [
        _ns('broken', writable: false, readOnlyReason: 'projection-incomplete'),
        _ns('nonlive', writable: true, applies: 'reloadPlugin'),
        _ns('dedicated', writable: false, editor: 'dedicated', desktopUi: 'known'),
        _ns('normal', writable: true, pluginId: '@sample/dsh-normal'),
      ],
    );
    await _pumpList(tester, mixed);
    expect(find.descendant(of: find.byKey(const ValueKey('host-settings-v2-badge')), matching: find.text('部分不可用')), findsOneWidget);
    final broken = find.byKey(const ValueKey('host-settings-v2-ns-broken'));
    expect(find.descendant(of: broken, matching: find.text('只读')), findsOneWidget);
    expect(find.descendant(of: broken, matching: find.text('部分不可用')), findsOneWidget);
    final nonlive = find.byKey(const ValueKey('host-settings-v2-ns-nonlive'));
    expect(find.descendant(of: nonlive, matching: find.text('仅电脑端')), findsOneWidget);
    expect(find.descendant(of: nonlive, matching: find.text('只读')), findsOneWidget);
    expect(find.descendant(of: nonlive, matching: find.text('可修改')), findsNothing);
    expect(find.descendant(of: nonlive, matching: find.textContaining('reloadPlugin')), findsNothing);
    final dedicated = find.byKey(const ValueKey('host-settings-v2-ns-dedicated'));
    expect(find.descendant(of: dedicated, matching: find.text('由专用页面管理')), findsOneWidget);
    expect(find.descendant(of: dedicated, matching: find.text('电脑端操作')), findsOneWidget);
    expect(find.descendant(of: dedicated, matching: find.text('只读')), findsOneWidget);
    final normal = find.byKey(const ValueKey('host-settings-v2-ns-normal'));
    expect(find.descendant(of: normal, matching: find.text('可修改')), findsOneWidget);
    expect(find.descendant(of: normal, matching: find.textContaining('@sample/dsh-normal')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核审计设备标识：有可信别名显示别名，缺失诚实显示未提供且不泄值', (tester) async {
    final fake = _FakeV2(
      caps: _caps(auditRead: true, anyWrite: false),
      namespaces: [_ns('aten-notes')],
      auditHandler: (limit, cursor) async => _page([
        _entry('with-alias', deviceAlias: 'profile-phone-3'),
        _entry('no-alias'),
      ]),
    );
    await _pumpList(tester, fake);
    final entry = find.byKey(const ValueKey('host-settings-v2-audit-entry'));
    await tester.scrollUntilVisible(entry, 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(entry);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    final cardWith = find.byKey(const ValueKey('host-settings-audit-item-with-alias'));
    await tester.tap(cardWith);
    await tester.pumpAndSettle();
    expect(find.textContaining('设备标识：profile-phone-3'), findsOneWidget);
    final cardNo = find.byKey(const ValueKey('host-settings-audit-item-no-alias'));
    await tester.tap(cardNo);
    await tester.pumpAndSettle();
    expect(find.textContaining('移动端（电脑端未提供可信配对别名）'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-audit-device')), findsWidgets);
    expect(tester.takeException(), isNull);
  });

}
