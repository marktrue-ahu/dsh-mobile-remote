// GitLab #189 widget 测试：输入栏两图标 + 模型/权限全屏抽屉。
//
// 覆盖验收项：
// - 输入栏：无「排队发送」胶囊；模型/权限图标各 44dp 命中且相邻不重叠；环形在
//   麦克风左侧且命中覆盖层不再压住麦克风；排队仍由主按钮短按承担；
// - 图标只响应短按（长按不触发 #187 的停止/插话）；各自无障碍 label；
// - 停止/插话提示条：首次出现、4s 淡出、可关闭、预持久化；空草稿短按只 toast；
// - 抽屉：两个入口决定初始 Tab；当前配置卡常驻；供应商分组默认只展开当前供应商；
//   搜索（含空结果与清除）、不可用模型可见不可点、推理强度选择、权限二次确认；
// - 加载中 / 加载失败 + 重试三态。
import 'dart:async';
import 'dart:convert';
import 'dart:ui' show Tristate;

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/chat_screen.dart';
import 'package:dsh_mobile_app/screens/model_permission_drawer.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _catalogJson = <String, dynamic>{
  'providers': [
    {'id': 'deepseek', 'name': 'DeepSeek', 'dormant': false},
    {'id': 'anthropic', 'name': 'Anthropic', 'dormant': false},
    {'id': 'local', 'name': 'Ollama (本地)', 'dormant': true},
  ],
  'models': [
    {
      'provider': 'deepseek',
      'id': 'deepseek-v4',
      'name': 'deepseek-v4',
      'contextWindow': 128000,
      'reasoning': {
        'defaultEffort': 'high',
        'efforts': [
          {'id': 'high', 'name': '高'},
          {'id': 'low', 'name': '低'},
        ],
      },
    },
    {
      'provider': 'deepseek',
      'id': 'deepseek-v4-flash',
      'name': 'deepseek-v4-flash',
      'contextWindow': 64000,
      'imageSupported': true,
    },
    {
      'provider': 'anthropic',
      'id': 'claude-sonnet-4.5',
      'name': 'claude-sonnet-4.5',
      'contextWindow': 200000,
      'imageSupported': true,
    },
    {
      'provider': 'local',
      'id': 'qwen3',
      'name': 'qwen3',
      'contextWindow': 32000,
    },
  ],
  'permissionPresets': [
    {'id': 'read-only', 'name': '只读', 'description': '仅查看，不写入'},
    {'id': 'workspace-write', 'name': '工作区读写', 'description': '仅限当前工作区'},
    {'id': 'danger-full-access', 'name': '完全访问', 'description': '需二次确认风险'},
  ],
  'defaults': {'permissionPreset': 'workspace-write'},
};

class _Backend {
  _Backend({this.catalogFails = false});

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://issue189.test'
    ..path = '/m'
    ..token = '';

  bool catalogFails;
  Completer<void>? catalogGate;
  Map<String, dynamic> config = {
    'provider': 'deepseek',
    'model': 'deepseek-v4',
    'reasoningEffort': 'high',
    'permissionPreset': 'workspace-write',
  };
  final List<Map<String, dynamic>> configPatches = [];
  final List<String> stops = [];
  final List<Map<String, dynamic>> sends = [];

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    if (path == '/m/api/catalog') {
      if (catalogGate != null) await catalogGate!.future;
      if (catalogFails) {
        return _json({
          'error': 'catalog-failed',
          'detail': 'host timeout',
        }, status: 500);
      }
      return _json(_catalogJson);
    }
    if (path == '/m/api/session-config') {
      if (request.method == 'GET') {
        return _json({'ok': true, 'config': config});
      }
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      configPatches.add(body);
      if (body['resetReasoningEffort'] == true) {
        config.remove('reasoningEffort');
      }
      for (final key in [
        'provider',
        'model',
        'reasoningEffort',
        'permissionPreset',
      ]) {
        if (body.containsKey(key)) config[key] = body[key];
      }
      return _json({'ok': true});
    }
    if (path == '/m/api/history') {
      return _json({'ok': true, 'events': <Object>[], 'hasMore': false});
    }
    if (path == '/m/api/queue') {
      return _json({'ok': true, 'queue': <Object>[]});
    }
    if (path == '/m/api/todos') {
      return _json({'ok': true, 'todos': <Object>[]});
    }
    if (path == '/m/api/send') {
      sends.add(jsonDecode(request.body) as Map<String, dynamic>);
      return _json({'ok': true, 'messageId': 'mid-1'});
    }
    if (path == '/m/api/sessions/stop') {
      stops.add(path);
      return _json({'ok': true});
    }
    return _json({'ok': true});
  }

  http.Response _json(Map<String, dynamic> body, {int status = 200}) =>
      http.Response(
        jsonEncode(body),
        status,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
}

