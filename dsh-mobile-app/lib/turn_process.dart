import 'l10n.dart';
import 'models.dart';
import 'timeline.dart' show timelineIsInjectedNoise;

/// issue #52（ADR 0027 §2）：轮次过程折叠与工作步骤展示模式的**唯一规则实现**。
///
/// 本文件只做纯投影，不依赖 Flutter：从服务端事件（[ChatEvent]）折叠出
/// 「轮次 → 过程组（按事件 `step` 派生）→ 过程行（思考/工具调用）」结构，
/// 并提供展示模式、收起时机、强制展开、用时文案与分批规则。
/// ChatScreen 只负责把这里算出的结构渲染出来，不再复刻判据。
///
/// 事件可能按任意顺序到达（历史最新在前、实时正序、分页重叠），因此折叠过程
/// 全部是**顺序无关**的：按 seq/时间取极值，按 callId 去重，渲染前再按 seq 排序。

/// 工作步骤展示模式四档（信息密度，不是普通/调试模式的可见性开关）。
enum WorkStepDisplayMode { concise, standard, detailed, expanded }

/// 收起时机两档：回答结束后立即收起，或等下一次有新消息（含远端）时再收起。
enum TurnFoldTiming { afterAnswer, onNewMessage }

// ── issue #70（ADR 0027 §2 实时态）：运行中思考（provisional）的流式缓冲 ──────
//
// 分层同 ADR 0027：`TurnProcessTracker` 只承载**持久**事件投影；流式 reasoning
// 是纯渲染态，单独放在本文件的 [LiveReasoningBuffer]（不依赖 Flutter，可单测）。
// 活动条与过程块的 provisional 行读同一份 [LiveReasoning] 快照，不存在第二份文本。

/// 运行中思考缓冲的快照（不可变，供渲染层与活动条同源读取）。
class LiveReasoning {
  const LiveReasoning({
    required this.turn,
    required this.step,
    required this.text,
    required this.chars,
    required this.firstSeq,
  });

  final int turn;
  final int? step;
  final String text;

  /// `text.length`（UTF-16 code unit）；活动条与展开态标签共用同一口径。
  final int chars;

  /// 该 (turn, step) 首个 reasoning delta 的 seq。
  ///
  /// 落定后持久 reasoning 行的排序键继承它（[TurnProcessTracker.noteReasoningStart]），
  /// 保证「provisional 行 → 持久行」不发生上下跳位。
  final int firstSeq;
}

/// 运行中（provisional）思考缓冲：**唯一**流式来源。
///
/// 键 = `turn:step`（step 缺失时用 `turn:null`，与 tracker 的退化组同口径）：
/// - 同一轮只保留当前最大 step 的条目；更小 step 的迟到 chunk 一律丢弃；
/// - [closeStep]/[closeTurn] 写入关闭集合（tombstone），迟到 chunk 不会复活 provisional；
/// - [append] 返回 true 表示键集合发生**可见结构变化**（首现/切换），
///   调用方据此重建过程计划；纯文本增长返回 false（只通知行级 ValueNotifier）。
class LiveReasoningBuffer {
  final Map<String, _LiveEntry> _entries = {};
  final Set<String> _closedKeys = {};
  final Map<int, int> _closedMaxStep = {};
  final Set<int> _closedTurns = {};

  /// 无 seq 的 chunk（旧宿主/异常投影）用足够大的排序键：宁可排在尾部，也不打乱已有序。
  static const int _unknownSeq = 1 << 30;

  static String keyOf(int turn, int? step) => '$turn:${step ?? 'null'}';

  /// 该 (turn, step) 的首个 delta seq；没有活动条目返回 null。
  int? firstSeqOf(int turn, int? step) => _entries[keyOf(turn, step)]?.firstSeq;

  /// 当前应渲染的唯一 provisional：取最大轮次的最大 step（不同轮不可能同时流式）。
  LiveReasoning? get current {
    _LiveEntry? best;
    for (final entry in _entries.values) {
      if (best == null ||
          entry.turn > best.turn ||
          (entry.turn == best.turn &&
              _stepRank(entry.step) > _stepRank(best.step))) {
        best = entry;
      }
    }
    return best?.snapshot();
  }

  /// 追加一段 delta；返回是否发生**可见结构变化**（需要重建过程计划）。
  bool append(int turn, int? step, String delta, {int? seq}) {
    LiveProcessCounters.appends++;
    final key = keyOf(turn, step);
    if (_closedTurns.contains(turn) || _closedKeys.contains(key)) return false;
    final closedMax = _closedMaxStep[turn];
    if (step != null && closedMax != null && step <= closedMax) return false;

    final sameTurn = <_LiveEntry>[
      for (final entry in _entries.values)
        if (entry.turn == turn) entry,
    ];
    if (sameTurn.isNotEmpty) {
      final entry = sameTurn.length == 1
          ? sameTurn.first
          : sameTurn.reduce(
              (a, b) => _stepRank(b.step) > _stepRank(a.step) ? b : a,
            );
      if (step == null) {
        // 未知 step 的迟到 chunk 不得覆盖已知 step（否则旧文本会混进新 step）。
        if (entry.step != null) return false;
        entry.write(delta);
        return false;
      }
      if (entry.step == null) {
        // 退化键 → 明确 step：关闭退化键并切换。
        _closeEntry(entry);
        _entries[key] = _LiveEntry(
          turn: turn,
          step: step,
          firstSeq: seq ?? _unknownSeq,
        )..write(delta);
        LiveProcessCounters.structuralChanges++;
        return true;
      }
      if (step < entry.step!) return false;
      if (step > entry.step!) {
        _closeEntry(entry);
        _entries[key] = _LiveEntry(
          turn: turn,
          step: step,
          firstSeq: seq ?? _unknownSeq,
        )..write(delta);
        LiveProcessCounters.structuralChanges++;
        return true;
      }
      entry.write(delta);
      return false;
    }

    // 该轮没有活动条目：不同轮不可能同时流式——更早轮一律关闭（迟到 chunk 丢弃）。
    if (_entries.isNotEmpty) {
      var maxTurn = -1;
      for (final entry in _entries.values) {
        if (entry.turn > maxTurn) maxTurn = entry.turn;
      }
      if (turn < maxTurn) return false;
      if (turn > maxTurn) {
        for (final entry in _entries.values.toList()) {
          if (entry.turn >= turn) continue;
          _closedTurns.add(entry.turn);
          _closeEntry(entry);
        }
      }
    }
    _entries[key] = _LiveEntry(
      turn: turn,
      step: step,
      firstSeq: seq ?? _unknownSeq,
    )..write(delta);
    LiveProcessCounters.structuralChanges++;
    return true;
  }

  /// 落定（`assistant/message`）：关闭该轮 step<=[settledStep] 与 step==null 的键。
  ///
  /// [settledStep] 缺失（旧内核/无 step 的 message）时关闭该轮全部活动键，并用被关闭的
  /// numeric step 作为上限挡住迟到 chunk（不波及后续更大 step 的正常流）。
  bool closeStep(int turn, int? settledStep) {
    var changed = false;
    var maxClosed = _closedMaxStep[turn];
    for (final entry in _entries.values.toList()) {
      if (entry.turn != turn) continue;
      final close =
          settledStep == null ||
          entry.step == null ||
          entry.step! <= settledStep;
      if (!close) continue;
      if (entry.step != null &&
          (maxClosed == null || entry.step! > maxClosed)) {
        maxClosed = entry.step;
      }
      _closeEntry(entry);
      changed = true;
    }
    // 退化组（step==null）始终写 tombstone：迟到 chunk 不得复活。
    _closedKeys.add(keyOf(turn, null));
    if (settledStep != null) {
      if (maxClosed == null || settledStep > maxClosed) maxClosed = settledStep;
    }
    if (maxClosed != null) {
      final prev = _closedMaxStep[turn];
      _closedMaxStep[turn] = prev == null || maxClosed > prev
          ? maxClosed
          : prev;
    }
    return changed;
  }

  /// 轮末/中断（`turn/end`，任意 reason）：关闭该轮全部键并整轮拒收迟到 chunk。
  bool closeTurn(int turn) {
    var changed = false;
    for (final entry in _entries.values.toList()) {
      if (entry.turn != turn) continue;
      _closeEntry(entry);
      changed = true;
    }
    _closedTurns.add(turn);
    return changed;
  }

  /// 切会话 / reset：清空一切（含关闭集合，避免跨会话串扰）。
  void clear() {
    _entries.clear();
    _closedKeys.clear();
    _closedMaxStep.clear();
    _closedTurns.clear();
  }

  /// live 窗口裁剪：丢掉 firstSeq 早于 [beforeSeq] 的条目，并回收更早轮的关闭集合。
  void pruneBefore(int beforeSeq) {
    _entries.removeWhere((_, entry) => entry.firstSeq < beforeSeq);
    if (_entries.isEmpty) return;
    var oldest = _unknownSeq;
    for (final entry in _entries.values) {
      if (entry.turn < oldest) oldest = entry.turn;
    }
    final floor = oldest - 1;
    _closedTurns.removeWhere((turn) => turn < floor);
    _closedMaxStep.removeWhere((turn, _) => turn < floor);
    _closedKeys.removeWhere((key) => _turnOfKey(key) < floor);
  }

  /// 关闭集合有界：只保留最近两轮的键（`turn/start` 推进 live 轮次时调用）。
  void trimClosedTurns(int liveTurn) {
    final floor = liveTurn - 1;
    _closedTurns.removeWhere((turn) => turn < floor);
    _closedMaxStep.removeWhere((turn, _) => turn < floor);
    _closedKeys.removeWhere((key) => _turnOfKey(key) < floor);
  }

  void _closeEntry(_LiveEntry entry) {
    _entries.remove(entry.key);
    _closedKeys.add(entry.key);
  }

  static int _stepRank(int? step) => step ?? -1;

  static int _turnOfKey(String key) {
    final index = key.indexOf(':');
    return int.tryParse(index < 0 ? key : key.substring(0, index)) ?? 0;
  }
}

