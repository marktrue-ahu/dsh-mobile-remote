// issue #182：上下文抽屉“用量与额度”Tab。
// 验收：保持原三个 Tab；复用设置页 accountUsage 来源与独立来源语义；
// 加载/失败/无数据/部分失败/刷新语义与设置页一致；隐私只展示脱敏账户，不下发凭据。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/usage_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:dsh_mobile_app/widgets/context_stats_sheet.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _session = 'session-182';

http.Response _json(Map<String, dynamic> body, [int status = 200]) =>
    http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

Map<String, dynamic> _stats() => {
  'ok': true,
  'sessionId': _session,
  'pressure': {
    'pressureTokens': 1000,
    'projectedTokens': 2400,
    'contextWindow': 8000,
    'percent': 30,
  },
  'breakdown': {
    'systemTokens': 400,
    'toolsTokens': 600,
    'messageTokens': 800,
    'estimated': true,
  },
  'tokenUsage': {
    'uncachedInput': 100,
    'output': 50,
    'cacheRead': 300,
    'cacheWrite': 100,
    'cacheHitRate': 0.6,
  },
  'timing': {
    'turns': 2,
    'steps': 4,
    'llmMs': 1000,
    'toolMs': 500,
    'ttftMs': 400,
    'decodeMs': 2000,
    'avgTtftMs': 200,
    'tps': 50,
  },
  'sources': {
    'pressure': 'provider',
    'breakdown': 'heuristic',
    'tokenUsage': 'provider',
    'timing': 'session-stats',
  },
  'asOfSeq': 4,
};

Map<String, dynamic> _usageBody({
  List<Map<String, dynamic>>? sources,
  int failedCount = 0,
}) =>
    {
      'ok': true,
      'sources': sources ?? [
        {
          'id': 'deepseek',
          'title': 'DeepSeek',
          'kind': 'balance',
          'amount': '12.50',
          'currency': 'CNY',
          'account': {
            'displayName': '测试账户',
            'maskedEmail': 'u***@example.com',
          },
        },
        {
          'id': 'codex',
          'title': 'Codex',
          'kind': 'quota',
          'windows': [
            {
              'window': '5h',
              'remainingPercent': 62.5,
              'resetAt': DateTime.now().toUtc().add(const Duration(hours: 2)).toIso8601String(),
            },
          ],
        },
      ],
      'failedCount': failedCount,
      'fetchedAt': DateTime.now().toUtc().toIso8601String(),
    };

class _Backend {
  _Backend({
    this.usageStatus = 200,
    this.statsStatus = 200,
    Map<String, dynamic>? usageBody,
  }) : usageBody = usageBody ?? _usageBody();

  int usageStatus;
  int statsStatus;
  Map<String, dynamic> usageBody;
  Completer<void>? usageGate;
  Completer<void>? statsGate;
  final List<String> usagePaths = [];
  int statsRequests = 0;

  late final Api api = Api(
    client: MockClient((request) async {
      final path = request.url.path;
      if (path == '/m/api/context-stats') {
        statsRequests++;
        final gate = statsGate;
        if (gate != null) {
          statsGate = null;
          await gate.future;
        }
        if (statsStatus != 200) {
          return _json({'error': 'boom'}, statsStatus);
        }
        return _json(_stats());
      }
      if (path == '/m/api/usage') {
        return _json({
          'ok': true,
          'usage': {'pressureTokens': 2000},
          'contextWindow': 8000,
        });
      }
      if (path.endsWith('/api/account-usage')) {
        usagePaths.add('${request.url.path}?${request.url.query}');
        final gate = usageGate;
        if (gate != null) {
          usageGate = null;
          await gate.future;
        }
        if (usageStatus != 200) {
          // 与设置页一致的旧宿主语义：404 + not-found 才显示“插件版本过旧”。
          return _json(
            {'error': usageStatus == 404 ? 'not-found' : 'usage-boom'},
            usageStatus,
          );
        }
        return _json(usageBody);
      }
      return _json({'ok': true});
    }),
  )..baseUrl = 'http://issue182.test'
    ..path = '/m'
    ..token = '';
}

Future<void> _pumpSheet(
  WidgetTester tester,
  _Backend backend, {
  Size size = const Size(390, 844),
  TextScaler textScaler = TextScaler.noScaling,
  ThemeData? theme,
}) async {
  final store = AppStore(apiClient: backend.api)
    ..sessionId = _session
    ..sessions = [Session(id: _session, title: 'S', cwd: null, createdAt: 1)];
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(() async {
    await tester.pump(const Duration(seconds: 1));
  });
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: textScaler),
        child: Scaffold(
          body: ContextStatsSheet(
            api: backend.api,
            store: store,
            sessionId: _session,
            model: 'M',
            fallbackUsage: const <String, dynamic>{},
          ),
        ),
      ),
    ),
  );
  await tester.pump();
}

