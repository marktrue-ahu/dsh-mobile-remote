// GitLab #233：会话文件浏览的「关联检出」根 DTO、展示名与选择结果转换。
//
// 纯逻辑（无 Flutter / HTTP 依赖），便于单测覆盖：
// - 根 id 是服务端给的不透明选择器；UI 不解析、不拼绝对路径；
// - 展示名 = 服务端 name，同名同分支（或同为游离 HEAD）按服务端顺序追加 " (2)/(3)"；
// - 选择模式返回类型显式区分：cwd 根保留「cwd 绝对路径 → 宿主转仓库相对」，
//   main/linked 根直接取检出相对路径（不猜绝对路径、不改 Git 导航）。

import 'session_files_logic.dart';

/// 会话目录根在服务端契约中的保留 id。
const String cwdRootId = 'cwd';

/// 服务端 `GET /api/file-roots` 的根 DTO（见 docs/03-api.md §6.24）。
class FileRoot {
  const FileRoot({
    required this.id,
    required this.name,
    required this.kind,
    required this.current,
    required this.detached,
    this.branch,
  });

  /// 不透明根选择器（`cwd` 或 base64url SHA256；客户端只透传，不解析为路径）。
  final String id;

  /// 根目录显示名（服务端 basename，已过滤控制字符）。
  final String name;

  /// `cwd` / `main` / `linked`（仅语义保留，本版不渲染独立徽标）。
  final String kind;

  /// 是否为当前会话工作目录所在的根（恒唯一；仅该根标「当前」）。
  final bool current;

  /// 游离 HEAD；与 branch 互斥。
  final bool detached;

  /// 短分支名（已去 `refs/heads/`）；游离或非 Git 根为 null。
  final String? branch;

  /// 严格解析单条根 DTO；形状不符返回 null（调用方跳过或整体失败，不自补字段）。
  static FileRoot? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id'];
    final name = raw['name'];
    final kind = raw['kind'];
    if (id is! String || id.isEmpty) return null;
    if (name is! String) return null;
    if (kind != 'cwd' && kind != 'main' && kind != 'linked') return null;
    final current = raw['current'] == true;
    final detached = raw['detached'] == true;
    final rawBranch = raw['branch'];
    final branch = rawBranch is String && rawBranch.isNotEmpty ? rawBranch : null;
    return FileRoot(
      id: id,
      name: name,
      kind: kind as String,
      current: current,
      detached: detached,
      branch: branch,
    );
  }

  /// 解析 `roots` 数组：任一条形状非法即整表失败（返回 null），由调用方保持旧根列表/单根降级。
  static List<FileRoot>? tryParseList(Object? raw) {
    if (raw is! List) return null;
    final parsed = <FileRoot>[];
    final seen = <String>{};
    for (final item in raw) {
      final root = tryParse(item);
      if (root == null) return null;
      if (!seen.add(root.id)) return null;
      parsed.add(root);
    }
    return parsed;
  }
}

/// 根展示名：服务端顺序原样；同名且同分支状态（branch 相同，或同为 detached）时，
/// 第 2 个及以后追加 ` (2)`、` (3)`（半角括号、前有空格）。空名防御显示 `—`。
List<String> fileRootDisplayLabels(List<FileRoot> roots) {
  final counts = <String, int>{};
  final labels = <String>[];
  for (final root in roots) {
    final base = root.name.isEmpty ? '—' : root.name;
    final branchState = root.detached ? '\u0001detached' : (root.branch ?? '');
    final group = '$base\u0000$branchState';
    final count = (counts[group] ?? 0) + 1;
    counts[group] = count;
    labels.add(count <= 1 ? base : '$base ($count)');
  }
  return labels;
}

/// 选择模式确认结果（明确区分两类映射；不把虚拟坐标塞进旧绝对路径转换）。
sealed class SessionFilePickTarget {
  const SessionFilePickTarget();

  /// 交给 Git 文件历史入口的路径字符串：
  /// - cwd 根：cwd 绝对路径（宿主按原行为归一化为仓库相对路径）；
  /// - main/linked 根：检出相对仓库根路径（不返回其它检出的绝对路径）。
  String get historyPath;
}

/// cwd 根（及旧宿主）的绝对路径结果。
class CwdAbsolutePickTarget extends SessionFilePickTarget {
  const CwdAbsolutePickTarget(this.absolutePath);
  final String absolutePath;

  @override
  String get historyPath => absolutePath;
}

/// main/linked 关联检出的检出相对路径（即仓库相对路径）。
class CheckoutRelativePickTarget extends SessionFilePickTarget {
  const CheckoutRelativePickTarget(this.relativePath);
  final String relativePath;

  @override
  String get historyPath => relativePath;
}

/// 把所选根内的相对路径映射为选择结果；无法映射（非法相对路径/未知根类型）返回 null，
/// 由调用方禁用确认并提示，绝不猜绝对路径或切分支。
SessionFilePickTarget? resolveSelectionTarget({
  required FileRoot root,
  required String cwdAbsoluteRoot,
  required String relativePath,
}) {
  final rel = normalizeSessionRelativePath(relativePath);
  if (rel == null) return null;
  if (root.kind == 'cwd') {
    // cwd 根保留现有 cwd→仓库相对转换（在宿主 file-history 端点完成）。
    final absolute = resolveSessionRelativePath(cwdAbsoluteRoot, rel);
    if (absolute == null) return null;
    return CwdAbsolutePickTarget(absolute);
  }
  if (root.kind == 'main' || root.kind == 'linked') {
    // 工作树与主检出共享同一 Git 树结构：检出相对路径即仓库相对路径。
    return CheckoutRelativePickTarget(rel);
  }
  return null;
}

/// 浏览目标：旧宿主/旧协议用绝对路径，关联检出协议用 `{rootId, relativePath}`。
/// 下载任务、预览、选择模式统一经此描述，避免把根坐标塞进绝对路径字段。
class BrowseTarget {
  const BrowseTarget.legacy(String this.absolutePath)
    : rootId = null,
      relativePath = null;

  const BrowseTarget.root({
    required String this.rootId,
    required String this.relativePath,
  }) : absolutePath = null;

  final String? absolutePath;
  final String? rootId;
  final String? relativePath;

  bool get isRoot => rootId != null;

  String get displayPath => relativePath ?? absolutePath ?? '';

  String get name {
    final parts = displayPath
        .split(RegExp(r'[\\/]'))
        .where((part) => part.isNotEmpty)
        .toList();
    return parts.isEmpty ? 'file' : parts.last;
  }
}

/// 根内相对路径拼接（POSIX 分隔符，与服务端路径坐标一致）。
String joinRelativePath(String base, String name) =>
    base.isEmpty ? name : '$base/$name';

/// 根内相对路径的父目录（顶层返回空串）。
String parentRelativePath(String path) {
  final index = path.lastIndexOf('/');
  return index < 0 ? '' : path.substring(0, index);
}

/// 根内相对路径的最后一段。
String basenameRelativePath(String path) {
  final index = path.lastIndexOf('/');
  return index < 0 ? path : path.substring(index + 1);
}

/// 校验由目录项拼出的根内相对路径（与服务端守卫同口径的客户端兜底；
/// 服务端仍是安全边界）。合法返回原路径，否则 null。
String? normalizeRootRelativePath(String path) =>
    normalizeSessionRelativePath(path);