/// issue #188（M5）：思考行折叠摘要的**唯一**规则，对齐 DSH 本体
/// `chat/ReasoningRow.tsx:31-36,64-69`（`firstLine` / `latestCompletedParagraphFirstLine`
/// + `replaceAll('**','')`）。
///
/// - 运行中（`running: true`）取「**最近完成段落首行**」：段落以空行分隔，只有首行
///   已由换行结束的段落才算完成；未完成的单行不产生预览（DSH 同规则）。
/// - 落定后取**全文首行**。
/// - 摘要去掉 Markdown 粗体标记 `**` 并去首尾空白；超长按总长 ≤ [max] 截断
///   （`max-1` + 省略号 U+2026，沿用 issue #70 的截断口径）。
String reasoningPreviewText(
  String text, {
  required bool running,
  int max = 120,
}) {
  if (text.isEmpty) return '';
  final raw = (running
          ? _latestCompletedParagraphFirstLine(text)
          : _firstLineOf(text))
      .replaceAll('**', '')
      .trim();
  if (raw.isEmpty) return '';
  if (raw.length <= max) return raw;
  if (max <= 0) return '';
  return '${raw.substring(0, max - 1)}…';
}

String _firstLineOf(String text) {
  final newline = text.indexOf('\n');
  return newline == -1 ? text : text.substring(0, newline);
}

/// DSH `latestCompletedParagraphFirstLine` 的逐行等价实现（含空行/缩进空行分隔）。
String _latestCompletedParagraphFirstLine(String text) {
  var summary = '';
  var paragraphStart = 0;
  final separator = RegExp(r'\r?\n(?:[\t ]*\r?\n)+');
  while (true) {
    final nextParagraph = separator.firstMatch(
      text.substring(paragraphStart),
    );
    final match = nextParagraph == null
        ? null
        : (
            index: paragraphStart + nextParagraph.start,
            length: nextParagraph.end - nextParagraph.start,
          );
    final paragraphEnd = match == null
        ? text.length
        : match.index + text.substring(match.index, match.index + match.length).indexOf('\n');
    final newline = text.indexOf('\n', paragraphStart);
    if (newline != -1 && newline <= paragraphEnd) {
      final candidate = text.substring(paragraphStart, newline).trim();
      if (candidate.isNotEmpty) summary = candidate;
    }
    if (match == null) return summary;
    paragraphStart = match.index + match.length;
  }
}

/// issue #70：仅测试/诊断用的计数钩子（**不参与业务判断**，生产路径只自增）。
///
/// 用途：证明「流式 delta 只更新该行，不重建整轮/整页计划」——200 个 delta 的
/// widget 用例据此断言重建次数上限（issue 预审补充「性能与滚动 / 测试补充」）。
class LiveProcessCounters {
  static int appends = 0;
  static int structuralChanges = 0;
  static int pageBuilds = 0;
  static int processPlanBuilds = 0;
  static int provisionalRowBuilds = 0;

  static void reset() {
    appends = 0;
    structuralChanges = 0;
    pageBuilds = 0;
    processPlanBuilds = 0;
    provisionalRowBuilds = 0;
  }
}

class _LiveEntry {
  _LiveEntry({required this.turn, required this.step, required this.firstSeq});

  final int turn;
  final int? step;
  final int firstSeq;
  final StringBuffer _buffer = StringBuffer();

  String get key => LiveReasoningBuffer.keyOf(turn, step);
  int get chars => _buffer.length;
  void write(String delta) => _buffer.write(delta);

  LiveReasoning snapshot() => LiveReasoning(
    turn: turn,
    step: step,
    text: _buffer.toString(),
    chars: chars,
    firstSeq: firstSeq,
  );
}

/// 过程行种类：思维链与工具调用。
enum ProcessRowKind { reasoning, tool }

/// 过程行：轮次过程中呈现一次思考或一次工具调用的一行时间线条目。
class ProcessRow {
  final ProcessRowKind kind;
  final int seq;

  /// 宿主步骤边界；缺 step 的事件为 null（退化为整轮一组）。
  final int? step;

  /// 工具调用关联 id（tool 行）。
  final String? callId;
  final String? toolName;
  final String status;
  final bool isError;

  /// issue #188（S4）：只有工具名增量（name delta）、尚无 `tool/call` 的**预备态**。
  ///
  /// DSH 语义（`tool-call-model.ts:20,394-396`、`ToolRow.tsx:204`）：preparing 行
  /// 仍然计一次调用、参与类别抬头，但**不可展开**，也不显示“运行中”。
  /// 落定（`tool/call`/`tool/result` 到达）后由 tracker 重建为非预备行。
  final bool preparing;

  /// 思维链正文（reasoning 行；空串表示旧内核只给了字数）。
  final String reasoning;
  final int reasoningChars;

  /// 思考行对应的 durable 事件 seq / 详情指针（供“展开时加载完整思考”）。
  final int? detailSeq;
  final bool detailAvailable;

  const ProcessRow.reasoning({
    required this.seq,
    this.step,
    required this.reasoning,
    required this.reasoningChars,
    this.detailSeq,
    this.detailAvailable = false,
  }) : kind = ProcessRowKind.reasoning,
       callId = null,
       toolName = null,
       status = 'complete',
       isError = false,
       preparing = false;

  const ProcessRow.tool({
    required this.seq,
    this.step,
    required this.callId,
    this.toolName,
    this.status = 'running',
    this.isError = false,
    this.preparing = false,
    this.detailSeq,
    this.detailAvailable = false,
  }) : kind = ProcessRowKind.tool,
       reasoning = '',
       reasoningChars = 0;

  bool get isTool => kind == ProcessRowKind.tool;
  bool get isReasoning => kind == ProcessRowKind.reasoning;
  bool get running => isTool && status == 'running';

  /// 落定思考行的折叠摘要：全文首行（issue #188 M5，DSH `ReasoningRow` 同规则）。
  String reasoningPreview({int max = 120}) =>
      reasoningPreviewText(reasoning, running: false, max: max);
}

/// 过程组：按宿主步骤边界聚合的一组过程行；折叠时由过程组抬头代表。
class ProcessGroup {
  /// null = 缺 step 的退化组（整轮一组）。
  final int? step;
  final List<ProcessRow> rows;

  const ProcessGroup({required this.step, required this.rows});

  int get toolCount => rows.where((r) => r.isTool).length;
  int get reasoningCount => rows.where((r) => r.isReasoning).length;
  int get reasoningChars => rows.fold(0, (sum, r) => sum + r.reasoningChars);

  /// 组内还有正在跑的工具调用。
  bool get running => rows.any((r) => r.running);

  /// 组内存在失败的工具调用。
  bool get hasError => rows.any((r) => r.isError);
}

/// 轮次过程：一个轮次内由思考与工具调用组成的可见执行过程。
class TurnProcess {
  final int turn;

  /// 该轮 `turn/start` 的持久序号（渲染锚点，也是轮次导航的边界键）。
  /// [partial] 为真时该值是**该轮最早可观察事件**的合成锚点（历史窗口缺 turn/start）。
  final int startSeq;

  /// 该轮 `turn/end` 的持久序号；历史截断/仍在运行时为 null。
  final int? endSeq;

  /// issue #60 R04：部分轮次（初次 50 条窗口只含中后段事件、缺 `turn/start`）。
  final bool partial;

  final bool ended;

  /// `turn/end` 的 `reason.kind`（completed/aborted/interrupted/error…）。
  final String? endReasonKind;

  /// 轮次起止事件时间（Unix 毫秒，来自摘要顶层 `time`）；旧宿主为 null。
  final int? startedAtMs;
  final int? endedAtMs;

  final List<ProcessGroup> groups;

  /// 该轮期间出现的真人 user 消息 seq（用于切段与「轮内有插话」默认展开）。
  final List<int> humanUserSeqs;

  const TurnProcess({
    required this.turn,
    required this.startSeq,
    this.endSeq,
    this.partial = false,
    this.ended = false,
    this.endReasonKind,
    this.startedAtMs,
    this.endedAtMs,
    this.groups = const [],
    this.humanUserSeqs = const [],
  });

  int get toolCount => groups.fold(0, (sum, g) => sum + g.toolCount);
  int get reasoningChars => groups.fold(0, (sum, g) => sum + g.reasoningChars);

  /// 单轮过程行总数（分批展示的上限基准）。
  int get rowCount => groups.fold(0, (sum, g) => sum + g.rows.length);

  /// 过程行按 seq 展开（组顺序 + 组内顺序），供分段与分批使用。
  List<ProcessRow> get rows => [for (final group in groups) ...group.rows];

  /// 轮内有插话：本轮边界内出现了真人 user 消息（含远端）。
  ///
  /// issue #79：插话只让该轮在「回答后」档**默认展开**（可手动折叠）；
  /// 运行中/异常结束才是硬强制展开，「下次有新消息」档仍按新消息自动收起。
  bool get hasInterjection => humanUserSeqs.any(
    (seq) => seq > startSeq && (endSeq == null || seq < endSeq!),
  );

  /// 异常结束（aborted/interrupted/error）：强制展开且不显示用时。
  bool get abnormalEnd =>
      const {'aborted', 'interrupted', 'error'}.contains(endReasonKind);

  /// 强制展开（不看策略）：轮次未结束、异常结束。
  ///
  /// issue #79：轮内插话不再进入强制展开——结束后「回答后」档默认展开但可手动折叠；
  /// 运行中与 aborted/interrupted/error 仍不可折叠。
  bool get forceExpanded => !ended || abnormalEnd;

  /// 仅正常完成且两端的 `time` 都可用时才算用时；旧宿主/异常结束一律不显示。
  /// 桌面口径：`Math.max(1000, end - start)`（不足 1 秒按 1 秒显示）。
  int? get durationMs {
    if (!ended || abnormalEnd) return null;
    final start = startedAtMs;
    final end = endedAtMs;
    if (start == null || end == null || end < start) return null;
    final delta = end - start;
    return delta < 1000 ? 1000 : delta;
  }
}

/// 过程组折叠方式（对应桌面策略表 `stepGrouping` 三态）。
enum StepGrouping {
  /// 总是按 step 分组（运行中与历史都是过程组抬头）。
  collapsed,

  /// 只有已完成的轮按 step 分组；运行中的轮平铺过程行。
  history,

  /// 从不分组：整轮展开后过程行平铺。
  none,
}

/// issue #108 v4：运行中过程段呈现方式。
enum LiveSegmentMode { summary, expanded }

/// issue #108 v4：运行中过程组呈现方式。
enum LiveGroupMode {
  /// 不显示组（简洁：仅手动展开段后出现，默认展开）。
  hidden,

  /// 显示组抬头但默认折叠（标准）。
  collapsed,

  /// 显示组抬头且默认展开（详细）。
  expanded,

  /// 不分组、过程行平铺（完全展开）。
  flat,
}