Future<void> _openAllowance(WidgetTester tester) async {
  final finder = find.byKey(const ValueKey<String>('context-stats-tab-allowance'));
  // 窄屏 + 大字号下 TabBar 可滚动，先确保目标 Tab 在视口内。
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

/// 切换 Tab，但不调用 pumpAndSettle：请求在途时加载态 spinner 会持续调度帧，
/// pumpAndSettle 会等不到静止。
Future<void> _tapTabWithoutSettle(WidgetTester tester, String key) async {
  final finder = find.byKey(ValueKey<String>(key));
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump(const Duration(milliseconds: 400));
}

void main() {
  setUp(() => L10n.lang = 'zh');
  tearDown(() => L10n.lang = 'zh');

  testWidgets('上下文抽屉保持原三 Tab 且新增用量与额度 Tab', (tester) async {
    final backend = _Backend();
    await _pumpSheet(tester, backend);
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-tab-composition')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('context-stats-tab-stats')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey<String>('context-stats-tab-allowance')),
      findsOneWidget,
    );
    // 原 Tab 仍然可用。
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('本会话累计用量（不是当前上下文占用）'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('用量与额度：复用设置页 accountUsage 来源、独立来源与脱敏', (
    tester,
  ) async {
    final backend = _Backend();
    await _pumpSheet(tester, backend);
    await tester.pumpAndSettle();
    await _openAllowance(tester);

    // 与设置页相同：不同来源分别展示，不相加；余额/窗口格式一致。
    expect(find.text('DeepSeek'), findsOneWidget);
    expect(find.text('¥'), findsOneWidget);
    expect(find.text('12.50'), findsOneWidget);
    expect(find.text('Codex'), findsOneWidget);
    expect(find.text('5 小时滚动窗口'), findsOneWidget);
    expect(find.textContaining('剩余'), findsWidgets);
    // 隐私：只展示脱敏账户，不展示任何凭据字段。
    expect(find.textContaining('u***@example.com'), findsOneWidget);
    expect(find.textContaining('apiKey'), findsNothing);
    expect(find.textContaining('token='), findsNothing);
    // 刷新走设置页同一接口，且带 refresh=1 绕过缓存。
    expect(
      backend.usagePaths.first,
      contains('/api/account-usage?refresh=1'),
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('用量与额度：加载中、无数据与失败语义与设置页一致', (tester) async {
    // 直接泵入抽屉内嵌的同一 Widget：数据在途时不伪造数值，只显示加载指示器。
    final gate = Completer<void>();
    final backend = _Backend()..usageGate = gate;
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.light(),
        home: Scaffold(
          body: UsageDetailView(
            key: const ValueKey<String>('usage-loading'),
            api: backend.api,
            embedded: true,
          ),
        ),
      ),
    );
    await tester.pump();
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    expect(find.text('DeepSeek'), findsNothing);
    gate.complete();
    await tester.pumpAndSettle();
    expect(find.text('DeepSeek'), findsOneWidget);

    // 无来源：空态文案。
    final emptyBackend = _Backend(usageBody: _usageBody(sources: const []));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.light(),
        home: Scaffold(
          body: UsageDetailView(
            key: const ValueKey<String>('usage-empty'),
            api: emptyBackend.api,
            embedded: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('暂无可用额度来源'), findsOneWidget);
    expect(find.text('重新查询'), findsOneWidget);

    // 404：旧宿主降级文案。
    final failBackend = _Backend(usageStatus: 404);
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.light(),
        home: Scaffold(
          body: UsageDetailView(
            key: const ValueKey<String>('usage-fail'),
            api: failBackend.api,
            embedded: true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('插件版本过旧'), findsOneWidget);
    expect(find.text('当前没有可用额度来源'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('用量与额度：部分来源失败提示 + 手动刷新语义', (tester) async {
    final backend = _Backend(usageBody: _usageBody(failedCount: 1));
    await _pumpSheet(tester, backend);
    await tester.pumpAndSettle();
    await _openAllowance(tester);
    expect(
      find.text('部分额度来源刷新失败，已隐藏不可用来源'),
      findsOneWidget,
    );
    // 顶部刷新按当前 Tab 路由：额度 Tab 激活时应刷新 accountUsage。
    final before = backend.usagePaths.length;
    final statsBeforeAllowanceRefresh = backend.statsRequests;
    await tester.tap(find.byKey(const ValueKey<String>('context-stats-refresh')));
    await tester.pumpAndSettle();
    expect(backend.usagePaths.length, before + 1);
    // 两套状态独立：额度刷新不触发上下文请求，也不清空上下文快照。
    expect(
      backend.statsRequests,
      statsBeforeAllowanceRefresh,
      reason: '额度刷新不应触发上下文请求',
    );
    expect(find.text('30%'), findsOneWidget);
    // 切回上下文 Tab 后，顶部刷新只刷 context-stats，不再叠加额度请求。
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-composition')),
    );
    await tester.pumpAndSettle();
    final beforeContext = backend.usagePaths.length;
    final statsBeforeContextRefresh = backend.statsRequests;
    await tester.tap(find.byKey(const ValueKey<String>('context-stats-refresh')));
    await tester.pumpAndSettle();
    expect(backend.usagePaths.length, beforeContext);
    expect(
      backend.statsRequests,
      statsBeforeContextRefresh + 1,
      reason: '上下文 Tab 的刷新应走 context-stats',
    );
    expect(find.text('系统提示'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('上下文统计失败时额度 Tab 仍可进入且不显示伪造数值', (
    tester,
  ) async {
    // 上下文端点整体失败，额度端点正常：TabBar 不能被错误页盖住。
    final failingBackend = _Backend(statsStatus: 500);
    await _pumpSheet(tester, failingBackend);
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-tab-allowance')),
      findsOneWidget,
      reason: '上下文失败不能让额度入口不可达',
    );
    await _openAllowance(tester);
    expect(find.text('DeepSeek'), findsOneWidget);
    expect(find.text('--'), findsWidgets); // 上下文百分比保持占位，不伪造 0
    expect(tester.takeException(), isNull);
  });

  testWidgets('首载在途：TabBar 始终可见、额度页可达，加载态只限上下文三页', (tester) async {
    // 首个 context-stats 请求悬挂：不能再用整页 spinner 替换整个 body。
    final gate = Completer<void>();
    final backend = _Backend()..statsGate = gate;
    await _pumpSheet(tester, backend);
    await tester.pump();

    for (final key in const [
      'context-stats-tab-composition',
      'context-stats-tab-tokens',
      'context-stats-tab-stats',
      'context-stats-tab-allowance',
    ]) {
      expect(
        find.byKey(ValueKey<String>(key)),
        findsOneWidget,
        reason: '$key 在首载在途时也必须可见',
      );
    }
    // 加载态只出现在上下文页；摘要不伪造百分比。
    expect(
      find.byKey(const ValueKey<String>('context-stats-loading')),
      findsWidgets,
    );
    expect(find.text('30%'), findsNothing);
    expect(find.text('系统提示'), findsNothing);

    // 首载在途时额度 Tab 仍可进入并使用自己的数据源。
    await _tapTabWithoutSettle(tester, 'context-stats-tab-allowance');
    expect(find.text('DeepSeek'), findsOneWidget);
    expect(
      backend.statsRequests,
      1,
      reason: '额度页不应等待上下文请求完成',
    );

    // 上下文请求结束后，加载态让位给真实数据。
    gate.complete();
    await tester.pumpAndSettle();
    expect(find.text('30%'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-composition')),
    );
    await tester.pumpAndSettle();
    expect(find.text('系统提示'), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('context-stats-loading')),
      findsNothing,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('失败后重试在途：额度仍可访问、已有结果不消失、不重复拉额度', (tester) async {
    final backend = _Backend(statsStatus: 500);
    await _pumpSheet(tester, backend);
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-initial-error')),
      findsOneWidget,
    );

    // 先拿到额度结果，作为“已有结果”。
    await _openAllowance(tester);
    expect(find.text('DeepSeek'), findsOneWidget);

    final usageBefore = backend.usagePaths.length;
    final statsBefore = backend.statsRequests;
    backend.statsStatus = 200;
    final gate = Completer<void>();
    backend.statsGate = gate;

    await tester.tap(find.byKey(const ValueKey<String>('context-stats-retry')));
    await tester.pump();

    // 重试在途：额度视图不能被销毁，已有结果仍在，也不额外拉额度。
    expect(
      find.text('DeepSeek'),
      findsOneWidget,
      reason: '上下文重试不能销毁额度视图',
    );
    expect(
      find.byKey(const ValueKey<String>('context-stats-tab-allowance')),
      findsOneWidget,
    );
    expect(
      backend.usagePaths.length,
      usageBefore,
      reason: '上下文重试不应触发额度刷新',
    );
    expect(backend.statsRequests, statsBefore + 1);

    // 上下文页此时是加载态，仍不伪造数值。
    await _tapTabWithoutSettle(tester, 'context-stats-tab-composition');
    expect(
      find.byKey(const ValueKey<String>('context-stats-loading')),
      findsWidgets,
    );
    expect(find.text('系统提示'), findsNothing);

    gate.complete();
    await tester.pumpAndSettle();
    expect(find.text('系统提示'), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('context-stats-loading')),
      findsNothing,
    );

    // 额度页仍可回到，结果不丢。
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-allowance')),
    );
    await tester.pumpAndSettle();
    expect(find.text('DeepSeek'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('窄屏 + 大字号仍可切换到用量与额度 Tab', (tester) async {
    final backend = _Backend();
    await _pumpSheet(
      tester,
      backend,
      size: const Size(320, 640),
      textScaler: const TextScaler.linear(1.5),
      theme: DshTheme.dark(),
    );
    await tester.pumpAndSettle();
    await _openAllowance(tester);
    expect(find.text('DeepSeek'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
