// GitLab #143：只读任务板数据模型（与 DSH `agentTeam` 投影的 TeamTaskView 对齐）。
//
// 字段只保留移动端展示所需：id/subject/status/ownerId/ownerName/blockedBy/ready。
// 不透出 description、writeScopes、revision；已删除任务由服务端/客户端双重过滤。

enum TeamTaskStatus { pending, inProgress, completed }

TeamTaskStatus? teamTaskStatusOf(String raw) => switch (raw) {
  'pending' => TeamTaskStatus.pending,
  'in_progress' => TeamTaskStatus.inProgress,
  'completed' => TeamTaskStatus.completed,
  _ => null,
};

class TeamTask {
  const TeamTask({
    required this.id,
    required this.subject,
    required this.status,
    required this.blockedBy,
    required this.ready,
    this.ownerId,
    this.ownerName,
  });

  final String id;
  final String subject;
  final TeamTaskStatus status;
  final List<String> blockedBy;
  final bool ready;
  final String? ownerId;
  final String? ownerName;

  /// 派生状态：pending 且存在未完成依赖（服务端 ready=false 时同样成立）。
  bool get blocked => status == TeamTaskStatus.pending && !ready;

  String get ownerLabel => (ownerName?.isNotEmpty ?? false)
      ? ownerName!
      : ((ownerId?.isNotEmpty ?? false) ? ownerId! : '');

  static TeamTask? fromJson(Object? value) {
    if (value is! Map) return null;
    final id = value['id'];
    final subject = value['subject'];
    final status = teamTaskStatusOf(value['status']?.toString() ?? '');
    if (id is! String ||
        id.isEmpty ||
        subject is! String ||
        subject.trim().isEmpty ||
        status == null) {
      return null;
    }
    final blockedBy = <String>[];
    final rawBlocked = value['blockedBy'];
    if (rawBlocked is List) {
      for (final entry in rawBlocked) {
        if (entry is String && entry.isNotEmpty && !blockedBy.contains(entry)) {
          blockedBy.add(entry);
        }
      }
    }
    final ownerId = value['ownerId'];
    final ownerName = value['ownerName'];
    return TeamTask(
      id: id,
      subject: subject.trim(),
      status: status,
      blockedBy: blockedBy,
      ready: value['ready'] == true,
      ownerId: ownerId is String && ownerId.isNotEmpty ? ownerId : null,
      ownerName: ownerName is String && ownerName.isNotEmpty ? ownerName : null,
    );
  }
}

/// #180：宿主创建顺序契约的**方向**。只有拿到了方向，才能把“最新在上/最早在上”
/// 映射成真实的创建先后；缺方向时不能假定宿主是升序。
enum TeamTaskOrderDirection { ascending, descending }

/// 本 App 能理解的顺序契约版本；未来版本一律当作未确认（fail-closed）。
const teamTaskOrderContractVersion = 1;

/// #180：顺序依据来源——宿主显式能力声明 vs 服务端响应自核验（task-N 编号单调）。
enum TeamTaskOrderSource { declared, responseSelfCheck, unknown }

/// #180：解析服务端的 `order` 契约。
///
/// 只接受「已知版本 + creationOrder=confirmed + 明确方向」三者齐备的声明；
/// 缺版本、未知版本、未知方向、旧宿主无 `order` 字段一律返回 null（未确认），
/// 由界面保持宿主顺序并禁用排序控件——不把无法证明的顺序冒充创建先后。
TeamTaskOrderDirection? teamTaskOrderDirectionOf(Object? raw) {
  if (raw is! Map) return null;
  if (raw['version'] != teamTaskOrderContractVersion) return null;
  if (raw['creationOrder'] != 'confirmed') return null;
  return switch (raw['direction']) {
    'ascending' => TeamTaskOrderDirection.ascending,
    'descending' => TeamTaskOrderDirection.descending,
    _ => null,
  };
}

/// #180：解析顺序依据来源；未确认的契约一律 unknown（不谎称是宿主能力声明）。
///
/// 只在「已知版本 + confirmed」成立时读 source：未确认时来源没有意义，
/// 也不允许出现“未确认却标自核验”的不一致组合。
TeamTaskOrderSource teamTaskOrderSourceOf(Object? raw) {
  if (raw is! Map) return TeamTaskOrderSource.unknown;
  if (raw['version'] != teamTaskOrderContractVersion) {
    return TeamTaskOrderSource.unknown;
  }
  if (raw['creationOrder'] != 'confirmed') return TeamTaskOrderSource.unknown;
  return switch (raw['source']) {
    'declared' => TeamTaskOrderSource.declared,
    'response-self-check' => TeamTaskOrderSource.responseSelfCheck,
    _ => TeamTaskOrderSource.unknown,
  };
}

/// 服务端只读任务板响应：
/// `{ok, supported, enabled, tasks, order?, failure?, unavailable?}`。
class TeamTaskBoard {
  const TeamTaskBoard({
    required this.supported,
    required this.enabled,
    required this.tasks,
    this.creationOrderDirection,
    this.creationOrderSource = TeamTaskOrderSource.unknown,
    this.failure,
    this.unavailable = false,
  });

  final bool supported;
  final bool enabled;
  final List<TeamTask> tasks;

  /// #180：宿主数组的创建顺序方向；null = 未确认，保持宿主顺序、禁用排序。
  final TeamTaskOrderDirection? creationOrderDirection;

  /// #180：顺序依据来源；自核验时界面须注明“非宿主显式能力”。
  final TeamTaskOrderSource creationOrderSource;
  bool get creationOrderConfirmed => creationOrderDirection != null;

  final String? failure;

  /// 会话存在但没有活 agent（服务 API 不可调用）：显式降级，不冒充“无任务”。
  final bool unavailable;

  static const unsupported = TeamTaskBoard(
    supported: false,
    enabled: false,
    tasks: [],
  );

  factory TeamTaskBoard.fromJson(Map<String, dynamic> json) {
    final supported = json['supported'] != false;
    if (!supported) return unsupported;
    final tasks = <TeamTask>[];
    final rawTasks = json['tasks'];
    if (rawTasks is List) {
      for (final raw in rawTasks) {
        final task = TeamTask.fromJson(raw);
        // 已删除任务即使服务端误发也不显示（状态枚举本身不含 deleted）。
        if (task != null) tasks.add(task);
      }
    }
    final failure = json['failure'];
    final rawOrder = json['order'];
    return TeamTaskBoard(
      supported: true,
      enabled: json['enabled'] == true,
      tasks: tasks,
      creationOrderDirection: teamTaskOrderDirectionOf(rawOrder),
      creationOrderSource: teamTaskOrderSourceOf(rawOrder),
      failure: failure is String && failure.isNotEmpty ? failure : null,
      unavailable: json['unavailable'] == true,
    );
  }
}