/// issue #108 v4：已完成轮的过程组。
enum CompletedGroupMode { hidden, collapsed, flat }

/// 展示模式 → 折叠策略的映射表（issue #52 note 1700 / 桌面
/// `presentation-policy.js` 的 `foldCompletedTurns / stepGrouping /
/// liveProcessDetail / settledReasoningPreview` 四字段）。
///
/// 注意：**单张工具卡在所有档位默认收起**（桌面 useDisclosure 默认关闭），
/// 「完全展开」只影响整轮/过程组是否保持展开，不自动展开工具卡。
class TurnFoldPolicy {
  final WorkStepDisplayMode mode;
  final TurnFoldTiming timing;

  const TurnFoldPolicy({
    this.mode = WorkStepDisplayMode.standard,
    this.timing = TurnFoldTiming.afterAnswer,
  });

  /// 已完成整轮是否自动收起：只有简洁/标准收起；详细/完全展开保留段展开。
  bool get foldCompletedTurns =>
      mode == WorkStepDisplayMode.concise ||
      mode == WorkStepDisplayMode.standard;

  /// 运行中过程段：简洁一行摘要；其余展开。
  LiveSegmentMode get liveSegment => mode == WorkStepDisplayMode.concise
      ? LiveSegmentMode.summary
      : LiveSegmentMode.expanded;

  /// 运行中过程组（v4）：简洁隐藏（手动展开段后默认展开）、标准折叠、
  /// 详细展开、完全展开平铺。
  LiveGroupMode get liveGroups => switch (mode) {
    WorkStepDisplayMode.concise => LiveGroupMode.hidden,
    WorkStepDisplayMode.standard => LiveGroupMode.collapsed,
    WorkStepDisplayMode.detailed => LiveGroupMode.expanded,
    WorkStepDisplayMode.expanded => LiveGroupMode.flat,
  };

  /// 运行中详情是否自动展开：仅完全展开的**当前轮**；完成/历史不自动。
  bool get liveDetailsAutoExpanded => mode == WorkStepDisplayMode.expanded;

  /// 活动条：简洁隐藏；标准常显；详细/完全展开按可见行去重。
  bool get liveActivityBarVisible => mode != WorkStepDisplayMode.concise;

  /// 已完成过程组：详细显示折叠抬头；完全展开平铺；简洁/标准不显示。
  CompletedGroupMode get completedGroups => switch (mode) {
    WorkStepDisplayMode.concise ||
    WorkStepDisplayMode.standard => CompletedGroupMode.hidden,
    WorkStepDisplayMode.detailed => CompletedGroupMode.collapsed,
    WorkStepDisplayMode.expanded => CompletedGroupMode.flat,
  };

  /// issue #188（S1）：已落定思考行是否显示首行预览。
  ///
  /// 对齐 DSH `presentation-policy.ts:25-50`：标准/详细/完全展开=false/true/true/true，
  /// 简洁档不显示。`foldCompletedTurns`（详细档自动折叠）**本次保持关闭**：Q5 未裁决，
  /// 打开会改变真机习惯（App 现有的详细档不折叠语义保持不变）。
  bool get settledReasoningPreview =>
      mode != WorkStepDisplayMode.concise;

  /// issue #188（S1）：运行中组抬头是否附实时细节（命令 / 路径 / 查询…）。
  ///
  /// 对齐 DSH 四档：简洁 false、标准 true、详细 true、完全展开 false。
  bool get liveProcessDetail =>
      mode == WorkStepDisplayMode.standard ||
      mode == WorkStepDisplayMode.detailed;

  /// 兼容旧判定：已完成是否按组（详细 collapsed；其余 none/flat）。
  StepGrouping get stepGrouping => switch (mode) {
    WorkStepDisplayMode.concise ||
    WorkStepDisplayMode.standard => StepGrouping.none,
    WorkStepDisplayMode.detailed => StepGrouping.collapsed,
    WorkStepDisplayMode.expanded => StepGrouping.none,
  };

  /// 旧兼容：已完成组是否以抬头呈现。
  bool get groupsCollapsedByDefault => mode == WorkStepDisplayMode.detailed;
}

/// 「下次有新消息」档的收起触发：该轮结束后出现了新的真人 user 消息。
bool newMessageArrivedAfter(TurnProcess turn, Iterable<int> humanUserSeqs) {
  final end = turn.endSeq;
  if (!turn.ended || end == null) return false;
  return humanUserSeqs.any((seq) => seq > end);
}

/// 整轮是否自动收起（不考虑用户手动覆盖；手动覆盖由界面层优先）。
bool turnAutoCollapsed(
  TurnProcess turn, {
  required TurnFoldPolicy policy,
  required Iterable<int> humanUserSeqs,
}) {
  if (turn.forceExpanded) return false;
  if (!policy.foldCompletedTurns) return false;
  switch (policy.timing) {
    case TurnFoldTiming.afterAnswer:
      // issue #79：轮内有插话 → 回答刚结束时保持默认展开（可手动折叠）；
      // 只影响「回答后」档，不让插话把「下次有新消息」档永久变成展开。
      if (turn.hasInterjection) return false;
      return true;
    case TurnFoldTiming.onNewMessage:
      return newMessageArrivedAfter(turn, humanUserSeqs);
  }
}

/// 旧兼容入口：过程组是否默认收起（issue #108 v4 的渲染改用
/// [TurnFoldPolicy.liveGroups]/[TurnFoldPolicy.completedGroups] 与手动覆盖）。
bool groupAutoCollapsed(
  ProcessGroup group, {
  required TurnFoldPolicy policy,
  bool turnRunning = false,
}) {
  if (turnRunning) {
    return switch (policy.liveGroups) {
      LiveGroupMode.expanded => false,
      LiveGroupMode.collapsed || LiveGroupMode.hidden => true,
      LiveGroupMode.flat => true,
    };
  }
  return switch (policy.completedGroups) {
    CompletedGroupMode.collapsed => true,
    CompletedGroupMode.hidden || CompletedGroupMode.flat => true,
  };
}

/// 过程段：轮内被真人插话切开的一段过程行。
///
/// 事件序是 `turn/start → 提示词 user/message → 过程 → 回答`；轮内若再有真人插话，
/// 过程行会按插话切成多段，每段各自折叠（提示/插话 → 过程段 → 下一条插话 → …）。
class ProcessSegment {
  /// 段内过程行（按 seq 顺序）。
  final List<ProcessRow> rows;

  /// issue #122：开段插话的持久 seq；`null` = 该轮首段（`head` 哨兵）。
  ///
  /// 只取自 durable 的真人 `user/message` seq（[TurnProcess.humanUserSeqs]，
  /// 提示词已排除），与段内行内容**无关**——所以「插话切段 / reasoning 迟到 /
  /// 工具行追加 / tool result 迟到 / 历史倒序回放」都不会改变已有段的该值。
  /// 折叠状态用它做稳定身份键，见 [segmentKeyOf]。
  ///
  /// 不复用 [startSeq] 的两个原因：
  /// - reasoning 迟到时首行 seq 会变小（实时 `noteReasoningStart` 取首个 delta，
  ///   历史回放取 message seq），实时/历史会得到不同值；
  /// - partial 轮（缺 `turn/start`）的 `TurnProcess.startSeq` 是合成锚点，会随
  ///   历史窗口变化。首段一律用 `null` 哨兵可同时避开这两点。
  ///
  /// 已知不可达（如将来改动事件摄取顺序需重新评估）：把一条插话边界**补插进
  /// 已渲染段内部**会让后半行搬进新段——当前 live seq 单调、catch-up 只追加
  /// 更晚事件、补页只加更早事件，均不会触发。
  ///
  /// 已知局限：live 窗口裁剪删除边界会导致段合并，原段消失——任何键都保不住，
  /// 见 `test/issue122_fold_key_contract_test.dart` 中标注 skip 的用例。
  final int? boundarySeq;

  const ProcessSegment({required this.rows, this.boundarySeq});

  bool get isEmpty => rows.isEmpty;
  int get startSeq => rows.first.seq;
  int get toolCount => rows.where((row) => row.isTool).length;
  int get reasoningChars =>
      rows.fold(0, (sum, row) => sum + row.reasoningChars);

  /// 段内过程组：按 step 连续聚合（缺 step 退化为一段一组）。
  List<ProcessGroup> get groups {
    if (rows.isEmpty) return const [];
    final groups = <ProcessGroup>[];
    var current = <ProcessRow>[];
    int? currentStep;
    var started = false;
    void flush() {
      if (current.isEmpty) return;
      groups.add(
        ProcessGroup(step: currentStep, rows: List.unmodifiable(current)),
      );
    }

    for (final row in rows) {
      if (!started || row.step != currentStep) {
        flush();
        current = <ProcessRow>[row];
        currentStep = row.step;
        started = true;
      } else {
        current.add(row);
      }
    }
    flush();
    return List.unmodifiable(groups);
  }

  /// 段内是否还有未 settled 的工具行。
  bool get running => rows.any((row) => row.running);

  /// 段内最近一个仍在运行的工具名（没有则 null；用于段摘要/组抬头状态）。
  String? get runningToolName {
    for (var i = rows.length - 1; i >= 0; i--) {
      final row = rows[i];
      if (!row.isTool || !row.running) continue;
      final name = row.toolName;
      if (name != null && name.isNotEmpty) return name;
    }
    return null;
  }

  /// 段折叠摘要（整段收起时替代过程块的一行）。
  ///
  /// issue #126/ADR 0035：活动条删除后，简洁档的运行状态由这里承载——运行中优先
  /// 显示“思考中…”或“进行中 · 当前工具”，完成态才退回思考字数/组数。
  String get summary {
    final parts = <String>[];
    if (running) {
      final name = runningToolName;
      parts.add(
        name == null
            ? L10n.t('思考中…', 'Thinking…')
            : L10n.t('进行中 · $name', 'Running · $name'),
      );
    } else if (reasoningChars > 0) {
      parts.add(
        L10n.t('思考 $reasoningChars 字', '$reasoningChars chars of thinking'),
      );
    }
    if (!running || toolCount > 0) {
      parts.add(
        toolCount == 0
            ? L10n.t('${groups.length} 个过程组', '${groups.length} process groups')
            : L10n.t(
                '${groups.length} 组 · $toolCount 次工具调用',
                '${groups.length} groups · $toolCount tool calls',
              ),
      );
    }
    return parts.join(' · ');
  }
}

