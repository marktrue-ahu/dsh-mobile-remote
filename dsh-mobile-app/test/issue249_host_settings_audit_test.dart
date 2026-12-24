// #249 T11：电脑端设置「修改记录」页与单一入口 App 验收。
import 'dart:async';

import 'package:dsh_mobile_app/api.dart';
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

HostSettingV2Capabilities _caps({bool auditRead = true, bool anyWrite = false}) => HostSettingV2Capabilities(
  valid: true,
  contractVersion: 2,
  epoch: 'epoch-1',
  policyVersion: 6,
  dynamicRead: true,
  scalarWrite: anyWrite,
  structuredWrite: anyWrite,
  secretWrite: false,
  credentialWrite: false,
  auditRead: auditRead,
  dshVersion: '0.3.0-rc.4',
  pluginVersion: '3.5.0',
);

HostSettingV2Namespace _ns(String ns) => HostSettingV2Namespace(
  ns: ns,
  title: ns,
  revision: 1,
  autoGenerate: false,
  applies: 'reportedLive',
  editor: 'dynamic',
  desktopUi: 'unknown',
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

Future<void> _pumpList(WidgetTester tester, _FakeV2 fake) async {
  await tester.binding.setSurfaceSize(const Size(390, 844));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final store = await _store();
  await tester.pumpWidget(
    MaterialApp(
      key: UniqueKey(),
      theme: DshTheme.light(),
      home: MediaQuery(
        data: const MediaQueryData(size: Size(390, 844)),
        child: HostSettingsV2Screen(store: store, dataSource: fake, auditSource: fake),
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
      namespaces: [_ns('aten-notes')],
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
    expect(find.textContaining('旧记录'), findsOneWidget);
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
}
