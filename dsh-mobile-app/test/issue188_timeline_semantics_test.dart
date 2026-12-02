// issue #188（切片 1/2，零契约纯客户端）：语义对齐的**纯函数**测试。
//
// 锁的是规则，不是像素：
// - M4 工具名 → DSH 类别（process-activity.ts）与组抬头组合（step-process.ts），
//   抬头**不再出现调用计数**；
// - M5 思考行折叠摘要（落定取首行、运行中取最近完成段落首行、去 `**`、截断）；
// - S4 只有 name delta、尚无 tool/call → 不可展开的 preparing 行；
// - S1 标准档 settledReasoningPreview / liveProcessDetail 开启，
//   foldCompletedTurns 保持原有语义（Q5 未裁决，详细档不折叠）；
// - M3 opaque developer/message 普通模式门控 + 固定「上下文注入」标题；
// - S5 单项工具变更降级标题。
//
// 证据来源（DSH 本体安装目录）：
// - dsh-client-ui-chat/src/client/conversation-nodes/process-activity.ts:10-24
// - dsh-client-ui-chat/src/client/chat/step-process.ts:11-28
// - dsh-client-ui-chat/src/client/locale.ts:8-52,161
// - dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx:31-36,64-69
// - dsh-client-ui-chat/src/client/presentation-policy.ts:25-50
// - dsh-client-ui-chat/src/client/chat/ContextInjectionRow.tsx:53-58

import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/timeline.dart';
import 'package:dsh_mobile_app/turn_process.dart';
import 'package:flutter_test/flutter_test.dart';

ChatEvent ev(int seq, String type, [Map<String, dynamic>? data]) =>
    ChatEvent(seq: seq, type: type, data: data);

TurnProcess turnOf(List<ChatEvent> events) {
  final tracker = TurnProcessTracker();
  for (final event in events) {
    tracker.observe(event);
  }
  return tracker.build().single;
}

ProcessGroup groupOf(List<ProcessRow> rows, {int? step = 1}) =>
    ProcessGroup(step: step, rows: rows);

ProcessRow toolRow(
  String? name, {
  int seq = 1,
  String? callId,
  String status = 'running',
  bool isError = false,
  bool preparing = false,
}) => ProcessRow.tool(
  seq: seq,
  step: 1,
  callId: callId ?? 'call-$seq',
  toolName: name,
  status: status,
  isError: isError,
  preparing: preparing,
);

