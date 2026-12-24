// #231 / #246（T8）：电脑端设置标量写入 App 验收。
// 覆盖：仅 writable 标量叶显示控件；内存草稿；prepare 不含值；diff 确认；
// 敏感强化确认；unset；本地/宿主校验错误；409 冲突保留草稿/重新加载/显式覆盖；
// 离线禁写、未知结果不自动重试、审计异常已生效提示。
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
  String epoch = 'epoch-1',
  int policyVersion = 5,
  String scalarWriteReason = '',
}) =>
    HostSettingV2Capabilities(
      valid: true,
      contractVersion: 2,
      epoch: epoch,
      policyVersion: policyVersion,
      dynamicRead: true,
      scalarWrite: scalarWrite,
      structuredWrite: structuredWrite ?? scalarWrite,
      reasons: scalarWriteReason.isEmpty ? const {} : {'scalarWrite': scalarWriteReason},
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
  int policyVersion = 5,
}) =>
    HostSettingV2View(
      epoch: epoch,
      policyVersion: policyVersion,
      ns: 'aten-notes',
      title: '第三方笔记',
      revision: revision,
      autoGenerate: false,
      applies: 'reportedLive',
      editor: editor,
      desktopUi: desktopUi,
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
  int describeCalls = 0;
  int capsCalls = 0;
  int prepareCalls = 0;
  int mutateCalls = 0;
  final List<Map<String, dynamic>> prepareBodies = [];
  final List<Map<String, dynamic>> mutateBodies = [];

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
}

Future<void> _pump(
  WidgetTester tester,
  _FakeWriteDataSource fake, {
  HostSettingV2Capabilities? caps,
  Size size = const Size(390, 844),
  TextScaler textScaler = TextScaler.noScaling,
  ThemeData? theme,
}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  final store = await _store();
  await tester.pumpWidget(MaterialApp(
    key: UniqueKey(),
    theme: theme ?? DshTheme.light(),
    builder: (context, child) => MediaQuery(
      data: MediaQuery.of(context).copyWith(textScaler: textScaler),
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
          'policyVersion': 5,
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
    expect(prepBody['policyVersion'], 5);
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
    expect(find.textContaining('待保存 1 项'), findsOneWidget);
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
    expect(fake.describeCalls, 1);
    await tester.tap(find.byKey(const ValueKey('host-settings-v2-conflict-reload')));
    await tester.pumpAndSettle();
    expect(fake.describeCalls, 2, reason: '重新加载必须拉取最新 describe');
    expect(find.byKey(const ValueKey('host-settings-v2-conflict-dialog')), findsNothing);
    expect(find.text('my-draft'), findsOneWidget, reason: '重新加载后草稿仍保留');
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
    expect(find.textContaining('待保存 1 项'), findsNothing, reason: '已生效后不得保留待保存草稿');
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

}