/// 按轮内插话（真人 user/message）把过程行切成段，供渲染层逐段折叠。
///
/// issue #122：每段同时记录「开段插话 seq」[ProcessSegment.boundarySeq]（首段为
/// null），供折叠状态用稳定身份作键（[segmentKeyOf]）。该值只依赖 durable 的
/// 插话边界，不依赖行内容。
List<ProcessSegment> segmentsOf(TurnProcess turn) {
  final rows = turn.rows;
  if (rows.isEmpty) return const [];
  final boundaries = List<int>.from(turn.humanUserSeqs)..sort();
  final out = <ProcessSegment>[];
  var current = <ProcessRow>[];
  var boundaryIndex = 0;
  // 当前段的开段边界：null = 轮首段（head）；否则为切出该段的插话 seq。
  int? openingBoundary;
  void flush() {
    if (current.isNotEmpty) {
      out.add(
        ProcessSegment(
          rows: List.unmodifiable(current),
          boundarySeq: openingBoundary,
        ),
      );
      current = <ProcessRow>[];
    }
  }

  for (final row in rows) {
    while (boundaryIndex < boundaries.length &&
        row.seq > boundaries[boundaryIndex]) {
      flush();
      openingBoundary = boundaries[boundaryIndex];
      boundaryIndex++;
    }
    current.add(row);
  }
  flush();
  return List.unmodifiable(out);
}

/// issue #122：过程段折叠键——轮号 + 开段插话边界 seq（首段为 `head` 哨兵）。
///
/// 实测矩阵（`test/issue122_fold_key_contract_test.dart`）：
/// - 段索引 `si` 在「补页先加载后段 / 补边切更早的段 / 窗口裁剪」时会整体移动，
///   已收起的段会失配或串到别的段上——这是 #122 的根因方向；
/// - 段首行 seq（[ProcessSegment.startSeq]）在 reasoning 迟到时会变小，且实时与
///   历史回放不一致；
/// - 开段边界只由 durable 插话 seq 决定，上述场景均不变。
///
/// `head` 哨兵保证轮首段的键不随 partial 轮的合成锚点变化。
String segmentKeyOf(ProcessSegment segment, int turn) =>
    '$turn:${segment.boundarySeq?.toString() ?? 'head'}';

/// issue #123（方案 D）：过程组的**widget 身份**（`ValueKey`），不是折叠状态键。
///
/// 组的折叠状态由 `_ProcessGroupHeader` 自己的 `State` 持有（对齐 DSH 本体
/// `useDisclosure(version)`）：identity 相同 → Flutter 复用 State（状态保持）；
/// identity 不同 → 新 State（回落默认值）。因此这里只需要**唯一性**，不追求稳定：
/// - 唯一性：每行只属于一个组、组首行互不相同（含 `1,2,1` / `null,2,null`
///   这两种同段内同 step 重复的形状——见 `issue123_group_identity_test.dart`）；
/// - 不稳定性是**可接受失败模式**：补页把更早的行插到组首会换 identity →
///   新 State 回落默认，不会串状态；
/// - 不含段键：段边界迟到（head→boundary）不应重置组状态（#122 契约）。
///
/// 取值按「组内首个工具 callId → 有 step 的思考行 step → 退化思考行 seq」：
/// 前两者本身 durable（callId 不随 call/result 覆盖变化；step 是内核稳定步号），
/// 第三种只用于旧内核/老历史的无 step 行。
String groupIdentityOf(ProcessGroup group, int turn) {
  for (final row in group.rows) {
    if (!row.isTool) continue;
    final callId = row.callId;
    if (callId != null && callId.isNotEmpty) return '$turn#tool:$callId';
    break;
  }
  final step = group.step;
  if (step != null) return '$turn#think-step:$step';
  return '$turn#think-seq:${group.rows.first.seq}';
}

/// 一轮过程的段身份快照：稳定键 + 成员行**身份令牌**。
///
/// issue #123：只用于**段级**手动折叠状态的成员身份比对，不参与渲染判断。
/// （组级折叠状态已按方案 D 移到 widget 层，不再有组级迁移。）
class SegmentIdentitySnapshot {
  const SegmentIdentitySnapshot({required this.key, required this.memberIds});

  final String key;

  /// 成员行身份令牌（见 [memberIdentityOf]）。**不是行 seq**：
  /// 工具行的 `reportedSeq` 会被后到的 `tool/call` 覆盖（result 先到时
  /// 110 → call 到达后 100），用 seq 求交会让「同一行」看起来是两行。
  final Set<String> memberIds;
}

/// 过程行的**可迁移身份令牌**（issue #123）。
///
/// 为什么不能用行 `seq`（`ProcessRow.seq`）：
/// - 工具行的 `seq` 取自 `_tools[callId].reportedSeq`，而 `tool/call` 会**无条件**
///   覆盖它（`turn_process.dart` 的 tool/call 分支；call 才是权威 layout 位置）。
///   result 先到 → `reportedSeq=110`；补页把 call 补进来 → 变成 100。同一工具在
///   两次快照里的 seq 不同，seq 求交会得到零交集，迁移被误判成「新段」。
/// - reasoning 行的 `seq` 在迟到 chunk / 重复 message 下也可能变
///   （`noteReasoningStart` 取 min，落定行继承它）。
///
/// 因此用各组行**真正稳定**的量：
/// - 工具行 → `tool:<callId>`：`_tools` 本来就按 callId 索引，这是系统里的 durable 标识；
/// - 有 step 的 reasoning 行 → `think-step:<step>`：同一 (turn, step) 在 `build()` 里
///   只保留一条思考行，step 是内核稳定步号（seq 变了身份也不变）；
/// - 缺 step 的 reasoning 行 → `think-seq:<seq>`：这类是旧内核/老历史的退化行，
///   没有任何稳定 id，只能退回 seq（同一 tracker 内行创建后 seq 固定；跨重载不保证，
///   但迁移只在同一 tracker 的相邻两次渲染之间比对）。
String memberIdentityOf(ProcessRow row) {
  if (row.isTool) {
    final callId = row.callId;
    // `ProcessRow.tool` 的 callId 必填，但类型是 String?：退化时用 seq 兜底，
    // 保证每行总有身份（宁可退化为 seq，也不要让整段失去身份）。
    return callId == null || callId.isEmpty
        ? 'tool-seq:${row.seq}'
        : 'tool:$callId';
  }
  final step = row.step;
  return step == null ? 'think-seq:${row.seq}' : 'think-step:$step';
}

/// issue #123：**段级**手动折叠状态的唯一容器 + 可持续身份迁移。
///
/// 组级折叠状态已按方案 D（对齐 DSH 本体 `useDisclosure(version)`）移到
/// `_ProcessGroupHeader` 的 `State`：identity 相同 → State 复用；identity 变 →
/// 新 State 回落默认。那里**没有任何迁移逻辑**，也不再需要组级手动状态容器。
///
/// 段级仍留在数据层：段键 `segmentKeyOf` 由 durable 的开段插话 seq 决定，
/// 唯一会变的是 partial 窗口补入边界时的 `head → <seq>`（#122 已修复的路径）。
/// 迁移判据是**成员行身份令牌**（见 [memberIdentityOf]，工具行按 callId、
/// reasoning 行按内核 step），不是键字符串、也不是行 seq：
/// 1. 每次渲染前 [sync] 记录本轮的段身份快照；
/// 2. 段键集合变化时，用「旧段成员在新段里的保留比例」做 1:1 贪心匹配
///    （阈值 [residualMatchRatio]），把旧段键的手动状态写进新段键；
/// 3. 迁移后删除旧键，避免将来复用同一个键（例如再次回到 `head`）时把别人的
///    状态读回来。
///
/// 冲突策略（真切段/合段）：
/// - **切段**：按保留比例从高到低 1:1 匹配，只有被匹配的那一部分继承手动状态，
///   其余部分用档位默认值——不复制状态，避免「一个操作让两段同时收起」；
/// - **合段**：合并后的段继承保留比例最高的旧段状态，另一个随旧键删除；
/// - **补入更早的段**：旧段键与成员都不变，走原来的键查找。
class SegmentFoldState {
  SegmentFoldState({this.residualMatchRatio = 0.5});

  /// 「旧成员在新成员里的保留比例」达到该值才认为仍是同一段。
  final double residualMatchRatio;

  final Map<String, bool> _segmentManual = {};
  final Map<int, List<SegmentIdentitySnapshot>> _snapshots = {};

  /// 诊断/单测只读：段级手动状态（键 = `segmentKeyOf`）。
  Map<String, bool> get segmentManual => Map.unmodifiable(_segmentManual);

  /// 诊断/单测只读：当前保留身份快照的轮次（[retainTurns] 的观测口）。
  Set<int> get snapshotTurns => _snapshots.keys.toSet();

  /// 会话重载/换会话：手动状态与快照一起清空。
  void clear() {
    _segmentManual.clear();
    _snapshots.clear();
  }

  /// 丢弃不再渲染的轮次的身份快照（长会话防无界增长）。
  ///
  /// 只清**快照**，不清手动状态：轮次滚回窗口时用默认值重建快照即可——它在不可见
  /// 期间不会发生键变化，不存在需要迁移的窗口。只在 live plan 构建结束后调用。
  void retainTurns(Iterable<int> turns) {
    final keep = turns.toSet();
    _snapshots.removeWhere((turn, _) => !keep.contains(turn));
  }

  /// 段级手动状态（未手动设置过 → null，由调用方用档位默认值）。
  bool? segmentExpandedOf(ProcessSegment segment, int turn) =>
      _segmentManual[segmentKeyOf(segment, turn)];

  /// 写入段级手动状态（键由调用方从当前渲染计划带过来，与读取同源）。
  void setSegmentExpanded(String key, bool expanded) {
    _segmentManual[key] = expanded;
  }

  /// 渲染前对齐本轮段身份，必要时迁移段级手动状态。
  ///
  /// 只读写本对象内的 map，不 setState、不依赖帧，可在 build 期间调用（幂等）。
  /// 只对 **live 视图**调用：历史分段视图的窗口与 live 不同，两个窗口各自同步会
  /// 互相误判（同一个 turn 的段在两个窗口里可能一段在、一段不在）。
  void sync(int turn, List<ProcessSegment> segments) {
    final next = <SegmentIdentitySnapshot>[
      for (final segment in segments)
        SegmentIdentitySnapshot(
          key: segmentKeyOf(segment, turn),
          memberIds: {for (final row in segment.rows) memberIdentityOf(row)},
        ),
    ];
    final previous = _snapshots[turn];
    if (previous != null) {
      final previousKeys = {for (final snapshot in previous) snapshot.key};
      final nextKeys = {for (final snapshot in next) snapshot.key};
      if (previousKeys.length != nextKeys.length ||
          !previousKeys.containsAll(nextKeys)) {
        _migrateSegments(previous, next);
      }
    }
    _snapshots[turn] = next;
  }