void main() {
  setUp(() => L10n.lang = 'zh');

  group('M4：工具名 → DSH 类别（process-activity.ts activity()）', () {
    const table = <String, ProcessActivity>{
      'read': ProcessActivity.read,
      'read_image': ProcessActivity.readImage,
      'grep': ProcessActivity.search,
      'glob': ProcessActivity.search,
      'browser_inspect': ProcessActivity.search,
      'subagent_inspect': ProcessActivity.search,
      'terminal_inspect': ProcessActivity.search,
      'write': ProcessActivity.write,
      'edit': ProcessActivity.edit,
      'apply_patch': ProcessActivity.edit,
      'bash': ProcessActivity.commands,
      'pwsh': ProcessActivity.commands,
      'exec_command': ProcessActivity.commands,
      'write_stdin': ProcessActivity.commands,
      'terminal_run': ProcessActivity.commands,
      'run_code': ProcessActivity.code,
      'web_search': ProcessActivity.webSearch,
      'web_fetch': ProcessActivity.webFetch,
      'subagent': ProcessActivity.subagents,
      'subagent_codex': ProcessActivity.subagents,
      'todo_write': ProcessActivity.plan,
      'create_goal': ProcessActivity.plan,
      'update_goal': ProcessActivity.plan,
      'get_goal': ProcessActivity.plan,
      'ask_user_question': ProcessActivity.questions,
      'request_user_input': ProcessActivity.questions,
      // DSH 的兜底：所有其它名字（包括大小写不同/命名空间前缀/MCP 工具）。
      'list_agents': ProcessActivity.tools,
      'job_kill': ProcessActivity.tools,
      'send_message': ProcessActivity.tools,
      'functions.read': ProcessActivity.tools,
      'mcp.read': ProcessActivity.tools,
      'Read': ProcessActivity.tools,
      'shell': ProcessActivity.tools,
      'read_file': ProcessActivity.tools,
      '': ProcessActivity.tools,
    };
    for (final entry in table.entries) {
      test('${entry.key.isEmpty ? '<空名>' : entry.key} → ${entry.value.name}', () {
        expect(processActivityOf(entry.key), entry.value);
      });
    }
    test('null 工具名兜底 tools', () {
      expect(processActivityOf(null), ProcessActivity.tools);
    });
    test('十四条类别全部可达（含 context，供整组注入语义对齐）', () {
      expect(ProcessActivity.values, hasLength(14));
    });
  });

  group('M4：组抬头 = 类别标签，不含调用计数', () {
    test('单类别：已读取文件（不出现「1 次工具调用」）', () {
      final header = processGroupHeader(
        groupOf([toolRow('read', status: 'success')]),
        running: false,
      );
      expect(header, '已读取文件');
      expect(header, isNot(contains('次工具调用')));
      expect(header, isNot(contains('1')));
    });

    test('两类别都用「已」开头 → 「并」，第二个去掉前导「已」', () {
      final header = processGroupHeader(
        groupOf([
          toolRow('read', seq: 1, status: 'success'),
          toolRow('grep', seq: 2, status: 'success'),
        ]),
        running: false,
      );
      expect(header, '已读取文件并搜索代码');
    });

    test('两类别非共同前缀 → 原样用「并」连接', () {
      final header = processGroupHeader(
        groupOf([
          toolRow('bash', seq: 1, status: 'success'),
          toolRow('read', seq: 2, status: 'success'),
        ]),
        running: false,
      );
      expect(header, '执行了命令并已读取文件');
    });

    test('三类别：逗号连接，中文不再去「已」', () {
      final header = processGroupHeader(
        groupOf([
          toolRow('read', seq: 1, status: 'success'),
          toolRow('grep', seq: 2, status: 'success'),
          toolRow('bash', seq: 3, status: 'success'),
        ]),
        running: false,
      );
      expect(header, '已读取文件，已搜索代码，执行了命令');
    });

    test('超过三类：只取前三 + 「等」', () {
      final header = processGroupHeader(
        groupOf([
          toolRow('read', seq: 1, status: 'success'),
          toolRow('grep', seq: 2, status: 'success'),
          toolRow('bash', seq: 3, status: 'success'),
          toolRow('web_search', seq: 4, status: 'success'),
        ]),
        running: false,
      );
      expect(header, '已读取文件，已搜索代码，执行了命令等');
    });

    test('按次数降序排行；同次数保持首次出现顺序（DSH 稳定排序）', () {
      ProcessGroup group(List<String> names) => groupOf([
            for (var i = 0; i < names.length; i++)
              toolRow(names[i], seq: i + 1, status: 'success'),
          ]);
      expect(
        processGroupHeader(group(['read', 'bash', 'read']), running: false),
        '已读取文件并执行了命令',
      );
      expect(
        processGroupHeader(group(['bash', 'read']), running: false),
        '执行了命令并已读取文件',
      );
      // 4 次调用、3 个类别：read=2 排第一，bash/grep 同次数按首次出现排序。
      expect(
        processGroupHeader(
          group(['read', 'bash', 'grep', 'read']),
          running: false,
        ),
        '已读取文件，执行了命令，已搜索代码',
      );
    });

    test('无工具调用的组：完成态「已完成分析」，不是「0 次工具调用」', () {
      final group = groupOf([
        const ProcessRow.reasoning(
          seq: 1,
          step: 1,
          reasoning: '想一想',
          reasoningChars: 3,
        ),
      ]);
      expect(processGroupHeader(group, running: false), '已完成分析');
    });

    test('运行中：用实时类别而不是计数；preparing 用预备标签', () {
      expect(
        processGroupHeader(
          groupOf([toolRow('read', status: 'running')]),
          running: true,
        ),
        '正在读取文件',
      );
      expect(
        processGroupHeader(
          groupOf([toolRow('bash', status: 'running')]),
          running: true,
        ),
        '正在运行命令',
      );
      expect(
        processGroupHeader(
          groupOf([toolRow('read', status: 'running', preparing: true)]),
          running: true,
        ),
        '准备读取文件',
      );
      expect(
        processGroupHeader(
          groupOf([
            const ProcessRow.reasoning(
              seq: 1,
              step: 1,
              reasoning: '想一想',
              reasoningChars: 3,
            ),
          ]),
          running: true,
        ),
        '正在分析请求',
      );
    });

    test('运行中取最新一条 running 行的类别（DSH live activity）', () {
      final header = processGroupHeader(
        groupOf([
          toolRow('read', seq: 1, status: 'success'),
          toolRow('bash', seq: 2, status: 'running'),
        ]),
        running: true,
      );
      expect(header, '正在运行命令');
    });

    test('S1 liveProcessDetail：标准/详细档附实时细节，简洁/完全展开不附', () {
      final group = groupOf([toolRow('bash', status: 'running')]);
      expect(
        processGroupHeader(
          group,
          running: true,
          showDetail: true,
          runningDetail: 'ls -la',
        ),
        '正在运行命令 · ls -la',
      );
      expect(
        processGroupHeader(group, running: true, showDetail: false),
        '正在运行命令',
      );
      // 细节归一：压空白、去首尾空白、≤160 字（末尾省略号）。
      expect(
        processGroupHeader(
          group,
          running: true,
          showDetail: true,
          runningDetail: '  a\r\n  b  ',
        ),
        '正在运行命令 · a b',
      );
      final long = processGroupHeader(
        group,
        running: true,
        showDetail: true,
        runningDetail: 'x' * 300,
      );
      final detail = long.split(' · ').last;
      expect(detail.length, 160);
      expect(detail.endsWith('…'), isTrue);
      // 空细节不追加分隔符。
      expect(
        processGroupHeader(
          group,
          running: true,
          showDetail: true,
          runningDetail: '   ',
        ),
        '正在运行命令',
      );
    });

    test('英文标签与连接规则（DSH en locale）', () {
      L10n.lang = 'en';
      expect(
        processGroupHeader(
          groupOf([toolRow('read', status: 'success')]),
          running: false,
        ),
        'Read files',
      );
      expect(
        processGroupHeader(
          groupOf([toolRow('bash', status: 'success')]),
          running: false,
        ),
        'Ran commands',
      );
      expect(
        processGroupHeader(
          groupOf([
            toolRow('read', seq: 1, status: 'success'),
            toolRow('bash', seq: 2, status: 'success'),
          ]),
          running: false,
        ),
        'Read files and ran commands',
      );
      expect(
        processGroupHeader(
          groupOf([
            toolRow('read', seq: 1, status: 'success'),
            toolRow('bash', seq: 2, status: 'success'),
            toolRow('grep', seq: 3, status: 'success'),
          ]),
          running: false,
        ),
        'Read files, ran commands, searched code',
      );
      expect(
        processGroupHeader(
          groupOf([toolRow('bash', status: 'running')]),
          running: true,
        ),
        'Running commands',
      );
    });
  });

  group('M5：思考行标题与折叠摘要（DSH ReasoningRow 同规则）', () {
    test('落定态取全文首行，去掉 ** 标记', () {
      expect(
        reasoningPreviewText('**先看目录**\n第二行', running: false),
        '先看目录',
      );
      expect(reasoningPreviewText('只有一行', running: false), '只有一行');
      expect(reasoningPreviewText('', running: false), '');
    });

    test('运行中取「最近完成段落首行」，未完成的单行不产生预览', () {
      // 单段落多行：首行已完成 → 预览是首行（不是最后一行）。
      expect(
        reasoningPreviewText('first line\nsecond line\n', running: true),
        'first line',
      );
      // 空行分段：取最后一段的首行。
      expect(
        reasoningPreviewText('a\n\n  **b**  \nrest\n', running: true),
        'b',
      );
      // 只有一行且没有换行 → 段落未完成，无预览。
      expect(reasoningPreviewText('还在想', running: true), '');
      expect(reasoningPreviewText('', running: true), '');
    });

    test('截断总长 ≤ max（默认 120，max-1 + 省略号）', () {
      final preview = reasoningPreviewText('x' * 300, running: false);
      expect(preview.length, 120);
      expect(preview.endsWith('…'), isTrue);
      expect(reasoningPreviewText('x' * 5, running: false, max: 5), 'x' * 5);
      expect(reasoningPreviewText('x' * 9, running: false, max: 5).length, 5);
    });

    test('ProcessRow.reasoningPreview 与落定摘要同源', () {
      const row = ProcessRow.reasoning(
        seq: 1,
        step: 1,
        reasoning: '第一行\n第二行',
        reasoningChars: 7,
      );
      expect(row.reasoningPreview(), '第一行');
    });
  });

  group('S1：展示策略布尔（DSH presentation-policy 对齐）', () {
    test('standard 开启 settledReasoningPreview 与 liveProcessDetail', () {
      const policy = TurnFoldPolicy(mode: WorkStepDisplayMode.standard);
      expect(policy.settledReasoningPreview, isTrue);
      expect(policy.liveProcessDetail, isTrue);
    });

    test('四档矩阵：预览 = 非简洁；实时细节 = 标准/详细', () {
      final preview = <WorkStepDisplayMode, bool>{};
      final detail = <WorkStepDisplayMode, bool>{};
      for (final mode in WorkStepDisplayMode.values) {
        final policy = TurnFoldPolicy(mode: mode);
        preview[mode] = policy.settledReasoningPreview;
        detail[mode] = policy.liveProcessDetail;
      }
      expect(preview, {
        WorkStepDisplayMode.concise: false,
        WorkStepDisplayMode.standard: true,
        WorkStepDisplayMode.detailed: true,
        WorkStepDisplayMode.expanded: true,
      });
      expect(detail, {
        WorkStepDisplayMode.concise: false,
        WorkStepDisplayMode.standard: true,
        WorkStepDisplayMode.detailed: true,
        WorkStepDisplayMode.expanded: false,
      });
    });

    test('Q5 未裁决：foldCompletedTurns 保持现状（详细档不自动折叠）', () {
      expect(
        const TurnFoldPolicy(mode: WorkStepDisplayMode.standard)
            .foldCompletedTurns,
        isTrue,
      );
      expect(
        const TurnFoldPolicy(mode: WorkStepDisplayMode.detailed)
            .foldCompletedTurns,
        isFalse,
      );
    });
  });

  group('S4：只有 name delta → preparing；tool/call 到达后恢复 running', () {
    test('name delta 单独到达 → 过程行 preparing 且 running（参与抬头）', () {
      final turn = turnOf([
        ev(1, 'turn/start', {'turn': 1}),
        ev(2, 'assistant/chunk', {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'toolCall': 'read',
          'argumentsDelta': '{"pa',
        }),
      ]);
      final row = turn.groups.single.rows.single;
      expect(row.isTool, isTrue);
      expect(row.preparing, isTrue);
      expect(row.running, isTrue);
      expect(
        processGroupHeader(turn.groups.single, running: true),
        '准备读取文件',
      );
    });

    test('tool/call 到达 → 不再是 preparing（即使参数为空）', () {
      final turn = turnOf([
        ev(1, 'turn/start', {'turn': 1}),
        ev(2, 'assistant/chunk', {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'toolCall': 'read',
          'argumentsDelta': '',
        }),
        ev(3, 'tool/call', {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'name': 'read',
          'arguments': '{}',
        }),
      ]);
      final row = turn.groups.single.rows.single;
      expect(row.preparing, isFalse);
      expect(row.status, 'running');
    });

    test('tool/result 先到（历史倒序）也不是 preparing，且状态已落定', () {
      final turn = turnOf([
        ev(1, 'turn/start', {'turn': 1}),
        ev(2, 'tool/result', {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'name': 'read',
          'text': 'ok',
        }),
      ]);
      final row = turn.groups.single.rows.single;
      expect(row.preparing, isFalse);
      expect(row.status, 'success');
    });

    test('没有名字的 arguments delta 不伪造 preparing 行语义', () {
      final turn = turnOf([
        ev(1, 'turn/start', {'turn': 1}),
        ev(2, 'assistant/chunk', {
          'turn': 1,
          'step': 1,
          'callId': 'c1',
          'argumentsDelta': '{"pa',
        }),
      ]);
      final row = turn.groups.single.rows.single;
      expect(row.preparing, isFalse);
    });
  });

  group('M3：opaque developer/message 门控', () {
    test('developer/message 且无受限 toolChanges → 注入行', () {
      expect(timelineIsOpaqueDeveloperMessage('developer/message', null), isTrue);
    });

    test('有 toolChanges 的 developer/message 不走注入行（#184 工具变更行）', () {
      expect(
        timelineIsOpaqueDeveloperMessage(
          'developer/message',
          const ToolRegistryChange(added: ['read'], removed: []),
        ),
        isFalse,
      );
    });

    test('其它事件类型不受影响', () {
      expect(timelineIsOpaqueDeveloperMessage('future/event', null), isFalse);
      expect(timelineIsOpaqueDeveloperMessage('user/message', null), isFalse);
      expect(timelineIsOpaqueDeveloperMessage(null, null), isFalse);
    });

    test('固定标题：中文「上下文注入」/ 英文「Injected context」', () {
      expect(timelineContextInjectionTitle(), '上下文注入');
      L10n.lang = 'en';
      expect(timelineContextInjectionTitle(), 'Injected context');
    });
  });

  group('S5：单项工具变更降级', () {
    test('单项新增/移除 → 不可展开的一行标题（DSH toolAdded/toolRemoved）', () {
      expect(
        singleToolChangeTitle(
          const ToolRegistryChange(added: ['read'], removed: []),
        ),
        '已添加工具：read',
      );
      expect(
        singleToolChangeTitle(
          const ToolRegistryChange(added: [], removed: ['old_tool']),
        ),
        '已移除工具：old_tool',
      );
    });

    test('多项/空 → 不走 single 分支（仍用 #184 计数折叠卡）', () {
      expect(
        singleToolChangeTitle(
          const ToolRegistryChange(added: ['a', 'b'], removed: []),
        ),
        isNull,
      );
      expect(
        singleToolChangeTitle(
          const ToolRegistryChange(added: ['a'], removed: ['b']),
        ),
        isNull,
      );
      expect(
        singleToolChangeTitle(const ToolRegistryChange(added: [], removed: [])),
        isNull,
      );
      expect(singleToolChangeTitle(null), isNull);
    });

    test('英文文案', () {
      L10n.lang = 'en';
      expect(
        singleToolChangeTitle(
          const ToolRegistryChange(added: ['read'], removed: []),
        ),
        'Tool added: read',
      );
      expect(
        singleToolChangeTitle(
          const ToolRegistryChange(added: [], removed: ['old']),
        ),
        'Tool removed: old',
      );
    });
  });
}
