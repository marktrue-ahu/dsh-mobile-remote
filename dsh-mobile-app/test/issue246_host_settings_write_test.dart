// #231 / #246（T8）：电脑端设置标量写入 App 验收。
// 覆盖：仅 writable 标量叶显示控件；内存草稿；prepare 不含值；diff 确认；
// 敏感强化确认；unset；本地/宿主校验错误；409 冲突保留草稿/重新加载/显式覆盖；
// 离线禁写、未知结果不自动重试、审计异常已生效提示。
import 'dart:async';

import 'package:dsh_mobile_app/api.dart';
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
  bool scalarWrite = true,
  bool? structuredWrite,
  bool secretWrite = false,
  bool credentialWrite = false,
  bool secretOptedIn = false,
  bool secretSecureTransport = true,
  String secretTransport = 'loopback',
  String epoch = 'epoch-1',
  int policyVersion = 6,
  String scalarWriteReason = '',
  String? secretWriteReason,
  String? credentialWriteReason,
}) =>
    HostSettingV2Capabilities(
      valid: true,
      contractVersion: 2,
      epoch: epoch,
      policyVersion: policyVersion,
      dynamicRead: true,
      scalarWrite: scalarWrite,
      structuredWrite: structuredWrite ?? scalarWrite,
      secretWrite: secretWrite,
      credentialWrite: credentialWrite,
      secretWriteOptedIn: secretOptedIn,
      secretWriteSecureTransport: secretSecureTransport,
      secretWriteTransport: secretTransport,
      credentialWriteOptedIn: secretOptedIn,
      credentialWriteSecureTransport: secretSecureTransport,
      credentialWriteTransport: secretTransport,
      reasons: {
        if (scalarWriteReason.isNotEmpty) 'scalarWrite': scalarWriteReason,
        if (secretWriteReason != null && secretWriteReason.isNotEmpty)
          'secretWrite': secretWriteReason,
        if (credentialWriteReason != null && credentialWriteReason.isNotEmpty)
          'credentialWrite': credentialWriteReason,
      },
    );

HostSettingV2Field _field({
  required String id,
  required List<String> path,
  String? title,
  HostSettingV2FieldKind kind = HostSettingV2FieldKind.string,
  Object? value,
  bool hasValue = true,
  bool writable = true,
  bool readable = true,
  bool hidden = false,
  bool businessObject = false,
  String role = 'plain',
  bool? hasUserOverride = true,
  Object? defaultValue,
  bool hasDefaultValue = false,
  Object? inheritedValue,
  bool hasInheritedValue = false,
  HostSettingV2Source source = HostSettingV2Source.user,
  Map<String, Object?> constraints = const {},
  List<HostSettingV2Option> options = const [],
  String readOnlyReason = '',
  String risk = 'sensitive',
  List<String> riskReasons = const ['thirdPartyUnclassified'],
  String requiresConfirmation = 'strong',
  List<String>? allowedOps,
  List<HostSettingV2Field> children = const [],
  HostSettingV2Field? item,
  int? length,
  bool present = true,
  bool? configured,
}) =>
    HostSettingV2Field(
      fieldId: id,
      path: path,
      title: title ?? path.last,
      kind: kind,
      role: role,
      hidden: hidden,
      businessObject: businessObject,
      readable: readable,
      writable: writable,
      allowedOps: allowedOps ?? (writable ? const ['set', 'unset'] : const []),
      constraints: constraints,
      value: value,
      hasValue: hasValue,
      defaultValue: defaultValue,
      hasDefaultValue: hasDefaultValue,
      inheritedValue: inheritedValue,
      hasInheritedValue: hasInheritedValue,
      source: source,
      hasUserOverride: hasUserOverride,
      readOnlyReason: readOnlyReason,
      options: options,
      risk: risk,
      riskReasons: riskReasons,
      requiresConfirmation: requiresConfirmation,
      children: children,
      item: item,
      length: length,
      present: present,
      configured: configured,
    );

List<HostSettingV2Field> _editableFields({
  String titleValue = 'old-title',
  num countValue = 2,
  bool enabledValue = false,
  String levelValue = 'low',
  bool titleOverride = true,
  bool editable = true,
}) => [
      _field(
        id: 'f_title',
        path: const ['title'],
        title: '标题',
        value: titleValue,
        writable: editable,
        constraints: const {'minLength': 1, 'maxLength': 40},
        hasUserOverride: titleOverride,
      ),
      _field(
        id: 'f_count',
        path: const ['count'],
        title: '数量',
        kind: HostSettingV2FieldKind.integer,
        value: countValue,
        writable: editable,
        constraints: const {'min': 0, 'max': 10, 'step': 1},
        hasUserOverride: false,
        source: HostSettingV2Source.inherited,
        inheritedValue: 1,
        hasInheritedValue: true,
      ),
      _field(
        id: 'f_enabled',
        path: const ['enabled'],
        title: '开关',
        kind: HostSettingV2FieldKind.boolean,
        value: enabledValue,
        writable: editable,
        constraints: const {},
        hasUserOverride: false,
        source: HostSettingV2Source.inherited,
      ),
      _field(
        id: 'f_level',
        path: const ['level'],
        title: '级别',
        kind: HostSettingV2FieldKind.enumValue,
        value: levelValue,
        writable: editable,
        options: const [
          HostSettingV2Option(value: 'low', label: '低'),
          HostSettingV2Option(value: 'high', label: '高'),
        ],
        hasUserOverride: false,
        source: HostSettingV2Source.inherited,
      ),
    ];

HostSettingV2View _view({
  List<HostSettingV2Field>? fields,
  int revision = 3,
  bool complete = true,
  String editor = 'dynamic',
  String desktopUi = 'unknown',
  String epoch = 'epoch-1',
  int policyVersion = 6,
  String applies = 'reportedLive',
  String pluginId = '',
}) =>
    HostSettingV2View(
      epoch: epoch,
      policyVersion: policyVersion,
      ns: 'aten-notes',
      title: '第三方笔记',
      revision: revision,
      autoGenerate: false,
      applies: applies,
      editor: editor,
      desktopUi: desktopUi,
      pluginId: pluginId,
      complete: complete,
      fields: fields ?? _editableFields(),
    );

List<HostSettingV2Field> _withSuffix(List<HostSettingV2Field> fields, String suffix) => [
      for (final field in fields)
        HostSettingV2Field(
          fieldId: '${field.fieldId}$suffix',
          path: field.path,
          title: field.title,
          kind: field.kind,
          role: field.role,
          hidden: field.hidden,
          businessObject: field.businessObject,
          readable: field.readable,
          writable: field.writable,
          allowedOps: field.allowedOps,
          constraints: field.constraints,
          value: field.value,
          hasValue: field.hasValue,
          defaultValue: field.defaultValue,
          hasDefaultValue: field.hasDefaultValue,
          inheritedValue: field.inheritedValue,
          hasInheritedValue: field.hasInheritedValue,
          source: field.source,
          hasUserOverride: field.hasUserOverride,
          readOnlyReason: field.readOnlyReason,
          options: field.options,
          risk: field.risk,
          riskReasons: field.riskReasons,
          requiresConfirmation: field.requiresConfirmation,
        ),
    ];

Map<String, dynamic> _prepared({
  String ticket = 'ticket-abcdefghijklmnopqrstuvwxyz0123456789',
  String confirmation = 'strong',
  int revision = 3,
  List<String> riskReasons = const ['thirdPartyUnclassified'],
}) =>
    {
      'ok': true,
      'contractVersion': 2,
      'ticket': ticket,
      'expiresAt': '2026-12-23T00:00:00.000Z',
      'requiredConfirmation': confirmation,
      'riskReasons': riskReasons,
      'revision': revision,
    };

class _FakeWriteDataSource implements HostSettingV2DataSource {
  HostSettingV2View view;
  HostSettingV2Capabilities Function()? capsHandler;
  Future<HostSettingV2View> Function(String ns)? describeHandler;
  Future<Map<String, dynamic>> Function(Map<String, dynamic> body)? prepareHandler;
  Future<Map<String, dynamic>> Function(Map<String, dynamic> body)? mutateHandler;
  Future<Map<String, dynamic>> Function(Map<String, dynamic> body)? secretHandler;
  Future<Map<String, dynamic>> Function(Map<String, dynamic> body)? credentialHandler;
  int describeCalls = 0;
  int capsCalls = 0;
  int prepareCalls = 0;
  int mutateCalls = 0;
  int secretCalls = 0;
  int credentialCalls = 0;
  final List<Map<String, dynamic>> prepareBodies = [];
  final List<Map<String, dynamic>> mutateBodies = [];
  final List<Map<String, dynamic>> secretBodies = [];
  final List<Map<String, dynamic>> credentialBodies = [];

  _FakeWriteDataSource(this.view);

  @override
  Future<HostSettingV2Capabilities> fetchCapabilities() async {
    capsCalls += 1;
    return capsHandler?.call() ?? _caps();
  }

  @override
  Future<HostSettingV2Page> fetchNamespaces({int limit = 50, String? cursor}) async => HostSettingV2Page(
        epoch: 'epoch-1',
        items: [HostSettingV2Namespace(ns: view.ns, title: view.title, revision: view.revision)],
      );

  @override
  Future<HostSettingV2View> fetchDescribe(String ns) async {
    describeCalls += 1;
    if (describeHandler != null) return describeHandler!(ns);
    return view;
  }

  @override
  Future<Map<String, dynamic>> prepare(Map<String, dynamic> body) async {
    prepareCalls += 1;
    prepareBodies.add(body);
    if (prepareHandler != null) return prepareHandler!(body);
    return _prepared(revision: (body['expectedRevision'] as num).toInt());
  }

  @override
  Future<Map<String, dynamic>> mutate(Map<String, dynamic> body) async {
    mutateCalls += 1;
    mutateBodies.add(body);
    if (mutateHandler != null) return mutateHandler!(body);
    return {
      'ok': true,
      'contractVersion': 2,
      'requestId': body['requestId'],
      'result': 'applied',
      'refreshRequired': true,
    };
  }

  Map<String, dynamic> _secretDefault(Map<String, dynamic> body, bool credential) {
    final expected = (body['expectedRevision'] as num).toInt();
    if (!body.containsKey('ticket')) {
      return _prepared(revision: expected);
    }
    final slot = body['slot'] as Map;
    final op = slot['op'] as String;
    return {
      'ok': true,
      'contractVersion': 2,
      'requestId': body['requestId'],
      'result': 'applied',
      'fieldId': slot['fieldId'],
      'revision': expected,
      'configured': op == 'unset' ? false : true,
      'effect': op == 'unset'
          ? (credential ? 'managedRemoved' : 'overrideRemoved')
          : 'replaced',
    };
  }

  Future<Map<String, dynamic>> secret(Map<String, dynamic> body) async {
    secretCalls += 1;
    secretBodies.add(body);
    if (secretHandler != null) return secretHandler!(body);
    return _secretDefault(body, false);
  }

  Future<Map<String, dynamic>> credential(Map<String, dynamic> body) async {
    credentialCalls += 1;
    credentialBodies.add(body);
    if (credentialHandler != null) return credentialHandler!(body);
    return _secretDefault(body, true);
  }
}

Future<void> _pump(
  WidgetTester tester,
  _FakeWriteDataSource fake, {
  HostSettingV2Capabilities? caps,
  Size size = const Size(390, 844),
  TextScaler textScaler = TextScaler.noScaling,
  ThemeData? theme,
  EdgeInsets viewInsets = EdgeInsets.zero,
}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final store = await _store();
  await tester.pumpWidget(MaterialApp(
    key: UniqueKey(),
    theme: theme ?? DshTheme.light(),
    builder: (context, child) => MediaQuery(
      data: MediaQuery.of(context).copyWith(textScaler: textScaler, viewInsets: viewInsets),
      child: child!,
    ),
    home: HostSettingsV2DetailScreen(
      store: store,
      dataSource: fake,
      namespace: HostSettingV2Namespace(ns: 'aten-notes', title: '第三方笔记', revision: 3),
      capabilities: caps ?? _caps(),
    ),
  ));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 50));
}

Future<void> _reveal(WidgetTester tester, Finder finder) async {
  if (finder.evaluate().isEmpty) {
    final list = find.byType(ListView);
    if (list.evaluate().isNotEmpty) {
      await tester.drag(list.first, const Offset(0, 2400));
      await tester.pumpAndSettle();
    }
    if (finder.evaluate().isEmpty) {
      await tester.scrollUntilVisible(
        finder,
        220,
        scrollable: find.byType(Scrollable).first,
      );
    }
  }
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await _reveal(tester, finder);
  await tester.tap(finder);
  await tester.pump();
}

HostSettingV2Field _tagsField({
  bool writable = true,
  Map<String, Object?> constraints = const {},
  List<HostSettingV2Field>? children,
  int? length,
  HostSettingV2Source source = HostSettingV2Source.unknown,
  bool? hasUserOverride = false,
}) =>
    _field(
      id: 'f_tags',
      path: const ['tags'],
      title: '标签',
      kind: HostSettingV2FieldKind.array,
      hasValue: false,
      writable: writable,
      allowedOps: writable ? const ['set'] : const [],
      constraints: constraints,
      source: source,
      hasUserOverride: hasUserOverride,
      length: length,
      item: _field(
        id: 'f_tags_item',
        path: const ['tags', '*'],
        kind: HostSettingV2FieldKind.string,
        readable: true,
        writable: false,
        hasValue: false,
        hasUserOverride: null,
        hasDefaultValue: false,
      ),
      children: children ??
          [
            _field(id: 'f_tag0', path: const ['tags', '0'], value: 'a', writable: true),
            _field(id: 'f_tag1', path: const ['tags', '1'], value: 'b', writable: true),
          ],
    );