  void _migrateSegments(
    List<SegmentIdentitySnapshot> previous,
    List<SegmentIdentitySnapshot> next,
  ) {
    // 1) 计算「旧段 → 新段」的保留比例（旧段成员有多少仍在新段里）。
    final candidates = <({int oldIndex, int newIndex, double ratio})>[];
    for (var oi = 0; oi < previous.length; oi++) {
      final old = previous[oi];
      if (old.memberIds.isEmpty) continue;
      for (var ni = 0; ni < next.length; ni++) {
        final now = next[ni];
        if (now.key == old.key) continue; // 键未变：不需要迁移
        if (now.memberIds.isEmpty) continue;
        var kept = 0;
        for (final id in old.memberIds) {
          if (now.memberIds.contains(id)) kept += 1;
        }
        final ratio = kept / old.memberIds.length;
        if (ratio >= residualMatchRatio) {
          candidates.add((oldIndex: oi, newIndex: ni, ratio: ratio));
        }
      }
    }
    // 2) 1:1 贪心匹配（保留比例从高到低）。
    candidates.sort((a, b) => b.ratio.compareTo(a.ratio));
    final usedOld = <int>{};
    final usedNew = <int>{};
    for (final candidate in candidates) {
      if (usedOld.contains(candidate.oldIndex)) continue;
      if (usedNew.contains(candidate.newIndex)) continue;
      usedOld.add(candidate.oldIndex);
      usedNew.add(candidate.newIndex);
      _migrateSegment(previous[candidate.oldIndex], next[candidate.newIndex]);
    }
    // 3) 没有匹配上的旧键：状态随旧键删除（原段已被裁剪/合段吃掉），
    //    避免将来复用同一个键时把别人的状态读回来。
    for (var oi = 0; oi < previous.length; oi++) {
      if (usedOld.contains(oi)) continue;
      final old = previous[oi];
      if (next.any((now) => now.key == old.key)) continue; // 键仍存在：保留
      _segmentManual.remove(old.key);
    }
  }

  void _migrateSegment(
    SegmentIdentitySnapshot from,
    SegmentIdentitySnapshot to,
  ) {
    final segmentState = _segmentManual.remove(from.key);
    if (segmentState != null) {
      _segmentManual[to.key] = segmentState;
    }
  }
}

// ── issue #188（M4）：工具类别与过程组抬头 ─────────────────────────────────
//
// 语义**唯一来源**是 DSH 本体：
// - 分类规则：`dsh-client-ui-chat/src/client/conversation-nodes/process-activity.ts:10-24`
//   （`activity(name)`：按**记录的工具名精确匹配**，未知名称兜底 `tools`）；
// - 抬头规则：`src/client/chat/step-process.ts:11-28`（取计数排行前三，**不显示计数**；
//   两类别用「并」（中文仅在两者都以「已」开头时去掉第二个的「已」）、三类别逗号、
//   >3 加「等」）；
// - 文案：`src/client/locale.ts:8-52`（running / prepare / done 三套标签）。
//
// 注意：App 的分组仍按宿主 `step`（#52/#108/#122 的稳定契约），本段只改**抬头文案**，
// 不改组边界。

/// DSH 过程组类别（`ProcessActivity`）。`context` 只在“整组成员都是注入上下文”时出现；
/// App 的注入行仍按 #188 裁决 Q2 原位独立呈现，不并入过程组，因此当前只用于映射完整性。
enum ProcessActivity {
  read,
  readImage,
  search,
  write,
  edit,
  commands,
  code,
  webSearch,
  webFetch,
  subagents,
  plan,
  questions,
  tools,
  context,
}

/// 工具名 → DSH 类别（`process-activity.ts` 的 `activity()` 逐行等价）。
///
/// 顺序即优先级：`*_inspect` 后缀先于 `terminal_` / `subagent_` 前缀（DSH 同规则，
/// 所以 `subagent_inspect` 是 `search`、`terminal_inspect` 也是 `search`）；
/// 大小写与前缀命名空间不做归一（`Read` / `functions.read` / `mcp.read` → `tools`）。
ProcessActivity processActivityOf(String? toolName) {
  final name = toolName ?? '';
  if (name == 'read') return ProcessActivity.read;
  if (name == 'read_image') return ProcessActivity.readImage;
  if (name == 'grep' || name == 'glob' || name.endsWith('_inspect')) {
    return ProcessActivity.search;
  }
  if (name == 'write') return ProcessActivity.write;
  if (name == 'edit' || name == 'apply_patch') return ProcessActivity.edit;
  if (name == 'bash' ||
      name == 'pwsh' ||
      name == 'exec_command' ||
      name == 'write_stdin' ||
      name.startsWith('terminal_')) {
    return ProcessActivity.commands;
  }
  if (name == 'run_code') return ProcessActivity.code;
  if (name == 'web_search') return ProcessActivity.webSearch;
  if (name == 'web_fetch') return ProcessActivity.webFetch;
  if (name == 'subagent' || name.startsWith('subagent_')) {
    return ProcessActivity.subagents;
  }
  if (name == 'todo_write' ||
      name == 'create_goal' ||
      name == 'update_goal' ||
      name == 'get_goal') {
    return ProcessActivity.plan;
  }
  if (name == 'ask_user_question' || name == 'request_user_input') {
    return ProcessActivity.questions;
  }
  return ProcessActivity.tools;
}

/// 运行中抬头标签（DSH `message.stepProcess.<kind>`）。
String processActivityRunningLabel(ProcessActivity activity) =>
    switch (activity) {
      ProcessActivity.read => L10n.t('正在读取文件', 'Reading files'),
      ProcessActivity.readImage => L10n.t('正在读取图片', 'Reading images'),
      ProcessActivity.search => L10n.t('正在搜索代码', 'Searching code'),
      ProcessActivity.write => L10n.t('正在写入文件', 'Writing files'),
      ProcessActivity.edit => L10n.t('正在编辑文件', 'Editing files'),
      ProcessActivity.commands => L10n.t('正在运行命令', 'Running commands'),
      ProcessActivity.code => L10n.t('正在运行代码', 'Running code'),
      ProcessActivity.webSearch => L10n.t('正在搜索网页', 'Searching the web'),
      ProcessActivity.webFetch => L10n.t('正在访问网页', 'Visiting web pages'),
      ProcessActivity.subagents =>
        L10n.t('正在协调子智能体', 'Coordinating subagents'),
      ProcessActivity.plan => L10n.t('正在更新计划', 'Updating the plan'),
      ProcessActivity.questions => L10n.t('等待你的操作', 'Waiting for your action'),
      ProcessActivity.tools => L10n.t('正在调用工具', 'Calling tools'),
      ProcessActivity.context => L10n.t('正在分析请求', 'Analyzing the request'),
    };

/// 预备态抬头标签（DSH `message.stepProcess.prepare.<kind>`，S4）。
String processActivityPreparingLabel(ProcessActivity activity) =>
    switch (activity) {
      ProcessActivity.read => L10n.t('准备读取文件', 'Preparing to read files'),
      ProcessActivity.readImage => L10n.t('准备读取图片', 'Preparing to read images'),
      ProcessActivity.search => L10n.t('准备搜索代码', 'Preparing to search code'),
      ProcessActivity.write => L10n.t('准备写入文件', 'Preparing to write files'),
      ProcessActivity.edit => L10n.t('准备编辑文件', 'Preparing to edit files'),
      ProcessActivity.commands =>
        L10n.t('准备运行命令', 'Preparing to run commands'),
      ProcessActivity.code => L10n.t('准备运行代码', 'Preparing to run code'),
      ProcessActivity.webSearch =>
        L10n.t('准备搜索网页', 'Preparing to search the web'),
      ProcessActivity.webFetch =>
        L10n.t('准备访问网页', 'Preparing to visit web pages'),
      ProcessActivity.subagents =>
        L10n.t('准备协调子智能体', 'Preparing to coordinate subagents'),
      ProcessActivity.plan => L10n.t('准备更新计划', 'Preparing to update the plan'),
      ProcessActivity.questions => L10n.t('准备提问', 'Preparing questions'),
      ProcessActivity.tools => L10n.t('准备调用工具', 'Preparing tool calls'),
      ProcessActivity.context => L10n.t('正在分析请求', 'Analyzing the request'),
    };

/// 已完成抬头标签（DSH `message.stepProcess.done.<kind>`）。
String processActivityDoneLabel(ProcessActivity activity) =>
    switch (activity) {
      ProcessActivity.read => L10n.t('已读取文件', 'Read files'),
      ProcessActivity.readImage => L10n.t('已读取图片', 'Read images'),
      ProcessActivity.search => L10n.t('已搜索代码', 'Searched code'),
      ProcessActivity.write => L10n.t('已写入文件', 'Wrote files'),
      ProcessActivity.edit => L10n.t('修改了文件', 'Edited files'),
      ProcessActivity.commands => L10n.t('执行了命令', 'Ran commands'),
      ProcessActivity.code => L10n.t('运行了代码', 'Ran code'),
      ProcessActivity.webSearch => L10n.t('已搜索网页', 'Searched the web'),
      ProcessActivity.webFetch => L10n.t('已访问网页', 'Visited web pages'),
      ProcessActivity.subagents => L10n.t('已协调子智能体', 'Coordinated subagents'),
      ProcessActivity.plan => L10n.t('更新了计划', 'Updated the plan'),
      ProcessActivity.questions => L10n.t('向用户提出了问题', 'Asked questions'),
      ProcessActivity.tools => L10n.t('已调用工具', 'Called tools'),
      ProcessActivity.context => L10n.t('已注入上下文', 'Injected context'),
    };

/// 无类别 / 无工具时的思考标签（DSH `done.thinking` / `stepProcess.thinking`）。
String processThinkingRunningLabel() =>
    L10n.t('正在分析请求', 'Analyzing the request');
String processThinkingDoneLabel() => L10n.t('已完成分析', 'Analysis completed');

/// 组内一次工具调用的类别（同一 callId 由 tracker 去重，这里只按行计数）。
class ProcessCategoryCount {
  const ProcessCategoryCount(this.activity, this.count);
  final ProcessActivity activity;
  final int count;
}