AppStore _store(_Backend backend, {String status = 'idle'}) =>
    AppStore(apiClient: backend.api)
      ..sessionId = 'session-189'
      ..agentStatus = status
      ..catalog = Catalog.fromJson(_catalogJson)
      ..sessionConfig = SessionConfig(
        provider: 'deepseek',
        model: 'deepseek-v4',
        reasoningEffort: 'high',
        permissionPreset: 'workspace-write',
      );

Future<void> _pumpChat(WidgetTester tester, AppStore store) async {
  await tester.pumpWidget(
    MaterialApp(
      home: ChatScreen(
        key: const ValueKey('issue189-chat'),
        store: store,
        apiClient: store.api,
        onTitleChanged: () {},
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 350));
  await tester.pump();
  await tester.pump();
}

/// 抽屉隔离测试宿主：不经过 ChatScreen（减少时间线噪声）。
Future<void> _openDrawer(
  WidgetTester tester,
  AppStore store, {
  int initialTab = 0,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => TextButton(
            key: const ValueKey('open-drawer'),
            onPressed: () => showModelPermissionDrawer(
              context,
              store,
              initialTab: initialTab,
            ),
            child: const Text('打开'),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.byKey(const ValueKey('open-drawer')));
  await tester.pumpAndSettle();
}

Finder _modelButton() => find.byKey(const ValueKey('composer-model-button'));
Finder _permissionButton() =>
    find.byKey(const ValueKey('composer-permission-button'));
Finder _mainButton() => find.byKey(const ValueKey('composer-send-stop-button'));

bool _isSelected(WidgetTester tester, String key) {
  final semantics = tester.ensureSemantics();
  final node = tester.getSemantics(find.byKey(ValueKey(key)));
  final data = node.getSemanticsData();
  final selected = data.flagsCollection.isSelected == Tristate.isTrue;
  semantics.dispose();
  return selected;
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'zh';
  });
  tearDown(() => L10n.lang = 'zh');

  // ── A. 输入栏 ─────────────────────────────────────────────────────

  testWidgets('输入栏：无排队胶囊、两图标 44dp 相邻、环形在麦克风左侧', (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    final backend = _Backend();
    await _pumpChat(tester, _store(backend));

    expect(
      find.byKey(const ValueKey('queue-send-pill')),
      findsNothing,
      reason: '「排队发送」胶囊已删除，排队由主按钮短按承担',
    );
    expect(find.text('排队发送'), findsNothing);
    expect(find.text('完全访问'), findsNothing, reason: '输入栏不再显示权限名文字');
    expect(find.text('deepseek-v4'), findsNothing, reason: '输入栏不再显示模型名文字');

    final modelRect = tester.getRect(_modelButton());
    final permissionRect = tester.getRect(_permissionButton());
    expect(modelRect.size, const Size(44, 44));
    expect(permissionRect.size, const Size(44, 44));
    expect(modelRect.left, 62, reason: '390dp 基准：模型命中区 x62–106');
    expect(modelRect.right, permissionRect.left, reason: '两个 44dp 命中区相邻且不重叠');
    expect(permissionRect.right, 150, reason: '390dp 基准：权限命中区 x106–150');

    final ringVisual = tester.getRect(
      find.byKey(const ValueKey('context-stats-visual')),
    );
    final ringHit = tester.getRect(
      find.byKey(const ValueKey('context-stats-trigger')),
    );
    final sendRect = tester.getRect(_mainButton());
    expect(ringHit.size, const Size(44, 44));
    expect(
      ringHit.left,
      ringVisual.left,
      reason: '环形命中覆盖层与视觉同位置（right:80 而非旧 right:36）',
    );
    expect(ringHit.right, lessThanOrEqualTo(sendRect.left));
    expect(ringVisual.left, lessThan(sendRect.left));
  });

  testWidgets('图标无障碍 label 含模型/供应商/强度与权限档位', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(backend));

    expect(
      find.bySemanticsLabel(RegExp('模型 deepseek-v4，供应商 DeepSeek，推理强度 高')),
      findsOneWidget,
    );
    expect(find.bySemanticsLabel(RegExp('权限 工作区读写。点按更改')), findsOneWidget);
    expect(find.bySemanticsLabel(RegExp('危险档')), findsNothing);
  });

  testWidgets('危险档权限图标的 label 明确提示危险档', (tester) async {
    final backend = _Backend()
      ..config = {
        'provider': 'deepseek',
        'model': 'deepseek-v4',
        'reasoningEffort': 'high',
        'permissionPreset': 'danger-full-access',
      };
    final store = _store(backend)
      ..sessionConfig = SessionConfig(
        provider: 'deepseek',
        model: 'deepseek-v4',
        reasoningEffort: 'high',
        permissionPreset: 'danger-full-access',
      );
    await _pumpChat(tester, store);

    expect(find.bySemanticsLabel(RegExp('权限 完全访问，危险档。点按更改')), findsOneWidget);
  });

  testWidgets('模型图标 → 抽屉 Tab1；权限图标 → 抽屉 Tab2；关闭后输入栏不变', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(backend));

    await tester.tap(_modelButton());
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('model-permission-drawer')),
      findsOneWidget,
    );
    expect(_isSelected(tester, 'drawer-tab-models'), isTrue);
    expect(find.text('当前模型'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('model-drawer-done')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('model-permission-drawer')), findsNothing);

    await tester.tap(_permissionButton());
    await tester.pumpAndSettle();
    expect(_isSelected(tester, 'drawer-tab-permissions'), isTrue);
    expect(
      find.byKey(const ValueKey('drawer-current-permission')),
      findsOneWidget,
    );
  });

  testWidgets('目录未就绪：图标仍可点，label 提示可重试', (tester) async {
    final backend = _Backend();
    final store = _store(backend)..catalog = null;
    await _pumpChat(tester, store);

    expect(
      find.bySemanticsLabel(RegExp('模型目录未就绪，点按可重试')),
      findsWidgets,
      reason: '目录未就绪时图标不置灰不可点，label 说明可重试',
    );

    await tester.tap(_modelButton());
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('model-permission-drawer')),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('drawer-current-config')), findsOneWidget);
  });

  testWidgets('长按图标不触发 #187 停止/插话（图标只有短按）', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(backend, status: 'running'));

    final gesture = await tester.startGesture(tester.getCenter(_modelButton()));
    await tester.pump(const Duration(milliseconds: 1200));
    await gesture.up();
    await tester.pumpAndSettle();

    expect(backend.stops, isEmpty, reason: '长按模型图标不得停止会话');
    expect(backend.sends, isEmpty, reason: '长按模型图标不得发送/插话');
  });

  testWidgets('空草稿短按：不停止、toast 提示长按；长按 1 秒才停止', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(backend, status: 'running'));

    await tester.tap(_mainButton());
    await tester.pump();
    await tester.pump();
    expect(backend.stops, isEmpty, reason: '空草稿短按不得停止');
    expect(
      find.text('短按不会停止 · 请长按 1 秒终止任务'),
      findsOneWidget,
      reason: '短按必须明确提示长按语义',
    );

    final hold = await tester.startGesture(tester.getCenter(_mainButton()));
    await tester.pump(const Duration(milliseconds: 1200));
    await hold.up();
    await tester.pump();
    expect(backend.stops, hasLength(1), reason: '长按 1 秒才停止');
  });

  testWidgets('停止提示条：首次出现、写入 prefs、4s 淡出、可关闭', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(backend, status: 'running'));
    await tester.pump(const Duration(milliseconds: 50));

    expect(find.byKey(const ValueKey('composer-hint-bar')), findsOneWidget);
    expect(find.text('长按约 1 秒终止任务，短按不会停止'), findsOneWidget);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getBool('dsh_hint_stop_v1'), isTrue, reason: '首次展示后持久化');

    await tester.pump(const Duration(seconds: 4));
    await tester.pump();
    expect(
      find.byKey(const ValueKey('composer-hint-bar')),
      findsNothing,
      reason: '4s 后自动淡出',
    );
  });

  testWidgets('提示条可关闭，且已看过时不再出现', (tester) async {
    SharedPreferences.setMockInitialValues({'dsh_hint_stop_v1': true});
    final backend = _Backend();
    await _pumpChat(tester, _store(backend, status: 'running'));
    await tester.pump(const Duration(milliseconds: 50));
    expect(
      find.byKey(const ValueKey('composer-hint-bar')),
      findsNothing,
      reason: '已看过的提示不再打扰',
    );

    // 插话提示是独立 key：首次仍有提示，可手动关闭。
    await tester.enterText(find.byType(TextField), '补充内容');
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('composer-hint-bar')), findsOneWidget);
    expect(find.text('短按排队 · 长按 1 秒插话（立即发送）'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('composer-hint-close')));
    await tester.pump();
    expect(find.byKey(const ValueKey('composer-hint-bar')), findsNothing);
  });

  testWidgets('运行中有内容：主按钮短按排队（无胶囊也能排队）', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, _store(backend, status: 'running'));
    await tester.enterText(find.byType(TextField), '排队消息');
    await tester.pump();

    expect(find.byKey(const ValueKey('queue-send-pill')), findsNothing);
    await tester.tap(_mainButton());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));

    expect(backend.sends, hasLength(1));
    expect(backend.sends.single['mode'], isNull, reason: '短按 = followup 排队');
    expect(backend.stops, isEmpty);
  });

  // ── B. 抽屉 ───────────────────────────────────────────────────────

  testWidgets('Tab1：当前配置常驻；默认只展开当前供应商，可展开其它分组', (tester) async {
    final backend = _Backend();
    await _openDrawer(tester, _store(backend));

    expect(find.text('当前模型'), findsOneWidget);
    expect(find.text('deepseek-v4'), findsWidgets);
    expect(find.textContaining('DeepSeek · 推理强度 高'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('drawer-model-deepseek-deepseek-v4-flash')),
      findsOneWidget,
      reason: '当前供应商默认展开',
    );
    expect(
      find.byKey(const ValueKey('drawer-model-anthropic-claude-sonnet-4.5')),
      findsNothing,
      reason: '非当前供应商默认折叠',
    );

    await tester.tap(find.byKey(const ValueKey('drawer-provider-anthropic')));
    await tester.pump();
    expect(
      find.byKey(const ValueKey('drawer-model-anthropic-claude-sonnet-4.5')),
      findsOneWidget,
      reason: '组头可展开',
    );
  });

  testWidgets('Tab1 搜索：匹配模型/ID/供应商，空结果有清除入口', (tester) async {
    final backend = _Backend();
    await _openDrawer(tester, _store(backend));

    final search = find.byKey(const ValueKey('drawer-model-search'));
    await tester.enterText(search, 'claude');
    await tester.pump(const Duration(milliseconds: 350));
    expect(find.text('找到 1 个模型'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('drawer-model-anthropic-claude-sonnet-4.5')),
      findsOneWidget,
      reason: '搜索命中分组自动展开',
    );
    expect(
      find.byKey(const ValueKey('drawer-model-deepseek-deepseek-v4')),
      findsNothing,
      reason: '未命中分组隐藏',
    );

    await tester.enterText(search, 'qwen3-max');
    await tester.pump(const Duration(milliseconds: 350));
    expect(find.byKey(const ValueKey('drawer-search-empty')), findsOneWidget);
    expect(find.text('没有匹配的模型'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('drawer-search-empty-clear')));
    await tester.pump();
    expect(find.text('没有匹配的模型'), findsNothing);
    expect(
      find.byKey(const ValueKey('drawer-model-deepseek-deepseek-v4')),
      findsOneWidget,
      reason: '清除搜索恢复抽屉内折叠记忆',
    );
  });

  testWidgets('不可用模型：可见、写原因、不可点', (tester) async {
    final backend = _Backend();
    await _openDrawer(tester, _store(backend));

    await tester.tap(find.byKey(const ValueKey('drawer-provider-local')));
    await tester.pump();
    final row = find.byKey(const ValueKey('drawer-model-local-qwen3'));
    expect(row, findsOneWidget);
    expect(find.textContaining('提供商未配置密钥'), findsOneWidget);
    expect(find.text('不可用'), findsWidgets);

    await tester.tap(row);
    await tester.pumpAndSettle();
    expect(backend.configPatches, isEmpty, reason: '不可用模型不得触发切换');
  });

  testWidgets('选择模型/推理强度会写入会话配置', (tester) async {
    final backend = _Backend();
    final store = _store(backend);
    await _openDrawer(tester, store);

    await tester.tap(find.byKey(const ValueKey('drawer-effort-pill')));
    await tester.pumpAndSettle();
    expect(find.text('推理强度'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('drawer-effort-low')));
    await tester.pumpAndSettle();
    expect(backend.configPatches.last, {
      'sessionId': 'session-189',
      'reasoningEffort': 'low',
    });
    expect(store.sessionConfig.reasoningEffort, 'low');

    await tester.tap(find.byKey(const ValueKey('drawer-provider-anthropic')));
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('drawer-model-anthropic-claude-sonnet-4.5')),
    );
    await tester.pumpAndSettle();
    expect(backend.configPatches.last, {
      'sessionId': 'session-189',
      'provider': 'anthropic',
      'model': 'claude-sonnet-4.5',
    });
    expect(store.sessionConfig.model, 'claude-sonnet-4.5');
    expect(
      find.byKey(const ValueKey('drawer-effort-pill')),
      findsNothing,
      reason: '无推理强度能力的模型不显示强度胶囊',
    );
  });

  testWidgets('Tab2：权限沿用语义；danger 仍需二次确认', (tester) async {
    final backend = _Backend();
    final store = _store(backend);
    await _openDrawer(tester, store, initialTab: 1);

    expect(
      find.byKey(const ValueKey('drawer-current-permission')),
      findsOneWidget,
    );
    expect(find.text('工作区读写'), findsWidgets);

    await tester.tap(find.byKey(const ValueKey('drawer-permission-read-only')));
    await tester.pumpAndSettle();
    expect(backend.configPatches.last, {
      'sessionId': 'session-189',
      'permissionPreset': 'read-only',
    });
    expect(store.sessionConfig.permissionPreset, 'read-only');

    await tester.tap(
      find.byKey(const ValueKey('drawer-permission-danger-full-access')),
    );
    await tester.pumpAndSettle();
    expect(find.text('⚠ 风险确认'), findsOneWidget, reason: 'danger 必须二次确认');

    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(
      backend.configPatches.where((p) => p['confirmDanger'] == true),
      isEmpty,
      reason: '取消确认不得启用完全访问',
    );

    await tester.tap(
      find.byKey(const ValueKey('drawer-permission-danger-full-access')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('我理解风险，启用'));
    await tester.pumpAndSettle();
    final dangerPatch = backend.configPatches.last;
    expect(dangerPatch['permissionPreset'], 'danger-full-access');
    expect(dangerPatch['confirmDanger'], isTrue);
  });

  testWidgets('加载中：先显示骨架，目录返回后渲染模型', (tester) async {
    final backend = _Backend()..catalogGate = Completer<void>();
    final store = _store(backend)..catalog = null;
    await _openDrawer(tester, store);

    expect(
      find.byKey(const ValueKey('drawer-catalog-loading')),
      findsOneWidget,
    );
    expect(find.text('正在加载模型目录…'), findsOneWidget);

    backend.catalogGate!.complete();
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('drawer-current-config')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('drawer-model-deepseek-deepseek-v4')),
      findsOneWidget,
    );
  });

  testWidgets('加载失败：显示原因与重试，重试成功后恢复', (tester) async {
    final backend = _Backend(catalogFails: true);
    final store = _store(backend)..catalog = null;
    await _openDrawer(tester, store);

    expect(find.byKey(const ValueKey('drawer-catalog-error')), findsOneWidget);
    expect(find.text('模型目录加载失败'), findsOneWidget);

    backend.catalogFails = false;
    await tester.tap(find.byKey(const ValueKey('drawer-catalog-retry')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('drawer-catalog-error')), findsNothing);
    expect(
      find.byKey(const ValueKey('drawer-model-deepseek-deepseek-v4')),
      findsOneWidget,
    );
  });
}