HostSettingV2Field _webSearchObjectField() => _field(
      id: 'f_webSearch',
      path: const ['webSearch'],
      title: '搜索',
      kind: HostSettingV2FieldKind.object,
      hasValue: false,
      writable: true,
      allowedOps: const ['set'],
      hasUserOverride: null,
      children: [
        _field(
          id: 'f_web_max',
          path: const ['webSearch', 'maxContentChars'],
          title: '字符上限',
          kind: HostSettingV2FieldKind.integer,
          value: 100,
          writable: true,
          constraints: const {'min': 0, 'max': 1000, 'step': 1},
        ),
        _field(
          id: 'f_web_enabled',
          path: const ['webSearch', 'enabled'],
          title: '启用',
          kind: HostSettingV2FieldKind.boolean,
          value: true,
          writable: true,
        ),
      ],
    );

Future<void> _runCapabilityConflictRecovery(WidgetTester tester, String code) async {
  final caps1 = _caps();
  final caps2 = _caps(epoch: 'epoch-2', policyVersion: 6);
  final newView = _view(
    revision: 4,
    epoch: 'epoch-2',
    policyVersion: 6,
    fields: _withSuffix(_editableFields(titleValue: 'new-server-title'), '_r4'),
  );
  final fake = _FakeWriteDataSource(_view(revision: 3));
  fake.capsHandler = () => caps2;
  var mutateAttempts = 0;
  fake.mutateHandler = (body) async {
    mutateAttempts += 1;
    if (mutateAttempts == 1) {
      throw ApiException(
        code,
        status: 409,
        code: code,
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': code,
          'requestId': body['requestId'],
        },
      );
    }
    return {
      'ok': true,
      'contractVersion': 2,
      'requestId': body['requestId'],
      'result': 'applied',
      'refreshRequired': true,
    };
  };
  var describeAttempts = 0;
  fake.describeHandler = (ns) async {
    describeAttempts += 1;
    if (describeAttempts == 1) return fake.view;
    fake.view = newView;
    return newView;
  };
  await _pump(tester, fake, caps: caps1);
  final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
  await _reveal(tester, editor);
  await tester.enterText(editor, 'recover-draft');
  await tester.pump();
  final save = find.byKey(const ValueKey('host-settings-v2-save'));
  await _reveal(tester, save);
  await tester.tap(save);
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget, reason: code);
  await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-overwrite')));
  await tester.pumpAndSettle();
  expect(fake.capsCalls, greaterThanOrEqualTo(1), reason: '409 $code 必须重新握手 capabilities');
  expect(fake.prepareCalls, 2);
  final secondPrepare = fake.prepareBodies[1];
  expect(secondPrepare['epoch'], 'epoch-2');
  expect(secondPrepare['policyVersion'], 6);
  expect(secondPrepare['expectedRevision'], 4);
  final preparedOps = (secondPrepare['ops'] as List).cast<Map>();
  expect(preparedOps.single['fieldId'], 'f_title_r4');
  expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
  expect(find.textContaining('recover-draft'), findsWidgets, reason: '冲突重基后草稿保留');
  await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  expect(fake.mutateCalls, 2);
  final secondMutate = fake.mutateBodies[1];
  expect(secondMutate['epoch'], 'epoch-2');
  expect(secondMutate['policyVersion'], 6);
  final mutateOps = (secondMutate['ops'] as List).cast<Map>();
  expect(mutateOps.single['fieldId'], 'f_title_r4');
  expect(mutateOps.single['value'], 'recover-draft');
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump(const Duration(milliseconds: 50));
  expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsOneWidget);
  expect(tester.takeException(), isNull);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => L10n.lang = 'zh');

  test('写入模型：prepare/result 严格解析；409 错误体可解析 latestView/fieldErrors；无效响应 fail-closed', () {
    final prepared = HostSettingV2Prepared.fromJson(_prepared());
    expect(prepared.ticket, startsWith('ticket-'));
    expect(prepared.requiresStrong, isTrue);
    expect(prepared.revision, 3);
    expect(() => HostSettingV2Prepared.fromJson({'ok': true, 'contractVersion': 2}), throwsFormatException);
    expect(() => HostSettingV2Prepared.fromJson({'ok': true, 'contractVersion': 2, 'ticket': 't', 'expiresAt': 'x', 'requiredConfirmation': 'weird', 'revision': 1}), throwsFormatException);

    final result = HostSettingV2WriteResult.fromJson({
      'ok': true,
      'contractVersion': 2,
      'requestId': 'req-12345678',
      'result': 'applied',
      'refreshRequired': true,
    });
    expect(result.result, 'applied');
    expect(result.refreshRequired, isTrue);
    expect(result.view, isNull);
    expect(() => HostSettingV2WriteResult.fromJson({'ok': true, 'contractVersion': 2, 'requestId': 'r', 'result': 'unknown'}), throwsFormatException);

    final conflict = HostSettingV2WriteError.fromBody(
      status: 409,
      body: {
        'ok': false,
        'contractVersion': 2,
        'error': 'revision-conflict',
        'requestId': 'req-12345678',
        'latestRevision': 4,
        'view': {
          'epoch': 'epoch-1',
          'policyVersion': 6,
          'ns': 'aten-notes',
          'title': '第三方笔记',
          'revision': 4,
          'autoGenerate': false,
          'applies': 'reportedLive',
          'editor': 'dynamic',
          'desktopUi': 'unknown',
          'complete': true,
          'fields': [
            {
              'fieldId': 'f_title_r4',
              'path': ['title'],
              'title': '标题',
              'kind': 'string',
              'role': 'plain',
              'readable': true,
              'writable': true,
              'allowedOps': ['set', 'unset'],
              'value': 'server-value',
              'hasValue': true,
              'risk': 'sensitive',
              'riskReasons': ['thirdPartyUnclassified'],
              'requiresConfirmation': 'strong',
              'source': 'user',
              'hasUserOverride': true,
            },
          ],
        },
      },
    );
    expect(conflict.isConflict, isTrue);
    expect(conflict.latestRevision, 4);
    expect(conflict.latestView, isNotNull);
    expect(conflict.latestView!.revision, 4);
    expect(conflict.latestView!.fields.single.writable, isTrue);
    expect(conflict.latestView!.fields.single.value, 'server-value');
    final fieldError = HostSettingV2WriteError.fromBody(
      status: 422,
      body: {
        'ok': false,
        'contractVersion': 2,
        'error': 'validation',
        'requestId': 'req-12345678',
        'fieldErrors': [
          {'fieldId': 'f_count', 'code': 'out-of-range'},
        ],
      },
    );
    expect(fieldError.isConflict, isFalse);
    expect(fieldError.fieldErrors.single.fieldId, 'f_count');
    expect(fieldError.fieldErrors.single.code, 'out-of-range');
    final appliedButAudit = HostSettingV2WriteError.fromBody(
      status: 503,
      body: {'ok': false, 'contractVersion': 2, 'error': 'audit-unavailable', 'result': 'applied'},
    );
    expect(appliedButAudit.isAppliedButAuditFailed, isTrue);
    expect(HostSettingV2WriteError.fromBody(status: 503, body: {'ok': false, 'contractVersion': 2, 'error': 'outcome-unknown', 'result': 'unknown'}).isUnknown, isTrue);
  });

  testWidgets('仅 writable 标量叶显示控件；只读/密钥/非标量保持只读；只读能力无保存栏', (tester) async {
    final fields = [
      ..._editableFields(),
      _field(id: 'f_secret', path: const ['apiKey'], title: '密钥', role: 'secret', readable: true, writable: false, hasValue: false, hasUserOverride: null),
      _field(id: 'f_ro', path: const ['model'], title: '只读模型', value: 'm', writable: false, readable: false, readOnlyReason: 'policy-denied', hasUserOverride: null),
      HostSettingV2Field(
        fieldId: 'f_obj',
        path: const ['group'],
        title: '对象',
        kind: HostSettingV2FieldKind.object,
        readable: true,
        writable: false,
        allowedOps: const [],
        children: [
          _field(id: 'f_nested', path: const ['group', 'name'], title: '名称', value: 'n', writable: true, hasUserOverride: false),
        ],
      ),
    ];
    final fake = _FakeWriteDataSource(_view(fields: fields));
    await _pump(tester, fake);
    for (final id in ['f_title', 'f_count', 'f_enabled', 'f_level', 'f_nested']) {
      final finder = find.byKey(ValueKey('host-settings-v2-edit-$id'));
      await _reveal(tester, finder);
      expect(finder, findsOneWidget, reason: id);
    }
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_secret')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_ro')), findsNothing);
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-save')));
    expect(find.byKey(const ValueKey('host-settings-v2-save')), findsOneWidget);
    expect(find.text('可修改'), findsWidgets);

    // 能力 scalarWrite=false：即使字段模型 writable 也不渲染控件/保存栏
    final fakeReadOnly = _FakeWriteDataSource(_view());
    await _pump(tester, fakeReadOnly, caps: _caps(scalarWrite: false));
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-save')), findsNothing);
    expect(find.byType(Switch), findsNothing);
  });

  testWidgets('草稿→保存：prepare 不含值、diff 确认、敏感强化确认、mutate 带值与票据；成功后清草稿并刷新', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async {
      fake.view = _view(
        revision: 4,
        fields: _editableFields(titleValue: 'new-title', enabledValue: true, countValue: 7),
      );
      return {
        'ok': true,
        'contractVersion': 2,
        'requestId': body['requestId'],
        'result': 'applied',
        'refreshRequired': true,
      };
    };
    await _pump(tester, fake);
    // 输入标题（字符串）
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_title')));
    await tester.enterText(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), 'draft-secret-title');
    await tester.pump();
    // 数字
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_count')));
    await tester.enterText(find.byKey(const ValueKey('host-settings-v2-edit-f_count')), '7');
    await tester.pump();
    // 布尔开关
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_enabled')));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-edit-f_enabled')));
    await tester.pump();
    expect(tester.widget<Switch>(find.byKey(const ValueKey('host-settings-v2-edit-f_enabled'))).value, isTrue);
    // 枚举
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_level')));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-edit-f_level')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('高').last);
    await tester.pumpAndSettle();
    // 保存 → prepare → 确认弹层
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    expect(tester.widget<FilledButton>(save).onPressed, isNotNull);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.prepareCalls, 1);
    final prepBody = fake.prepareBodies.single;
    expect(prepBody['ns'], 'aten-notes');
    expect(prepBody['expectedRevision'], 3);
    expect(prepBody['channel'], 'mutate');
    expect(prepBody['epoch'], 'epoch-1');
    expect(prepBody['policyVersion'], 6);
    expect(prepBody['requestId'], isA<String>());
    expect(prepBody.containsKey('ticket'), isFalse);
    for (final op in prepBody['ops'] as List) {
      expect((op as Map).containsKey('value'), isFalse, reason: 'prepare 不得携带值');
      expect(op['fieldId'], isA<String>());
    }
    expect(prepBody['ops'].length, 4);
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    expect(find.textContaining('old-title'), findsWidgets);
    expect(find.textContaining('draft-secret-title'), findsWidgets);
    expect(find.textContaining('恢复继承'), findsNothing);
    final confirm = find.byKey(const ValueKey('host-settings-v2-confirm-save'));
    expect(tester.widget<FilledButton>(confirm).onPressed, isNull, reason: '敏感设置必须先勾选强化确认');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    expect(tester.widget<FilledButton>(confirm).onPressed, isNotNull);
    expect(fake.mutateCalls, 0, reason: '确认前不得提交');
    await tester.tap(confirm);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.mutateCalls, 1);
    final mutateBody = fake.mutateBodies.single;
    expect(mutateBody['ticket'], 'ticket-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(mutateBody['confirmation'], 'strong');
    expect(mutateBody['requestId'], prepBody['requestId']);
    final ops = (mutateBody['ops'] as List).cast<Map>();
    final titleOp = ops.firstWhere((op) => op['fieldId'] == 'f_title');
    expect(titleOp['op'], 'set');
    expect(titleOp['value'], 'draft-secret-title');
    final countOp = ops.firstWhere((op) => op['fieldId'] == 'f_count');
    expect(countOp['value'], 7);
    expect(ops.firstWhere((op) => op['fieldId'] == 'f_enabled')['value'], true);
    expect(ops.firstWhere((op) => op['fieldId'] == 'f_level')['value'], 'high');
    // 成功刷新：草稿清空、新 view、保存栏恢复
    expect(fake.describeCalls, greaterThanOrEqualTo(2));
    expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsOneWidget);
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_title')));
    expect(find.text('new-title'), findsWidgets);
    expect(find.byKey(const ValueKey('host-settings-v2-save')), findsOneWidget);
    expect(tester.widget<FilledButton>(find.byKey(const ValueKey('host-settings-v2-save'))).onPressed, isNull);
    expect(tester.takeException(), isNull);
  });

  testWidgets('普通确认（review）无需强确认勾选；取消确认不发 mutate 且草稿保留', (tester) async {
    final fake = _FakeWriteDataSource(_view(fields: [
      _field(id: 'f_model', path: const ['model'], title: '模型', value: 'old', risk: 'normal', riskReasons: const [], requiresConfirmation: 'normal', hasUserOverride: false),
    ]));
    fake.prepareHandler = (body) async => _prepared(confirmation: 'review', riskReasons: const [], revision: (body['expectedRevision'] as num).toInt());
    fake.mutateHandler = (body) async {
      fake.view = _view(fields: [
        _field(id: 'f_model', path: const ['model'], title: '模型', value: 'new-model', risk: 'normal', riskReasons: const [], requiresConfirmation: 'normal', hasUserOverride: false),
      ], revision: 4);
      return {'ok': true, 'contractVersion': 2, 'requestId': body['requestId'], 'result': 'applied', 'refreshRequired': true};
    };
    await _pump(tester, fake);
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_model')));
    await tester.enterText(find.byKey(const ValueKey('host-settings-v2-edit-f_model')), 'new-model');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-strong-confirm')), findsNothing);
    final confirm = find.byKey(const ValueKey('host-settings-v2-confirm-save'));
    expect(tester.widget<FilledButton>(confirm).onPressed, isNotNull);
    // 取消：不提交，草稿保留
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-cancel')));
    await tester.pumpAndSettle();
    expect(fake.mutateCalls, 0);
    expect(find.text('new-model'), findsOneWidget);
    // 再次保存并确认
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.mutateCalls, 1);
    expect(fake.mutateBodies.single['confirmation'], 'review');
    expect(tester.takeException(), isNull);
  });

  testWidgets('恢复继承 unset：草稿显示恢复继承，确认后发送 unset 不发送 value', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async {
      fake.view = _view(
        revision: 4,
        fields: [
          _field(id: 'f_title2', path: const ['title'], title: '标题', value: 'base-title', hasUserOverride: false, source: HostSettingV2Source.inherited),
          ..._editableFields().skip(1),
        ],
      );
      return {'ok': true, 'contractVersion': 2, 'requestId': body['requestId'], 'result': 'applied', 'refreshRequired': true};
    };
    await _pump(tester, fake);
    final unsetButton = find.byKey(const ValueKey('host-settings-v2-unset-f_title'));
    await _tap(tester, unsetButton);
    expect(find.textContaining('已标记恢复继承'), findsOneWidget);
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    expect(find.textContaining('恢复继承'), findsWidgets);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final op = (fake.mutateBodies.single['ops'] as List).single as Map;
    expect(op['op'], 'unset');
    expect(op['fieldId'], 'f_title');
    expect(op.containsKey('value'), isFalse);
    expect(tester.takeException(), isNull);
  });

  testWidgets('本地校验拦截（数字非法/越界）不发 prepare；宿主 422 fieldErrors 显示并保留草稿且不自动重试', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    await _pump(tester, fake);
    final countEditor = find.byKey(const ValueKey('host-settings-v2-edit-f_count'));
    await _reveal(tester, countEditor);
    await tester.enterText(countEditor, 'abc');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    expect(fake.prepareCalls, 0);
    expect(find.byKey(const ValueKey('host-settings-v2-field-error-f_count')), findsOneWidget);
    // 改为越界值 99 仍拦截
    await tester.enterText(countEditor, '99');
    await tester.pump();
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    expect(fake.prepareCalls, 0);
    expect(find.byKey(const ValueKey('host-settings-v2-field-error-f_count')), findsOneWidget);
    // 改为合法值，但宿主返回 422 validation
    await tester.enterText(countEditor, '5');
    await tester.pump();
    fake.mutateHandler = (body) async => throw ApiException(
          'validation',
          status: 422,
          code: 'validation',
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'validation',
            'requestId': body['requestId'],
            'fieldErrors': [
              {'fieldId': 'f_title', 'code': 'too-long'},
            ],
          },
        );
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.mutateCalls, 1);
    expect(find.byKey(const ValueKey('host-settings-v2-field-error-f_title')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-error')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-bar')), findsOneWidget);
    // 草稿保留（草稿数仍为 1），不会自动重试
    expect(find.textContaining('1 项未保存'), findsOneWidget);
    expect(fake.mutateCalls, 1);
    expect(tester.takeException(), isNull);
  });

  testWidgets('409 冲突弹层：保留草稿保留输入；重新加载保留草稿并换新 fieldId/revision；显式覆盖重做确认后成功', (tester) async {
    final conflictView = _view(
      revision: 4,
      fields: _editableFields(titleValue: 'server-title', countValue: 9, enabledValue: true, levelValue: 'high').map((field) {
        // 模拟 revision 变化后 fieldId 改变
        return HostSettingV2Field(
          fieldId: '${field.fieldId}_r4',
          path: field.path,
          title: field.title,
          kind: field.kind,
          role: field.role,
          hidden: field.hidden,
          businessObject: field.businessObject,
          readable: field.readable,
          writable: field.writable,
          allowedOps: field.allowedOps,
          constraints: field.constraints,
          value: field.value,
          hasValue: field.hasValue,
          defaultValue: field.defaultValue,
          hasDefaultValue: field.hasDefaultValue,
          inheritedValue: field.inheritedValue,
          hasInheritedValue: field.hasInheritedValue,
          source: field.source,
          hasUserOverride: field.hasUserOverride,
          readOnlyReason: field.readOnlyReason,
          options: field.options,
          risk: field.risk,
          riskReasons: field.riskReasons,
          requiresConfirmation: field.requiresConfirmation,
        );
      }).toList(),
    );
    var conflictLeft = 2;
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async {
      if (conflictLeft > 0) {
        conflictLeft -= 1;
        fake.view = conflictView;
        throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'revision-conflict',
            'requestId': body['requestId'],
            'latestRevision': 4,
            // 真实 wire 的 view 需要使用 fromJson；这里用无 view 的冲突验证重新加载路径
          },
        );
      }
      fake.view = _view(
        revision: 5,
        fields: _editableFields(titleValue: 'rebased-title').map((field) => HostSettingV2Field(
          fieldId: '${field.fieldId}_r5', path: field.path, title: field.title, kind: field.kind,
          role: field.role, hidden: field.hidden, businessObject: field.businessObject, readable: field.readable,
          writable: field.writable, allowedOps: field.allowedOps, constraints: field.constraints, value: field.value,
          hasValue: field.hasValue, defaultValue: field.defaultValue, hasDefaultValue: field.hasDefaultValue,
          inheritedValue: field.inheritedValue, hasInheritedValue: field.hasInheritedValue, source: field.source,
          hasUserOverride: field.hasUserOverride, readOnlyReason: field.readOnlyReason, options: field.options,
          risk: field.risk, riskReasons: field.riskReasons, requiresConfirmation: field.requiresConfirmation,
        )).toList(),
      );
      return {'ok': true, 'contractVersion': 2, 'requestId': body['requestId'], 'result': 'applied', 'refreshRequired': true};
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'my-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-keep')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-reload')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-overwrite')), findsOneWidget);
    // 保留草稿
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-keep')));
    await tester.pumpAndSettle();
    expect(find.text('my-draft'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-error')), findsOneWidget);
    // 再次保存 → 冲突 → 重新加载（从 conflict latestView? 无 view 时 fetchDescribe；fake.view 已是 conflictView）
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    expect(fake.describeCalls, 3, reason: '两次无 view 的 409 均须先重读最新视图再展示当前值');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsOneWidget, reason: '重新加载前须确认放弃草稿');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard-confirm')));
    await tester.pumpAndSettle();
    expect(fake.describeCalls, 3, reason: '重新加载复用冲突前重读的最新视图，不重复拉取');
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsNothing);
    expect(find.text('my-draft'), findsNothing, reason: '重新加载后丢弃普通草稿');
    expect(find.byKey(const ValueKey('host-settings-v2-save')), findsOneWidget);
    expect(find.textContaining('1 项未保存'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('离线禁写与未知结果：prepare 网络错误标记离线禁写；mutate 网络异常→结果未知不自动重试、保存禁用，刷新后恢复', (tester) async {
    // prepare 网络错误
    final fakeOffline = _FakeWriteDataSource(_view());
    fakeOffline.prepareHandler = (body) async => throw ApiException('offline', status: null);
    await _pump(tester, fakeOffline);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'draft-offline');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.textContaining('离线，可能过期'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-error')), findsOneWidget);
    await _reveal(tester, save);
    expect(tester.widget<FilledButton>(save).onPressed, isNull, reason: '离线时禁止写入');
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_title')));
    expect(find.text('draft-offline'), findsOneWidget);
    expect(fakeOffline.mutateCalls, 0);

    // mutate 网络异常 → 未知结果；不得自动重试
    final fakeUnknown = _FakeWriteDataSource(_view());
    fakeUnknown.mutateHandler = (body) async => throw ApiException('network dropped', status: null);
    await _pump(tester, fakeUnknown);
    final editor2 = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor2);
    await tester.enterText(editor2, 'draft-unknown');
    await tester.pump();
    final save2 = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save2);
    await tester.tap(save2);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fakeUnknown.mutateCalls, 1);
    expect(find.byKey(const ValueKey('host-settings-v2-outcome-unknown')), findsOneWidget);
    expect(find.textContaining('写入结果未知'), findsOneWidget);
    await _reveal(tester, save2);
    expect(tester.widget<FilledButton>(save2).onPressed, isNull, reason: '未知结果后禁止再次提交');
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_title')));
    expect(find.text('draft-unknown'), findsOneWidget, reason: '未知结果不得自动清空/重试');
    expect(fakeUnknown.mutateCalls, 1, reason: '不得自动重试');
    // 刷新后恢复可写状态（草稿仍在）
    fakeUnknown.describeHandler = (ns) async => _view(revision: 4);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-detail-refresh')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-outcome-unknown')), findsNothing);
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_title')));
    expect(find.text('draft-unknown'), findsOneWidget);
    await _reveal(tester, save2);
    expect(tester.widget<FilledButton>(save2).onPressed, isNotNull);
    expect(tester.takeException(), isNull);
  });

  testWidgets('409 显式覆盖：用最新 view 换新 fieldId/revision 重做 prepare，确认后成功', (tester) async {
    final conflictView = _view(
      revision: 4,
      fields: _withSuffix(_editableFields(titleValue: 'server-title'), '_r4'),
    );
    var conflicts = 1;
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async {
      if (conflicts > 0) {
        conflicts -= 1;
        fake.view = conflictView;
        throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'revision-conflict',
            'requestId': body['requestId'],
            'latestRevision': 4,
          },
        );
      }
      fake.view = _view(
        revision: 5,
        fields: _withSuffix(_editableFields(titleValue: 'overwritten-title'), '_r5'),
      );
      return {'ok': true, 'contractVersion': 2, 'requestId': body['requestId'], 'result': 'applied', 'refreshRequired': true};
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'overwrite-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-overwrite')));
    await tester.pumpAndSettle();
    // 显式覆盖进入新的确认弹层（新 ticket / 新 revision / 新 fieldId）
    expect(fake.prepareCalls, 2);
    final secondPrep = fake.prepareBodies[1];
    expect(secondPrep['expectedRevision'], 4);
    final secondOps = (secondPrep['ops'] as List).cast<Map>();
    expect(secondOps.any((op) => op['fieldId'] == 'f_title_r4'), isTrue);
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    // 仍保留草稿值
    expect(find.textContaining('overwrite-draft'), findsWidgets);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.mutateCalls, 2);
    expect(fake.mutateBodies[1]['expectedRevision'], 4);
    final mutateOps = (fake.mutateBodies[1]['ops'] as List).cast<Map>();
    expect(mutateOps.firstWhere((op) => op['fieldId'] == 'f_title_r4')['value'], 'overwrite-draft');
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('审计未落盘但已生效（audit-unavailable+result applied）：清草稿、提示已生效并关闭后续写，不伪报未执行', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async {
      fake.view = _view(revision: 4, fields: _editableFields(titleValue: 'applied-title'));
      throw ApiException(
        'audit-unavailable',
        status: 503,
        code: 'audit-unavailable',
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'audit-unavailable',
          'requestId': body['requestId'],
          'result': 'applied',
          'refreshRequired': true,
        },
      );
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'applied-title');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.textContaining('修改已生效，但审计写入异常'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-closed')), findsOneWidget);
    expect(find.text('applied-title'), findsWidgets);
    expect(find.textContaining('1 项未保存'), findsNothing, reason: '已生效后不得保留未保存草稿');
    await _reveal(tester, save);
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
    expect(fake.mutateCalls, 1);
    expect(tester.takeException(), isNull);
  });

  testWidgets('320dp + 2.0x + 深色：编辑控件/保存栏/敏感确认弹层不溢出，无异常', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    await _pump(
      tester,
      fake,
      size: const Size(320, 760),
      textScaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
    );
    expect(tester.takeException(), isNull);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, '窄屏草稿');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('409 epoch-changed：重新握手 capabilities 更新 epoch/policyVersion 后重基草稿、重新 prepare/确认并成功', (tester) async {
    await _runCapabilityConflictRecovery(tester, 'epoch-changed');
  });

  testWidgets('409 schema-changed：重新握手 capabilities 更新 epoch/policyVersion 后重基草稿、重新 prepare/确认并成功', (tester) async {
    await _runCapabilityConflictRecovery(tester, 'schema-changed');
  });

  testWidgets('审计/能力 blocked：仅 describe 刷新不清除；重新握手仍 blocked 保持，握手恢复后才解除', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async {
      throw ApiException(
        'audit-unavailable',
        status: 503,
        code: 'audit-unavailable',
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'audit-unavailable',
          'requestId': body['requestId'],
          'result': 'applied',
          'refreshRequired': true,
        },
      );
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'blocked-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    // 内部 _load() 只刷新 describe，未重新握手，不得清除 blocked
    expect(fake.capsCalls, 0);
    expect(find.byKey(const ValueKey('host-settings-v2-write-closed')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsOneWidget);
    // 刷新：重新握手仍返回 scalarWrite=false → 保持 blocked
    fake.capsHandler = () => _caps(scalarWrite: false, scalarWriteReason: 'audit-unavailable');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-detail-refresh')));
    await tester.pumpAndSettle();
    expect(fake.capsCalls, greaterThanOrEqualTo(1));
    expect(find.byKey(const ValueKey('host-settings-v2-write-closed')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), findsNothing, reason: '握手 scalarWrite=false 时不显示写控件');
    // 再次刷新：握手恢复 scalarWrite=true → 才解除 blocked 并恢复编辑控件
    fake.capsHandler = () => _caps();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-detail-refresh')));
    await tester.pumpAndSettle();
    expect(fake.capsCalls, greaterThanOrEqualTo(2));
    expect(find.byKey(const ValueKey('host-settings-v2-write-closed')), findsNothing);
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_title')));
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
  testWidgets('T9 App 数组列表：添加/删除/编辑完整列表一次 set，确认后发送结构化 value 并清草稿', (tester) async {
    final fake = _FakeWriteDataSource(_view(fields: [_tagsField()]));
    await _pump(tester, fake);
    final add = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-add'));
    await _reveal(tester, add);
    await tester.tap(add);
    await tester.pump();
    final newItem = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-item-2-input'));
    await _reveal(tester, newItem);
    await tester.enterText(newItem, 'c');
    await tester.pump();
    final remove0 = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-remove-0'));
    await _reveal(tester, remove0);
    await tester.tap(remove0);
    await tester.pump();
    final item0 = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-item-0-input'));
    await _reveal(tester, item0);
    expect(tester.widget<TextField>(item0).controller!.text, 'b');
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    expect(find.textContaining('[a, b]'), findsOneWidget, reason: '确认弹层需显示真实旧容器值');
    expect(find.textContaining('[b, c]'), findsOneWidget, reason: '确认弹层需显示新容器值');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.prepareCalls, 1);
    final prepareOps = (fake.prepareBodies.single['ops'] as List).cast<Map>();
    expect(prepareOps.single['op'], 'set');
    expect(prepareOps.single['fieldId'], 'f_tags');
    expect(prepareOps.single.containsKey('value'), isFalse, reason: 'prepare 不含值');
    expect(fake.mutateCalls, 1);
    final mutateOps = (fake.mutateBodies.single['ops'] as List).cast<Map>();
    expect(mutateOps.single['fieldId'], 'f_tags');
    expect(mutateOps.single['value'], ['b', 'c']);
    expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 对象数组：递归对象项编辑、添加默认项、保存发送完整对象列表', (tester) async {
    final template = _field(
      id: 'f_entries_item',
      path: const ['entries', '*'],
      title: '条目',
      kind: HostSettingV2FieldKind.object,
      readable: true,
      writable: false,
      hasValue: false,
      hasUserOverride: null,
      children: [
        _field(
          id: 'f_entries_tmpl_title',
          path: const ['entries', '*', 'title'],
          title: '标题',
          readable: true,
          writable: false,
          hasValue: false,
          hasUserOverride: null,
        ),
        _field(
          id: 'f_entries_tmpl_enabled',
          path: const ['entries', '*', 'enabled'],
          title: '启用',
          kind: HostSettingV2FieldKind.boolean,
          readable: true,
          writable: false,
          hasValue: false,
          hasUserOverride: null,
        ),
      ],
    );
    final entries = _field(
      id: 'f_entries',
      path: const ['entries'],
      title: '条目列表',
      kind: HostSettingV2FieldKind.array,
      hasValue: false,
      writable: true,
      allowedOps: const ['set'],
      hasUserOverride: null,
      item: template,
      children: [
        _field(
          id: 'f_entries_0',
          path: const ['entries', '0'],
          kind: HostSettingV2FieldKind.object,
          hasValue: false,
          writable: true,
          hasUserOverride: null,
          children: [
            _field(id: 'f_entries_0_title', path: const ['entries', '0', 'title'], value: 'one', writable: true),
            _field(
              id: 'f_entries_0_enabled',
              path: const ['entries', '0', 'enabled'],
              kind: HostSettingV2FieldKind.boolean,
              value: true,
              writable: true,
            ),
          ],
        ),
      ],
    );
    final fake = _FakeWriteDataSource(_view(fields: [entries]));
    await _pump(tester, fake);
    final title0 = find.byKey(const ValueKey('host-settings-v2-structured-f_entries-item-0-title-input'));
    await _reveal(tester, title0);
    await tester.enterText(title0, 'updated');
    await tester.pump();
    final add = find.byKey(const ValueKey('host-settings-v2-structured-f_entries-add'));
    await _reveal(tester, add);
    await tester.tap(add);
    await tester.pump();
    final title1 = find.byKey(const ValueKey('host-settings-v2-structured-f_entries-item-1-title-input'));
    await _reveal(tester, title1);
    await tester.enterText(title1, 'two');
    await tester.pump();
    final enabled1 = find.byKey(const ValueKey('host-settings-v2-structured-f_entries-item-1-enabled-switch'));
    await _reveal(tester, enabled1);
    await tester.tap(enabled1);
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final mutateOps = (fake.mutateBodies.single['ops'] as List).cast<Map>();
    expect(mutateOps.single['fieldId'], 'f_entries');
    expect(mutateOps.single['value'], [
      {'title': 'updated', 'enabled': true},
      {'title': 'two', 'enabled': true},
    ]);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 本地结构化校验：超过 maxItems 显示字段错误且不发 prepare；修正后可保存', (tester) async {
    final fake = _FakeWriteDataSource(_view(fields: [
      _tagsField(constraints: const {'maxItems': 1}, children: [
        _field(id: 'f_tag0', path: const ['tags', '0'], value: 'a', writable: true),
      ]),
    ]));
    await _pump(tester, fake);
    final add = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-add'));
    await _reveal(tester, add);
    await tester.tap(add);
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    expect(fake.prepareCalls, 0);
    expect(find.byKey(const ValueKey('host-settings-v2-field-error-f_tags')), findsOneWidget);
    expect(find.text('内容过长'), findsOneWidget);
    final remove1 = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-remove-1'));
    await _reveal(tester, remove1);
    await tester.tap(remove1);
    await tester.pump();
    final item0 = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-item-0-input'));
    await _reveal(tester, item0);
    await tester.enterText(item0, 'z');
    await tester.pump();
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.prepareCalls, 1);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final ops = (fake.mutateBodies.single['ops'] as List).cast<Map>();
    expect(ops.single['value'], ['z']);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 对象递归编辑：object 子字段保持标量控件，保存发送子字段 set 操作', (tester) async {
    final fake = _FakeWriteDataSource(_view(fields: [_webSearchObjectField()]));
    await _pump(tester, fake);
    final max = find.byKey(const ValueKey('host-settings-v2-edit-f_web_max'));
    await _reveal(tester, max);
    await tester.enterText(max, '250');
    await tester.pump();
    final enabled = find.byKey(const ValueKey('host-settings-v2-edit-f_web_enabled'));
    await _reveal(tester, enabled);
    await tester.tap(enabled);
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final ops = (fake.mutateBodies.single['ops'] as List).cast<Map>();
    expect(ops.where((op) => op['fieldId'] == 'f_web_max').single['value'], 250);
    expect(ops.where((op) => op['fieldId'] == 'f_web_enabled').single['value'], false);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 只读数组不显示结构化编辑控件；320dp + 2.0x + 深色结构化编辑器不溢出', (tester) async {
    final readOnlyFake = _FakeWriteDataSource(_view(fields: [
      _tagsField(writable: false),
    ]));
    await _pump(tester, readOnlyFake);
    expect(find.byKey(const ValueKey('host-settings-v2-structured-f_tags-add')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-save')), findsNothing);
    final fake = _FakeWriteDataSource(_view(fields: [_webSearchObjectField(), _tagsField()]));
    await _pump(
      tester,
      fake,
      size: const Size(320, 760),
      textScaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
    );
    final add = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-add'));
    await _reveal(tester, add);
    expect(add, findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 有效数组长度：present=false 的分层旧成员不纳入初值/保存写回', (tester) async {
    final tags = _tagsField(
      length: 1,
      children: [
        _field(id: 'f_tag0', path: const ['tags', '0'], value: 'a', writable: true, present: true),
        _field(
          id: 'f_tag1',
          path: const ['tags', '1'],
          value: 'stale',
          hasValue: false,
          writable: true,
          present: false,
        ),
      ],
    );
    final fake = _FakeWriteDataSource(_view(fields: [tags]));
    await _pump(tester, fake);
    final item0 = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-item-0-input'));
    await _reveal(tester, item0);
    expect(find.byKey(const ValueKey('host-settings-v2-structured-f_tags-item-1-input')), findsNothing);
    await tester.enterText(item0, 'z');
    await tester.pump();
    final add = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-add'));
    await _reveal(tester, add);
    await tester.tap(add);
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final ops = (fake.mutateBodies.single['ops'] as List).cast<Map>();
    expect(ops.single['value'], ['z', '']);
    expect((ops.single['value'] as List).contains('stale'), isFalse);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 筛选/嵌套搜索：容器按子字段聚合命中“已覆盖/有覆盖继承”，嵌套路径搜索命中容器', (tester) async {
    final tags = _tagsField(
      source: HostSettingV2Source.unknown,
      hasUserOverride: false,
      children: [
        _field(id: 'f_tag0', path: const ['tags', '0'], value: 'a', writable: true),
        _field(id: 'f_tag1', path: const ['tags', '1'], value: 'b', writable: true),
      ],
    );
    final title = _field(
      id: 'f_title',
      path: const ['title'],
      value: 'x',
      writable: true,
      hasUserOverride: false,
      source: HostSettingV2Source.inherited,
    );
    final fake = _FakeWriteDataSource(_view(fields: [tags, title]));
    await _pump(tester, fake);
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-filter-overridden')));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-filter-overridden')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-field-f_tags')), findsOneWidget,
        reason: '容器子字段有用户覆盖时筛选应保留容器');
    expect(find.byKey(const ValueKey('host-settings-v2-field-f_title')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-filter-all')));
    await tester.pumpAndSettle();
    final searchField = find.descendant(
      of: find.byKey(const ValueKey('host-settings-v2-detail-search')),
      matching: find.byType(TextField),
    );
    await tester.enterText(searchField, 'tags.0');
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-field-f_tags')), findsOneWidget,
        reason: '嵌套路径搜索应命中容器');
    expect(find.byKey(const ValueKey('host-settings-v2-field-f_title')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 能力位分离：structuredWrite=false 容器不显示结构化编辑；scalarWrite=false 仍显示结构化编辑但标量只读', (tester) async {
    final tags = _tagsField(writable: true, children: [
      _field(id: 'f_tag0', path: const ['tags', '0'], value: 'a', writable: false),
    ]);
    final title = _field(id: 'f_title', path: const ['title'], value: 'x', writable: true);
    final scalarOnly = _FakeWriteDataSource(_view(fields: [tags, title]));
    await _pump(tester, scalarOnly, caps: _caps(scalarWrite: true, structuredWrite: false));
    expect(find.byKey(const ValueKey('host-settings-v2-structured-f_tags-add')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), findsOneWidget);
    final structuredOnly = _FakeWriteDataSource(_view(fields: [tags, title]));
    await _pump(tester, structuredOnly, caps: _caps(scalarWrite: false, structuredWrite: true));
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), findsNothing);
    final add = find.byKey(const ValueKey('host-settings-v2-structured-f_tags-add'));
    await _reveal(tester, add);
    expect(add, findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App 新增项默认值/约束初始化：新增对象项使用模板默认值，越界本地拦截后可修正保存', (tester) async {
    final template = _field(
      id: 'f_items_item',
      path: const ['items', '*'],
      kind: HostSettingV2FieldKind.object,
      readable: true,
      writable: false,
      hasValue: false,
      hasUserOverride: null,
      children: [
        _field(
          id: 'f_items_tmpl_title',
          path: const ['items', '*', 'title'],
          title: '标题',
          readable: true,
          writable: false,
          hasValue: false,
          hasDefaultValue: true,
          defaultValue: 'default-title',
          hasUserOverride: null,
        ),
        _field(
          id: 'f_items_tmpl_count',
          path: const ['items', '*', 'count'],
          title: '数量',
          kind: HostSettingV2FieldKind.integer,
          readable: true,
          writable: false,
          hasValue: false,
          hasDefaultValue: true,
          defaultValue: 5,
          constraints: const {'min': 1, 'max': 10, 'step': 1},
          hasUserOverride: null,
        ),
        _field(
          id: 'f_items_tmpl_enabled',
          path: const ['items', '*', 'enabled'],
          title: '启用',
          kind: HostSettingV2FieldKind.boolean,
          readable: true,
          writable: false,
          hasValue: false,
          hasDefaultValue: true,
          defaultValue: true,
          hasUserOverride: null,
        ),
      ],
    );
    final items = _field(
      id: 'f_items',
      path: const ['items'],
      title: '新增项列表',
      kind: HostSettingV2FieldKind.array,
      hasValue: false,
      writable: true,
      allowedOps: const ['set'],
      hasUserOverride: null,
      item: template,
      children: const [],
    );
    final fake = _FakeWriteDataSource(_view(fields: [items]));
    await _pump(tester, fake);
    final add = find.byKey(const ValueKey('host-settings-v2-structured-f_items-add'));
    await _reveal(tester, add);
    await tester.tap(add);
    await tester.pump();
    final titleInput = find.byKey(const ValueKey('host-settings-v2-structured-f_items-item-0-title-input'));
    final countInput = find.byKey(const ValueKey('host-settings-v2-structured-f_items-item-0-count-input'));
    final enabledSwitch = find.byKey(const ValueKey('host-settings-v2-structured-f_items-item-0-enabled-switch'));
    await _reveal(tester, titleInput);
    expect(tester.widget<TextField>(titleInput).controller!.text, 'default-title');
    expect(tester.widget<TextField>(countInput).controller!.text, '5');
    expect(tester.widget<Switch>(enabledSwitch).value, isTrue);
    await tester.enterText(countInput, '99');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    expect(fake.prepareCalls, 0, reason: '新增项约束越界应本地拦截');
    expect(find.byKey(const ValueKey('host-settings-v2-field-error-f_items')), findsOneWidget);
    await tester.enterText(countInput, '5');
    await tester.pump();
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final ops = (fake.mutateBodies.single['ops'] as List).cast<Map>();
    expect(ops.single['value'], [
      {'title': 'default-title', 'count': 5, 'enabled': true},
    ]);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T9 App complete=false 但存在安全可写字段：提示仅安全字段可修改，不禁写/不显示当前不可写', (tester) async {
    final fake = _FakeWriteDataSource(_view(
      complete: false,
      fields: [
        _field(id: 'f_title', path: const ['title'], value: 'x', writable: true),
        _field(
          id: 'f_secret',
          path: const ['secret'],
          value: 'hidden',
          writable: false,
          readable: false,
          role: 'secret',
        ),
      ],
    ));
    await _pump(tester, fake);
    expect(find.byKey(const ValueKey('host-settings-v2-detail-partial')), findsOneWidget);
    expect(find.textContaining('仅安全字段可修改'), findsOneWidget);
    expect(find.textContaining('当前不可写'), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-save')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  test('T10 模型：capabilities secretWrite/credentialWrite optedIn/secureTransport 解析', () {
    final caps = HostSettingV2Capabilities.fromJson({
      'ok': true,
      'contractVersion': 2,
      'epoch': 'e1',
      'policyVersion': 6,
      'features': {
        'dynamicRead': true,
        'scalarWrite': true,
        'structuredWrite': true,
        'secretWrite': true,
        'credentialWrite': false,
        'auditRead': false,
      },
      'reasons': {'credentialWrite': 'credentials-unavailable'},
      'secretWrite': {'optedIn': true, 'secureTransport': false, 'transport': 'insecure-opt-in'},
      'credentialWrite': {'optedIn': false, 'secureTransport': false, 'transport': 'insecure'},
      'limits': {'maxOps': 64, 'maxBodyBytes': 65536, 'maxDepth': 12},
      'host': {'dshVersion': '0.3.0', 'pluginVersion': '3.5.0'},
    });
    expect(caps.secretWrite, isTrue);
    expect(caps.credentialWrite, isFalse);
    expect(caps.secretWriteOptedIn, isTrue);
    expect(caps.secretWriteSecureTransport, isFalse);
    expect(caps.secretWriteTransport, 'insecure-opt-in');
    expect(caps.credentialWriteReason, 'credentials-unavailable');
    expect(caps.insecureSecretOptIn, isTrue);
  });

  testWidgets('T10 App config secret：LAN 明文 opt-in 强提示、密码输入每次为空、留空不写、确认后只写替换且不回显', (tester) async {
    const sentinel = 'SECRET-APP-SENTINEL-5566';
    final field = _field(
      id: 'f_api',
      path: const ['apiKey'],
      title: 'API 密钥',
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final fake = _FakeWriteDataSource(_view(fields: [field]));
    await _pump(
      tester,
      fake,
      caps: _caps(
        scalarWrite: false,
        structuredWrite: false,
        secretWrite: true,
        secretOptedIn: true,
        secretSecureTransport: false,
        secretTransport: 'insecure-opt-in',
      ),
    );
    expect(find.byKey(const ValueKey('host-settings-v2-secret-optin-banner')), findsOneWidget);
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    expect(tester.widget<TextField>(input).obscureText, isTrue);
    expect(tester.widget<TextField>(input).enableInteractiveSelection, isFalse);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-save')));
    await tester.pump();
    expect(fake.secretCalls, 0, reason: '留空不可写');
    await tester.enterText(input, sentinel);
    await tester.pump();
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsOneWidget);
    expect(find.byWidgetPredicate((widget) => widget is Text && (widget.data ?? '').contains(sentinel)), findsNothing, reason: '输入值不以明文出现在页面文本');
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.secretCalls, 1);
    final prepareBody = fake.secretBodies.single;
    expect(prepareBody['channel'], 'secret');
    expect((prepareBody['slot'] as Map)['op'], 'set');
    expect((prepareBody['slot'] as Map).containsKey('value'), isFalse, reason: 'preflight 不含密钥值');
    expect(find.byKey(const ValueKey('host-settings-v2-secret-confirm-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-secret-insecure-warning')), findsOneWidget);
    final confirmButton = find.byKey(const ValueKey('host-settings-v2-confirm-save'));
    expect(tester.widget<FilledButton>(confirmButton).onPressed, isNull, reason: '强确认前不可提交');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(confirmButton);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.secretCalls, 2);
    final executeBody = fake.secretBodies.last;
    expect((executeBody['slot'] as Map)['value'], sentinel);
    expect(executeBody['confirmation'], 'strong');
    expect(executeBody['ticket'], isNotEmpty);
    expect(fake.mutateCalls, 0, reason: 'secret 独立端点不混入通用 mutate');
    expect(fake.secretBodies.any((body) => body.toString().contains(sentinel) && !body.containsKey('ticket')), isFalse);
    expect(find.textContaining('密钥已更新'), findsOneWidget);
    final afterInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, afterInput);
    expect(tester.widget<TextField>(afterInput).controller!.text, isEmpty, reason: '成功后输入立即清空');
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 空白校验与能力关闭：纯空白本地拦截不发请求；secretWrite/credentialWrite=false 不显示密码/清除控件', (tester) async {
    final secret = _field(
      id: 'f_api',
      path: const ['apiKey'],
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final credential = _field(
      id: 'f_cred',
      path: const ['apiKeyEnv'],
      role: 'credential-ref',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final disabledFake = _FakeWriteDataSource(_view(fields: [secret, credential]));
    await _pump(tester, disabledFake, caps: _caps(secretWrite: false, credentialWrite: false));
    expect(find.byKey(const ValueKey('host-settings-v2-secret-input-f_api')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-secret-input-f_cred')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-secret-clear-f_api')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-save')), findsNothing);
    final enabledFake = _FakeWriteDataSource(_view(fields: [secret]));
    await _pump(tester, enabledFake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, '   ');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    expect(enabledFake.secretCalls, 0, reason: '纯空白不得发请求');
    expect(find.byKey(const ValueKey('host-settings-v2-field-error-f_api')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 清除独立确认：需勾选强确认并说明可能回落；确认后只发 unset 且清空输入', (tester) async {
    final field = _field(
      id: 'f_api',
      path: const ['apiKey'],
      title: 'API 密钥',
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final fake = _FakeWriteDataSource(_view(fields: [field]));
    await _pump(tester, fake, caps: _caps(secretWrite: true));
    final clear = find.byKey(const ValueKey('host-settings-v2-secret-clear-f_api'));
    await _reveal(tester, clear);
    await tester.tap(clear);
    await tester.pump();
    expect(find.byKey(const ValueKey('host-settings-v2-secret-clear-dialog')), findsOneWidget);
    expect(find.textContaining('回落'), findsWidgets);
    final confirm = find.byKey(const ValueKey('host-settings-v2-confirm-save'));
    expect(tester.widget<FilledButton>(confirm).onPressed, isNull);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(confirm);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.secretCalls, 2, reason: 'clear 预检+提交');
    expect((fake.secretBodies.first['slot'] as Map)['op'], 'unset');
    expect((fake.secretBodies.last['slot'] as Map)['op'], 'unset');
    expect(fake.secretBodies.last['confirmation'], 'strong');
    expect(find.textContaining('可能回落'), findsOneWidget);
    expect(fake.mutateCalls, 0);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App credential-ref：只写替换/清除独立确认、清除后仍可能已配置提示、不显示 ref/值', (tester) async {
    const sentinel = 'CRED-APP-SENTINEL-9988';
    final field = _field(
      id: 'f_search_ref',
      path: const ['searchApiKeyEnv'],
      title: '搜索 API 凭据',
      role: 'credential-ref',
      hasValue: false,
      value: null,
      writable: true,
      configured: null,
      allowedOps: const ['set', 'unset'],
    );
    final fake = _FakeWriteDataSource(_view(fields: [field]));
    fake.credentialHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      final slot = body['slot'] as Map;
      if (slot['op'] == 'unset') {
        return {
          'ok': true,
          'contractVersion': 2,
          'requestId': body['requestId'],
          'result': 'applied',
          'fieldId': slot['fieldId'],
          'revision': 3,
          'configured': true,
          'effect': 'managedRemoved',
          'fallbackRemaining': true,
        };
      }
      return {
        'ok': true,
        'contractVersion': 2,
        'requestId': body['requestId'],
        'result': 'applied',
        'fieldId': slot['fieldId'],
        'revision': 3,
        'configured': true,
        'effect': 'replaced',
      };
    };
    await _pump(tester, fake, caps: _caps(credentialWrite: true));
    expect(find.text('未知'), findsOneWidget, reason: 'configured=null 显示未知状态');
    expect(find.byKey(const ValueKey('host-settings-v2-secret-clear-f_search_ref')), findsOneWidget, reason: '清除入口按 allowedOps/可写状态显示，不以 configured==true 为唯一门禁');
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_search_ref'));
    await _reveal(tester, input);
    expect(tester.widget<TextField>(input).obscureText, isTrue);
    await tester.enterText(input, sentinel);
    await tester.pump();
    expect(find.byWidgetPredicate((widget) => widget is Text && (widget.data ?? '').contains(sentinel)), findsNothing);
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.credentialCalls, 1);
    expect(fake.credentialBodies.single['channel'], 'credential');
    expect((fake.credentialBodies.single['slot'] as Map).containsKey('value'), isFalse);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.credentialCalls, 2);
    expect((fake.credentialBodies.last['slot'] as Map)['value'], sentinel);
    expect(find.textContaining('凭据已更新'), findsOneWidget);
    expect(fake.secretCalls, 0);
    // 清除：独立确认 + 结果可能仍 configured=true
    final clear = find.byKey(const ValueKey('host-settings-v2-secret-clear-f_search_ref'));
    await _reveal(tester, clear);
    await tester.tap(clear);
    await tester.pump();
    expect(find.byKey(const ValueKey('host-settings-v2-secret-clear-dialog')), findsOneWidget);
    expect(find.textContaining('环境变量或其他回退来源不会被删除'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.credentialCalls, 4);
    expect((fake.credentialBodies.last['slot'] as Map)['op'], 'unset');
    expect(find.textContaining('可能仍由环境变量或其他回退来源提供'), findsOneWidget);
    expect(find.byWidgetPredicate((widget) => widget is Text && (widget.data ?? '').contains(sentinel)), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 密钥接口拒绝/错误：字段错误显示、输入清空、不回显密钥', (tester) async {
    const sentinel = 'SECRET-FAIL-SENTINEL-1122';
    final field = _field(
      id: 'f_api',
      path: const ['apiKey'],
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final fake = _FakeWriteDataSource(_view(fields: [field]));
    var calls = 0;
    fake.secretHandler = (body) async {
      calls += 1;
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      throw ApiException(
        'rejected',
        status: 403,
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'policy-denied',
          'requestId': body['requestId'],
          'fieldErrors': [
            {'fieldId': 'f_api', 'code': 'credential-not-managed'},
          ],
        },
      );
    };
    await _pump(tester, fake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, sentinel);
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(calls, 2);
    expect(find.byKey(const ValueKey('host-settings-v2-field-error-f_api')), findsOneWidget);
    expect(find.byWidgetPredicate((widget) => widget is Text && (widget.data ?? '').contains(sentinel)), findsNothing);
    final afterInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, afterInput);
    expect(tester.widget<TextField>(afterInput).controller!.text, isEmpty);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 320dp + 2.0x + 深色：opt-in 风险横幅与密钥/凭据控件不溢出', (tester) async {
    final fields = [
      _field(
        id: 'f_api',
        path: const ['apiKey'],
        title: 'API 密钥',
        role: 'secret',
        hasValue: false,
        value: null,
        writable: true,
        configured: true,
        allowedOps: const ['set', 'unset'],
      ),
      _field(
        id: 'f_cred',
        path: const ['searchApiKeyEnv'],
        title: '搜索 API 凭据',
        role: 'credential-ref',
        hasValue: false,
        value: null,
        writable: true,
        configured: true,
        allowedOps: const ['set', 'unset'],
      ),
    ];
    final fake = _FakeWriteDataSource(_view(fields: fields));
    await _pump(
      tester,
      fake,
      caps: _caps(
        secretWrite: true,
        credentialWrite: true,
        secretOptedIn: true,
        secretSecureTransport: false,
        secretTransport: 'insecure-opt-in',
      ),
      size: const Size(320, 760),
      textScaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
    );
    await tester.drag(find.byType(ListView), const Offset(0, -1400));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'), skipOffstage: false),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('host-settings-v2-secret-clear-f_cred'), skipOffstage: false),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 刷新/重载清空密钥草稿：输入密钥后刷新，保存不发请求/不写旧值', (tester) async {
    const stale = 'STALE-SECRET-AFTER-REFRESH';
    final field = _field(
      id: 'f_api',
      path: const ['apiKey'],
      title: 'API 密钥',
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final fake = _FakeWriteDataSource(_view(fields: [field]));
    await _pump(tester, fake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, stale);
    await tester.pump();
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsOneWidget);
    fake.capsHandler = () => _caps(secretWrite: true);
    final refresh = find.byKey(const ValueKey('host-settings-v2-detail-refresh'));
    await _reveal(tester, refresh);
    await tester.tap(refresh);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsNothing);
    final afterInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, afterInput);
    expect(tester.widget<TextField>(afterInput).controller!.text, isEmpty, reason: '刷新后旧密钥输入被清空');
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    if (save.evaluate().isNotEmpty) {
      await _reveal(tester, save);
      await tester.tap(save);
      await tester.pump();
    }
    expect(fake.secretCalls, 0, reason: '刷新后不得再提交旧密钥草稿');
    expect(fake.secretBodies, isEmpty);
    expect(find.byWidgetPredicate((widget) => widget is Text && (widget.data ?? '').contains(stale)), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 503 终态：audit-unavailable+applied 清输入/提示已生效/刷新/关闭写；outcome-unknown 禁重复提交', (tester) async {
    HostSettingV2Field secretField() => _field(
          id: 'f_api',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          hasValue: false,
          value: null,
          writable: true,
          configured: true,
          allowedOps: const ['set', 'unset'],
        );
    // 1) 审计终态落盘失败（已生效）
    final auditFake = _FakeWriteDataSource(_view(fields: [secretField()]));
    auditFake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      throw ApiException(
        'audit failed',
        status: 503,
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'audit-unavailable',
          'requestId': body['requestId'],
          'result': 'applied',
          'refreshRequired': true,
        },
      );
    };
    await _pump(tester, auditFake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, 'AUDIT-TERMINAL-SECRET');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.textContaining('已生效'), findsOneWidget, reason: '审计终态失败须提示已生效');
    expect(find.textContaining('后续写入已关闭'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsNothing);
    expect(
      find.byWidgetPredicate((widget) => widget is EditableText && widget.controller.text.isNotEmpty),
      findsNothing,
      reason: '审计终态失败后不保留任何密钥输入',
    );
    expect(find.textContaining('AUDIT-TERMINAL-SECRET'), findsNothing);
    expect(auditFake.describeCalls, greaterThanOrEqualTo(2), reason: '已生效后应刷新视图');
    expect(tester.widget<FilledButton>(save).onPressed, isNull, reason: '审计异常后关闭后续写');
    await tester.tap(save);
    await tester.pump();
    expect(auditFake.secretCalls, 2, reason: '关闭写后不得重复提交');
    // 2) outcome-unknown（结构化 503）
    final unknownFake = _FakeWriteDataSource(_view(fields: [secretField()]));
    unknownFake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      throw ApiException(
        'outcome unknown',
        status: 503,
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'outcome-unknown',
          'requestId': body['requestId'],
          'result': 'unknown',
        },
      );
    };
    await _pump(tester, unknownFake, caps: _caps(secretWrite: true));
    final input2 = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input2);
    await tester.enterText(input2, 'UNKNOWN-SECRET');
    await tester.pump();
    final save2 = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save2);
    await tester.tap(save2);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-outcome-unknown')), findsOneWidget);
    expect(unknownFake.describeCalls, greaterThanOrEqualTo(2), reason: '密钥未知结果也必须自动重读并重建基线');
    expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsNothing);
    expect(
      find.byWidgetPredicate((widget) => widget is EditableText && widget.controller.text.isNotEmpty),
      findsNothing,
      reason: 'outcome-unknown 后清空密钥输入',
    );
    expect(find.textContaining('UNKNOWN-SECRET'), findsNothing);
    expect(tester.widget<FilledButton>(save2).onPressed, isNull, reason: 'outcome-unknown 后禁止重复提交');
    await tester.tap(save2);
    await tester.pump();
    expect(unknownFake.secretCalls, 2);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 多密钥槽位：一次仅允许编辑一个槽位，其它禁用并提示；保存成功后解锁', (tester) async {
    final first = _field(
      id: 'f_api1',
      path: const ['apiKey'],
      title: 'API 密钥',
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final second = _field(
      id: 'f_api2',
      path: const ['backupKey'],
      title: '备用密钥',
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final fake = _FakeWriteDataSource(_view(fields: [first, second]));
    await _pump(tester, fake, caps: _caps(secretWrite: true));
    final input1 = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api1'));
    final input2 = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api2'));
    await _reveal(tester, input1);
    await tester.enterText(input1, 'FIRST-SLOT-SECRET');
    await tester.pump();
    await _reveal(tester, input2);
    expect(tester.widget<TextField>(input2).enabled, isFalse, reason: '其它密钥槽位应禁用');
    expect(find.byKey(const ValueKey('host-settings-v2-secret-single-slot-f_api2')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api2')), findsNothing);
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.secretBodies.where((body) => body.containsKey('ticket')).length, 1);
    expect((fake.secretBodies.last['slot'] as Map)['value'], 'FIRST-SLOT-SECRET');
    await _reveal(tester, input2);
    expect(tester.widget<TextField>(input2).enabled, isTrue, reason: '保存成功后其它槽位恢复可编辑');
    expect(find.byKey(const ValueKey('host-settings-v2-secret-single-slot-f_api2')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T10 App 冲突重载/重握手清空密钥草稿：不得重放旧密钥', (tester) async {
    HostSettingV2Field secretField() => _field(
          id: 'f_api',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          hasValue: false,
          value: null,
          writable: true,
          configured: true,
          allowedOps: const ['set', 'unset'],
        );
    // revision-conflict → 重新加载
    final conflictFake = _FakeWriteDataSource(_view(fields: [secretField()]));
    conflictFake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      conflictFake.view = _view(revision: 4, fields: [secretField()]);
      throw ApiException(
        'revision-conflict',
        status: 409,
        code: 'revision-conflict',
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'revision-conflict',
          'requestId': body['requestId'],
          'latestRevision': 4,
        },
      );
    };
    await _pump(tester, conflictFake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, 'CONFLICT-SECRET');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    final conflictInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, conflictInput);
    expect(tester.widget<TextField>(conflictInput).controller!.text, isEmpty, reason: '冲突弹层出现前已清空密钥输入');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsNothing);
    final reloadedInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, reloadedInput);
    expect(tester.widget<TextField>(reloadedInput).controller!.text, isEmpty);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-save')));
    await tester.pump();
    expect(conflictFake.secretCalls, 2, reason: '冲突重载后不得自动重放旧密钥');
    // epoch-changed → 重新握手后重基
    final epochFake = _FakeWriteDataSource(_view(fields: [secretField()]));
    epochFake.capsHandler = () => _caps(epoch: 'epoch-2', secretWrite: true);
    epochFake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      epochFake.view = _view(epoch: 'epoch-2', revision: 4, fields: [secretField()]);
      throw ApiException(
        'epoch-changed',
        status: 409,
        code: 'epoch-changed',
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'epoch-changed',
          'requestId': body['requestId'],
        },
      );
    };
    await _pump(tester, epochFake, caps: _caps(secretWrite: true));
    final eInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, eInput);
    await tester.enterText(eInput, 'EPOCH-SECRET');
    await tester.pump();
    final eSave = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, eSave);
    await tester.tap(eSave);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(epochFake.capsCalls, greaterThanOrEqualTo(1), reason: 'epoch-changed 必须重新握手 capabilities');
    expect(find.byKey(const ValueKey('host-settings-v2-secret-draft-f_api')), findsNothing);
    final eAfter = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, eAfter);
    expect(tester.widget<TextField>(eAfter).controller!.text, isEmpty);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-save')));
    await tester.pump();
    expect(epochFake.secretCalls, 2);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 G3 保存条固定在安全区底部并随键盘上移；不位于滚动列表内', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    await _pump(
      tester,
      fake,
      size: const Size(320, 640),
      textScaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
      viewInsets: const EdgeInsets.only(bottom: 220),
    );
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'keyboard-draft');
    await tester.pump();
    final bar = find.byKey(const ValueKey('host-settings-v2-write-bar'));
    expect(bar, findsOneWidget);
    expect(find.ancestor(of: bar, matching: find.byType(Scrollable)), findsNothing, reason: '保存条固定在列表滚动区之外');
    expect(find.ancestor(of: bar, matching: find.byType(SafeArea)), findsWidgets, reason: '保存条处于安全区');
    final rect = tester.getRect(bar);
    expect(rect.bottom <= 640 - 220 + 2, isTrue, reason: '键盘 220dp 弹起时保存条必须位于键盘上方：${rect.bottom}');
    expect(find.text('1 项未保存'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-discard')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 G4 diff 确认：目标电脑/DSH/生效说明/标题与敏感按钮文案对齐', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'confirm-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    expect(find.text('确认修改 1 项设置'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-target')), findsOneWidget);
    expect(find.textContaining('目标电脑'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-effect')), findsOneWidget);
    expect(find.textContaining('保存后立即生效'), findsOneWidget);
    expect(find.text('我已了解风险，仍要修改'), findsOneWidget);
    expect(find.text('确认修改敏感设置'), findsOneWidget);
    expect(find.text('确认保存'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.mutateCalls, 1);
    expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsOneWidget);
  });

  testWidgets('T12 G5 409 弹层：逐字段电脑端当前 vs 我的草稿、密钥已清空提示、动作顺序与重载放弃确认', (tester) async {
    final titleField = _field(
      id: 'f_title',
      path: const ['title'],
      title: '标题',
      value: 'old-title',
      constraints: const {'minLength': 1, 'maxLength': 40},
      hasUserOverride: true,
    );
    final secretField = _field(
      id: 'f_secret',
      path: const ['apiKey'],
      title: 'API 密钥',
      role: 'secret',
      value: null,
      hasValue: false,
      writable: true,
      hasUserOverride: null,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final fake = _FakeWriteDataSource(_view(fields: [titleField, secretField]));
    var conflictView = _view(
      revision: 4,
      fields: [
        _field(
          id: 'f_title_r4',
          path: const ['title'],
          title: '标题',
          value: 'server-title-latest',
          constraints: const {'minLength': 1, 'maxLength': 40},
          hasUserOverride: true,
        ),
        _field(
          id: 'f_secret_r4',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          value: null,
          hasValue: false,
          writable: true,
          hasUserOverride: null,
          configured: true,
          allowedOps: const ['set', 'unset'],
        ),
      ],
    );
    fake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      fake.view = conflictView;
      throw ApiException(
        'revision-conflict',
        status: 409,
        code: 'revision-conflict',
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'revision-conflict',
          'requestId': body['requestId'],
          'latestRevision': 4,
        },
      );
    };
    await _pump(tester, fake, caps: _caps(secretWrite: true));
    final titleInput = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, titleInput);
    await tester.enterText(titleInput, 'my-conflict-draft');
    await tester.pump();
    final secretInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_secret'));
    await _reveal(tester, secretInput);
    await tester.enterText(secretInput, 'CONFLICT-SECRET-X');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    expect(find.text('电脑端设置已更新'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-field-0')), findsOneWidget);
    expect(find.textContaining('电脑端当前：server-title-latest'), findsOneWidget);
    expect(find.textContaining('我的草稿：my-conflict-draft'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-secret-cleared')), findsOneWidget);
    expect(find.textContaining('密钥输入已清空，需要重新输入'), findsOneWidget);
    expect(find.text('重新加载'), findsOneWidget);
    expect(find.text('保留草稿'), findsOneWidget);
    expect(find.text('用我的草稿覆盖'), findsOneWidget);
    expect(find.text('显式覆盖'), findsNothing);
    // 动作顺序：重新加载 → 保留草稿 → 用我的草稿覆盖
    final reloadX = tester.getTopLeft(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    final keepX = tester.getTopLeft(find.byKey(const ValueKey('host-settings-v2-conflict-keep')));
    final overwriteX = tester.getTopLeft(find.byKey(const ValueKey('host-settings-v2-conflict-overwrite')));
    expect(reloadX.dy <= keepX.dy || reloadX.dx < keepX.dx, isTrue);
    expect(keepX.dy <= overwriteX.dy || keepX.dx < overwriteX.dx, isTrue);
    // 重新加载需放弃确认；取消回到冲突弹层
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsOneWidget);
    expect(find.textContaining('放弃未保存的修改并加载最新值'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard-cancel')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget, reason: '取消放弃后回到冲突弹层');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard-confirm')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsNothing);
    final afterTitle = find.byKey(const ValueKey('host-settings-v2-edit-f_title_r4'));
    await _reveal(tester, afterTitle);
    expect(tester.widget<TextField>(afterTitle).controller!.text, 'server-title-latest');
    expect(find.textContaining('1 项未保存'), findsNothing, reason: '重新加载丢弃全部草稿');
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 G6 未知结果自动重读：草稿与当前值一致时提示无法确认成功、不显示已保存、清草稿', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async => throw ApiException('network dropped', status: null);
    var describeCalls = 0;
    fake.describeHandler = (ns) async {
      describeCalls += 1;
      if (describeCalls == 1) return _view();
      return _view(
        revision: 4,
        fields: _editableFields(titleValue: 'unknown-same-draft'),
      );
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'unknown-same-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.mutateCalls, 1, reason: '未知结果不得自动重试');
    expect(fake.describeCalls, greaterThanOrEqualTo(2), reason: '未知结果必须自动重读当前值');
    expect(find.byKey(const ValueKey('host-settings-v2-outcome-unknown')), findsOneWidget);
    expect(find.textContaining('当前值与你的草稿一致，但无法确认本次保存成功'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-notice')), findsNothing, reason: '未知结果绝不显示已保存');
    expect(find.text('已保存'), findsNothing);
    expect(find.textContaining('项未保存'), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-discard')), findsNothing);
    expect(tester.widget<FilledButton>(find.byKey(const ValueKey('host-settings-v2-save'))).onPressed, isNull);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 G6 未知结果当前值与草稿不同：保留差异草稿、不自动重试；密钥未知清输入并自动重读', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async => throw ApiException('network dropped', status: null);
    fake.describeHandler = (ns) async => _view(
      revision: 4,
      fields: _editableFields(titleValue: 'server-other-value'),
    );
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'unknown-different-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(fake.mutateCalls, 1);
    expect(fake.describeCalls, greaterThanOrEqualTo(2));
    expect(find.textContaining('写入结果未知'), findsOneWidget);
    expect(find.textContaining('当前值与你的草稿一致'), findsNothing);
    expect(find.textContaining('1 项未保存'), findsOneWidget, reason: '当前值仍与用户期望不同的普通草稿保留');
    await _reveal(tester, find.byKey(const ValueKey('host-settings-v2-edit-f_title')));
    expect(find.text('unknown-different-draft'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 G3/G5 放弃草稿：保存条放弃与返回均需确认；取消继续编辑、确认清空草稿', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'discard-me');
    await tester.pump();
    expect(find.byKey(const ValueKey('host-settings-v2-write-bar')), findsOneWidget);
    expect(find.text('1 项未保存'), findsOneWidget);
    // 保存条放弃 → 取消保留
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsOneWidget);
    expect(find.text('继续编辑'), findsOneWidget);
    expect(find.text('放弃修改'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard-cancel')));
    await tester.pumpAndSettle();
    expect(find.text('discard-me'), findsOneWidget);
    // 返回也需确认；取消仍留在详情并保留草稿
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-detail-back')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard-cancel')));
    await tester.pumpAndSettle();
    expect(find.text('discard-me'), findsOneWidget);
    // 保存条放弃 → 确认清空草稿并恢复当前值
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard-confirm')));
    await tester.pumpAndSettle();
    expect(find.textContaining('项未保存'), findsNothing);
    expect(find.byKey(const ValueKey('host-settings-v2-discard')), findsNothing);
    final after = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, after);
    expect(tester.widget<TextField>(after).controller!.text, 'old-title');
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P1 风险码本地化：diff/敏感确认不直出内部码、未知码回落通用文案', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.prepareHandler = (body) async => _prepared(
          revision: 3,
          riskReasons: const [
            'thirdPartyUnclassified',
            'packageUnverified',
            'writeIdentityUnproven',
            'credentialRef',
            'unsetOverride',
            'insecureTransport',
            'mysteryRisk',
          ],
        );
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'risk-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    final riskText = tester.widget<Text>(find.byKey(const ValueKey('host-settings-v2-confirm-risk'))).data!;
    expect(riskText, contains('未知第三方设置，按敏感处理'));
    expect(riskText, contains('插件来源/包未验证，按敏感处理'));
    expect(riskText, contains('写入身份/归属未能验证，按敏感处理'));
    expect(riskText, contains('凭据引用仅按受管映射写入'));
    expect(riskText, contains('恢复继承/移除覆盖可能回落到继承或其他来源'));
    expect(riskText, contains('当前为局域网明文传输，可能被窃听'));
    expect(riskText, contains('存在未列明的敏感风险，已按敏感处理'));
    for (final raw in ['thirdPartyUnclassified', 'packageUnverified', 'writeIdentityUnproven', 'credentialRef', 'unsetOverride', 'insecureTransport', 'mysteryRisk']) {
      expect(riskText.contains(raw), isFalse, reason: '不得直出内部风险码 $raw');
    }
    expect(find.textContaining('thirdPartyUnclassified'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-cancel')));
    await tester.pumpAndSettle();

    final secret = _field(
      id: 'f_api',
      path: const ['apiKey'],
      title: 'API 密钥',
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final secretFake = _FakeWriteDataSource(_view(fields: [secret]));
    secretFake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) {
        return _prepared(revision: 3, riskReasons: const ['secret', 'insecureTransport', 'mysterySecretRisk']);
      }
      return _prepared(revision: 3);
    };
    await _pump(tester, secretFake, caps: _caps(secretWrite: true));
    final secretInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, secretInput);
    await tester.enterText(secretInput, 'RISK-SECRET-VALUE');
    await tester.pump();
    final secretSave = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, secretSave);
    await tester.tap(secretSave);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-secret-confirm-dialog')), findsOneWidget);
    final secretRisk = tester.widget<Text>(find.byKey(const ValueKey('host-settings-v2-secret-confirm-risk'))).data!;
    expect(secretRisk, contains('密钥/凭据字段只写不回显'));
    expect(secretRisk, contains('当前为局域网明文传输，可能被窃听'));
    expect(secretRisk, contains('存在未列明的敏感风险，已按敏感处理'));
    for (final raw in ['secret', 'insecureTransport', 'mysterySecretRisk']) {
      expect(secretRisk.contains(raw), isFalse, reason: '敏感确认不得直出内部风险码 $raw');
    }
    final effect = tester.widget<Text>(find.byKey(const ValueKey('host-settings-v2-secret-confirm-effect'))).data!;
    expect(effect, contains('保存后立即生效'));
    expect(secretRisk.contains('RISK-SECRET-VALUE'), isFalse);
    expect(find.textContaining('RISK-SECRET-VALUE'), findsOneWidget, reason: '仅密码输入框自身持有内存草稿，确认弹层不得复制显示');
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P1 非 live applies 本地化只读：不承诺立即生效、禁止通用写、不直出内部码', (tester) async {
    for (final applies in ['reloadPlugin', 'restartHost', 'reconnect', 'unknown']) {
      final fake = _FakeWriteDataSource(_view(applies: applies));
      await _pump(tester, fake);
      expect(find.byKey(const ValueKey('host-settings-v2-applies-readonly')), findsOneWidget, reason: '$applies 只读提示');
      expect(find.textContaining(applies), findsNothing, reason: '不得直出 applies 内部码');
      final bannerText = tester.widget<Text>(find.descendant(
        of: find.byKey(const ValueKey('host-settings-v2-applies-readonly')),
        matching: find.byType(Text),
      )).data!;
      expect(bannerText, contains('手机端暂不提供修改'));
      if (applies == 'reloadPlugin') expect(bannerText, contains('重新加载插件'));
      if (applies == 'restartHost') expect(bannerText, contains('重启电脑端'));
      if (applies == 'reconnect') expect(bannerText, contains('重新连接'));
      if (applies == 'unknown') expect(bannerText, contains('生效方式未知'));
      expect(find.byKey(const ValueKey('host-settings-v2-edit-f_title')), findsNothing, reason: '非 live 不显示编辑控件');
      expect(find.byKey(const ValueKey('host-settings-v2-save')), findsNothing, reason: '非 live 不显示保存条');
      expect(find.text('仅电脑端'), findsWidgets);
      expect(find.text('只读'), findsWidgets);
      expect(find.text('可修改'), findsNothing, reason: '非 live 字段卡不得显示可修改');
      expect(find.text('敏感 · 需强确认'), findsNothing, reason: '非 live 字段卡不得显示敏感需强确认');
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('T12 复核 P2 自动重读中系统返回提示保存尚未结束并保留页面', (tester) async {
    HostSettingV2Field secretField() => _field(
          id: 'f_api',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          hasValue: false,
          value: null,
          writable: true,
          configured: true,
          allowedOps: const ['set', 'unset'],
        );
    final fake = _FakeWriteDataSource(_view(fields: [secretField()]));
    final reread = Completer<HostSettingV2View>();
    var describeCalls = 0;
    fake.describeHandler = (ns) {
      describeCalls += 1;
      if (describeCalls <= 1) return Future.value(fake.view);
      return reread.future;
    };
    fake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      throw ApiException(
        'outcome unknown',
        status: 503,
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'outcome-unknown',
          'requestId': body['requestId'],
          'result': 'unknown',
        },
      );
    };
    await _pump(tester, fake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, 'AUTO-REREAD-SECRET');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-outcome-unknown')), findsOneWidget);
    expect(describeCalls, greaterThanOrEqualTo(2));
    await tester.binding.handlePopRoute();
    await tester.pump();
    expect(find.textContaining('保存尚未结束，请等待结果后再返回'), findsOneWidget, reason: '自动重读期间系统返回不得绕过提示');
    expect(find.byKey(const ValueKey('host-settings-v2-outcome-unknown')), findsOneWidget, reason: '页面应保留等待自动重读');
    reread.complete(fake.view);
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P2 密钥 409 预读期间保持 saving，页面不可重入', (tester) async {
    HostSettingV2Field secretField() => _field(
          id: 'f_api',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          hasValue: false,
          value: null,
          writable: true,
          configured: true,
          allowedOps: const ['set', 'unset'],
        );
    final fake = _FakeWriteDataSource(_view(fields: [secretField()]));
    final prefetch = Completer<HostSettingV2View>();
    var describeCalls = 0;
    fake.describeHandler = (ns) {
      describeCalls += 1;
      if (describeCalls <= 1) return Future.value(fake.view);
      return prefetch.future;
    };
    fake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) {
        throw ApiException(
          'conflict',
          status: 409,
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'revision-conflict',
            'requestId': body['requestId'],
            'latestRevision': 4,
          },
        );
      }
      return _prepared(revision: 4);
    };
    await _pump(tester, fake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, 'SECRET-CONFLICT-DRAFT');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(describeCalls, greaterThanOrEqualTo(2), reason: '冲突无 view 时必须先重读');
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsNothing, reason: '重读期间不弹冲突');
    await tester.binding.handlePopRoute();
    await tester.pump();
    expect(find.textContaining('保存尚未结束，请等待结果后再返回'), findsOneWidget, reason: '预读期间仍处于保存中，不得重入/返回');
    final conflictView = _view(revision: 4, fields: [secretField()]);
    prefetch.complete(conflictView);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P2 409 无 view 先重读：延迟重读期间不弹冲突；失败显示 reload-failed 不标旧值', (tester) async {
    final conflictView = _view(
      revision: 4,
      fields: _editableFields(titleValue: 'server-latest-title'),
    );
    final fake = _FakeWriteDataSource(_view());
    final completer = Completer<HostSettingV2View>();
    fake.mutateHandler = (body) async => throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'revision-conflict',
            'requestId': body['requestId'],
            'latestRevision': 4,
          },
        );
    var describeCalls = 0;
    fake.describeHandler = (ns) {
      describeCalls += 1;
      if (describeCalls == 1) return Future.value(_view());
      return completer.future;
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'my-heavy-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsNothing, reason: '重读完成前不得用旧 _view 弹冲突');
    completer.complete(conflictView);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    expect(find.textContaining('电脑端当前：server-latest-title'), findsOneWidget);
    expect(find.textContaining('电脑端当前：old-title'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-keep')));
    await tester.pumpAndSettle();

    // 重读失败：显示 reload-failed，不弹冲突、不把旧值标成电脑端当前
    final failFake = _FakeWriteDataSource(_view());
    var failDescribes = 0;
    failFake.mutateHandler = (body) async => throw ApiException(
          'revision-conflict',
          status: 409,
          code: 'revision-conflict',
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'revision-conflict',
            'requestId': body['requestId'],
            'latestRevision': 4,
          },
        );
    failFake.describeHandler = (ns) async {
      failDescribes += 1;
      if (failDescribes == 1) return _view();
      throw ApiException('network down', status: null);
    };
    await _pump(tester, failFake);
    final fEditor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, fEditor);
    await tester.enterText(fEditor, 'fail-draft');
    await tester.pump();
    final fSave = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, fSave);
    await tester.tap(fSave);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsNothing);
    expect(find.textContaining('电脑端当前：old-title'), findsNothing);
    expect(find.textContaining('重新加载最新设置失败，草稿已保留'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P2/P3 仅密钥冲突：覆盖禁用并提示重输；重载不再要求放弃确认', (tester) async {
    HostSettingV2Field secretField() => _field(
          id: 'f_api',
          path: const ['apiKey'],
          title: 'API 密钥',
          role: 'secret',
          hasValue: false,
          value: null,
          writable: true,
          configured: true,
          allowedOps: const ['set', 'unset'],
        );
    final conflictFake = _FakeWriteDataSource(_view(fields: [secretField()]));
    conflictFake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) return _prepared(revision: 3);
      conflictFake.view = _view(revision: 4, fields: [secretField()]);
      throw ApiException(
        'revision-conflict',
        status: 409,
        code: 'revision-conflict',
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'revision-conflict',
          'requestId': body['requestId'],
          'latestRevision': 4,
        },
      );
    };
    await _pump(tester, conflictFake, caps: _caps(secretWrite: true));
    final input = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, input);
    await tester.enterText(input, 'ONLY-SECRET-DRAFT');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-field-0')), findsOneWidget, reason: '密钥草稿分支可达并显示当前 vs 草稿');
    expect(find.textContaining('电脑端当前：已设置'), findsOneWidget);
    expect(find.textContaining('我的草稿：替换密钥（输入已清空，需重新输入）'), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-secret-cleared')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-overwrite-hint')), findsOneWidget);
    expect(find.textContaining('密钥输入已清空，需要重新输入后才能覆盖'), findsOneWidget);
    final overwrite = tester.widget<FilledButton>(find.byKey(const ValueKey('host-settings-v2-conflict-overwrite')));
    expect(overwrite.onPressed, isNull, reason: '仅密钥草稿时覆盖禁用并提示重输');
    final conflictInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    await _reveal(tester, conflictInput);
    expect(tester.widget<TextField>(conflictInput).controller!.text, isEmpty);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsNothing, reason: '密钥已清空时重载无需重复放弃确认');
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsNothing);
    expect(conflictFake.secretCalls, 2, reason: '不得重放旧密钥');
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P2 竞态：自动重读中禁用刷新；手动刷新返回前新编辑不被旧响应覆盖', (tester) async {
    // 1) 自动重读 Completer 延迟：刷新按钮禁用，完成后才应用
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async => throw ApiException('network dropped', status: null);
    final autoCompleter = Completer<HostSettingV2View>();
    var autoDescribes = 0;
    fake.describeHandler = (ns) {
      autoDescribes += 1;
      if (autoDescribes == 1) return Future.value(_view());
      return autoCompleter.future;
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'auto-race-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final refreshButton = find.byKey(const ValueKey('host-settings-v2-detail-refresh'));
    expect(refreshButton, findsOneWidget);
    expect(tester.widget<IconButton>(refreshButton).onPressed, isNull, reason: '自动重读中禁用刷新');
    autoCompleter.complete(_view(
      revision: 4,
      fields: _editableFields(titleValue: 'auto-race-draft'),
    ));
    await tester.pumpAndSettle();
    expect(find.textContaining('当前值与你的草稿一致，但无法确认本次保存成功'), findsOneWidget);
    expect(tester.widget<IconButton>(refreshButton).onPressed, isNotNull, reason: '自动重读完成后恢复刷新');
    expect(find.textContaining('项未保存'), findsNothing);

    // 2) 手动刷新延迟期间新编辑：刷新响应必须被 generation 丢弃，不覆盖新草稿/基线
    final refreshFake = _FakeWriteDataSource(_view());
    final refreshCompleter = Completer<HostSettingV2View>();
    var refreshDescribes = 0;
    refreshFake.describeHandler = (ns) {
      refreshDescribes += 1;
      if (refreshDescribes == 1) return Future.value(_view());
      return refreshCompleter.future;
    };
    await _pump(tester, refreshFake);
    final rEditor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, rEditor);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-detail-refresh')));
    await tester.pump();
    await tester.enterText(rEditor, 'edit-during-refresh');
    await tester.pump();
    refreshCompleter.complete(_view(
      revision: 4,
      fields: _editableFields(titleValue: 'server-refresh-value'),
    ));
    await tester.pumpAndSettle();
    expect(find.text('edit-during-refresh'), findsOneWidget, reason: '刷新前新编辑的草稿不被旧刷新响应覆盖');
    expect(find.text('server-refresh-value'), findsNothing);
    expect(find.textContaining('1 项未保存'), findsOneWidget);
    expect(tester.widget<IconButton>(find.byKey(const ValueKey('host-settings-v2-detail-refresh'))).onPressed, isNotNull);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P2 自动重读 epoch 变化：丢弃新视图并显示重新加载失败，不标已自动重读', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async => throw ApiException('network dropped', status: null);
    final reread = Completer<HostSettingV2View>();
    var describeCalls = 0;
    fake.describeHandler = (ns) {
      describeCalls += 1;
      if (describeCalls <= 1) return Future.value(_view());
      return reread.future;
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'epoch-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    reread.complete(_view(
      epoch: 'epoch-2',
      revision: 4,
      fields: _editableFields(titleValue: 'server-epoch2-value'),
    ));
    await tester.pumpAndSettle();
    final banner = tester.widget<Text>(find.descendant(
      of: find.byKey(const ValueKey('host-settings-v2-outcome-unknown')),
      matching: find.byType(Text),
    ).first).data!;
    expect(banner, contains('自动重新读取电脑端设置失败'), reason: 'epoch 变化必须显示重新加载失败');
    expect(banner, isNot(contains('已自动重新读取电脑端设置')), reason: '不得谎称已自动重读');
    expect(find.text('server-epoch2-value'), findsNothing, reason: '不同 epoch 视图不得应用');
    expect(find.text('epoch-draft'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P2 自动重读请求失败：显示重新加载失败，不谎称已重读，禁写且不重试', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async => throw ApiException('network dropped', status: null);
    var describeCalls = 0;
    fake.describeHandler = (ns) async {
      describeCalls += 1;
      if (describeCalls <= 1) return _view();
      throw ApiException('network dropped', status: null);
    };
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'reread-failed-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final banner = tester.widget<Text>(find.descendant(
      of: find.byKey(const ValueKey('host-settings-v2-outcome-unknown')),
      matching: find.byType(Text),
    ).first).data!;
    expect(banner, contains('自动重新读取电脑端设置失败'));
    expect(banner, isNot(contains('已自动重新读取电脑端设置')));
    expect(find.text('reread-failed-draft'), findsOneWidget, reason: '回读失败保留草稿');
    expect(tester.widget<FilledButton>(save).onPressed, isNull, reason: '未知结果后禁止重复保存');
    expect(fake.mutateCalls, 1, reason: '不得自动重试写入');
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P2/P3 保存中返回提示“保存尚未结束”；系统返回有草稿弹放弃确认', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    final prepareCompleter = Completer<Map<String, dynamic>>();
    fake.prepareHandler = (body) => prepareCompleter.future;
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'saving-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.binding.handlePopRoute();
    await tester.pump();
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsNothing);
    expect(find.textContaining('保存尚未结束，请等待结果后再返回'), findsOneWidget, reason: '保存中返回不得静默阻止');
    prepareCompleter.complete(_prepared(revision: 3));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    // 结束保存流程（取消确认）
    if (find.byKey(const ValueKey('host-settings-v2-confirm-dialog')).evaluate().isNotEmpty) {
      await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-cancel')));
      await tester.pumpAndSettle();
    }
    // 系统返回有草稿 → 放弃确认，取消留在页面且保留草稿
    await tester.enterText(editor, 'leave-draft');
    await tester.pump();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-discard-dialog')), findsOneWidget, reason: '系统返回也受 PopScope 放弃确认约束');
    expect(find.byKey(const ValueKey('host-settings-v2-discard-cancel')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-discard-cancel')));
    await tester.pumpAndSettle();
    expect(find.text('leave-draft'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P3 错误 liveRegion/自动聚焦与字段 Semantics；确认弹层焦点进入', (tester) async {
    final semantics = tester.ensureSemantics();
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async => throw ApiException(
          'validation',
          status: 422,
          code: 'validation',
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'validation',
            'requestId': body['requestId'],
            'fieldErrors': [
              {'fieldId': 'f_title', 'code': 'too-short'},
            ],
          },
        );
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'valid-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    // 弹层焦点进入（取消为安全默认焦点）
    expect(FocusManager.instance.primaryFocus, isNotNull);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 250));
    final errorText = find.byKey(const ValueKey('host-settings-v2-field-error-f_title'));
    await _reveal(tester, errorText);
    expect(errorText, findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-write-error')), findsOneWidget);
    expect(
      find.ancestor(of: errorText, matching: find.byWidgetPredicate((widget) => widget is Semantics && widget.properties.liveRegion == true)),
      findsWidgets,
      reason: '字段错误文本必须位于 liveRegion',
    );
    expect(
      find.ancestor(
        of: find.descendant(of: find.byKey(const ValueKey('host-settings-v2-write-error')), matching: find.byType(Text)).first,
        matching: find.byWidgetPredicate((widget) => widget is Semantics && widget.properties.liveRegion == true),
      ),
      findsWidgets,
      reason: '错误横幅文本必须位于 liveRegion',
    );
    final editable = find.descendant(of: editor, matching: find.byType(EditableText));
    expect(tester.widget<EditableText>(editable).focusNode.hasFocus, isTrue, reason: '422 错误字段自动获得焦点');
    expect(
      find.byWidgetPredicate((widget) => widget is Semantics && (widget.properties.label ?? '').contains('当前值：') && (widget.properties.label ?? '').contains('来源：')),
      findsWidgets,
      reason: '字段 Semantics 含标题/当前值/来源/只读信息',
    );
    semantics.dispose();
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P1 确认过期文案：confirmation-required 对齐“确认已过期，请重新确认”', (tester) async {
    final fake = _FakeWriteDataSource(_view());
    fake.mutateHandler = (body) async => throw ApiException(
          'confirmation-required',
          status: 403,
          code: 'confirmation-required',
          body: {
            'ok': false,
            'contractVersion': 2,
            'error': 'confirmation-required',
            'requestId': body['requestId'],
          },
        );
    await _pump(tester, fake);
    final editor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    await _reveal(tester, editor);
    await tester.enterText(editor, 'expired-draft');
    await tester.pump();
    final save = find.byKey(const ValueKey('host-settings-v2-save'));
    await _reveal(tester, save);
    await tester.tap(save);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-strong-confirm')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-save')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.textContaining('确认已过期，请重新确认'), findsOneWidget);
    expect(find.textContaining('confirmation-required'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核 P3 320dp+2.0x 冲突/密钥弹层可滚动不溢出；1.5x 保存确认不溢出', (tester) async {
    // 2.0x 密钥确认弹层
    final secret = _field(
      id: 'f_api',
      path: const ['apiKey'],
      title: 'API 密钥',
      role: 'secret',
      hasValue: false,
      value: null,
      writable: true,
      configured: true,
      allowedOps: const ['set', 'unset'],
    );
    final secretFake = _FakeWriteDataSource(_view(fields: [secret]));
    secretFake.secretHandler = (body) async {
      if (!body.containsKey('ticket')) {
        return _prepared(revision: 3, riskReasons: const ['secret', 'insecureTransport']);
      }
      return _prepared(revision: 3);
    };
    await _pump(
      tester,
      secretFake,
      caps: _caps(secretWrite: true),
      size: const Size(320, 640),
      textScaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
    );
    await tester.drag(find.byType(ListView), const Offset(0, -600));
    await tester.pumpAndSettle();
    final secretInput = find.byKey(const ValueKey('host-settings-v2-secret-input-f_api'));
    expect(secretInput, findsOneWidget);
    await tester.enterText(secretInput, 'BIG-FONT-SECRET');
    await tester.pump();
    final secretSave = find.byKey(const ValueKey('host-settings-v2-save'));
    await tester.tap(secretSave);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-secret-confirm-dialog')), findsOneWidget);
    expect(tester.takeException(), isNull);
    expect(find.textContaining('BIG-FONT-SECRET'), findsOneWidget, reason: '仅密码输入框自身持有草稿；确认弹层不复制显示');
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-confirm-cancel')));
    await tester.pumpAndSettle();

    // 2.0x 409 冲突弹层
    final conflictView = _view(revision: 4, fields: _editableFields(titleValue: 'big-font-server'));
    final conflictFake = _FakeWriteDataSource(_view());
    conflictFake.mutateHandler = (body) async {
      conflictFake.view = conflictView;
      throw ApiException(
        'revision-conflict',
        status: 409,
        code: 'revision-conflict',
        body: {
          'ok': false,
          'contractVersion': 2,
          'error': 'revision-conflict',
          'requestId': body['requestId'],
          'latestRevision': 4,
        },
      );
    };
    await _pump(
      tester,
      conflictFake,
      size: const Size(320, 640),
      textScaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
    );
    await tester.drag(find.byType(ListView), const Offset(0, -600));
    await tester.pumpAndSettle();
    final cEditor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    expect(cEditor, findsOneWidget);
    await tester.enterText(cEditor, 'big-font-draft');
    await tester.pump();
    final cSave = find.byKey(const ValueKey('host-settings-v2-save'));
    await tester.tap(cSave);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final bigStrong = find.byKey(const ValueKey('host-settings-v2-strong-confirm'));
    await tester.ensureVisible(bigStrong);
    await tester.pumpAndSettle();
    await tester.tap(bigStrong);
    await tester.pump();
    final bigConfirm = find.byKey(const ValueKey('host-settings-v2-confirm-save'));
    await tester.ensureVisible(bigConfirm);
    await tester.pumpAndSettle();
    await tester.tap(bigConfirm);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-field-0')), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-keep')));
    await tester.pumpAndSettle();

    // 1.5x 普通确认弹层
    final normalFake = _FakeWriteDataSource(_view());
    await _pump(
      tester,
      normalFake,
      size: const Size(360, 720),
      textScaler: const TextScaler.linear(1.5),
    );
    await tester.drag(find.byType(ListView), const Offset(0, -600));
    await tester.pumpAndSettle();
    final nEditor = find.byKey(const ValueKey('host-settings-v2-edit-f_title'));
    expect(nEditor, findsOneWidget);
    await tester.enterText(nEditor, 'normal-15x-draft');
    await tester.pump();
    final nSave = find.byKey(const ValueKey('host-settings-v2-save'));
    await tester.tap(nSave);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('host-settings-v2-confirm-risk')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('T12 复核详情显示插件归属 pluginId；缺失不伪造', (tester) async {
    final fake = _FakeWriteDataSource(_view(pluginId: '@sample/dsh-notes'));
    await _pump(tester, fake);
    expect(find.text('插件'), findsOneWidget);
    expect(find.textContaining('@sample/dsh-notes'), findsOneWidget);
    final noPlugin = _FakeWriteDataSource(_view());
    await _pump(tester, noPlugin);
    expect(find.textContaining('@sample/dsh-notes'), findsNothing);
    expect(find.text('插件'), findsNothing);
    expect(tester.takeException(), isNull);
  });

}