/// DSH 的计数排行：按次数降序，**同次数保持首次出现顺序**（稳定排序）。
List<ProcessCategoryCount> processCategoryCounts(ProcessGroup group) {
  final counts = <ProcessActivity, int>{};
  for (final row in group.rows) {
    if (!row.isTool) continue;
    final activity = processActivityOf(row.toolName);
    counts[activity] = (counts[activity] ?? 0) + 1;
  }
  final entries = counts.entries.toList();
  // Dart 的 List.sort 不稳定；显式带首次出现索引，保证同次数顺序与 DSH 一致。
  final firstIndex = <ProcessActivity, int>{};
  for (var i = 0; i < group.rows.length; i++) {
    final row = group.rows[i];
    if (!row.isTool) continue;
    firstIndex.putIfAbsent(processActivityOf(row.toolName), () => i);
  }
  entries.sort((a, b) {
    final byCount = b.value.compareTo(a.value);
    if (byCount != 0) return byCount;
    return (firstIndex[a.key] ?? 0).compareTo(firstIndex[b.key] ?? 0);
  });
  return [
    for (final entry in entries) ProcessCategoryCount(entry.key, entry.value),
  ];
}

/// 已完成组抬头：取排行前三的类别标签组合（DSH `step-process.ts` 的 `processTitle`）。
///
/// - 1 个类别：原样返回；
/// - 2 个类别：`{first}并{second}`，中文里两者都以「已」开头时去掉第二个的「已」；
/// - 3 个类别：逗号连接（中文不删字；英文第二个起小写首字母）；
/// - >3 个类别：前三个 + 「等」/`, etc.`。
/// **绝不出现计数**（DSH 规则；issue #188 M4）。
String processCategoryTitle(List<ProcessCategoryCount> counts) {
  if (counts.isEmpty) return processThinkingDoneLabel();
  final labels = [for (final c in counts.take(3)) processActivityDoneLabel(c.activity)];
  if (labels.length == 1) return labels.first;
  final english = L10n.lang == 'en';
  String lowerFirst(String label) =>
      label.isEmpty ? label : label[0].toLowerCase() + label.substring(1);

  if (labels.length == 2) {
    final first = labels.first;
    var second = labels[1];
    if (!english) {
      // DSH：只有两个标签**都以「已」开头**时才去掉第二个的前导「已」。
      if (first.startsWith('已') && second.startsWith('已')) {
        second = second.substring('已'.length);
      }
      return '$first并$second';
    }
    return '$first and ${lowerFirst(second)}';
  }
  // 三个类别：逗号连接（中文不再去「已」；英文第二个起小写首字母）。
  final title = [labels.first, ...labels.skip(1).map(english ? lowerFirst : (l) => l)]
      .join(L10n.t('，', ', '));
  return counts.length > 3 ? L10n.t('$title等', '$title, etc.') : title;
}

/// 组内**当前**运行中的工具类别（DSH 取最新一条 running/preparing 调用；无则 null）。
ProcessRow? _liveRowOf(ProcessGroup group) {
  for (final row in group.rows.reversed) {
    if (row.isTool && row.running) return row;
  }
  return null;
}

/// 过程组抬头文案（issue #188 M4）。
///
/// - 运行中：实时类别标签（preparing → 该类别预备标签），否则「正在分析请求」；
///   [showDetail] 为真且给了 [runningDetail] 时附 ` · 细节`（DSH `liveProcessDetail`）；
/// - 已结束：类别标签组合，无工具时「已完成分析」。
///
/// **不显示用时、不显示调用计数**（DSH 同语义）。
/// 运行态只由调用方给定的 [running] 决定（issue #61：轮次结束后不得继续显示运行态）。
///
/// [runningDetail] 由界面层从受限工具摘要派生（见 `tool_cards.dart` 的
/// `liveToolDetailOf`）；这里只做纯文案拼接，不读原始参数。
String processGroupHeader(
  ProcessGroup group, {
  required bool running,
  bool showDetail = false,
  String? runningDetail,
}) {
  if (running) {
    final live = _liveRowOf(group);
    if (live == null) return processThinkingRunningLabel();
    final activity = processActivityOf(live.toolName);
    final label = live.preparing
        ? processActivityPreparingLabel(activity)
        : processActivityRunningLabel(activity);
    final detail = showDetail ? normalizeProcessLiveDetail(runningDetail) : null;
    return detail == null ? label : '$label · $detail';
  }
  return processCategoryTitle(processCategoryCounts(group));
}

/// 运行中抬头的细节归一：压空白、去空、≤160 字符（DSH `LIVE_TOOL_DETAIL_MAX_CHARS`）。
String? normalizeProcessLiveDetail(String? detail, {int max = 160}) {
  if (detail == null) return null;
  final normalized = detail.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (normalized.isEmpty) return null;
  if (normalized.length <= max) return normalized;
  return '${normalized.substring(0, max - 1).trimRight()}…';
}

/// 轮次页脚文案：已完成（可用时带用时）/ 中止 / 中断 / 出错。
String turnFooterText(TurnProcess turn) {
  final kind = turn.endReasonKind;
  final label = switch (kind) {
    'aborted' => L10n.t('已中止', 'Aborted'),
    'interrupted' => L10n.t('已中断', 'Interrupted'),
    'error' => L10n.t('出错', 'Error'),
    _ => L10n.t('已完成', 'Completed'),
  };
  final duration = turn.durationMs;
  if (duration == null) return label;
  return L10n.t(
    '$label · 用时 ${formatTurnDuration(duration)}',
    '$label · took ${formatTurnDuration(duration)}',
  );
}

/// 用时格式：<1s 保留一位小数秒，<60s 保留一位小数秒，<1h 用「分 秒」，否则「小时 分」。
String formatTurnDuration(int milliseconds) {
  final seconds = milliseconds / 1000;
  if (seconds < 60) {
    return L10n.t(
      '${seconds.toStringAsFixed(1)} 秒',
      '${seconds.toStringAsFixed(1)}s',
    );
  }
  final total = seconds.round();
  if (total < 3600) {
    final minutes = total ~/ 60;
    final rest = total % 60;
    return L10n.t(
      '$minutes 分 ${rest.toString().padLeft(2, '0')} 秒',
      '${minutes}m ${rest.toString().padLeft(2, '0')}s',
    );
  }
  final hours = total ~/ 3600;
  final minutes = (total % 3600) ~/ 60;
  return L10n.t(
    '$hours 小时 ${minutes.toString().padLeft(2, '0')} 分',
    '${hours}h ${minutes.toString().padLeft(2, '0')}m',
  );
}

/// 从服务端事件折叠出的轮次过程跟踪器。
///
/// 只保留**渲染需要的规范值**（seq/callId/step/时间/状态），不保存原始事件，
/// 也不与 [TimelineReducer] 的工具生命周期争抢合并规则——两者各自的职责：
/// 前者回答「这一轮由哪些过程行组成」，后者回答「一次工具调用长什么样」。
class TurnProcessTracker {
  final Map<int, _MutableTurn> _turns = {};
  final Map<int, int> _turnOfStartSeq = {};
  final Map<int, int> _turnOfEndSeq = {};
  final Map<String, _MutableToolRow> _tools = {};

  /// issue #99：被 surface replace 遮蔽的旧 seq；后到的 source 事件不得再被 tracker 消费。
  final Set<int> _shadowedSeqs = {};
  final Set<int> _reasoningSeqs = {};
  // issue #70：各 (turn, step) 首个 reasoning delta 的 seq（落定后持久行继承排序键）。
  final Map<String, int> _reasoningStarts = {};
  // issue #70（审查 P1）：任何 assistant/message 的落定水位，键同 `_reasoningKey`。
  // 只读查询 [hasSettledReasoning]；用于挡住 reset/reload 后已落定 step 的迟到 chunk。
  final Set<String> _settledAssistantKeys = {};
  final List<int> _humanUserSeqs = [];
  // issue #91：所有 user/message 的 seq（含 agent-message 等非真人提示词）——
  // 只用于识别「本轮第一条 user 事件（提示词）」，不能把首个真人间插话误当提示词。
  final List<int> _allUserSeqs = [];
  // issue #92：只有 tool/result 回放、没有 turn/start 的孤儿 turn 的合成锚点。
  final Map<int, int> _orphanAnchors = {};
  final Set<int> _allUserSeqSet = {};
  final Set<int> _humanUserSeqSet = {};
  int _order = 0;

  void reset() {
    _turns.clear();
    _turnOfStartSeq.clear();
    _turnOfEndSeq.clear();
    _tools.clear();
    _shadowedSeqs.clear();
    _itemTurn.clear();
    _reasoningSeqs.clear();
    _reasoningStarts.clear();
    _settledAssistantKeys.clear();
    _humanUserSeqs.clear();
    _allUserSeqs.clear();
    _allUserSeqSet.clear();
    _orphanAnchors.clear();
    _humanUserSeqSet.clear();
    _order = 0;
  }

  /// issue #70：记录该 (turn, step) 的首个流式 reasoning seq（取最小者）。
  ///
  /// `assistant/message` 落定时持久 reasoning 行的 seq 取
  /// `min(首个 delta seq, message seq)`——与 provisional 行同一排序键，落定不跳位。
  void noteReasoningStart(int turn, int? step, int seq) {
    final key = _reasoningKey(turn, step);
    final prev = _reasoningStarts[key];
    if (prev == null || seq < prev) _reasoningStarts[key] = seq;
  }

  /// 丢弃该轮的全部「首 delta」记录（turn/end / reset / 裁剪时调用，避免悬挂）。
  void dropReasoningStart(int turn) {
    _reasoningStarts.removeWhere((key, _) => key.startsWith('$turn:'));
  }

  static String _reasoningKey(int turn, int? step) => '$turn:${step ?? 'null'}';

  /// 取出并消费该 (turn, step) 的首 delta seq（一条 message 只继承一次）。
  int? _takeReasoningStart(int turn, int? step) =>
      _reasoningStarts.remove(_reasoningKey(turn, step));

  /// issue #70（审查 P1）：该 (turn, step) 是否已有**落定**的 assistant/message 水位。
  ///
  /// 任何 assistant/message（无论是否带 reasoning）都会在 [observe] 登记（O(1) 键集合）；
  /// 实时 chunk 据此做**只读**守卫：reset/reload 回放后，同一 step 的迟到 chunk 不得让
  /// provisional 复活（与持久思考行重复）。键精确匹配——null-step 只代表该轮的无 step
  /// 水位，**不**跨 step 泛化（否则旧历史的无 step message 会误挡后续新 step）。
  bool hasSettledReasoning(int turn, int? step) =>
      _settledAssistantKeys.contains(_reasoningKey(turn, step));

  void _dropSettledAssistant(int turn) {
    _settledAssistantKeys.removeWhere((key) => key.startsWith('$turn:'));
  }

  /// 记录一条事件。可重复调用（历史/实时重叠、分页重叠都是常态）。
  void observe(ChatEvent event) {
    // surface replace 先登记 shadow，再跳过已被替换的旧 source（即使乱序/翻旧页后到）。
    if (event.isSurfaceReplace && event.sourceEventSeqs.isNotEmpty) {
      _shadowedSeqs.addAll(event.sourceEventSeqs);
    }
    if (event.seq != null && _shadowedSeqs.contains(event.seq)) return;
    final type = event.type;
    final data = event.data ?? const <String, dynamic>{};
    final seq = event.seq;
    final time = event.time;
    final turn = _intOf(data['turn']);
    final step = _intOf(data['step']);
    final replace = event.isSurfaceReplace;
    final replaceAnchor = replace ? event.surfaceAnchorSeq : null;
    // issue #99：replace replay 的工具行按 source seq 排序/挂轮次，不按新 replay seq，
    // 从而不会落在当前轮内容附近。
    final layoutSeq = replaceAnchor ?? seq;
    // 事件自带 turn 字段时记下 seq → turn，供界面把普通条目（assistant/tool）挂回轮次。
    if (turn != null && seq != null) _itemTurn[seq] = turn;
    if (turn != null && replaceAnchor != null) _itemTurn[replaceAnchor] = turn;

    switch (type) {
      case 'turn/start':
        if (turn == null || seq == null) return;
        _turnOfStartSeq[seq] = turn;
        final t = _turn(turn);
        t.startSeq = t.startSeq == null ? seq : _min(t.startSeq!, seq);
        if (time != null) {
          t.startedAtMs = t.startedAtMs == null
              ? time
              : _min(t.startedAtMs!, time);
        }
        return;
      case 'turn/end':
        if (turn == null) return;
        final t = _turn(turn);
        if (seq != null) {
          t.endSeq = t.endSeq == null ? seq : _max(t.endSeq!, seq);
          _turnOfEndSeq[seq] = turn;
        }
        t.ended = true;
        final reason = data['reason'];
        if (reason is Map && reason['kind'] is String) {
          t.endReasonKind = reason['kind'] as String;
        }
        if (time != null) {
          t.endedAtMs = t.endedAtMs == null ? time : _max(t.endedAtMs!, time);
        }
        return;
      case 'user/message':
        if (seq == null) return;
        if (_allUserSeqSet.add(seq)) _allUserSeqs.add(seq);
        final sourceKind = data['sourceKind'];
        final human = sourceKind == null || sourceKind == 'user';
        final text = data['text'] is String ? data['text'] as String : '';
        if (human && !timelineIsInjectedNoise(text)) {
          if (_humanUserSeqSet.add(seq)) _humanUserSeqs.add(seq);
        }
        return;
      case 'assistant/message':
        final reasoning = data['reasoning'] is String
            ? data['reasoning'] as String
            : '';
        // issue #70（审查 P1）：任何 assistant/message 都是该 (turn, step) 的落定水位，
        // **无论是否带 reasoning**（无 reasoning 的 message 同样代表该 step 已推进）。
        // 归属轮次与 reasoning 行同口径；null-step 只登记 null 键，不跨 step 泛化。
        final settledOwner = turn ?? (seq == null ? null : _turnOfSeqNear(seq));
        if (settledOwner != null) {
          _settledAssistantKeys.add(_reasoningKey(settledOwner, step));
        }
        if (reasoning.isNotEmpty && seq != null && _reasoningSeqs.add(seq)) {
          // 历史截断/倒序时可能先看到步骤事件、后看到 turn/start：
          // 归属轮次未知就先跳过（渲染必须有整轮锚点），不落「轮号 0」的假轮次。
          final owner = settledOwner;
          if (owner == null) return;
          final chars = _intOf(data['reasoningChars']) ?? reasoning.length;
          // issue #70：实时路径把首个 delta seq 交给 tracker，持久行继承同一排序键；
          // 历史回放没有 chunk → 无记录 → 行 seq = message seq（外观逐字节不变）。
          final startSeq = _takeReasoningStart(owner, step);
          final rowSeq = startSeq == null ? seq : _min(startSeq, seq);
          _turn(owner).rows.add(
            _MutableRow(
              seq: rowSeq,
              eventSeq: seq,
              order: _order++,
              step: step,
              kind: ProcessRowKind.reasoning,
              reasoning: reasoning,
              reasoningChars: chars,
              detailAvailable: event.detailAvailable,
            ),
          );
        }
        return;
      case 'tool/call':
        final callId = _callIdOf(data);
        if (callId == null) return;
        final existed = _tools.containsKey(callId);
        final tool = _tool(callId);
        tool.name = _toolNameOf(data, callId, tool.name);
        if (turn != null) tool.turn = turn;
        if (step != null) tool.step = step;
        if (replace && !existed) tool.surfaceReplay = true;
        if (!replace) tool.surfaceReplay = false;
        // issue #188（S4）：权威调用事件到达 → 不再是预备态。
        tool.dispatched = true;
        if (layoutSeq != null) {
          tool.reportedSeq = layoutSeq;
          _toolOrder(tool);
        }
        return;
      case 'tool/result':
        final callId = _callIdOf(data);
        if (callId == null) return;
        final existed = _tools.containsKey(callId);
        final tool = _tool(callId);
        tool.name = _toolNameOf(data, callId, tool.name);
        if (turn != null) tool.turn = turn;
        if (step != null) tool.step = step;
        tool.settled = true;
        // 结果先到（历史倒序/分页）也算“已派发”：有结果就不可能还在准备参数。
        tool.dispatched = true;
        tool.isError = data['isError'] == true;
        if (replace && !existed) tool.surfaceReplay = true;
        if (!replace) tool.surfaceReplay = false;
        if (layoutSeq != null && tool.reportedSeq == null) {
          tool.reportedSeq = layoutSeq;
          _toolOrder(tool);
        }
        return;
      case 'assistant/chunk':
      case 'assistant/live-chunk':
        if (data['toolCall'] == null && data['argumentsDelta'] == null) return;
        final callId = _callIdOf(data);
        if (callId == null) return;
        final tool = _tool(callId);
        tool.name = _toolNameOf(data, callId, tool.name);
        if (turn != null) tool.turn = turn;
        if (step != null) tool.step = step;
        if (seq != null && tool.reportedSeq == null) {
          tool.reportedSeq = seq;
          _toolOrder(tool);
        }
        return;
      default:
        return;
    }
  }

  /// 事件 seq → 轮次（事件自带 turn 字段的那些）。
  final Map<int, int> _itemTurn = {};

  _MutableTurn _turn(int turn) =>
      _turns.putIfAbsent(turn, () => _MutableTurn(turn));

  _MutableToolRow _tool(String callId) =>
      _tools.putIfAbsent(callId, () => _MutableToolRow(callId));

  void _toolOrder(_MutableToolRow tool) {
    if (tool.order == 0) tool.order = ++_order;
  }

  int? _turnOfSeqNear(int seq) {
    // 无 turn 字段的步骤事件：退回按已登记的起点序号就近归属（历史倒序时常见）。
    int? best;
    var bestStart = -1;
    _turnOfStartSeq.forEach((startSeq, turn) {
      if (startSeq <= seq && startSeq > bestStart) {
        bestStart = startSeq;
        best = turn;
      }
    });
    return best;
  }

  /// 事件 seq 所属的轮次（供界面把普通条目挂到轮次上）。
  int? turnOfSeq(int? seq) {
    if (seq == null) return null;
    final direct = _itemTurn[seq];
    if (direct != null) return direct;
    final byStart = _turnOfStartSeq[seq];
    if (byStart != null) return byStart;
    return _turnOfSeqNear(seq);
  }

  int? turnOfCall(String? callId) =>
      callId == null ? null : _tools[callId]?.turn;

  int? stepOfCall(String? callId) =>
      callId == null ? null : _tools[callId]?.step;

  int? turnOfStartSeq(int seq) => _turnOfStartSeq[seq];

  int? turnOfEndSeq(int seq) => _turnOfEndSeq[seq];

  /// 该轮的首个起点序号（重试边界会有多个 turn/start，过程块只在首个上渲染一次）。
  ///
  /// issue #60 R04：历史窗口缺 `turn/start` 的**部分轮次**没有真实起点；这里返回该轮
  /// 最早可观察事件的序号作为合成锚点，让过程块/页脚/M2 两卡仍能定位与渲染。
  int? startSeqOfTurn(int turn) =>
      _anchorOf(_turns[turn]) ?? _orphanAnchors[turn];

  /// 该轮的渲染锚点：真实 startSeq 优先；否则取已知的最早事件序号。
  int? _anchorOf(_MutableTurn? turn) {
    if (turn == null) return null;
    if (turn.startSeq != null) return turn.startSeq;
    int? anchor = turn.endSeq;
    for (final row in turn.rows) {
      if (anchor == null || row.seq < anchor) anchor = row.seq;
    }
    for (final tool in _tools.values.where((t) => !t.surfaceReplay)) {
      if (tool.turn != turn.turn) continue;
      final seq = tool.reportedSeq;
      if (seq == null) continue;
      if (anchor == null || seq < anchor) anchor = seq;
    }
    return anchor;
  }

  /// 该轮的末个结束序号（同一轮多次 turn/end 时页脚只渲染一次）。
  int? endSeqOfTurn(int turn) => _turns[turn]?.endSeq;

  /// 已观察到的真人 user 消息 seq（时间无关；用于收起时机与插话判定）。
  List<int> get humanUserSeqs => List<int>.unmodifiable(_humanUserSeqs);

  /// 丢弃早于 [beforeSeq] 的轮次（live 窗口裁剪后调用，避免长时间会话无界增长）。
  void pruneBefore(int beforeSeq) {
    final gone = <int>[];
    _turns.forEach((turn, t) {
      final end = t.endSeq;
      if (end != null && end < beforeSeq) gone.add(turn);
    });
    for (final turn in gone) {
      final t = _turns.remove(turn);
      if (t?.startSeq != null) _turnOfStartSeq.remove(t!.startSeq);
      if (t?.endSeq != null) _turnOfEndSeq.remove(t!.endSeq);
      for (final row in t?.rows ?? const <_MutableRow>[]) {
        _reasoningSeqs.remove(row.eventSeq);
      }
      dropReasoningStart(turn);
      _dropSettledAssistant(turn);
    }
    _reasoningStarts.removeWhere((_, seq) => seq < beforeSeq);
    _tools.removeWhere((_, tool) {
      final seq = tool.reportedSeq;
      if (seq == null) return false; // 还没拿到任何 durable 位置：保留（后续事件会补）
      if (seq < beforeSeq) return true; // 窗口外：无论是哪一轮都裁掉（避免 turn==null 永不回收）
      return tool.turn != null && gone.contains(tool.turn);
    });
    _itemTurn.removeWhere((seq, _) => seq < beforeSeq);
    _humanUserSeqs.removeWhere((seq) => seq < beforeSeq);
    _humanUserSeqSet.removeWhere((seq) => seq < beforeSeq);
  }

  /// 折叠成按 `turn/start` 顺序排列的轮次过程列表。
  List<TurnProcess> build() {
    final result = <TurnProcess>[];
    // issue #60 R04：缺 turn/start 的部分轮次不能整轮丢弃——保留轮次身份（合成锚点），
    // 否则最新长轮次的页脚、M2 两卡与折叠策略要等用户上翻取回开头才生效。
    final turns = _turns.values.where((t) => _anchorOf(t) != null).toList()
      ..sort((a, b) => _anchorOf(a)!.compareTo(_anchorOf(b)!));
    for (final t in turns) {
      final anchor = t.startSeq ?? _anchorOf(t)!;
      // issue #70：同一 (turn, 非空 step) 的带 reasoning 消息只保留 **seq 最大** 的一条
      // （真实内核每 step 一条；此规则只在异常重放/多条 message 时生效，顺序无关）。
      // 缺 step 的行是「整轮一组」的退化形态（ADR 0027 §2），**不得去重**：旧宿主/老历史
      // 常有多条 assistant/message(reasoning) 且无 step，去重会吞掉历史思考（审查 P1-1）。
      final reasoningByStep = <int, _MutableRow>{};
      final reasoningRows = <_MutableRow>[];
      for (final row in t.rows) {
        if (row.kind != ProcessRowKind.reasoning) continue;
        final step = row.step;
        if (step == null) {
          reasoningRows.add(row);
          continue;
        }
        final existing = reasoningByStep[step];
        if (existing == null || row.seq >= existing.seq) {
          reasoningByStep[step] = row;
        }
      }
      reasoningRows.addAll(reasoningByStep.values);
      final rows = <ProcessRow>[
        for (final row in reasoningRows)
          ProcessRow.reasoning(
            seq: row.seq,
            step: row.step,
            reasoning: row.reasoning,
            reasoningChars: row.reasoningChars,
            detailSeq: row.eventSeq,
            detailAvailable: row.detailAvailable,
          ),
      ];
      for (final tool in _tools.values.where((t) => !t.surfaceReplay)) {
        if (tool.turn != t.turn) continue;
        final seq = tool.reportedSeq;
        if (seq == null) continue;
        rows.add(
          ProcessRow.tool(
            seq: seq,
            step: tool.step,
            callId: tool.callId,
            toolName: tool.name,
            status: tool.settled
                ? (tool.isError ? 'failed' : 'success')
                : 'running',
            isError: tool.isError,
            // issue #188（S4）：只有命名的 name delta、尚无 tool/call/result → 预备态。
            preparing: !tool.settled &&
                !tool.dispatched &&
                (tool.name?.isNotEmpty ?? false),
          ),
        );
      }
      rows.sort((a, b) {
        final bySeq = a.seq.compareTo(b.seq);
        if (bySeq != 0) return bySeq;
        return 0;
      });
      // issue #91：提示词 = 本轮第一条 user/message（**任意 sourceKind**，含
      // agent-message）；然后才是真人插话。旧实现默认「首条真人 user 就是提示词」，
      // 当 prompt 是 agent-message/非真人时会错误吞掉第一个真人间插话，导致过程段
      // 少切一段、host 前移。历史倒序时也能靠 allInRange 的最小 seq 正确识别。
      final allInRange = <int>[
        for (final seq in _allUserSeqs)
          if (seq > anchor && (t.endSeq == null || seq < t.endSeq!)) seq,
      ]..sort();
      final promptSeq = allInRange.isEmpty ? null : allInRange.first;
      final human = <int>[
        for (final seq in _humanUserSeqs)
          if (seq > anchor &&
              seq != promptSeq &&
              (t.endSeq == null || seq < t.endSeq!))
            seq,
      ]..sort();
      result.add(
        TurnProcess(
          turn: t.turn,
          startSeq: anchor,
          partial: t.startSeq == null,
          endSeq: t.endSeq,
          ended: t.ended,
          endReasonKind: t.endReasonKind,
          startedAtMs: t.startedAtMs,
          endedAtMs: t.endedAtMs,
          groups: _groupRows(rows),
          humanUserSeqs: human,
        ),
      );
    }
    // issue #92：compaction 会重新落盘旧 turn 的 tool/result（seq 变新、turn/step 保留），
    // 但加载窗口里没有该 turn 的 turn/start / turn/end。旧逻辑不生成 TurnProcess →
    // 工具 item 无法进入过程块，只能回退成“旧版独立卡片”。这里为**只有工具行、
    // 无轮次锚点**的孤儿 turn 生成 partial 过程组，让它们像过程行一样可折叠，
    // 而不是伪装成独立工具卡（plan 仍按 host 位置渲染）。
    final knownTurns = _turns.keys.toSet();
    // 只有「时间线已有轮次锚点」时才把孤儿工具并入历史过程组；#61 旧卡片兜底
    // （整段只有 result、没有任何 turn/start）必须保留独立卡与可读摘要。
    final hasAnchoredTurns = knownTurns.isNotEmpty;
    final orphanTurns = <int>{
      if (hasAnchoredTurns)
        for (final tool in _tools.values)
          if (tool.turn != null &&
              !knownTurns.contains(tool.turn) &&
              tool.reportedSeq != null)
            tool.turn!,
    };
    for (final turn in orphanTurns) {
      final rows = <ProcessRow>[];
      for (final tool in _tools.values.where((t) => !t.surfaceReplay)) {
        if (tool.turn != turn) continue;
        final seq = tool.reportedSeq;
        if (seq == null) continue;
        rows.add(
          ProcessRow.tool(
            seq: seq,
            step: tool.step,
            callId: tool.callId,
            toolName: tool.name,
            status: tool.settled
                ? (tool.isError ? 'failed' : 'success')
                : 'running',
            isError: tool.isError,
            // issue #188（S4）：只有命名的 name delta、尚无 tool/call/result → 预备态。
            preparing: !tool.settled &&
                !tool.dispatched &&
                (tool.name?.isNotEmpty ?? false),
          ),
        );
      }
      if (rows.isEmpty) continue;
      rows.sort((a, b) => a.seq.compareTo(b.seq));
      _orphanAnchors[turn] = rows.first.seq;
      result.add(
        TurnProcess(
          turn: turn,
          startSeq: rows.first.seq,
          partial: true,
          ended: true,
          endReasonKind: 'completed',
          groups: _groupRows(rows),
          humanUserSeqs: const [],
        ),
      );
    }
    return result;
  }

  List<ProcessGroup> _groupRows(List<ProcessRow> rows) {
    if (rows.isEmpty) return const [];
    final groups = <ProcessGroup>[];
    var current = <ProcessRow>[];
    int? currentStep;
    var started = false;
    void flush() {
      if (current.isEmpty) return;
      groups.add(
        ProcessGroup(step: currentStep, rows: List.unmodifiable(current)),
      );
    }

    for (final row in rows) {
      if (!started || row.step != currentStep) {
        flush();
        current = <ProcessRow>[row];
        currentStep = row.step;
        started = true;
      } else {
        current.add(row);
      }
    }
    flush();
    return List.unmodifiable(groups);
  }

  static int? _intOf(Object? value) =>
      value is num && value.isFinite ? value.toInt() : null;

  static int _min(int a, int b) => a <= b ? a : b;
  static int _max(int a, int b) => a >= b ? a : b;

  static String? _callIdOf(Map<String, dynamic> data) {
    final id = (data['callId'] ?? data['toolCallId'] ?? data['id'])?.toString();
    return id != null && id.isNotEmpty ? id : null;
  }

  static String? _toolNameOf(
    Map<String, dynamic> data,
    String callId,
    String? fallback,
  ) {
    for (final candidate in <Object?>[data['name'], data['toolCall']]) {
      final text = candidate is String ? candidate : candidate?.toString();
      if (text != null && text.isNotEmpty && text != callId) return text;
    }
    return fallback;
  }
}

class _MutableTurn {
  _MutableTurn(this.turn);

  final int turn;
  int? startSeq;
  int? endSeq;
  bool ended = false;
  String? endReasonKind;
  int? startedAtMs;
  int? endedAtMs;
  final List<_MutableRow> rows = [];
}

class _MutableRow {
  _MutableRow({
    required this.seq,
    int? eventSeq,
    required this.order,
    required this.step,
    required this.kind,
    this.reasoning = '',
    this.reasoningChars = 0,
    this.detailAvailable = false,
  }) : eventSeq = eventSeq ?? seq;

  /// 渲染排序键（issue #70：落定 reasoning 行可能继承首个 delta seq）。
  final int seq;

  /// 原始事件 seq（`_reasoningSeqs` 去重/裁剪回收用，与 [seq] 可能不同）。
  final int eventSeq;
  final int order;
  final int? step;
  final ProcessRowKind kind;
  final String reasoning;
  final int reasoningChars;
  final bool detailAvailable;
}

class _MutableToolRow {
  _MutableToolRow(this.callId);

  final String callId;
  String? name;
  int? turn;
  int? step;
  int? reportedSeq;
  int order = 0;
  bool settled = false;
  bool isError = false;

  /// issue #188（S4）：是否已收到权威的 `tool/call`（或 `tool/result`）。
  /// 只有 name delta 时为 false → 过程行呈现为不可展开的预备行。
  bool dispatched = false;

  /// issue #99：本行**仅由 surface replace replay 创建**（原始工具事件不在窗口内）。
  /// 这种行不生成历史工具结果/过程组；原始事件随后到达会清除标记。
  bool surfaceReplay = false;
}
