// DSH Mobile App — API 客户端（对接 dsh-mobile-remote 插件的 /m 接口）
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' as crypto;
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'agent_tree.dart';
import 'team.dart';
import 'download.dart';
import 'logger.dart';
import 'context_stats.dart';
import 'models.dart';
import 'team_tasks.dart';
import 'plugin_inventory.dart';
import 'host_settings.dart';
import 'host_settings_v2.dart';
import 'turn_tail.dart';
import 'git_models.dart';
import 'turn_outline.dart';
import 'plugin_update_status.dart';
import 'update_core.dart';
import 'version_alignment.dart';
import 'voice_input.dart';
import 'session_file_roots.dart';

/// issue #94：/workspace-image 返回的图片字节。
class WorkspaceImageData {
  final Uint8List bytes;
  final String? contentType;

  /// 服务端 `ETag`（issue #157 图片缓存按 profile/session/path/etag 复用）。
  final String? etag;

  /// 304：调用方应继续使用缓存字节（[bytes] 为空）。
  final bool notModified;
  const WorkspaceImageData({
    required this.bytes,
    this.contentType,
    this.etag,
    this.notModified = false,
  });
}

class ApiException implements Exception {
  final String message;

  /// v3.0.0：内核错误码（如 queue-item-not-found / steer-unavailable），供 UI 区分语义
  final String? code;

  /// issue #25：HTTP 状态码（仅"服务端确实应答过"的路径有值）。
  /// 命令通路要靠它区分 `commands-execute-failed` 的两种含义：504 = 服务端 AbortSignal 中止
  /// （结果未知，不能断言失败）vs 400 = 命令自己抛错（确定失败）。
  final int? status;
  final Map<String, dynamic>? body;
  ApiException(this.message, {this.code, this.status, this.body});
  @override
  String toString() => message;
}

/// issue #96：恢复的 checkId 已过期/不存在（404/410），需重新发起检查。
class PluginUpdateCheckExpired implements Exception {
  final String checkId;
  const PluginUpdateCheckExpired(this.checkId);
  @override
  String toString() => 'update-check-expired';
}

/// issue #96：异步检查轮询超时（checkId 保留，供 UI 提示“仍在电脑端进行”）。
class PluginUpdateCheckTimeout implements Exception {
  final String checkId;
  const PluginUpdateCheckTimeout(this.checkId);
  @override
  String toString() => 'update-check-timeout';
}

/// 电脑端**口令生成/落盘失败**（罕见：状态目录不可写等；契约 §5.7 / F21）。
/// 与普通 `auth-required`（口令缺失/错误，重扫一次即可）分开处理。
bool isAuthNotConfigured(ApiException error) {
  if (error.code == 'auth-not-configured') return true;
  final detail = error.message;
  return detail.contains('认证未配置') || detail.contains('auth not configured');
}

/// 口令缺失/错误（`401 auth-required`，或任何 401）：迁移期空口令也走这里，重扫即可。
bool isAuthRequired(Object error) {
  if (error is! ApiException) return false;
  return error.status == 401 ||
      error.code == 'auth-required' ||
      error.code == 'unauthorized';
}

/// 认证类错误 → 专门、可执行的提示；非认证错误返回 null（不能显示成通用网络错误）。
///
/// 契约（§5.7 / F21，2026-10-20 定稿）：
/// - `401 auth-required` 是**普通情况**：口令缺失或错误（迁移期 App 存的是空口令也走这里）
///   → 重新扫电脑连接页的二维码即可；
/// - `401 auth-not-configured` 是**罕见情况**：口令生成/状态落盘失败（状态目录不可写等）
///   → 重扫也拿不到口令，应检查插件状态目录权限，而不是让用户反复重扫。
String? authFixHint(Object error) {
  if (error is! ApiException) return null;
  if (isAuthNotConfigured(error)) {
    return '电脑端访问口令生成或保存失败（认证未配置，控制接口已拒绝访问）。'
        '请检查电脑端插件状态目录的写权限/磁盘空间后重启宿主；此时重扫二维码无效';
  }
  if (isAuthRequired(error)) {
    return '访问口令缺失或未通过验证。请在电脑上打开连接页，用二维码重新扫码连接一次即可继续（插件升级后可能只需重扫一次）';
  }
  return null;
}

/// v3.0.0(热修 05)：客户端 requestId（UUID v4，Random.secure，不引第三方依赖）。
/// 与服务端回执一起构成幂等发送：同一 requestId 重复投递最多执行一次。
String genRequestId() {
  final r = Random.secure();
  final b = List<int>.generate(16, (_) => r.nextInt(256));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  String h(int i) => b[i].toRadixString(16).padLeft(2, '0');
  return '${h(0)}${h(1)}${h(2)}${h(3)}-${h(4)}${h(5)}-${h(6)}${h(7)}-${h(8)}${h(9)}-${h(10)}${h(11)}${h(12)}${h(13)}${h(14)}${h(15)}';
}

/// 全局 API 单例
final Api api = Api();

/// 目录浏览结果：[dirs] 子目录名列表；[sep] 服务端路径分隔符
/// （null = 旧版插件未返回，由调用方按根视图推断，见 sheets.dart dirSepOf）。
typedef DirListing = ({List<String> dirs, List<String> files, String? sep});

abstract interface class GitTagsApi {
  Future<GitTagPage> tags(String sessionId, String repositoryId);
}

abstract interface class GitReadApi {
  Future<GitReadCapabilities> capabilities(String sessionId);
  Future<GitRepository> repository(String sessionId);
  Future<List<GitBranch>> branches(String sessionId, String repositoryId);
  Future<GitGraphPage> graph(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit,
    Duration timeout,
  });
  Future<GitCommitDetails> commitDetails(
    String sessionId,
    String repositoryId,
    String oid, {
    String? filesCursor,
    int filesLimit,
  });
  Future<GitWorktreeSnapshot> worktree(String sessionId, String repositoryId);
  Future<GitFilePreview> preview(
    String sessionId,
    String repositoryId, {
    required String kind,
    required String path,
    String? snapshotId,
    String? oid,
  });

  /// HEAD 已跟踪文件列表（issue #42）。
  ///
  /// [q] 为大小写不敏感的路径子串；空 q 返回宿主排序后的前 [limit] 条。
  Future<GitFileList> files(
    String sessionId,
    String repositoryId, {
    String? q,
    int limit,
  });

  /// 单个文件的提交历史（分页；[cursor] 由宿主签名，客户端不解释）。
  Future<GitFileHistoryPage> fileHistory(
    String sessionId,
    String repositoryId, {
    required String path,
    String? cursor,
    int limit,
  });
}

/// task-28（#86 方案 B）：支持 POST graph（1–128 tips）的宿主能力（可选接口）。
///
/// 旧宿主/测试 fake 不实现本接口 → controller 自动回退 GET；不给 `GitReadApi.graph`
/// 加参数，避免破坏既有 fake 与 GET 兼容路径。
abstract interface class GitGraphPostApi {
  Future<GitGraphPage> graphPost(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit,
    Duration timeout,
  });
}

/// issue #93（全部分支模式）：all=true 的图请求只走 POST，固定页大小由宿主声明。
/// 旧宿主/测试 fake 不实现本接口 → controller 回退现有 5/10/不限选择档。
abstract interface class GitGraphAllApi {
  Future<GitGraphPage> graphAll(
    String sessionId,
    String repositoryId, {
    required bool all,
    String? focus,
    String? snapshotId,
    String? cursor,
    int limit = 16,
    Duration timeout = const Duration(seconds: 35),
  });
}

/// #152：token-bearing 请求禁止跨 origin 3xx（http.Client 默认会跟随并可能转发授权头）。
class _NoRedirectClient extends http.BaseClient {
  _NoRedirectClient(this._inner);
  final http.Client _inner;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    request.followRedirects = false;
    return _inner.send(request);
  }

  @override
  void close() => _inner.close();
}

/// #152：候选轮换结果必须携带**提交后**的 epoch/identity，调用方不能拿旧值比较。
class BaseRotationResult {
  const BaseRotationResult({
    required this.rotated,
    required this.stale,
    required this.epoch,
    required this.identity,
  });
  final bool rotated;

  /// await 期间连接代/profile 已变化：调用方绝不能调度/取消当前连接。
  final bool stale;
  final int epoch;
  final String identity;
}

class Api implements GitReadApi, GitGraphPostApi, GitGraphAllApi, GitTagsApi {
  final http.Client _client;

  Api({http.Client? client})
    : _client = _NoRedirectClient(client ?? http.Client());

  String baseUrl = '';
  String token = '';

  /// #152：当前活动档案 id（仅内存；token 不进 prefs/身份字符串）。
  String profileId = '';

  /// 连接档案的 generation（与 descriptor/原生门禁同源；用于候选提交 CAS）。
  int connectionGeneration = 0;

  /// 宿主稳定身份（bootstrap `plugin.hostId`，issue #60 R15）：同一宿主跨地址轮换
  /// 保持不变，不同宿主即使口令/挂载路径相同也不同；旧插件不下发时为空。
  String hostIdentity = '';

  /// 同一认证宿主跨地址轮换的稳定标识（通知账本按宿主隔离）。
  ///
  /// issue #60 R15：优先用宿主稳定身份——**不能用可能被显式配置成相同值的访问口令
  /// 充当宿主身份**（否则两个电脑会互相撤销通知）。旧插件没有 hostId 时回退到既有
  /// 口令/地址派生（明确降级，保持兼容）。
  String get notificationScope {
    if (hostIdentity.isNotEmpty) {
      return crypto.sha256
          .convert(utf8.encode('host:$hostIdentity'))
          .toString();
    }
    return crypto.sha256
        .convert(utf8.encode('${token.isEmpty ? baseUrl : token}\u0000$path'))
        .toString();
  }

  /// v3.0.0 review：插件挂载路径（默认 /m；由扫描地址/二维码解析，bootstrap 权威校正）。
  String path = '/m';

  /// 电脑端插件版本（bootstrap 返回，设置页「版本」展示用）。
  String pluginVersion = '';

  /// 电脑端**正在运行**的插件内容标识（bootstrap 返回）。
  /// 更新接续据此确认"新实例已健康生效"，而不是只看版本号（评审 R7）。
  String pluginContentSha256 = '';

  /// 电脑端下发的插件自更新状态（含安装形态、能否自更新、降级指引、事务摘要）。
  PluginUpdateStatus pluginUpdate = const PluginUpdateStatus.unknown();

  /// 电脑端**当前发布**（bootstrap 的 `currentRelease`）：releaseId + 完整快照。
  /// 新流程的权威来源：与"正在运行且健康确认"的插件内容配对，用于 App-only 首装/更新。
  ReleasePointer? currentRelease;

  /// 电脑端**更新目标**（bootstrap 的 `updateTarget`）：受信来源解析出的候选发布。
  /// 它可以早于实际安装进入候选状态，但不能提前把当前首装入口指向未生效的插件配对。
  ReleasePointer? updateTarget;

  /// 当前发布的健康确认（`currentReleaseHealth`）。缺失 = 旧宿主，按运行内容兜底。
  ReleaseHealth? currentReleaseHealth;

  /// APK 分发就绪诊断（`appArtifact`；bootstrap 优先，诊断路由兜底）。
  AppArtifactDiagnostic? appArtifact;

  /// 电脑端服务实例身份（`plugin.instanceId`/pid）：核对"服务实例"与旧健康结论。
  String pluginInstanceId = '';

  /// 每次成功吸收 bootstrap 后的回调——**统一的接续入口**（评审 R8）：
  /// 首次连接、SSE 自动重连、下拉刷新、存活探测都走 `absorbBootstrap`，
  /// 因此把"接续推进"挂在这里，就不会漏掉"用户什么都没做、只是自动重连"的路径。
  void Function()? onBootstrapAbsorbed;

  /// 手机端自身版本（`X.Y.Z+build`，启动时由 package_info_plus 填入）。
  /// 随每个请求以 `x-mobile-app-version` 上报：电脑端据此判定两端对齐，
  /// 并在**缺失**时把"旧 App"作为可靠信号（旧版 App 不上报）。
  String appVersion = '';

  /// 两端对齐状态（电脑端下发优先；旧插件不下发时本地自行判定）。
  AppAlignment alignment = const AppAlignment.unknown();

  /// 记录手机端自身版本，并立即重算对齐状态。
  void setAppVersion(String value) {
    appVersion = value;
    alignment = computeAlignment(
      pluginVersion: pluginVersion,
      appVersion: appVersion,
      server: null,
    );
  }

  /// 对话时间线能力由服务端显式声明，不能只按 package version 猜测。
  TimelineCapabilities timelineCapabilities = const TimelineCapabilities();

  /// issue #25 二期：轮次大纲能力（宿主未挂该投影时 supported=false，退回一期行为）。
  TurnOutlineCapabilities turnOutlineCapabilities =
      const TurnOutlineCapabilities();

  /// v3.2.3：普通文件下载是否支持 Range/HEAD/ETag。
  ///
  /// 旧插件不声明该能力位时为 false，下载回退整文件 GET（原有行为），
  /// 预览也不发 Range（由调用方判断）。
  bool fileRangeSupported = false;

  /// GitLab #16：服务端 `/api/files` 是否支持 `sessionId` + 会话 cwd 相对路径。
  ///
  /// 旧插件不下发 `capabilities.files.sessionRelative` → false，App 回退旧绝对
  /// 路径契约（不会把相对路径发进旧实现导致 404/错文件）。
  bool sessionRelativeFilesSupported = false;

  /// GitLab #204：新 App 的 `/api/files` 读取契约声明（恒为 `session`）。
  ///
  /// 本 App 的会话文件读取一律带 `sessionId` + 会话 cwd 相对路径；宿主据此把
  /// 「声明了契约却省略 sessionId」的请求 fail-closed（`400 session-required`），
  /// 不再按所有已登记 workspace 放行。没有这个头的旧 App 仍走绝对路径兼容分支。
  static const filesContractHeader = 'x-mobile-files-contract';
  static const filesContractSession = 'session';

  /// GitLab #204：**用户确认过的绝对路径**读取的显式 opt-in 请求头。
  ///
  /// 只有 #83 行内绝对路径预览（用户在确认框里同意读取电脑上的该路径）才带它。
  /// 会话文件下载不得用它，必须走 `sessionId` + 会话 cwd 相对路径。
  static const absolutePathHeader = 'x-mobile-files-absolute';

  /// issue #157：服务端是否声明 `files.imagePreview`（会话文件图片预览）。
  /// 旧插件缺失 → false，文件列表回退旧的文本/二进制预览路径。
  bool filesImagePreviewSupported = false;

  /// GitLab #233：服务端是否声明 `files.checkoutRoots`（关联检出只读增量协议）。
  ///
  /// 旧宿主缺失 → false：App 不探测 `/api/file-roots`，保持旧单根协议；
  /// 新宿主恒与 `files.sessionRelative` 同时为真（新端点都要求 sessionId + 根相对路径）。
  bool checkoutRootsSupported = false;

  /// issue #53（§6.20）：轮末产出物能力位。旧插件不下发 → 三项皆假，App 隐藏两卡
  /// 与展示模式设置；`changed/changesDiff` 由电脑端按 `workspaceChanges` 服务真实存在判定。
  TurnTailCapabilities turnTailCapabilities = const TurnTailCapabilities();

  /// issue #54（M3）：工具卡结构化投影能力位。旧插件不下发 → 全部回退通用卡；
  /// `tools` 是电脑端实际投影的工具名集合，App 逐工具判定是否启用专用卡。
  ToolCardsCapabilities toolCardsCapabilities = const ToolCardsCapabilities();

  /// issue #191（C2）：上下文注入标签能力位（`capabilities.contextInjection`）。
  /// 旧插件不下发 / 字段异常 → 不支持，App 回退 `sourceKind` 粗标签。
  ContextInjectionCapabilities contextInjectionCapabilities =
      const ContextInjectionCapabilities();

  /// issue #187：服务端是否支持 `mode=strictSteer` 协议（副作用前原子判定，
  /// 能力不可用/agent 空闲一律 4xx 且不入队、不降级）。旧插件不下发 → false，
  /// App 长按插话直接失败保留草稿，绝不走会入队的旧 steer 通路。
  bool strictSteerSupported = false;

  /// GitLab #214：宿主待办等待上限能力位（`capabilities.hold`）。
  ///
  /// 旧宿主不下发 / 形状不符 → null，访问器同样返回 null，行为等价旧版
  /// （三态语义：null = 宿主没声明，false = 宿主明确声明否）。
  HoldCapabilities? holdCapabilities;

  /// 在线 fail-close 等待上限（毫秒）；旧宿主未声明 → null。
  int? get holdOnlineMs => holdCapabilities?.onlineMs;

  /// 宿主是否显式声明「离线不按时间取消」；旧宿主未声明 → null（保持旧行为）。
  bool? get holdOfflineNoTimeout => holdCapabilities?.offlineNoTimeout;

  /// 宿主是否在手机离线时仍创建（接管）待办条目；旧宿主未声明 → null。
  bool? get holdOfflineTakeover => holdCapabilities?.offlineTakeover;

  /// GitLab #181：宿主语音能力只读投影（fail-closed）。
  /// 旧插件不下发/字段缺失 → supported=false，系统方式由手机侧独立判定。
  VoiceCapabilities voiceCapabilities = const VoiceCapabilities();

  /// GitLab #190：宿主是否接受只读的语音失败诊断上报（`POST /voice/diagnostics`）。
  /// 旧插件不下发 → false，App 只保留本地诊断卡与复制，不上报、不重试。
  bool voiceDiagnosticsSupported = false;

  /// GitLab #192：`/voice/catalog` 最近一次失败码（成功/首次为空）。
  ///
  /// 同一失败只在**状态变化**时记一条 WARN；重复失败降为 debug，避免日志刷屏。
  String _voiceCatalogFailure = '';

  /// 测试断言用：catalog 失败 WARN 的累计条数（状态未变化不加）。
  int voiceCatalogWarnCount = 0;

  /// 测试断言用：catalog 重复失败的 debug 条数（状态未变化时 +1）。
  int voiceCatalogRepeatDebugCount = 0;

  /// 当前 catalog 失败码（空 = 上次请求成功或尚未请求）；供测试/诊断使用。
  String get voiceCatalogFailure => _voiceCatalogFailure;

  /// 电脑的全部候选地址（局域网 IP / Tailscale IP / 127.0.0.1）。
  /// 连接失败时按顺序轮换（外出自动切 Tailscale，回家自动切回局域网）。
  List<String> baseUrls = [];

  /// #152：自动轮换/地址广告的端点信任钩子（ConnectionManager 安装）。
  /// 返回 false 的候选不得进入 baseUrls 或承载 token。
  bool Function(String candidate)? candidateAdmission;
  Future<bool> Function(String candidate)? candidateVerifier;

  /// #152 P2：已验证候选的档案/descriptor 原子提交；false 表示不采用。
  Future<bool> Function(
    String candidate,
    String expectedProfileId,
    String expectedHostId,
    int expectedGeneration,
  )?
  candidateCommitter;
  static const _kBase = 'dsh_mr_base';
  static const _kPath = 'dsh_mr_path';
  static const _kToken = 'dsh_mr_token';
  static const _kUrls = 'dsh_mr_urls';
  static const _kPluginVer = 'dsh_mr_plugin_ver';
  static const _maxUrls = 8;

  /// 共享 HTTP 客户端：SSE 重连复用同一连接池，避免每次 new Client 泄漏
  /// socket/定时器导致内存耗尽闪退。构造注入仅用于契约测试。

  /// 地址归一：只保留 scheme://host[:port]（路径剥掉）——挂载路径由 [_pathOf] 单独解析。
  static String _normBase(String s) {
    var t = s.trim();
    if (t.isEmpty) return '';
    final u = Uri.tryParse(t);
    if (u != null && u.host.isNotEmpty) {
      return '${u.scheme}://${u.host}${u.hasPort ? ':${u.port}' : ''}';
    }
    // 兜底：非 URL 形态（无 scheme 等），退化为去尾斜杠 + 旧 /m 后缀
    while (t.endsWith('/')) {
      t = t.substring(0, t.length - 1);
    }
    if (t.endsWith('/m')) t = t.substring(0, t.length - 2);
    return t;
  }

  /// 从地址解析挂载路径（默认 /m；根路径 '/' 归一为默认）。
  static String _pathOf(String s) {
    final u = Uri.tryParse(s.trim());
    var p = (u != null ? u.path : '').trim();
    if (p.isEmpty || p == '/') return '/m';
    while (p.length > 1 && p.endsWith('/')) {
      p = p.substring(0, p.length - 1);
    }
    return p;
  }

  Future<void> load() async {
    final prefs = await SharedPreferences.getInstance();
    baseUrl = _normBase(prefs.getString(_kBase) ?? '');
    path = prefs.getString(_kPath) ?? '/m';
    // #152：token 只从 Android Keystore 经 ConnectionManager 注入，启动加载绝不读明文 prefs。
    token = '';
    pluginVersion = prefs.getString(_kPluginVer) ?? ''; // 上次连接时记录，断线也可见
    final urls = prefs.getStringList(_kUrls) ?? [];
    if (urls.isNotEmpty) {
      baseUrls = urls.map(_normBase).where((u) => u.isNotEmpty).toList();
      if (!baseUrls.contains(baseUrl)) baseUrls.insert(0, baseUrl);
    } else if (baseUrl.isNotEmpty) {
      baseUrls = [baseUrl];
    }
  }

  Future<void> save({required String base, required String token}) async {
    final prefs = await SharedPreferences.getInstance();
    invalidateConnection();
    baseUrl = _normBase(base);
    path = _pathOf(base);
    await prefs.setString(_kBase, baseUrl);
    await prefs.setString(_kPath, path);
    // #152：明文 token 不再落 prefs；由 ConnectionManager 写 Keystore。
    await prefs.remove(_kToken);
    // 修复：旧版把候选地址表重置为单条。若新地址恰好不可达（如扫到蒲公英 IP
    // 而手机组网没开），连回退的机会都没有。现改为：新地址置首，保留旧候选作兜底。
    final merged = <String>[_normBase(base)];
    for (final u in baseUrls) {
      final n = _normBase(u);
      if (n.isNotEmpty && n != merged.first && merged.length < _maxUrls) {
        merged.add(n);
      }
    }
    baseUrls = merged;
    await prefs.setStringList(_kUrls, baseUrls);
    this.token = token;
  }

  /// #152 staged switch 的原子内存提交：base/path/token/hostId/profileId 一次替换。
  /// 调用方已完成探测/凭据激活；失败不得调用。
  void applyConnection({
    required String base,
    required String connectionPath,
    required String connectionToken,
    required String profile,
    required String hostIdentity,
    List<String>? urls,
    int? generation,
  }) {
    invalidateConnection();
    baseUrl = _normBase(base);
    path = connectionPath.isEmpty ? '/m' : connectionPath;
    token = connectionToken;
    profileId = profile;
    this.hostIdentity = hostIdentity;
    if (generation != null) connectionGeneration = generation;
    final merged = <String>[_normBase(base)];
    for (final value in urls ?? const <String>[]) {
      final normalized = _normBase(value);
      if (normalized.isNotEmpty &&
          normalized != merged.first &&
          !merged.contains(normalized) &&
          merged.length < _maxUrls) {
        merged.add(normalized);
      }
    }
    baseUrls = merged;
  }

  /// #152：带 staged hostId 校验的候选轮换；未确认/身份不符的候选直接跳过。
  Future<BaseRotationResult> rotateBaseUrlVerified() async {
    final startEpoch = connectionEpoch;
    final startIdentity = connectionIdentity;
    BaseRotationResult noRotation({bool stale = false}) => BaseRotationResult(
      rotated: false,
      stale: stale,
      epoch: startEpoch,
      identity: startIdentity,
    );
    bool sameStart() =>
        startEpoch == connectionEpoch && startIdentity == connectionIdentity;
    if (baseUrls.length < 2) return noRotation();
    final cur = _normBase(baseUrl);
    final idx = baseUrls.indexOf(cur);
    if (idx < 0) return noRotation();
    for (var step = 1; step < baseUrls.length; step++) {
      final next = baseUrls[(idx + step) % baseUrls.length];
      if (next == cur) continue;
      if (candidateAdmission?.call(next) == false) continue;
      final verify = candidateVerifier;
      if (verify != null) {
        final epoch = connectionEpoch;
        final identity = connectionIdentity;
        final profile = profileId;
        final host = hostIdentity;
        final expectedGeneration = connectionGeneration;
        bool same() =>
            epoch == connectionEpoch &&
            identity == connectionIdentity &&
            profile == profileId &&
            host == hostIdentity;
        final verified = await verify(next);
        // await 期间连接可能已切 B：旧 A 候选无论结果如何都不得改当前连接。
        if (!same()) return noRotation(stale: true);
        if (!verified) continue;
        if (!same()) return noRotation(stale: true);
        final commit = candidateCommitter;
        if (commit != null) {
          final committed = await commit(
            next,
            profile,
            host,
            expectedGeneration,
          );
          if (!same()) return noRotation(stale: true);
          if (!committed) continue;
        }
      }
      invalidateConnection();
      baseUrl = next;
      unawaited(() async {
        try {
          final prefs = await SharedPreferences.getInstance();
          await prefs.setString(_kBase, baseUrl);
        } catch (_) {}
      }());
      return BaseRotationResult(
        rotated: true,
        stale: false,
        epoch: connectionEpoch,
        identity: connectionIdentity,
      );
    }
    if (!sameStart()) return noRotation(stale: true);
    return noRotation();
  }

  /// #152：切换宿主时清空宿主投影（目录/更新/发布/身份），由 ConnectionManager/Store 调用。
  void resetHostProjection() {
    pluginContentSha256 = '';
    pluginUpdate = const PluginUpdateStatus.unknown();
    currentRelease = null;
    updateTarget = null;
    currentReleaseHealth = null;
    appArtifact = null;
  }

  /// 合并新收集到的地址（去重、去回环置后、上限裁剪），当前可用地址保持第一位。
  void mergeUrls(List<String> urls) {
    final seen = <String>{};
    final merged = <String>[_normBase(baseUrl)];
    seen.add(merged.first);
    for (final u in urls) {
      final n = _normBase(u);
      if (n.isEmpty) continue;
      // 排除回环与链路本地地址（含带端口形式）：手机均不可达
      final host = Uri.tryParse(n)?.host ?? '';
      if (host == '127.0.0.1' || host == 'localhost' || host == '::1') continue;
      if (host.startsWith('169.254.')) continue;
      // #152：bootstrap 广告不等于信任；未通过档案端点策略不得并入候选。
      if (candidateAdmission?.call(n) == false) continue;
      if (seen.add(n)) merged.add(n);
    }
    if (merged.length > _maxUrls) merged.removeRange(_maxUrls, merged.length);
    baseUrls = merged;
    unawaited(() async {
      try {
        final prefs = await SharedPreferences.getInstance();
        await prefs.setStringList(_kUrls, baseUrls);
      } catch (_) {}
    }());
  }

  /// 探测某地址是否可达（独立临时客户端，不动全局 baseUrl）。
  /// 返回 null 表示可达；否则返回错误描述。
  Future<String?> probeBase(String base) async {
    try {
      await (Api.forProbe(base, token)).getJson('/api/bootstrap');
      return null;
    } catch (e) {
      return e.toString();
    }
  }

  /// v3.0.0：构造只读探测客户端——地址/路径规范化和 save() 同源逻辑，
  /// 避免"地址含 /m、路径默认 /m"拼接成 `/m/m/...` 而 404。
  static Api forProbe(String base, String token, {http.Client? client}) =>
      Api(client: client)
        ..baseUrl = _normBase(base)
        ..path = _pathOf(base)
        ..token = token;

  /// 统一应用服务端能力位（bootstrap 与 SSE hello 共用）。
  ///
  /// 关键生命周期约束（Reviewer #16 P2）：
  /// - 能力位只属于**当前连接**；调用方在切换宿主/地址/连接代时必须先
  ///   [resetCapabilities] 或由新连接的 hello/bootstrap 重新覆盖；
  /// - 传 null / 字段缺失一律清成 false，不能保留上一个宿主的 true；
  /// - `files.sessionRelative` 决定 App 是否发送 sessionId + cwd 相对路径，
  ///   缺失时回退旧绝对路径契约。
  void applyCapabilities(Object? capabilities) {
    final c = capabilities is Map ? capabilities : const {};
    timelineCapabilities = TimelineCapabilities.fromJson(
      c['eventTimeline'] is Map
          ? Map<String, dynamic>.from(c['eventTimeline'] as Map)
          : null,
    );
    turnOutlineCapabilities = TurnOutlineCapabilities.fromJson(
      c['turnOutline'] is Map
          ? Map<String, dynamic>.from(c['turnOutline'] as Map)
          : null,
    );
    // v3.2.3：普通文件下载是否支持 Range/HEAD/ETag（旧插件不声明 → App 回退整文件）。
    fileRangeSupported =
        c['fileRange'] is Map && (c['fileRange'] as Map)['supported'] == true;
    sessionRelativeFilesSupported =
        c['files'] is Map && (c['files'] as Map)['sessionRelative'] == true;
    filesImagePreviewSupported =
        c['files'] is Map && (c['files'] as Map)['imagePreview'] == true;
    checkoutRootsSupported =
        c['files'] is Map && (c['files'] as Map)['checkoutRoots'] == 1;
    // issue #53：轮末产出物能力位（旧插件缺失 → available=false，两卡与设置隐藏）。
    turnTailCapabilities = TurnTailCapabilities.fromJson(
      c['turnTail'] is Map
          ? Map<String, dynamic>.from(c['turnTail'] as Map)
          : null,
    );
    // issue #54：工具卡能力位（旧插件缺失 → 全部通用卡）。
    toolCardsCapabilities = ToolCardsCapabilities.fromJson(
      c['toolCards'] is Map
          ? Map<String, dynamic>.from(c['toolCards'] as Map)
          : null,
    );
    // issue #191（C2）：上下文注入标签能力位（旧插件缺失 → 粗标签回退）。
    contextInjectionCapabilities = ContextInjectionCapabilities.fromJson(
      c['contextInjection'] is Map
          ? Map<String, dynamic>.from(c['contextInjection'] as Map)
          : null,
    );
    strictSteerSupported =
        c['strictSteer'] is Map &&
        (c['strictSteer'] as Map)['supported'] == true;
    // GitLab #214：待办等待上限能力位；旧宿主缺失/形状不符 → null（等价旧行为）。
    holdCapabilities = HoldCapabilities.tryParse(c['hold']);
    // GitLab #181：语音能力（fail-closed）；旧插件缺失 / 字段异常 → supported=false。
    voiceCapabilities = VoiceCapabilities.fromJson(
      c['speech'] is Map ? Map<String, dynamic>.from(c['speech'] as Map) : null,
    );
    // GitLab #190：诊断上报端点能力位；旧插件缺失 → 不上报。
    voiceDiagnosticsSupported =
        c['voiceDiagnostics'] is Map &&
        (c['voiceDiagnostics'] as Map)['supported'] == true;
  }

  /// 连接切换/销毁时清空能力位，避免上一个宿主的 `true` 跨连接残留。
  void resetCapabilities() => applyCapabilities(null);

  /// 当前连接的单调代号：save/rotate/显式失效都会递增。
  ///
  /// bootstrap/hello 的异步回调必须携带请求发起时的代号；迟到的旧响应不得写入
  /// 当前连接的能力位（Reviewer #16 P2 连接代竞态）。
  int _connectionEpoch = 0;
  int get connectionEpoch => _connectionEpoch;

  /// 当前连接身份（地址 + 挂载路径 + 口令）。**只用于比较**，不得写日志/界面。
  String get connectionIdentity => '$baseUrl\u0000$path\u0000$token';

  /// 连接失效（切地址/关闭 bridge）：递增代号并清空能力位。
  void invalidateConnection() {
    _connectionEpoch++;
    AppLog.instance.debug(
      '连接代递增 epoch=$_connectionEpoch base=${baseUrl.isNotEmpty ? '已配置' : '空'}',
    );
    resetCapabilities();
  }

  /// 只有请求发起时的连接仍是当前连接，才吸收 bootstrap。
  ///
  /// 返回 false 表示这次响应已过期：调用方必须跳过 absorb/capability/agent 状态，
  /// 不得用旧宿主的响应覆盖当前连接。
  bool absorbBootstrapIfCurrent(
    Map<String, dynamic> d, {
    required int epoch,
    required String identity,
  }) {
    if (epoch != _connectionEpoch || identity != connectionIdentity) {
      return false;
    }
    absorbBootstrap(d);
    return true;
  }

  /// 吸收 bootstrap 响应：合并服务器全部地址 + 记录插件版本（持久化，断线也可见）
  /// + 校正挂载路径（v3.0.0 review：服务端为权威来源）。
  void absorbBootstrap(Map<String, dynamic> d) {
    final urls =
        (d['server']?['urls'] as List?)?.map((u) => u.toString()).toList() ??
        const <String>[];
    mergeUrls(urls);
    final sp = d['server'];
    if (sp is Map &&
        sp['path'] is String &&
        (sp['path'] as String).isNotEmpty) {
      final p = (sp['path'] as String).trim();
      path = p == '/' ? '/m' : p;
      unawaited(() async {
        try {
          final prefs = await SharedPreferences.getInstance();
          await prefs.setString(_kPath, path);
        } catch (_) {}
      }());
    }
    final p = d['plugin'];
    // issue #60 recheck-6（R15）：每次权威 bootstrap 都必须**替换或清空** hostId——
    // A 新插件 → B 旧插件（即使换地址/口令）沿用 A 的 hostId 会让 B 的通知撤销 A 的。
    if (p is Map && p['hostId'] is String) {
      hostIdentity = (p['hostId'] as String).trim();
    } else {
      hostIdentity = '';
    }
    if (p is Map && p['version'] is String) {
      pluginVersion = p['version'] as String;
      unawaited(() async {
        try {
          final prefs = await SharedPreferences.getInstance();
          await prefs.setString(_kPluginVer, pluginVersion);
        } catch (_) {}
      }());
    }
    final align = d['alignment'];
    alignment = computeAlignment(
      pluginVersion: pluginVersion,
      appVersion: appVersion,
      server: align is Map ? Map<String, dynamic>.from(align) : null,
    );
    applyCapabilities(d['capabilities']);
    // 正在运行的内容标识 + 插件自更新状态 + 三角色发布快照：接续/门禁/App 安装的依据
    _absorbUpdateFields(d);
    // 统一接续入口：所有吸收 bootstrap 的路径（首连/自动重连/刷新/探测）都走到这里
    onBootstrapAbsorbed?.call();
  }

  /// 只吸收与**两端更新**有关的字段（bootstrap / 诊断响应同构）。
  ///
  /// 与 [absorbBootstrap] 分开是为了让"下载前/拉起安装器前重新读取当前状态"（§5.9）
  /// 不触发接续回调（否则会在安装中途递归推进 journal）。
  void absorbUpdateState(Map<String, dynamic> d) => _absorbUpdateFields(d);

  void _absorbUpdateFields(Map<String, dynamic> d) {
    final p = d['plugin'];
    if (p is Map) {
      if (p['contentSha256'] is String) {
        pluginContentSha256 = (p['contentSha256'] as String).toLowerCase();
      }
      final instance = p['instanceId'] ?? p['pid'];
      if (instance != null) pluginInstanceId = '$instance';
    }
    pluginUpdate = PluginUpdateStatus.fromJson(d['pluginUpdate']);
    // 三角色发布（§5.3）：当前发布 / 更新目标 / 固定快照分开，旧字段只作兜底。
    currentRelease = ReleasePointer.fromJson(d['currentRelease']);
    updateTarget = ReleasePointer.fromJson(d['updateTarget']);
    currentReleaseHealth = ReleaseHealth.fromJson(d['currentReleaseHealth']);
    // appArtifact 也可能只出现在诊断路由；bootstrap 的值优先。
    appArtifact = _findAppArtifact(d) ?? appArtifact;
  }

  /// `appArtifact` 可能在 bootstrap 顶层、诊断顶层或诊断的 `checks` 段（§5.10）。
  AppArtifactDiagnostic? _findAppArtifact(Map<String, dynamic> d) {
    final direct = AppArtifactDiagnostic.fromJson(d['appArtifact']);
    if (direct != null) return direct;
    final checks = d['checks'];
    if (checks is Map) {
      return AppArtifactDiagnostic.fromJson(checks['appArtifact']);
    }
    return null;
  }

  /// 重新读取电脑端当前状态（下载前 / 拉起安装器前的复核，§5.9）。
  ///
  /// 失败会抛 [ApiException]：调用方必须据此**拒绝继续**，不能靠旧缓存证明启动安装。
  Future<void> refreshUpdateState({
    Duration timeout = const Duration(seconds: 8),
  }) async {
    final d = await getJson('/api/bootstrap', timeout: timeout);
    absorbUpdateState(d);
  }

  /// 连接成功后收集电脑全部地址（/api/bootstrap 的 server.urls 含 Tailscale/ZeroTier 等虚拟网段 IP）。
  Future<void> collectUrls() async {
    final epoch = connectionEpoch;
    final identity = connectionIdentity;
    try {
      final d = await getJson('/api/bootstrap');
      if (!absorbBootstrapIfCurrent(d, epoch: epoch, identity: identity))
        return;
      AppLog.instance.log(
        '地址收集完成：共 ${baseUrls.length} 个 → ${baseUrls.join(' , ')}',
      );
    } catch (_) {
      // 收集失败不影响当前连接
    }
  }

  /// 连接失败时轮换到下一个候选地址；返回是否发生了切换。
  bool rotateBaseUrl() {
    if (baseUrls.length < 2) return false;
    final cur = _normBase(baseUrl);
    final idx = baseUrls.indexOf(cur);
    if (idx < 0) return false;
    final next = baseUrls[(idx + 1) % baseUrls.length];
    if (next == cur) return false;
    invalidateConnection();
    baseUrl = next;
    // 持久化新活动地址（失败不影响内存态切换）
    unawaited(() async {
      try {
        final prefs = await SharedPreferences.getInstance();
        await prefs.setString(_kBase, baseUrl);
      } catch (_) {}
    }());
    return true;
  }

  /// 插件路由挂在 [path]（默认 /m）下，所有 API 需带该前缀。
  /// 地址与路径分离存储（v3.0.0 review）：路径来自二维码/手动填写解析 + bootstrap 权威校正。
  Uri _uri(String path) {
    var base = baseUrl.trim();
    while (base.endsWith('/')) {
      base = base.substring(0, base.length - 1);
    }
    var mount = this.path.trim();
    if (mount.isEmpty) mount = '/m';
    if (mount.endsWith('/')) mount = mount.substring(0, mount.length - 1);
    return Uri.parse('$base$mount$path');
  }

  Map<String, String> get _headers => {
    'content-type': 'application/json',
    if (token.isNotEmpty) 'x-mobile-token': token,
    // 电脑端据此判定两端对齐；旧 App 不带这个头，那本身就是"旧 App"的信号
    if (appVersion.isNotEmpty) 'x-mobile-app-version': appVersion,
    // GitLab #204：声明文件读取契约——宿主对省略 sessionId 的请求 fail-closed。
    filesContractHeader: filesContractSession,
  };

  Future<Map<String, dynamic>> getJson(
    String path, {
    Duration timeout = const Duration(seconds: 15),
    bool logFailure = true,
  }) async {
    try {
      final res = await _client
          .get(_uri(path), headers: _headers)
          .timeout(timeout);
      return _decode(res);
    } catch (e) {
      // GitLab #192：语音 catalog 自带「状态变化才记一条」的降噪策略，
      // 不走这里每次请求都 warn 的通用路径。
      if (logFailure) AppLog.instance.warn('GET $path 失败: $e');
      rethrow;
    }
  }

  Future<Map<String, dynamic>> postJson(
    String path,
    Map<String, dynamic> body, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    try {
      final res = await _client
          .post(_uri(path), headers: _headers, body: jsonEncode(body))
          .timeout(timeout);
      return _decode(res);
    } catch (e) {
      AppLog.instance.warn('POST $path 失败: $e');
      rethrow;
    }
  }

  // ── v3.1.2（csborbbnc 反馈）：文件传输 ──
  /// 下载电脑文件（返回原始字节；失败抛 ApiException）。
  Future<Uint8List> downloadFile(
    String path, {
    Duration timeout = const Duration(seconds: 120),
  }) async {
    try {
      final res = await _client
          .get(
            _uri('/api/files?path=${Uri.encodeQueryComponent(path)}'),
            headers: _headers,
          )
          .timeout(timeout);
      if (res.statusCode != 200) {
        Map<String, dynamic>? body;
        try {
          body = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
        } catch (_) {
          body = null;
        }
        throw ApiException(
          (body?['detail'] as String?) ?? 'HTTP ${res.statusCode}',
          code: body?['error'] is String ? (body?['error'] as String) : null,
          status: res.statusCode,
        );
      }
      return res.bodyBytes;
    } catch (e) {
      AppLog.instance.warn('GET /api/files 失败: $e');
      rethrow;
    }
  }

  /// v3.2.3：流式下载到临时文件（大文件不整块进内存）。
  ///
  /// - [startOffset] > 0 时发 `Range: bytes=N-`，服务端回 206 则追加；
  ///   旧插件回 200 则从头写（自动降级）；
  /// - [onProgress] 每个 chunk 回调一次；[cancel] 取消后删除半成品并抛
  ///   [DownloadCancelled]。
  ///
  /// 注意：这里刻意**不用** `resp.stream.timeout(...)` —— 它内部的定时器不在
  /// 调用方 zone，widget 测试推进假时钟时事件永远不派发（表现为界面一直转圈）。
  /// 需要空闲超时请用 [downloadFilePrefix] 里那套手动 Timer。
  Future<DownloadResult> _downloadToFileUri(
    Uri uri,
    File target, {
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    Future<void> Function(DownloadMetadata)? onMetadata,
    int startOffset = 0,
    String? expectedEtag,
    bool keepPartialOnCancel = false,
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
    Map<String, String>? extraHeaders,
  }) async {
    if (startOffset < 0 ||
        (startOffset > 0 &&
            (!await target.exists() || await target.length() != startOffset))) {
      throw ArgumentError.value(
        startOffset,
        'startOffset',
        'local file mismatch',
      );
    }
    final client = downloadClient ?? http.Client();
    final ownsClient = downloadClient == null;
    RandomAccessFile? output;
    StreamIterator<List<int>>? input;
    var cancelled = false;
    Future<T> interruptible<T>(Future<T> operation, Duration timeout) {
      final completion = Completer<T>();
      final stopListening = cancel?.listen(() {
        if (!completion.isCompleted) {
          completion.completeError(const DownloadCancelled());
        }
      });
      final timer = Timer(timeout, () {
        if (!completion.isCompleted) {
          completion.completeError(
            TimeoutException('download idle timeout', timeout),
          );
        }
      });
      operation.then(
        (value) {
          if (!completion.isCompleted) completion.complete(value);
        },
        onError: (Object error, StackTrace stack) {
          if (!completion.isCompleted) completion.completeError(error, stack);
        },
      );
      return completion.future.whenComplete(() {
        timer.cancel();
        stopListening?.call();
      });
    }

    try {
      if (cancel?.cancelled ?? false) throw const DownloadCancelled();
      final req = http.Request('GET', uri)..followRedirects = false;
      req.headers.addAll(_headers);
      req.headers.remove('content-type');
      req.headers['accept-encoding'] = 'identity';
      if (extraHeaders != null) req.headers.addAll(extraHeaders);
      if (startOffset > 0) {
        req.headers['range'] = 'bytes=$startOffset-';
        if (expectedEtag != null) req.headers['if-range'] = expectedEtag;
      }
      final resp = await interruptible(client.send(req), connectTimeout);
      if (resp.statusCode == 416 && startOffset > 0) {
        throw const DownloadChanged();
      }
      if (resp.statusCode != 200 && resp.statusCode != 206) {
        var detail = 'HTTP ${resp.statusCode}';
        String? code;
        try {
          final text = await interruptible(
            resp.stream.bytesToString(),
            idleTimeout,
          );
          final body = jsonDecode(text);
          if (body is Map && body['detail'] is String) detail = body['detail'];
          if (body is Map && body['error'] is String) {
            code = body['error'] as String;
          }
        } on DownloadCancelled {
          rethrow;
        } catch (_) {}
        throw ApiException(detail, code: code, status: resp.statusCode);
      }
      final resumed = startOffset > 0 && resp.statusCode == 206;
      int? total = resp.contentLength;
      if (resp.statusCode == 206) {
        final range = RegExp(r'^bytes (\d+)-(\d+)/(\d+)$')
            .firstMatch(resp.headers['content-range'] ?? '');
        final begin = int.tryParse(range?.group(1) ?? '');
        final end = int.tryParse(range?.group(2) ?? '');
        total = int.tryParse(range?.group(3) ?? '');
        if (begin != startOffset ||
            end == null ||
            total == null ||
            end < begin! ||
            end != total - 1 ||
            (resp.contentLength != null &&
                resp.contentLength != end - begin + 1)) {
          throw ApiException('服务端 Range 响应不连续或不完整');
        }
        if (resumed &&
            expectedEtag != null &&
            resp.headers['etag'] != expectedEtag) {
          throw const DownloadChanged();
        }
      }
      // 先打开/截断，再更新元数据，避免进程在两步之间退出后把旧字节标成新文件。
      output = await target.open(
        mode: resumed ? FileMode.append : FileMode.write,
      );
      await onMetadata?.call(
        DownloadMetadata(
          etag: resp.headers['etag'],
          total: total,
          contentType: resp.headers['content-type'],
        ),
      );
      var received = resumed ? startOffset : 0;
      onProgress?.call(DownloadProgress(received: received, total: total));
      input = StreamIterator(resp.stream);
      while (await interruptible(input.moveNext(), idleTimeout)) {
        if (cancel?.cancelled ?? false) throw const DownloadCancelled();
        final chunk = input.current;
        if (total != null && received + chunk.length > total) {
          throw ApiException('下载数据超出声明长度');
        }
        await output.writeFrom(chunk);
        received += chunk.length;
        onProgress?.call(DownloadProgress(received: received, total: total));
      }
      if (cancel?.cancelled ?? false) throw const DownloadCancelled();
      await output.flush();
      if (total != null && received != total) {
        throw ApiException('下载不完整：$received/$total');
      }
      return DownloadResult(
        file: target,
        bytes: received,
        contentType: resp.headers['content-type'],
      );
    } on DownloadCancelled {
      cancelled = true;
      rethrow;
    } catch (e) {
      AppLog.instance.warn('GET /api/files（流式）失败: $e');
      rethrow;
    } finally {
      if (ownsClient) client.close();
      await input?.cancel();
      await output?.close();
      if (cancelled && !keepPartialOnCancel && await target.exists()) {
        await target.delete();
      }
    }
  }

  /// v3.2.3：只取文件前 [maxBytes] 字节（预览用）。
  ///
  /// - `fileRangeSupported` 为 true 时发 Range，服务端回 206；
  /// - 旧插件回 200 时最多读 [maxBytes] 后主动断开，避免整文件进内存；
  /// - [DownloadPrefix.total] 来自 `Content-Range`（206）或 `Content-Length`（200）。
  Future<DownloadPrefix> _downloadPrefixFrom(
    Uri uri,
    int maxBytes, {
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
    Map<String, String>? extraHeaders,
  }) async {
    if (maxBytes <= 0) throw ArgumentError.value(maxBytes, 'maxBytes');
    final client = downloadClient ?? _client;
    try {
      final req = http.Request('GET', uri)..followRedirects = false;
      req.headers.addAll(_headers);
      req.headers.remove('content-type');
      if (extraHeaders != null) req.headers.addAll(extraHeaders);
      if (fileRangeSupported) {
        req.headers['range'] = 'bytes=0-${maxBytes - 1}';
      }
      final resp = await client.send(req).timeout(connectTimeout);
      if (resp.statusCode != 200 && resp.statusCode != 206) {
        String detail = 'HTTP ${resp.statusCode}';
        String? code;
        try {
          final text = await resp.stream.bytesToString();
          final body = jsonDecode(text);
          if (body is Map && body['detail'] is String) {
            detail = body['detail'] as String;
          }
          if (body is Map && body['error'] is String) {
            code = body['error'] as String;
          }
        } catch (_) {}
        throw ApiException(detail, code: code, status: resp.statusCode);
      }
      int? total;
      if (resp.statusCode == 206) {
        final match = RegExp(r'bytes \d+-\d+/(\d+)')
            .firstMatch(resp.headers['content-range'] ?? '');
        if (match != null) total = int.tryParse(match.group(1)!);
      } else {
        total = resp.contentLength;
      }
      final bytes = await _readPrefixBytes(resp.stream, maxBytes, idleTimeout);
      // issue #97：文件信息页要展示「类型 / 修改时间」；这两个头 `/files` 与
      // `/turn-file` 的 serveFileBytes 都会返回，旧插件缺失时降级为 null。
      final contentType = resp.headers['content-type']?.split(';').first.trim();
      final lastModified = resp.headers['last-modified'];
      int? lastModifiedMs;
      if (lastModified != null && lastModified.isNotEmpty) {
        try {
          lastModifiedMs = HttpDate.parse(lastModified).millisecondsSinceEpoch;
        } on FormatException {
          lastModifiedMs = null;
        }
      }
      return DownloadPrefix(
        bytes: bytes,
        total: total,
        contentType: (contentType == null || contentType.isEmpty)
            ? null
            : contentType,
        lastModifiedMs: lastModifiedMs,
      );
    } on TimeoutException {
      throw ApiException('预览超时（长时间无数据）');
    } catch (e) {
      AppLog.instance.warn('GET /api/files（前缀）失败: $e');
      rethrow;
    }
  }

  /// `/api/files?path=` 的流式下载入口（保留既有签名/语义）。
  ///
  /// [sessionId] 非空时与 [downloadFilePrefix] 一致：服务端按会话 cwd 校验
  /// [remotePath]（应为相对路径）；#138 会话文件浏览走这条路径。
  ///
  /// GitLab #204：[absolutePathCompat] 只给**用户确认过的绝对路径**（#83 行内
  /// 路径预览）用；它会带 `x-mobile-files-absolute` 头，让新宿主放行这个显式
  /// 的绝对路径读取。会话文件下载不得用它，必须传 [sessionId] + 相对路径。
  Future<DownloadResult> downloadFileToFile(
    String remotePath,
    File target, {
    String? sessionId,
    String? rootId,
    bool absolutePathCompat = false,
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    Future<void> Function(DownloadMetadata)? onMetadata,
    int startOffset = 0,
    String? expectedEtag,
    bool keepPartialOnCancel = false,
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) {
    final useRoot = rootId != null && rootId.isNotEmpty;
    if (useRoot && absolutePathCompat) {
      throw ArgumentError('rootId 与 absolutePathCompat 不能同时使用');
    }
    return _downloadToFileUri(
      _sessionFileUri(remotePath, sessionId, useRoot ? rootId : null),
      target,
      cancel: cancel,
      onProgress: onProgress,
      onMetadata: onMetadata,
      startOffset: startOffset,
      expectedEtag: expectedEtag,
      keepPartialOnCancel: keepPartialOnCancel,
      connectTimeout: connectTimeout,
      idleTimeout: idleTimeout,
      downloadClient: downloadClient,
      extraHeaders: (!useRoot && absolutePathCompat)
          ? const {absolutePathHeader: '1'}
          : null,
    );
  }

  /// `/api/files?path=` 的前缀读取入口（保留既有签名/语义）。
  ///
  /// [sessionId] 非空时服务端按该会话 cwd 校验相对路径（GitLab #16）；旧调用
  /// 仍可省略，服务端按已注册工作区做兼容收紧。[absolutePathCompat] 语义同
  /// [downloadFileToFile]：只给用户确认过的绝对路径预览用。
  Future<DownloadPrefix> downloadFilePrefix(
    String remotePath,
    int maxBytes, {
    String? sessionId,
    String? rootId,
    bool absolutePathCompat = false,
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) {
    final useRoot = rootId != null && rootId.isNotEmpty;
    if (useRoot && absolutePathCompat) {
      throw ArgumentError('rootId 与 absolutePathCompat 不能同时使用');
    }
    return _downloadPrefixFrom(
      _sessionFileUri(remotePath, sessionId, useRoot ? rootId : null),
      maxBytes,
      connectTimeout: connectTimeout,
      idleTimeout: idleTimeout,
      downloadClient: downloadClient,
      extraHeaders: (!useRoot && absolutePathCompat)
          ? const {absolutePathHeader: '1'}
          : null,
    );
  }

  /// GitLab #233：会话文件请求 URI。
  ///
  /// - 带 [rootId]：只走 `/api/session-files?sessionId&rootId&path`（新契约，根相对路径），
  ///   必须带 sessionId；绝不回落旧 `/api/files` 绝对路径端点；
  /// - 不带 [rootId]：保持旧 `/api/files` 行为（旧宿主 / 旧客户端协议）。
  Uri _sessionFileUri(String remotePath, String? sessionId, String? rootId) {
    if (rootId == null || rootId.isEmpty) {
      return _uri(
        '/api/files?path=${Uri.encodeQueryComponent(remotePath)}'
        '${sessionId == null || sessionId.isEmpty ? '' : '&sessionId=${Uri.encodeQueryComponent(sessionId)}'}',
      );
    }
    if (sessionId == null || sessionId.isEmpty) {
      throw ArgumentError('sessionId 不能为空：关联检出文件请求必须带 sessionId');
    }
    return _uri(
      '/api/session-files?sessionId=${Uri.encodeQueryComponent(sessionId)}'
      '&rootId=${Uri.encodeQueryComponent(rootId)}'
      '&path=${Uri.encodeQueryComponent(remotePath)}',
    );
  }

  /// `/turn-file` 坐标 URI：客户端只给记录坐标，不给路径（§6.23）。
  Uri _turnFileUri(TurnFileCoordinate coordinate) => _uri(
    '/api/turn-file?sessionId=${Uri.encodeQueryComponent(coordinate.sessionId)}'
    '&kind=${coordinate.kindParam}&seq=${coordinate.seq}&index=${coordinate.index}',
  );

  /// 本轮改动文件摘要（§6.21）。三态是**正常响应**，不抛异常；只有网络/协议错误才抛。
  Future<ChangesSummary> changesSummary(
    String sessionId,
    int turn, {
    Duration timeout = const Duration(seconds: 15),
  }) async {
    final data = await getJson(
      '/api/changes/summary?sessionId=${Uri.encodeQueryComponent(sessionId)}&turn=$turn',
      timeout: timeout,
    );
    return ChangesSummary.fromJson(data);
  }

  /// 本轮单文件对比（§6.22）。404 → `ApiException(code: diff-not-found)`，由调用方提示。
  Future<ChangesDiff> changesDiff(
    String sessionId,
    int turn,
    int index, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final data = await getJson(
      '/api/changes/diff?sessionId=${Uri.encodeQueryComponent(sessionId)}&turn=$turn&index=$index',
      timeout: timeout,
    );
    final diff = data['diff'];
    if (diff is! Map) {
      throw ApiException('change diff unavailable', code: 'diff-not-found');
    }
    return ChangesDiff.fromJson(Map<String, dynamic>.from(diff));
  }

  /// 按轮末记录坐标读取文件前缀（文本/图片预览底座，§6.23）。
  Future<DownloadPrefix> turnFilePrefix(
    TurnFileCoordinate coordinate,
    int maxBytes, {
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) => _downloadPrefixFrom(
    _turnFileUri(coordinate),
    maxBytes,
    connectTimeout: connectTimeout,
    idleTimeout: idleTimeout,
    downloadClient: downloadClient,
  );

  /// 按轮末记录坐标流式下载到临时文件（⋮ 打开/分享/保存到手机）。
  Future<DownloadResult> turnFileToFile(
    TurnFileCoordinate coordinate,
    File target, {
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    Future<void> Function(DownloadMetadata)? onMetadata,
    int startOffset = 0,
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) => _downloadToFileUri(
    _turnFileUri(coordinate),
    target,
    cancel: cancel,
    onProgress: onProgress,
    onMetadata: onMetadata,
    startOffset: startOffset,
    connectTimeout: connectTimeout,
    idleTimeout: idleTimeout,
    downloadClient: downloadClient,
  );

  /// 读取 [stream] 的前 [maxBytes] 字节；空闲超过 [idleTimeout] 抛 [TimeoutException]。
  ///
  /// 刻意不用 `Stream.timeout`：它内部的定时器不在调用方 zone 里，widget 测试
  /// 用 `pumpAndSettle` 推进假时钟时事件永远不派发（测试会一直转圈直到超时），
  /// 而真机上又看不出来。这里用调用方 zone 的 [Timer]，语义相同且可被假时钟驱动。
  static Future<Uint8List> _readPrefixBytes(
    Stream<List<int>> stream,
    int maxBytes,
    Duration idleTimeout,
  ) {
    final completer = Completer<Uint8List>();
    final builder = BytesBuilder(copy: false);
    var received = 0;
    Timer? idle;
    late StreamSubscription<List<int>> sub;

    void stopIdle() {
      idle?.cancel();
      idle = null;
    }

    void succeed() {
      if (completer.isCompleted) return;
      stopIdle();
      unawaited(sub.cancel());
      completer.complete(builder.takeBytes());
    }

    void fail(Object e) {
      if (completer.isCompleted) return;
      stopIdle();
      unawaited(sub.cancel());
      completer.completeError(e);
    }

    void armIdle() {
      stopIdle();
      idle = Timer(idleTimeout, () {
        if (completer.isCompleted) return;
        unawaited(sub.cancel());
        completer.completeError(TimeoutException('idle timeout', idleTimeout));
      });
    }

    sub = stream.listen(
      (chunk) {
        if (chunk.isEmpty) return;
        final take = min(chunk.length, maxBytes - received);
        builder.add(take == chunk.length ? chunk : chunk.sublist(0, take));
        received += take;
        if (received >= maxBytes) {
          succeed();
          return;
        }
        armIdle();
      },
      onDone: succeed,
      onError: fail,
      cancelOnError: true,
    );
    armIdle();
    return completer.future;
  }

  /// 上传文件到会话工作目录（base64，服务端写盘；返回 {path, bytes}）。
  Future<Map<String, dynamic>> uploadFile(
    String sessionId,
    String name,
    Uint8List bytes, {
    Duration timeout = const Duration(minutes: 3),
  }) async {
    return await postJson('/api/files/upload', {
      'sessionId': sessionId,
      'name': name,
      'data': base64Encode(bytes),
    }, timeout: timeout);
  }

  /// v3.1.2：发送测试通知（逐个通道验证，绕过节流；返回 {channels, results[]}）。
  Future<Map<String, dynamic>> pushTest() async =>
      await postJson('/api/push-test', {});

  Map<String, dynamic> _decode(http.Response res) {
    // v2.9.0 review(LOW#7)：非 JSON 错误体（反代 HTML 页等）不再抛 FormatException，回退 HTTP <status>
    Map<String, dynamic>? body;
    try {
      body = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
    } catch (_) {
      body = null;
    }
    if (res.statusCode != 200) {
      throw ApiException(
        (body?['detail'] as String?) ??
            (body?['error'] as String?) ??
            'HTTP ${res.statusCode}',
        code: body?['error'] is String ? (body?['error'] as String) : null,
        status: res.statusCode,
        body: body,
      );
    }
    if (body == null) {
      throw ApiException('HTTP ${res.statusCode}', status: res.statusCode);
    }
    return body;
  }

  // ── 业务接口 ──
  Future<Catalog> catalog({bool refresh = false}) async => Catalog.fromJson(
    await getJson(refresh ? '/api/catalog?refresh=1' : '/api/catalog'),
  );
  Future<SessionConfig> sessionConfig(
    String sessionId,
  ) async => SessionConfig.fromJson(
    (await getJson(
              '/api/session-config?sessionId=${Uri.encodeQueryComponent(sessionId)}',
            ))['config']
            as Map<String, dynamic>? ??
        {},
  );
  Future<void> updateSessionConfig(
    String sessionId,
    Map<String, dynamic> patch,
  ) async {
    await postJson('/api/session-config', {'sessionId': sessionId, ...patch});
  }

  /// 自动更新（主机源）：读取 updateDir 的 manifest。端点 503/404 会抛 ApiException（error code 可供提示）。
  Future<Map<String, dynamic>> updateManifest() async {
    final d = await getJson('/api/update/manifest');
    return (d['manifest'] as Map<String, dynamic>?) ?? const {};
  }

  // ── GitLab #181：语音输入（唯一云端/本地识别通路；手机永不持有 Key） ──
  /// `GET /api/voice/catalog`：权威能力/上限/准备状态（每次现取，不缓存）。
  ///
  /// 失败（旧宿主没有端点 / 无 speech 服务）时返回 fail-closed 的
  /// [VoiceCapabilities]（`supported:false`），调用方据此诚实降级，不静默换方式。
  Future<VoiceCapabilities> voiceCatalog() async {
    try {
      // #192：失败日志由 _noteVoiceCatalogFailure 按状态变化去重，不再每次请求都 WARN。
      final d = await getJson('/api/voice/catalog', logFailure: false);
      final caps = VoiceCapabilities.fromJson(d);
      if (caps.supported) {
        _clearVoiceCatalogFailure();
      } else {
        _noteVoiceCatalogFailure(caps.reason);
      }
      return caps;
    } on ApiException catch (e) {
      // 鉴权失败必须冒泡（否则会被误当成"宿主没语音服务"）；其余按 fail-closed 处理。
      if (e.status == 401) rethrow;
      final code = e.code ?? 'voice-unavailable';
      _noteVoiceCatalogFailure(code);
      return VoiceCapabilities(reason: code);
    } catch (_) {
      _noteVoiceCatalogFailure('voice-unavailable');
      return const VoiceCapabilities(reason: 'voice-unavailable');
    }
  }

  /// 同一 catalog 失败只在**状态变化**时记一条 WARN；重复失败降为 debug（GitLab #192）。
  void _noteVoiceCatalogFailure(String code) {
    if (_voiceCatalogFailure == code) {
      voiceCatalogRepeatDebugCount += 1;
      AppLog.instance.debug('GET /api/voice/catalog 仍不可用: $code');
      return;
    }
    _voiceCatalogFailure = code;
    voiceCatalogWarnCount += 1;
    AppLog.instance.warn('GET /api/voice/catalog 失败: $code');
  }

  /// 恢复可用：只在确实从失败态切换时记一条 info。
  void _clearVoiceCatalogFailure() {
    if (_voiceCatalogFailure.isEmpty) return;
    final previous = _voiceCatalogFailure;
    _voiceCatalogFailure = '';
    AppLog.instance.info('GET /api/voice/catalog 已恢复（之前: $previous）');
  }

  /// `POST /api/voice/prepare`：**用户确认后**才调用（join-or-start，宿主拥有准备）。
  Future<Map<String, dynamic>> voicePrepare(String providerId) =>
      postJson('/api/voice/prepare', {'providerId': providerId});

  /// `POST /api/voice/prepare/cancel`：显式取消准备（轮询停止 ≠ 取消）。
  Future<Map<String, dynamic>> voicePrepareCancel(String providerId) =>
      postJson('/api/voice/prepare/cancel', {'providerId': providerId});

  /// `POST /api/voice/diagnostics`：把一条**已白名单化**的失败摘要交给宿主日志
  /// （GitLab #190）。只读、best-effort：调用方只在能力位为真时调用，并吞掉所有异常。
  ///
  /// 请求体只允许 method/reason/errorCode/diagnostics/occurredAt；绝不带音频、
  /// 转写文本、令牌、用户名、路径或会话 id（宿主侧同样按白名单拒绝未知键）。
  Future<void> voiceDiagnosticReport(Map<String, dynamic> body) async {
    await postJson(
      '/api/voice/diagnostics',
      body,
      timeout: const Duration(seconds: 8),
    );
  }

  /// `POST /api/voice/transcribe`：一次请求 = 一次调用（云端按秒计费，重试再次计费）。
  ///
  /// 只传 `providerId` + 规范 WAV base64；语言由宿主默认 `auto` 决定（契约 §4.3）。
  /// 失败抛 [ApiException]（`code` 是宿主稳定码，不含音频/Key/上游原文）。
  Future<VoiceTranscript> voiceTranscribe({
    required String providerId,
    required String audioBase64,
    Duration timeout = const Duration(seconds: 180),
  }) async {
    final d = await postJson('/api/voice/transcribe', {
      'providerId': providerId,
      'audioBase64': audioBase64,
    }, timeout: timeout);
    return VoiceTranscript(
      text: d['text']?.toString() ?? '',
      audioSeconds: (d['audioSeconds'] is num)
          ? (d['audioSeconds'] as num).toDouble()
          : 0,
      inferenceSeconds: (d['inferenceSeconds'] is num)
          ? (d['inferenceSeconds'] as num).toDouble()
          : 0,
    );
  }

  /// Only the trusted host artifact routes may receive the host token, never external URLs.
  Map<String, String> artifactHeaders(Uri uri) {
    final mount = path == '/' || path.isEmpty
        ? '/m'
        : path.replaceFirst(RegExp(r'/$'), '');
    // baseUrl 可能为空（绝对 URL 候选）：这时没有"本机 origin"可言，绝不带口令。
    final origin = baseUrl.isEmpty ? null : Uri.tryParse(baseUrl);
    final sameOrigin =
        origin != null && origin.hasScheme && uri.origin == origin.origin;
    return {
      'User-Agent': 'dsh-mobile-remote-app',
      if (sameOrigin &&
          uri.path.startsWith('$mount/api/update/') &&
          token.isNotEmpty)
        'x-mobile-token': token,
    };
  }

  Future<Map<String, dynamic>> getAbsoluteJson(String url) async {
    var uri = Uri.parse(url);
    for (var redirects = 0; redirects <= 5; redirects++) {
      final localOrigin = baseUrl.isEmpty ? null : Uri.tryParse(baseUrl);
      final isLocalHttp =
          localOrigin != null &&
          localOrigin.hasScheme &&
          uri.scheme == 'http' &&
          uri.origin == localOrigin.origin;
      if (uri.host.isEmpty ||
          uri.userInfo.isNotEmpty ||
          (uri.scheme != 'https' && !isLocalHttp)) {
        throw ApiException('不安全的清单 URL');
      }
      final request = http.Request('GET', uri)..followRedirects = false;
      request.headers.addAll(artifactHeaders(uri));
      final response = await _client
          .send(request)
          .timeout(const Duration(seconds: 15));
      if (const {301, 302, 303, 307, 308}.contains(response.statusCode)) {
        final next = response.headers['location'];
        await response.stream.drain<void>();
        if (next == null) throw ApiException('清单重定向缺少地址');
        uri = uri.resolve(next);
        continue;
      }
      return _decode(await http.Response.fromStream(response));
    }
    throw ApiException('清单重定向次数过多');
  }

  /// 旧宿主/fallback：同步只读检查（35s 兼容旧 App 15s 检查窗口）。
  Future<Map<String, dynamic>> checkPluginUpdate({
    Duration timeout = const Duration(seconds: 35),
  }) => getJson('/api/plugin-update/check', timeout: timeout);

  /// issue #96：新宿主异步检查入口（200 checking + checkId）。
  Future<Map<String, dynamic>> startPluginUpdateCheck({
    bool force = false,
    Duration timeout = const Duration(seconds: 15),
  }) => postJson('/api/plugin-update/check', {
    if (force) 'force': true,
  }, timeout: timeout);

  /// issue #96：轮询异步检查结果（timeout 取总预算剩余时间）。
  Future<Map<String, dynamic>> pluginUpdateCheckStatus(
    String checkId, {
    Duration timeout = const Duration(seconds: 15),
  }) => getJson(
    '/api/plugin-update/check?checkId=${Uri.encodeQueryComponent(checkId)}',
    timeout: timeout,
  );

  Future<Map<String, dynamic>> _legacyPluginUpdateCheck(
    Duration totalTimeout,
    Stopwatch watch,
  ) async {
    final remaining = totalTimeout - watch.elapsed;
    try {
      return await checkPluginUpdate(
        timeout: remaining > Duration.zero ? remaining : totalTimeout,
      );
    } on TimeoutException {
      throw ApiException('update-check-timeout', code: 'check-timeout');
    }
  }

  /// issue #96：优先异步检查；旧宿主 POST 404/405 自动回退同步 GET。
  ///
  /// 轮询 1s/2s/3s 退避，总 35s；超时抛 [PluginUpdateCheckTimeout] 并保留 checkId，
  /// 不抛裸 TimeoutException。只在 done 时返回结果，绝不返回半状态。
  Future<Map<String, dynamic>> checkPluginUpdateAsync({
    bool force = false,
    Duration totalTimeout = const Duration(seconds: 35),
    void Function(String state)? onProgress,
    List<Duration>? pollDelays,
  }) async {
    final watch = Stopwatch()..start();
    Map<String, dynamic> started;
    try {
      final startBudget = totalTimeout - watch.elapsed;
      started = await startPluginUpdateCheck(
        force: force,
        timeout: startBudget < const Duration(seconds: 15)
            ? startBudget
            : const Duration(seconds: 15),
      );
    } on TimeoutException {
      // 单请求超时也映射成友好检查超时，不冒泡裸 TimeoutException。
      throw ApiException('update-check-timeout', code: 'check-timeout');
    } on ApiException catch (error) {
      if (error.status == 404 || error.status == 405) {
        // 旧宿主无异步能力：照旧走同步 GET，不把探测失败暴露给用户。
        return _legacyPluginUpdateCheck(totalTimeout, watch);
      }
      rethrow;
    }
    final checkId = (started['checkId'] ?? '').toString();
    if (checkId.isEmpty) {
      // 旧宿主/代理可能对未知 POST 返回 200 {}；按无异步能力回退同步 GET。
      return _legacyPluginUpdateCheck(totalTimeout, watch);
    }
    return _pollPluginUpdateCheck(
      checkId,
      totalTimeout: totalTimeout,
      onProgress: onProgress,
      pollDelays: pollDelays,
      watch: watch,
    );
  }

  /// issue #96 review P2：用已保留的 checkId 续查（不重新 POST），用于超时后
  /// 更新行「继续检查」；404/410 抛 [PluginUpdateCheckExpired] 由 UI 清状态重启。
  Future<Map<String, dynamic>> resumePluginUpdateCheck(
    String checkId, {
    Duration totalTimeout = const Duration(seconds: 35),
    void Function(String state)? onProgress,
    List<Duration>? pollDelays,
  }) {
    return _pollPluginUpdateCheck(
      checkId,
      totalTimeout: totalTimeout,
      onProgress: onProgress,
      pollDelays: pollDelays,
      watch: Stopwatch()..start(),
    );
  }

  Future<Map<String, dynamic>> _pollPluginUpdateCheck(
    String checkId, {
    required Duration totalTimeout,
    void Function(String state)? onProgress,
    List<Duration>? pollDelays,
    required Stopwatch watch,
  }) async {
    var pollIndex = 0;
    while (true) {
      final remaining = totalTimeout - watch.elapsed;
      if (remaining <= Duration.zero) {
        throw PluginUpdateCheckTimeout(checkId);
      }
      final wait = pollDelays == null || pollDelays.isEmpty
          ? Duration(seconds: pollIndex < 2 ? pollIndex + 1 : 3)
          : pollDelays[pollIndex < pollDelays.length
                ? pollIndex
                : pollDelays.length - 1];
      await Future<void>.delayed(wait < remaining ? wait : remaining);
      Map<String, dynamic> status;
      try {
        final requestBudget = totalTimeout - watch.elapsed;
        status = await pluginUpdateCheckStatus(
          checkId,
          timeout: requestBudget < const Duration(seconds: 15)
              ? (requestBudget > Duration.zero
                    ? requestBudget
                    : const Duration(milliseconds: 1))
              : const Duration(seconds: 15),
        );
      } on TimeoutException {
        throw PluginUpdateCheckTimeout(checkId);
      } on ApiException catch (error) {
        if (error.status == 404 || error.status == 410) {
          throw PluginUpdateCheckExpired(checkId);
        }
        rethrow;
      }
      final state = (status['state'] ?? '').toString();
      onProgress?.call(state);
      if (state == 'done') {
        final pluginUpdate = status['pluginUpdate'];
        if (pluginUpdate is! Map) {
          throw ApiException(
            'update-check-incomplete',
            code: 'update-check-incomplete',
            body: status,
          );
        }
        return <String, dynamic>{
          ...status,
          'pluginUpdate': Map<String, dynamic>.from(pluginUpdate),
        };
      }
      if (state == 'error') {
        throw ApiException(
          (status['error'] ?? 'update-check-failed').toString(),
          code: 'update-check-failed',
          body: status,
        );
      }
      pollIndex += 1;
    }
  }

  /// Resolve legacy candidate metadata before asking for final update confirmation.
  Future<Map<String, dynamic>> preparePluginUpdate({required String opId}) =>
      postJson('/api/plugin-update/prepare', {
        'opId': opId,
      }, timeout: const Duration(minutes: 5));

  /// Authenticated sanitized progress log for one idempotent update operation.
  Future<Map<String, dynamic>> pluginUpdateLog({
    required String opId,
    int afterSeq = 0,
  }) => getJson(
    '/api/plugin-update/log?opId=${Uri.encodeQueryComponent(opId)}&afterSeq=$afterSeq',
  );

  /// issue #145：当前宿主插件清单/健康（只读）。旧插件没有该端点 → unsupported 降级。
  Future<PluginInventory> pluginInventory() async {
    try {
      final data = await getJson(
        '/api/plugin-inventory',
        timeout: const Duration(seconds: 8),
      );
      return PluginInventory.fromJson(data);
    } on ApiException catch (e) {
      // 旧宿主插件没有该路由（404）或方法不被接受（405）：明确降级，不当网络失败。
      if (e.status == 404 || e.status == 405) {
        return PluginInventory.unsupported('endpoint-missing');
      }
      rethrow;
    }
  }

  /// #146：检查某个已安装 registry bundle 的可用新版本（只读；不触发安装）。
  ///
  /// #153：`registry` 可选，只影响本次解析的源（不持久化）；响应带逐项源归因。
  Future<PluginVersionCheck> pluginVersions(
    String name, {
    String? registry,
  }) async {
    final query = <String>['name=${Uri.encodeQueryComponent(name)}'];
    if (registry != null && registry.isNotEmpty) {
      query.add('registry=${Uri.encodeQueryComponent(registry)}');
    }
    final data = await getJson(
      '/api/plugin-inventory/versions?${query.join('&')}',
      timeout: const Duration(seconds: 30),
    );
    return PluginVersionCheck.fromJson(data);
  }

  /// #153：当前宿主会问哪些安装源（只读）。旧宿主无该端点 → supported:false（不当作失败）。
  Future<PluginRegistryList> pluginRegistries() async {
    try {
      final data = await getJson(
        '/api/plugin-inventory/registries',
        timeout: const Duration(seconds: 8),
      );
      return PluginRegistryList.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404 || e.status == 405) {
        return PluginRegistryList.unsupported('endpoint-missing');
      }
      rethrow;
    }
  }

  /// issue #106：电脑端 DSH 设置（只读）。
  ///
  /// **白名单在宿主侧冻结**：本方法不做任何字段筛选、不猜 schema、不补默认值；
  /// 响应里没有的项就是不可见。旧宿主没有该端点（404/405）→ `unsupported`
  /// 整页降级，**不当作网络失败**（与 pluginRegistries 一致）。
  Future<HostSettingsView> hostSettings() async {
    try {
      final data = await getJson(
        '/api/host-settings',
        timeout: const Duration(seconds: 12),
      );
      return HostSettingsView.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404 || e.status == 405) {
        return HostSettingsView.unsupported('endpoint-missing');
      }
      rethrow;
    }
  }

  /// #231 / #245：宿主设置 v2 能力握手（只读发现；未知/旧宿主由调用方决定降级）。
  Future<HostSettingV2Capabilities> hostSettingsV2Capabilities() async {
    final data = await getJson(
      '/api/host-settings/v2/capabilities',
      timeout: const Duration(seconds: 8),
      logFailure: false,
    );
    return HostSettingV2Capabilities.fromJson(data);
  }

  /// #231 / #245：v2 命名空间目录（游标由宿主签发，App 不解释；不包含设置值）。
  Future<HostSettingV2Page> hostSettingsV2Namespaces({
    int limit = 50,
    String? cursor,
  }) async {
    final query = <String>['limit=$limit'];
    if (cursor != null && cursor.isNotEmpty) {
      query.add('cursor=${Uri.encodeQueryComponent(cursor)}');
    }
    final data = await getJson(
      '/api/host-settings/v2/namespaces?${query.join('&')}',
      timeout: const Duration(seconds: 12),
      logFailure: false,
    );
    return HostSettingV2Page.fromJson(data);
  }

  /// #231 / #245：v2 命名空间详情（脱敏字段描述；secret 只给配置状态）。
  Future<HostSettingV2View> hostSettingsV2Describe(String ns) async {
    final data = await getJson(
      '/api/host-settings/v2/describe?ns=${Uri.encodeQueryComponent(ns)}',
      timeout: const Duration(seconds: 12),
      logFailure: false,
    );
    return HostSettingV2View.fromJson(data);
  }

  /// #231 / #246：v2 写入预检（仅返回短期票据/风险；不携带值、不写配置）。
  Future<Map<String, dynamic>> hostSettingsV2Prepare(Map<String, dynamic> body) {
    return postJson(
      '/api/host-settings/v2/prepare',
      body,
      timeout: const Duration(seconds: 12),
    );
  }

  /// #231 / #246：v2 标量提交（带票据/确认与 set 值；单命名空间原子）。
  Future<Map<String, dynamic>> hostSettingsV2Mutate(Map<String, dynamic> body) {
    return postJson(
      '/api/host-settings/v2/mutate',
      body,
      timeout: const Duration(seconds: 15),
    );
  }

  /// #248 T10：config secret 单槽只写预检/提交（独立端点；不混入普通 mutate）。
  Future<Map<String, dynamic>> hostSettingsV2Secret(Map<String, dynamic> body) {
    return postJson(
      '/api/host-settings/v2/secret',
      body,
      timeout: const Duration(seconds: 15),
    );
  }

  /// #248 T10：credential-ref 单槽只写预检/提交（仅受信任映射；不回传 ref）。
  Future<Map<String, dynamic>> hostSettingsV2Credential(Map<String, dynamic> body) {
    return postJson(
      '/api/host-settings/v2/credential',
      body,
      timeout: const Duration(seconds: 15),
    );
  }

  /// #249 T11：宿主设置修改记录查询（只读分页；游标不透明，不传值/密钥）。
  Future<HostSettingV2AuditPage> hostSettingsV2Audit({
    int limit = 50,
    String? cursor,
    String? ns,
    String? requestId,
  }) async {
    final query = <String>['limit=$limit'];
    if (cursor != null && cursor.isNotEmpty) query.add('cursor=${Uri.encodeQueryComponent(cursor)}');
    if (ns != null && ns.isNotEmpty) query.add('ns=${Uri.encodeQueryComponent(ns)}');
    if (requestId != null && requestId.isNotEmpty) query.add('requestId=${Uri.encodeQueryComponent(requestId)}');
    final data = await getJson(
      '/api/host-settings/v2/audit?${query.join('&')}',
      timeout: const Duration(seconds: 12),
      logFailure: false,
    );
    return HostSettingV2AuditPage.fromJson(data);
  }

  /// #146：从宿主配置渠道安装一个 bundle（spec 由宿主清单决定，App 只传 name）。
  ///
  /// #153：`registry` 只改变解析该 spec 的源，**不能**安装任意包。
  Future<PluginOperation> pluginInstall(String name, {String? registry}) async {
    final data = await postJson('/api/plugin-inventory/install', {
      'name': name,
      if (registry != null && registry.isNotEmpty) 'registry': registry,
    }, timeout: const Duration(seconds: 30));
    return PluginOperation.fromJson(data['operation']);
  }

  /// issue #175 P2：安装**任意 spec**（npm 包名 / Git 地址 / 宿主机绝对路径 / tarball）。
  ///
  /// spec **原样**交给宿主：App 不拼接、不解析、不判断形态——那是宿主
  /// `parseInstallSpec()` 的职责，在客户端重复实现必然与宿主漂移。
  /// `registry` 只影响本次解析用的源（复用 #153 的选源语义）。
  ///
  /// 400 时抛 `ApiException`；其 `body` 里有 `error`（`invalid-spec` / `spec-refused` /
  /// `bad-request`）、`detail`（输入形态类别）或 `problem`（宿主拒绝码），
  /// 用 [PluginSpecError.fromJson] 解析后转人话。
  Future<PluginOperation> pluginInstallBySpec(
    String spec, {
    String? registry,
  }) async {
    final data = await postJson('/api/plugin-inventory/install', {
      'spec': spec,
      if (registry != null && registry.isNotEmpty) 'registry': registry,
    }, timeout: const Duration(seconds: 30));
    return PluginOperation.fromJson(data['operation']);
  }

  /// issue #175 P3：已配置的插件市场索引（只读投影；`writable` 决定能否改）。
  ///
  /// 旧宿主无该端点 → `supported:false`（不当作网络失败，与 [pluginRegistries] 一致）。
  Future<PluginMarketIndexes> pluginMarketIndexes() async {
    try {
      final data = await getJson(
        '/api/plugin-inventory/market/indexes',
        timeout: const Duration(seconds: 12),
      );
      return PluginMarketIndexes.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404 || e.status == 405) {
        return PluginMarketIndexes.unsupported('endpoint-missing');
      }
      rethrow;
    }
  }

  /// issue #175 P3：**修改电脑端**的插件市场索引。
  ///
  /// 这是本项目里唯一会写电脑端配置的市场能力（走宿主 `settings.update`）。
  /// 调用方必须先显式确认；本方法不做二次确认（那是 UI 的职责）。
  /// 400 时抛 `ApiException`，`body` 里有 `error`/`detail`/`index`；
  /// 409 表示宿主不可写（`settings-write-unavailable` / `plugin-market-unavailable`）。
  Future<PluginMarketIndexes> pluginMarketSetIndexes(List<String> urls) async {
    final data = await postJson('/api/plugin-inventory/market/indexes', {
      'urls': urls,
    }, timeout: const Duration(seconds: 20));
    return PluginMarketIndexes.fromJson(data);
  }

  /// issue #175 P3：在**已配置的**索引里搜索。
  ///
  /// `url` 由调用方从 [pluginMarketIndexes] 的结果里选；宿主会拒绝任何未配置的 URL
  /// （SSRF 防护）。App **不得**自行拼 URL 或接受用户手输 url。
  Future<PluginMarketPage> pluginMarketSearch(
    String url, {
    int offset = 0,
    int limit = 20,
    String text = '',
    String category = '',
  }) async {
    final query = <String>[
      'url=${Uri.encodeQueryComponent(url)}',
      'offset=$offset',
      'limit=$limit',
      if (text.isNotEmpty) 'text=${Uri.encodeQueryComponent(text)}',
      if (category.isNotEmpty) 'category=${Uri.encodeQueryComponent(category)}',
    ];
    final data = await getJson(
      '/api/plugin-inventory/market/search?${query.join('&')}',
      timeout: const Duration(seconds: 45),
    );
    return PluginMarketPage.fromJson(data);
  }

  /// issue #175 P2：安装前预校验（只读；宿主不写 profile、不安装）。
  ///
  /// 旧宿主无该端点时返回 404/405 → `supported:false`（不当作网络失败，与
  /// [pluginRegistries] 一致）。400 的输入形态错误会抛 `ApiException`，
  /// 由调用方用 [PluginSpecError.fromJson] 转文案。
  Future<PluginSpecInspection> pluginInspectSpec(
    String spec, {
    String? registry,
  }) async {
    try {
      final data = await postJson('/api/plugin-inventory/inspect', {
        'spec': spec,
        if (registry != null && registry.isNotEmpty) 'registry': registry,
      }, timeout: const Duration(seconds: 45));
      return PluginSpecInspection.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404 || e.status == 405) {
        return PluginSpecInspection.unsupported('endpoint-missing');
      }
      rethrow;
    }
  }

  /// #146：升级一个 registry 来源 bundle 到宿主确认的精确版本。
  ///
  /// #153：`registry` 与「检查更新」用的源一致，避免“检查到的版本装不上”。
  Future<PluginOperation> pluginUpgrade(
    String name,
    String version, {
    String? registry,
  }) async {
    final data = await postJson('/api/plugin-inventory/update', {
      'name': name,
      'version': version,
      if (registry != null && registry.isNotEmpty) 'registry': registry,
    }, timeout: const Duration(seconds: 30));
    return PluginOperation.fromJson(data['operation']);
  }

  /// #147：卸载当前宿主插件（宿主事务；当前连接插件由 UI 强提示）。
  Future<PluginOperation> pluginUninstall(String name) async {
    final data = await postJson('/api/plugin-inventory/uninstall', {
      'name': name,
    }, timeout: const Duration(seconds: 30));
    return PluginOperation.fromJson(data['operation']);
  }

  /// #147：启用/停用 bundle（宿主事务）。
  Future<PluginOperation> pluginToggle(String name, bool enabled) async {
    final data = await postJson('/api/plugin-inventory/toggle', {
      'name': name,
      'enabled': enabled,
    }, timeout: const Duration(seconds: 30));
    return PluginOperation.fromJson(data['operation']);
  }

  /// #265 C1：启用/停用单个插件 entry（仅宿主 pluginManager 可证明时可用）。
  /// 必须显式 confirm:true，并携带 expectedEnabled（状态漂移拒绝）。
  Future<PluginOperation> pluginEntryToggle(
    String entryId,
    bool enabled, {
    bool? expectedEnabled,
    bool confirm = false,
  }) async {
    final data = await postJson('/api/plugin-inventory/entry-toggle', {
      'entryId': entryId,
      'enabled': enabled,
      if (expectedEnabled != null) 'expectedEnabled': expectedEnabled,
      if (confirm) 'confirm': true,
    }, timeout: const Duration(seconds: 30));
    return PluginOperation.fromJson(data['operation']);
  }

  /// #147：显式确认后重启电脑端宿主（不自动重启）。
  Future<String> pluginRestartHost() async {
    final data = await postJson('/api/plugin-inventory/restart', {
      'confirm': true,
    }, timeout: const Duration(seconds: 20));
    return (data['mode'] as String?)?.trim() ?? '';
  }

  /// #146：轮询宿主事务进度。
  Future<PluginOperation> pluginOperation(String opId) async {
    final data = await getJson(
      '/api/plugin-inventory/op?opId=${Uri.encodeQueryComponent(opId)}',
      timeout: const Duration(seconds: 15),
    );
    return PluginOperation.fromJson(data['operation']);
  }

  /// #146：取消正在进行的安装/升级（宿主确认是否已太晚）。
  Future<String> pluginCancelOperation(String opId) async {
    final data = await postJson('/api/plugin-inventory/op/cancel', {
      'opId': opId,
    }, timeout: const Duration(seconds: 20));
    return (data['cancel'] as String?)?.trim() ?? 'unknown';
  }

  /// Trigger desktop plugin update. Retries retain [opId] and optional prepare proof.
  Future<Map<String, dynamic>> triggerPluginUpdate({
    String opId = '',
    String? targetVersion,
    String? prepareId,
  }) => postJson('/api/plugin-update', <String, dynamic>{
    if (opId.isNotEmpty) 'opId': opId,
    if (targetVersion != null) 'targetVersion': targetVersion,
    if (prepareId != null) 'prepareId': prepareId,
  }, timeout: const Duration(seconds: 15));

  // ── #263 A1：DSH 设置中心只读摘要（只读 GET；不含密钥/ref/token/登录链接） ──
  Future<Map<String, dynamic>> dshSettingsAccount({String locale = 'zh'}) =>
      getJson(
        '/api/dsh-settings/account?locale=${Uri.encodeQueryComponent(locale)}',
        // host 并行读取 profile/balance（各自最坏 30s）；App 超时须覆盖并行最坏时延。
        timeout: const Duration(seconds: 45),
      );
  Future<Map<String, dynamic>> dshSettingsGeneral({String locale = 'zh'}) => getJson(
        '/api/dsh-settings/general?locale=${Uri.encodeQueryComponent(locale)}',
      );
  Future<Map<String, dynamic>> dshSettingsRemote() => getJson('/api/dsh-settings/remote');
  Future<Map<String, dynamic>> dshSettingsPluginCards() =>
      getJson('/api/dsh-settings/plugin-cards');
  Future<Map<String, dynamic>> dshSettingsAgentPresets() =>
      getJson('/api/dsh-settings/agent-presets');
  Future<Map<String, dynamic>> dshSettingsAgentPresetComposition(String id) =>
      getJson('/api/dsh-settings/agent-presets?id=${Uri.encodeQueryComponent(id)}');

  // ── #264 A2：专用页面最小安全写入（模型列表编辑 + Agent 默认预设） ──
  /// 模型专用页目标证明（只读发现；无证明的目标 canWrite=false 且无 targetId）。
  Future<Map<String, dynamic>> dshSettingsDedicatedModels() =>
      getJson('/api/dsh-settings/dedicated/v1/models');

  /// Agent 预设默认/权限默认目标证明与 Creator 能力（各自独立目标/动作）。
  Future<Map<String, dynamic>> dshSettingsDedicatedAgentPresets() =>
      getJson('/api/dsh-settings/dedicated/v1/agent-presets');

  /// 官方插件卡片安全字段目标证明（仅 trust policy 已登记标量字段；逐字段写）。
  Future<Map<String, dynamic>> dshSettingsDedicatedOfficialCards() =>
      getJson('/api/dsh-settings/dedicated/v1/official-cards');

  /// #270 C4b：目录离线候选（仅可信 pi-ai catalog provider；只读，不联网、不读密钥、不写配置）。
  Future<Map<String, dynamic>> dshSettingsDedicatedCatalogCandidates(
    String providerId,
  ) => getJson(
    '/api/dsh-settings/dedicated/v1/models/catalog-candidates?providerId=${Uri.encodeQueryComponent(providerId)}',
  );

  /// 专用写预检（仅返回票据/差异/风险；不写宿主）。
  Future<Map<String, dynamic>> dshSettingsDedicatedPrepare(
    String domain,
    Map<String, dynamic> body,
  ) => postJson(
    '/api/dsh-settings/dedicated/v1/$domain/prepare',
    body,
    timeout: const Duration(seconds: 30),
  );

  /// 专用写提交（原 E + 一次性票据 + 强确认；结果未知时不得自动重试）。
  Future<Map<String, dynamic>> dshSettingsDedicatedMutate(
    String domain,
    Map<String, dynamic> body,
  ) => postJson(
    '/api/dsh-settings/dedicated/v1/$domain/mutate',
    body,
    timeout: const Duration(seconds: 30),
  );

  /// #267 C2b：模型 API Key 只写替换/清除（两阶段：无票预检返回票据/风险；带票 strong 提交）。
  Future<Map<String, dynamic>> dshSettingsModelCredential(
    Map<String, dynamic> body,
  ) => postJson(
    '/api/dsh-settings/dedicated/v1/models/credential',
    body,
    timeout: const Duration(seconds: 30),
  );

  // ── v2.6：模型提供商（与 PC 端 设置→模型 同一配置通道） ──
  /// 提供商列表（含 dormant 未激活项、baseURL、密钥状态）。
  Future<List<Map<String, dynamic>>> llmProviders() async {
    final data = await getJson('/api/llm-providers');
    return (data['providers'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// 探测端点模型列表（凭据一次性使用，不存储）。
  Future<List<Map<String, dynamic>>> probeLlmProvider({
    required String settingsNs,
    required String baseURL,
    String? apiKey,
    String? protocol,
  }) async {
    final data = await postJson('/api/llm-providers/probe', {
      'settingsNs': settingsNs,
      'baseURL': baseURL,
      if (apiKey != null && apiKey.isNotEmpty) 'apiKey': apiKey,
      if (protocol != null && protocol.isNotEmpty) 'protocol': protocol,
    });
    return (data['models'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// 保存提供商配置（baseURL / API Key / 模型目录）。
  /// [removeKey] 为 true 时清除已存密钥；[models] 为模型列表（[{id, name?}] 或字符串）。
  Future<void> saveLlmProvider({
    required String provider,
    required String settingsNs,
    String? baseURL,
    String? apiKey,
    List<Map<String, dynamic>>? models,
    String? api,
    String? displayName,
    bool removeKey = false,
  }) async {
    await postJson('/api/llm-providers', {
      'provider': provider,
      'settingsNs': settingsNs,
      if (baseURL != null && baseURL.isNotEmpty) 'baseURL': baseURL,
      if (apiKey != null && apiKey.isNotEmpty) 'apiKey': apiKey,
      if (models != null && models.isNotEmpty) 'models': models,
      if (api != null && api.isNotEmpty) 'api': api,
      if (displayName != null && displayName.isNotEmpty)
        'displayName': displayName,
      if (removeKey) 'removeKey': true,
    });
  }

  Future<List<Session>> sessions() async {
    final data = await getJson('/api/sessions');
    return (data['sessions'] as List? ?? [])
        .map((e) => Session.fromJson(e as Map<String, dynamic>))
        .toList();
  }

  /// 标记会话被打开（服务端记录活跃时间，用于"最近会话"排序）。失败静默。
  Future<void> touchSession(String sessionId) async {
    try {
      await postJson('/api/sessions/touch', {'sessionId': sessionId});
    } catch (_) {
      // 旧版插件无此端点：不影响打开会话
    }
  }

  // ── v2.7：任务（jobs）/ 子代理 / 目标 ──
  /// 会话任务列表（SSE session/jobs 帧已实时推送，此端点用于下拉刷新兜底）。
  Future<List<Map<String, dynamic>>> jobs(String sessionId) async {
    final data = await getJson(
      '/api/jobs?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return (data['jobs'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// 会话任务清单（v3.1.4，issue #12 姊妹需求）：读内核 todo 投影（与 PC 端「任务」面板同源）。
  /// 返回 null = 该会话未激活/旧内核无该工具 —— 调用方退回历史事件折叠，不视为错误。
  Future<List<Map<String, dynamic>>?> todos(String sessionId) async {
    final data = await getJson(
      '/api/todos?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    final list = data['todos'];
    if (list is! List) return null;
    return list.cast<Map<String, dynamic>>();
  }

  /// 取消任务。
  Future<void> jobKill(String sessionId, String jobId) async {
    await postJson('/api/jobs/kill', {'sessionId': sessionId, 'jobId': jobId});
  }

  /// 子代理列表（按父会话查询，与内核 subagent.list 契约一致）。
  Future<List<Map<String, dynamic>>> subagents(String parentSessionId) async {
    return (await subagentCatalog(parentSessionId)).rows;
  }

  /// issue #140/#141：子代理目录 + 树能力标记（catalogDegraded / multiLevelUnavailable）。
  Future<SubagentCatalog> subagentCatalog(String parentSessionId) async {
    final data = await getJson(
      '/api/subagents?parentSessionId=${Uri.encodeQueryComponent(parentSessionId)}',
    );
    return parseSubagentCatalog(data);
  }

  /// 中断子代理（内核契约：parentSessionId + childSessionId + mode=continuable）。
  Future<void> subagentInterrupt(
    String parentSessionId,
    String childSessionId,
  ) async {
    await postJson('/api/subagents/interrupt', {
      'parentSessionId': parentSessionId,
      'childSessionId': childSessionId,
    });
  }

  /// issue #142：代理面板「团队」只读摘要 + 开关状态。
  Future<TeamStatus> team(String sessionId) async {
    final data = await getJson(
      '/api/team?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return TeamStatus.fromJson(
      (data['team'] as Map?)?.cast<String, dynamic>() ?? const {},
    );
  }

  /// issue #142：切换团队协作开关（服务端成功后返回最新状态）。
  Future<TeamStatus> setTeamMode(String sessionId, bool enabled) async {
    final data = await postJson('/api/team', {
      'sessionId': sessionId,
      'enabled': enabled,
    });
    return TeamStatus.fromJson(
      (data['team'] as Map?)?.cast<String, dynamic>() ?? const {},
    );
  }

  /// 当前目标。
  Future<Map<String, dynamic>?> goal(String sessionId) async {
    final data = await getJson(
      '/api/goal?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return data['goal'] as Map<String, dynamic>?;
  }

  /// 目标操作：create / pause / resume / complete（sessionId 必填，与内核 goal RPC 契约一致）。
  Future<void> goalAction(
    String action, {
    required String sessionId,
    String? objective,
    int? maxGoalRounds,
  }) async {
    await postJson('/api/goal', {
      'action': action,
      'sessionId': sessionId,
      'objective': ?objective,
      'maxGoalRounds': ?maxGoalRounds,
    });
  }

  /// 归档 / 恢复会话（服务端持久化）。
  Future<void> archiveSession(String sessionId, {required bool archive}) async {
    await postJson(
      archive ? '/api/sessions/archive' : '/api/sessions/unarchive',
      {'sessionId': sessionId},
    );
  }

  /// 停止（取消）会话当前运行：对齐 PC 端"停止"按钮（映射 session.cancel）。
  Future<void> stopSession(String sessionId) async {
    await postJson('/api/sessions/stop', {'sessionId': sessionId});
  }

  /// 在新对话中分支（映射内核 session.fork，atSeq 锚定切点），返回子会话 id。
  Future<String> forkSession(String sessionId, {int? atSeq}) async {
    final r = await postJson('/api/sessions/fork', {
      'sessionId': sessionId,
      'atSeq': ?atSeq,
    });
    return r['sessionId'] as String? ?? '';
  }

  /// 消息反馈（👍/👎）：直接写内核 messageFeedback 服务（与 PC 端同一份数据）。
  Future<void> putFeedback(
    String sessionId,
    String messageId,
    String rating,
  ) async {
    await postJson('/api/feedback', {
      'sessionId': sessionId,
      'messageId': messageId,
      'rating': rating,
    });
  }

  /// issue #98：为工作区外图片申请会话授权（once / session-directory）。
  ///
  /// 仅由用户显式操作调用；模型/Markdown 不自动申请。返回 `consentId/scope/expiresAt`。
  Future<Map<String, dynamic>> createWorkspaceImageConsent({
    required String sessionId,
    required String path,
    required String scope,
    Duration timeout = const Duration(seconds: 15),
  }) => postJson('/api/workspace-image/consent', {
    'sessionId': sessionId,
    'path': path,
    'scope': scope,
  }, timeout: timeout);

  /// issue #94：只读工作区图片字节（本地 Markdown `![alt](path)`）。
  ///
  /// 只由服务端 `/workspace-image` 端点读取会话 cwd 内图片；客户端不直接读文件系统。
  /// 失败抛 [ApiException]（UI 显示 alt + 可读原因）。
  Future<WorkspaceImageData> workspaceImage(
    String sessionId,
    String path, {
    String? consentId,
    String? ifNoneMatch,
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final uri = _uri(
      '/api/workspace-image?sessionId=${Uri.encodeQueryComponent(sessionId)}'
      '&path=${Uri.encodeQueryComponent(path)}'
      '${consentId == null || consentId.isEmpty ? '' : '&consentId=${Uri.encodeQueryComponent(consentId)}'}',
    );
    final res = await _client
        .get(
          uri,
          headers: {
            if (token.isNotEmpty) 'x-mobile-token': token,
            if (appVersion.isNotEmpty) 'x-mobile-app-version': appVersion,
            'accept': 'image/*',
            if (ifNoneMatch != null && ifNoneMatch.isNotEmpty)
              'if-none-match': ifNoneMatch,
          },
        )
        .timeout(timeout);
    if (res.statusCode == 304) {
      return WorkspaceImageData(
        bytes: Uint8List(0),
        contentType: res.headers['content-type'],
        etag: res.headers['etag'] ?? ifNoneMatch,
        notModified: true,
      );
    }
    if (res.statusCode == 200) {
      return WorkspaceImageData(
        bytes: res.bodyBytes,
        contentType: res.headers['content-type'],
        etag: res.headers['etag'],
      );
    }
    Map<String, dynamic>? body;
    try {
      body = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
    } catch (_) {}
    throw ApiException(
      (body?['detail'] as String?) ??
          (body?['error'] as String?) ??
          'HTTP ${res.statusCode}',
      code: body?['error'] is String ? body!['error'] as String : null,
      status: res.statusCode,
      body: body,
    );
  }

  /// GitLab #233：关联检出根内图片（`/api/session-image`）。
  ///
  /// 只接受 `sessionId + rootId + 根内相对路径`；不接受 consentId、不进入聊天
  /// 外部图片授权链、不发绝对路径。响应解码/304/错误码语义与 [workspaceImage] 一致。
  Future<WorkspaceImageData> sessionImage({
    required String sessionId,
    required String rootId,
    required String path,
    String? ifNoneMatch,
    Duration timeout = const Duration(seconds: 20),
  }) async {
    if (sessionId.isEmpty || rootId.isEmpty) {
      throw ArgumentError('sessionId/rootId 不能为空');
    }
    final uri = _uri(
      '/api/session-image?sessionId=${Uri.encodeQueryComponent(sessionId)}'
      '&rootId=${Uri.encodeQueryComponent(rootId)}'
      '&path=${Uri.encodeQueryComponent(path)}',
    );
    final res = await _client
        .get(
          uri,
          headers: {
            if (token.isNotEmpty) 'x-mobile-token': token,
            if (appVersion.isNotEmpty) 'x-mobile-app-version': appVersion,
            'accept': 'image/*',
            if (ifNoneMatch != null && ifNoneMatch.isNotEmpty)
              'if-none-match': ifNoneMatch,
          },
        )
        .timeout(timeout);
    if (res.statusCode == 304) {
      return WorkspaceImageData(
        bytes: Uint8List(0),
        contentType: res.headers['content-type'],
        etag: res.headers['etag'] ?? ifNoneMatch,
        notModified: true,
      );
    }
    if (res.statusCode == 200) {
      return WorkspaceImageData(
        bytes: res.bodyBytes,
        contentType: res.headers['content-type'],
        etag: res.headers['etag'],
      );
    }
    Map<String, dynamic>? body;
    try {
      body = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
    } catch (_) {}
    throw ApiException(
      (body?['detail'] as String?) ??
          (body?['error'] as String?) ??
          'HTTP ${res.statusCode}',
      code: body?['error'] is String ? body!['error'] as String : null,
      status: res.statusCode,
      body: body,
    );
  }

  /// v2.8.0：斜杠命令目录（对齐 PC 端 ctx.commands）。
  /// v2.9.0 review(LOW#13)：返回 (命令列表, unavailable)——服务端 commands 服务缺失时
  /// unavailable=true，UI 应提示"命令服务不可用"而非"无可用命令"。
  Future<(List<Map<String, dynamic>>, bool)> commands(String sessionId) async {
    final data = await getJson(
      '/api/commands?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return (
      (data['commands'] as List? ?? []).cast<Map<String, dynamic>>(),
      data['unavailable'] == true,
    );
  }

  /// issue #90：技能目录（GET /api/skills）。
  /// 返回 (技能列表, unavailable)——旧宿主/目录不可用时 unavailable=true，UI 静默只显示命令。
  Future<(List<Map<String, dynamic>>, bool)> skills(String sessionId) async {
    final data = await getJson(
      '/api/skills?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return (
      (data['skills'] as List? ?? []).cast<Map<String, dynamic>>(),
      data['unavailable'] == true,
    );
  }

  /// v2.8.0：执行斜杠命令（line 形如 "/plan 目标"）。
  /// issue #25：提交时（`_send` 判定为命令行且名字在命令目录里）与 ⊕ 菜单里的裸命令都走这里。
  /// 服务端把整条命令的上限放宽到 180s（`/compact` 要等内核跑完一次完整 LLM 摘要），客户端
  /// 必须比它更晚放弃（200s）——否则会在服务端收敛前先本地超时，把"已提交、结果未知"误报成失败。
  Future<Map<String, dynamic>?> runCommand(
    String sessionId,
    String line, {
    Duration timeout = const Duration(seconds: 200),
  }) async {
    return await postJson('/api/commands', {
      'sessionId': sessionId,
      'line': line,
    }, timeout: timeout);
  }

  Future<Map<String, dynamic>> createSession(Map<String, dynamic> body) async =>
      await postJson('/api/sessions', body);

  /// v2.7.2：排队中消息列表（对齐 PC 端 Queue Dock）。
  Future<List<Map<String, dynamic>>> queue(
    String sessionId, {
    Duration timeout = const Duration(seconds: 15),
  }) async {
    final data = await getJson(
      '/api/queue?sessionId=${Uri.encodeQueryComponent(sessionId)}',
      timeout: timeout,
    );
    return (data['queue'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// v2.7.2：对排队中消息操作（edit / remove / steer，对齐 PC 端 session.updateQueue）。
  Future<void> updateQueueMessage(
    String sessionId,
    String itemId,
    Map<String, dynamic> action,
  ) async {
    await postJson('/api/messages', {
      'sessionId': sessionId,
      'itemId': itemId,
      'action': action,
    });
  }

  /// v3.0.0：返回 (messageId, note, configDegraded)。note=held-until-idle 表示消息被插件持存
  /// （运行中排队，任务结束才释放）——排队消息不进对话窗口，只进 dock（与 PC 端一致）。
  /// v3.1.5：configDegraded=true 表示休眠会话（seeded 降级）的模型/权限/预设折叠失败、
  /// 服务端已回退默认配置——调用方必须提示用户，否则配置被静默改写。
  Future<(String, String?, bool)> send(
    String sessionId,
    String text, {
    String mode = 'followup',
    String? requestId,
  }) async {
    // v2.7.2：mode=steer 插队发送（插到 agent 下一步执行）；默认 followup 排队
    final r = await postJson('/api/send', {
      'sessionId': sessionId,
      'text': text,
      // issue #187：精确插话协议——strictSteer 只在 App 确认宿主声明能力后发送，
      // 旧宿主绝不收到该 mode，避免旧实现入队后客户端误判「未发送」造成重复。
      if (mode == 'steer') 'mode': 'steer',
      'requestId': ?requestId,
    });
    return (
      r['messageId'] as String? ?? '',
      r['note'] as String?,
      r['configDegraded'] == true,
    );
  }

  /// issue #187：严格插话（mode=strictSteer）——服务端在副作用前原子判定能力/运行态，
  /// 不可用直接 4xx，绝不入队或降级 followup。仅当宿主声明 strictSteer 能力时调用。
  /// 返回 (messageId, note, configDegraded)，与 [send] 同形便于复用错误处理。
  Future<(String, String?, bool)> strictSteer(
    String sessionId,
    String text, {
    String? requestId,
  }) async {
    // issue #187 review：旧宿主未声明 strictSteer 能力时 fail-closed——绝不把该 mode
    // 发给旧宿主（旧实现会忽略未知 mode 并按 followup 入队，而客户端已提示「未发送」）。
    if (!strictSteerSupported) {
      throw ApiException(
        'current host does not support strict steer',
        code: 'steer-unavailable',
        status: 409,
      );
    }
    final r = await postJson('/api/send', {
      'sessionId': sessionId,
      'text': text,
      'mode': 'strictSteer',
      'requestId': ?requestId,
    });
    return (
      r['messageId'] as String? ?? '',
      r['note'] as String?,
      r['configDegraded'] == true,
    );
  }

  /// v3.0.0 图像链路：发送文本+图片（原始文件字节 base64，与 PC 端 wire 同形；不压缩）。
  /// 返回 (accepted, note, configDegraded)；configDegraded 语义同 [send]。
  Future<(bool, String?, bool)> sendImages(
    String sessionId,
    String text,
    List<Map<String, dynamic>> images, {
    String mode = 'followup',
    String? requestId,
  }) async {
    // issue #187：长按插话（严格协议）使用独立 wire mode，旧宿主不会收到。
    final wireMode = mode == 'strictSteer'
        ? 'strictSteer'
        : mode == 'steer'
        ? 'steer'
        : null;
    final r = await postJson('/api/send', {
      'sessionId': sessionId,
      'text': text,
      'images': images,
      if (wireMode != null) 'mode': wireMode,
      'requestId': ?requestId,
    }, timeout: const Duration(seconds: 90));
    return (
      r['accepted'] == true,
      r['note'] as String?,
      r['configDegraded'] == true,
    );
  }

  /// v3.0.0(热修 05)：发送回执查询——网络层错误（reset/超时）后据此判断是否已送达。
  /// 未命中返回 404 receipt-not-found（ApiException.code 同值）；命中返回 { status, result }。
  Future<Map<String, dynamic>> sendReceipt(
    String sessionId,
    String requestId, {
    Duration timeout = const Duration(seconds: 8),
  }) async {
    final data = await getJson(
      '/api/send-receipt?sessionId=${Uri.encodeQueryComponent(sessionId)}&requestId=${Uri.encodeQueryComponent(requestId)}',
      timeout: timeout,
    );
    return (data['receipt'] as Map<String, dynamic>?) ?? const {};
  }

  /// v3.0.0 图像链路：拉取图片字节（渲染用），带 LRU 缓存（64 张）。
  final Map<String, Uint8List> _imgCache = {};
  final List<String> _imgOrder = [];
  static const _imgCacheMax = 64;
  Future<Uint8List> attachmentBytes(
    String sessionId,
    String attachmentId,
  ) async {
    final key = '$sessionId/$attachmentId';
    final hit = _imgCache[key];
    if (hit != null) return hit;
    final res = await _client
        .get(
          _uri(
            '/api/attachment?sessionId=${Uri.encodeQueryComponent(sessionId)}'
            '&attachmentId=${Uri.encodeQueryComponent(attachmentId)}',
          ),
          headers: _headers,
        )
        .timeout(const Duration(seconds: 60));
    if (res.statusCode != 200) {
      throw ApiException(
        'HTTP ${res.statusCode}',
        code: 'attachment-fetch-failed',
      );
    }
    final bytes = res.bodyBytes;
    if (bytes.isEmpty) throw ApiException('empty attachment');
    _imgCache[key] = bytes;
    _imgOrder.remove(key);
    _imgOrder.add(key);
    if (_imgOrder.length > _imgCacheMax) {
      final evict = _imgOrder.removeAt(0);
      _imgCache.remove(evict);
    }
    return bytes;
  }

  /// 拉历史页。移动端默认取最近 100 条（服务端 limit 截断取尾部=最近的），
  /// 避免一次解析/渲染数百条事件导致手机卡死。
  /// 服务端返回 `hasMore`（durable cursor 分页）与 `degraded`/`historyMode`
  /// （v3.1.5 休眠会话 current-surface 降级标记：历史可能不完整）。
  Future<HistoryPage> historyPage(
    String sessionId, {
    int? after,
    int? before,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    final params =
        'sessionId=${Uri.encodeQueryComponent(sessionId)}'
        '${after != null ? '&after=$after' : ''}${before != null ? '&before=$before' : ''}&limit=$limit';
    final data = await getJson('/api/history?$params', timeout: timeout);
    return HistoryPage(
      events: (data['events'] as List? ?? [])
          .whereType<Map>()
          .map((e) => ChatEvent.fromJson(Map<String, dynamic>.from(e)))
          .toList(),
      turnTails: turnTailsFromJson(data['turnTails']),
      hasMore: data['hasMore'] == true,
      // v3.1.5：休眠会话降级读取标记（current surface）——历史可能不完整
      degraded: data['degraded'] == true,
      historyMode: data['historyMode'] as String?,
    );
  }

  /// 兼容旧调用方的历史列表接口。
  Future<List<ChatEvent>> history(
    String sessionId, {
    int? after,
    int? before,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    return (await historyPage(
      sessionId,
      after: after,
      before: before,
      limit: limit,
      timeout: timeout,
    )).events;
  }

  /// 拉取宿主的轮次大纲（issue #25 二期）。
  ///
  /// 三态（可用 / 该会话无大纲 / 能力缺失）与读取失败态都映射为模型返回，
  /// **不抛异常**：调用方据此退回一期"只用已加载轮次"并给出明确说明。
  /// 只有请求本身失败（网络、404、500）才在这里降级为 `readFailed`。
  Future<TurnOutline> turnOutline(
    String sessionId, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    try {
      final data = await getJson(
        '/api/turn-outline?sessionId=${Uri.encodeQueryComponent(sessionId)}',
        timeout: timeout,
      );
      return TurnOutline.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404 || e.code == 'session-not-found') {
        return const TurnOutline.readFailed('session-not-found');
      }
      return TurnOutline.readFailed(e.code ?? 'turn-outline-read-failed');
    } on TimeoutException {
      // 客户端等待超时：必须退回一期并说明，不能让异常逃出后台 Future
      // （`_refreshTurnOutline` 用 unawaited 调用，逃出去就是未处理异步错误）。
      return const TurnOutline.readFailed('turn-outline-client-timeout');
    } on http.ClientException {
      // 断网 / 连接被重置（http 包对这类失败的统一包装）。
      return const TurnOutline.readFailed('turn-outline-offline');
    } on SocketException {
      // 少数路径直接抛 SocketException（未经过 http 包包装）。
      return const TurnOutline.readFailed('turn-outline-offline');
    }
  }

  /// 按 seq 读取一条无损事件详情。详情不可用时由调用方显示明确降级状态。
  Future<EventDetail> eventDetail(
    String sessionId,
    int seq, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final data = await getJson(
      '/api/event-detail?sessionId=${Uri.encodeQueryComponent(sessionId)}&seq=$seq',
      timeout: timeout,
    );
    final event = data['event'];
    if (event is! Map || event['type'] is! String) {
      throw ApiException(
        'event detail unavailable',
        code: 'event-detail-unavailable',
      );
    }
    return EventDetail(
      event: Map<String, dynamic>.from(event),
      degraded: data['degraded'] == true,
      detailMode: data['detailMode'] as String?,
    );
  }

  Future<List<AppNotification>> notifications() async {
    final data = await getJson('/api/notifications');
    return (data['items'] as List? ?? [])
        .map((e) => AppNotification.fromJson(e as Map<String, dynamic>))
        .toList();
  }

  Future<void> markNotifsRead({List<String>? ids, bool all = false}) async {
    await postJson(
      '/api/notifications/read',
      all ? {'all': true} : {'ids': ids ?? []},
    );
  }

  /// 删除通知记录：指定 id 列表或全部（插件端 /notifications/delete，桌面端重启后生效）。
  Future<void> deleteNotifs({List<String>? ids, bool all = false}) async {
    await postJson(
      '/api/notifications/delete',
      all ? {'all': true} : {'ids': ids ?? []},
    );
  }

  /// 回答内核问询/审批（kind: question | approval | cancel），走与 PC 端 GUI 相同的 respond 通道。
  Future<Map<String, dynamic>> respond({
    required String kind,
    required String rpcId,
    required String sessionId,
    List<Map<String, dynamic>>? answers,
    String? approvalId,
    String? outcome,
  }) async {
    final body = <String, dynamic>{
      'kind': kind,
      'rpcId': rpcId,
      'sessionId': sessionId,
    };
    if (answers != null) body['answers'] = answers;
    if (approvalId != null) body['approvalId'] = approvalId;
    if (outcome != null) body['outcome'] = outcome;
    return await postJson('/api/respond', body);
  }

  Future<double?> balance() async {
    try {
      final data = await getJson('/api/balance');
      final infos = data['balance']?['balance_infos'] as List? ?? [];
      if (infos.isEmpty) return null;
      final total = (infos.first as Map<String, dynamic>)['total_balance'];
      return total is num
          ? total.toDouble()
          : double.tryParse(total.toString());
    } on ApiException {
      rethrow;
    }
  }

  /// 余额详情（含币种/可用标记），查询失败返回 null。
  Future<Map<String, dynamic>?> balanceInfo() async {
    try {
      // 余额是电脑端代查官方 API，链路可能慢（官方接口抖动 + 组网隧道延迟），放宽到 25 秒
      final data = await getJson(
        '/api/balance',
        timeout: const Duration(seconds: 25),
      );
      final infos = data['balance']?['balance_infos'] as List? ?? [];
      if (infos.isEmpty) return null;
      final first = infos.first as Map<String, dynamic>;
      final total = first['total_balance'];
      return {
        'total': total is num
            ? total.toDouble()
            : double.tryParse(total.toString()) ?? 0,
        'currency': first['currency'] ?? 'CNY',
        'available': first['is_available'] ?? true,
      };
    } on ApiException {
      rethrow;
    }
  }

  /// 设置页用量与额度：服务端只返回最新查询成功的来源，不返回任何凭据。
  /// [refresh] 为 true 时绕过电脑端 60 秒运行期缓存，用于详情页手动刷新。
  Future<UsageSnapshot> accountUsage({
    bool refresh = false,
    // issue #230：服务端 OpenCode Go 多账号整体预算 60s；客户端 90s 避免先于服务端超时。
    Duration timeout = const Duration(seconds: 90),
  }) async {
    final path = refresh
        ? '/api/account-usage?refresh=1'
        : '/api/account-usage';
    return UsageSnapshot.fromJson(await getJson(path, timeout: timeout));
  }

  /// 修改默认配置（Agent 预设 / 权限预设，作用于之后新建的会话）。
  Future<void> updateDefaults({
    String? agentPreset,
    String? permissionPreset,
  }) async {
    await postJson('/api/defaults', {
      'agentPreset': ?agentPreset,
      'permissionPreset': ?permissionPreset,
    });
  }

  /// 会话 token 用量统计（服务端聚合）+ 上下文窗口（request/context 事件，PC 圆环同源）。
  Future<Map<String, dynamic>> usage(String sessionId) async {
    final data = await getJson(
      '/api/usage?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return {
      ...(data['usage'] as Map<String, dynamic>? ?? {}),
      if (data['contextWindow'] != null) 'contextWindow': data['contextWindow'],
    };
  }

  /// issue #158：上下文统计四量分离（只读投影）。
  /// 旧宿主没有该端点时抛出 ApiException(404/not-found)，由 UI 回退 `/usage`。
  Future<ContextStatsSnapshot> contextStats(String sessionId) async {
    final data = await getJson(
      '/api/context-stats?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return ContextStatsSnapshot.fromJson(data);
  }

  /// 移动端动作注册表（插件提供）。
  Future<List<Map<String, dynamic>>> actions() async {
    final data = await getJson('/api/actions');
    return (data['actions'] as List? ?? [])
        .map((e) => e as Map<String, dynamic>)
        .toList();
  }

  /// 执行一个动作。
  Future<void> invokeAction(String id, Map<String, dynamic> args) async {
    await postJson('/api/actions/${Uri.encodeQueryComponent(id)}/invoke', {
      'args': args,
    });
  }

  /// 已注册工作区列表：[{path, title?}]。
  Future<List<Map<String, dynamic>>> workspaces() async {
    final data = await getJson('/api/workspaces');
    return (data['workspaces'] as List? ?? [])
        .map((e) => e as Map<String, dynamic>)
        .toList();
  }

  /// 目录浏览：path 为空返回盘符/根；否则返回子目录名列表（附服务端分隔符，v3.1.1；
  /// v3.1.2 增返回 files 文件列表，供文件选择器使用）。
  ///
  /// [includeHidden] 仅会话文件浏览按设置传入（`includeHidden=1`）；目录选择器
  /// 保持默认 false。旧宿主忽略该参数时不返回隐藏条目，静默降级、不报错。
  Future<DirListing> directories(
    String path, {
    bool includeHidden = false,
  }) async {
    final query = Uri(
      queryParameters: {'path': path, if (includeHidden) 'includeHidden': '1'},
    ).query;
    final data = await getJson('/api/directories?$query');
    return (
      dirs: (data['dirs'] as List? ?? []).map((e) => e.toString()).toList(),
      files: (data['files'] as List? ?? []).map((e) => e.toString()).toList(),
      sep: data['sep'] is String ? data['sep'] as String : null,
    );
  }

  /// 新建文件夹。
  Future<void> createDirectory({String? path, required String name}) async {
    await postJson('/api/directories', {'path': path, 'name': name});
  }

  /// GitLab #233：会话关联检出根列表（只读；不含其它根的主机绝对路径）。
  Future<List<FileRoot>> fileRoots(String sessionId) async {
    final data = await getJson(
      '/api/file-roots?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    final parsed = FileRoot.tryParseList(data['roots']);
    if (parsed == null) {
      throw ApiException('invalid file-roots response', code: 'bad-root-list');
    }
    return parsed;
  }

  /// GitLab #233：关联检出根内目录列举（`/api/session-directories`）。
  ///
  /// 坐标全部根相对（POSIX `/`，顶层 path 为空串）；隐藏开关只影响列表过滤。
  Future<DirListing> sessionDirectories({
    required String sessionId,
    required String rootId,
    required String path,
    bool includeHidden = false,
  }) async {
    if (sessionId.isEmpty || rootId.isEmpty) {
      throw ArgumentError('sessionId/rootId 不能为空');
    }
    final query = Uri(
      queryParameters: {
        'sessionId': sessionId,
        'rootId': rootId,
        'path': path,
        if (includeHidden) 'includeHidden': '1',
      },
    ).query;
    final data = await getJson('/api/session-directories?$query');
    return (
      dirs: (data['dirs'] as List? ?? []).map((e) => e.toString()).toList(),
      files: (data['files'] as List? ?? []).map((e) => e.toString()).toList(),
      sep: '/',
    );
  }

  String _gitQuery(String route, Map<String, String> parameters) =>
      '$route?${Uri(queryParameters: parameters).query}';

  /// GitLab #143：只读任务板（当前会话 root 的 Team 任务）。
  ///
  /// 旧宿主没有该端点 → 返回 [TeamTaskBoard.unsupported]，UI 显示“不支持”而不是伪造空任务。
  Future<TeamTaskBoard> teamTasks(String sessionId) async {
    try {
      final data = await getJson(
        '/api/team/tasks?sessionId=${Uri.encodeQueryComponent(sessionId)}',
      );
      return TeamTaskBoard.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404) return TeamTaskBoard.unsupported;
      rethrow;
    }
  }

  @override
  Future<GitReadCapabilities> capabilities(String sessionId) async {
    final data = await getJson(
      _gitQuery('/api/git/capabilities', {'sessionId': sessionId}),
    );
    final value = data['git'];
    return GitReadCapabilities.fromJson(
      value is Map ? Map<String, dynamic>.from(value) : data,
    );
  }

  @override
  Future<GitRepository> repository(String sessionId) async {
    final data = await getJson(
      _gitQuery('/api/git/repository', {'sessionId': sessionId}),
    );
    final value = data['repository'];
    return GitRepository.fromJson(
      value is Map ? Map<String, dynamic>.from(value) : data,
    );
  }

  @override
  @override
  Future<GitTagPage> tags(String sessionId, String repositoryId) async {
    final data = await getJson(
      _gitQuery('/api/git/tags', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
      }),
    );
    return GitTagPage(
      tags: (data['tags'] as List? ?? const [])
          .whereType<Map>()
          .map((row) => GitTag.fromJson(Map<String, dynamic>.from(row)))
          .where((tag) => tag.name.isNotEmpty && tag.shortName.isNotEmpty)
          .toList(),
      truncated: data['truncated'] == true,
    );
  }

  Future<List<GitBranch>> branches(
    String sessionId,
    String repositoryId,
  ) async {
    final data = await getJson(
      _gitQuery('/api/git/branches', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
      }),
    );
    return List.unmodifiable(
      (data['branches'] as List? ?? const []).whereType<Map>().map(
        (item) => GitBranch.fromJson(Map<String, dynamic>.from(item)),
      ),
    );
  }

  @override
  Future<GitGraphPage> graph(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async => GitGraphPage.fromJson(
    await getJson(
      _gitQuery('/api/git/graph', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'tips': jsonEncode(tips.map((tip) => tip.toJson()).toList()),
        'snapshotId': ?snapshotId,
        'cursor': ?cursor,
        'limit': '$limit',
      }),
      timeout: timeout,
    ),
  );

  /// task-28：POST graph（1–128 tips）。与 GET 共用 snapshotId/cursor 快照。
  @override
  Future<GitGraphPage> graphPost(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async => GitGraphPage.fromJson(
    await postJson('/api/git/graph', {
      'sessionId': sessionId,
      'repositoryId': repositoryId,
      'tips': [for (final tip in tips) tip.toJson()],
      'limit': limit,
      'snapshotId': ?snapshotId,
      'cursor': ?cursor,
    }, timeout: timeout),
  );

  /// issue #93：全部分支图（all=true，仅 POST；忽略 tips 选择集）。
  @override
  Future<GitGraphPage> graphAll(
    String sessionId,
    String repositoryId, {
    required bool all,
    String? focus,
    String? snapshotId,
    String? cursor,
    int limit = 16,
    Duration timeout = const Duration(seconds: 35),
  }) async => GitGraphPage.fromJson(
    await postJson('/api/git/graph', {
      'sessionId': sessionId,
      'repositoryId': repositoryId,
      'all': all,
      'focus': ?focus,
      'limit': limit,
      'snapshotId': ?snapshotId,
      'cursor': ?cursor,
    }, timeout: timeout),
  );

  @override
  Future<GitCommitDetails> commitDetails(
    String sessionId,
    String repositoryId,
    String oid, {
    String? filesCursor,
    int filesLimit = 100,
  }) async => GitCommitDetails.fromJson(
    await getJson(
      _gitQuery('/api/git/commit', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'oid': oid,
        'filesCursor': ?filesCursor,
        'filesLimit': '$filesLimit',
      }),
    ),
  );

  @override
  Future<GitWorktreeSnapshot> worktree(
    String sessionId,
    String repositoryId,
  ) async => GitWorktreeSnapshot.fromJson(
    await getJson(
      _gitQuery('/api/git/worktree', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
      }),
    ),
  );

  @override
  Future<GitFilePreview> preview(
    String sessionId,
    String repositoryId, {
    required String kind,
    required String path,
    String? snapshotId,
    String? oid,
  }) async => GitFilePreview.fromJson(
    await getJson(
      _gitQuery('/api/git/preview', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'kind': kind,
        'path': path,
        'snapshotId': ?snapshotId,
        'oid': ?oid,
      }),
    ),
  );

  @override
  Future<GitFileList> files(
    String sessionId,
    String repositoryId, {
    String? q,
    int limit = 200,
  }) async => GitFileList.fromJson(
    await getJson(
      _gitQuery('/api/git/files', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'q': ?(q != null && q.isNotEmpty ? q : null),
        'limit': '$limit',
      }),
    ),
  );

  @override
  Future<GitFileHistoryPage> fileHistory(
    String sessionId,
    String repositoryId, {
    required String path,
    String? cursor,
    int limit = 20,
  }) async => GitFileHistoryPage.fromJson(
    await getJson(
      _gitQuery('/api/git/file-history', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'path': path,
        'cursor': ?cursor,
        'limit': '$limit',
      }),
    ),
  );

  Future<Map<String, dynamic>?> diagnostics() async {
    try {
      final d = await getJson('/api/diagnostics');
      // appArtifact 也可能只出现在诊断路由（bootstrap 优先，这里只补缺）。
      final artifact = _findAppArtifact(d);
      if (artifact != null) appArtifact = artifact;
      return d;
    } catch (_) {
      return null;
    }
  }

  /// SSE 全量帧流（session/event + agent/status + hello），不做会话过滤。
  /// 帧格式与网页端一致：{type: "hello"|"session/event"|"agent/status", ...}。
  /// 解析：StringBuffer 累积，每 chunk 处理全部完整帧，剩余部分保留。
  /// （旧实现 while 循环内不更新缓冲区，收到 ≥2 帧后同一帧无限处理 → 死循环）
  /// SSE 保活回调：收到服务器心跳（`: ping` 注释行）或任何数据帧时触发。
  /// 用于连接存活性看门狗（网络静默丢包时 TCP 不会立刻报错，靠心跳超时强制重连）。
  void Function()? onSseKeepalive;

  Stream<Map<String, dynamic>> eventsRaw() {
    // v3.3.4（issue #126 真机）：SSE 必须用**独立 http.Client**，并在取消/错误/完成时
    // 关闭它。共享 `_client` 的 keep-alive 连接在 `bodySub.cancel()` 后仍可能留在
    // 连接池里，服务端看到的 TCP 不关闭；多次重连后 `mobileOnline` 涨到 maxConnections，
    // 之后所有新连接 503 `too-many-connections`（实测 16/16）。
    final client = http.Client();
    var clientClosed = false;
    void closeClient() {
      if (clientClosed) return;
      clientClosed = true;
      try {
        client.close();
      } catch (_) {
        // 已经关闭
      }
    }

    // v2.7.2 review(FS3)：onCancel 必须取消底层响应流订阅，否则订阅取消后
    // await-for 消费循环仍读 socket → 每条 SSE 长连接在 App 存活期间永不释放
    StreamSubscription<dynamic>? bodySub;
    // v2.9.0 review(M6)：连接窗口期（超时看门狗已触发/订阅已取消）内晚到的响应
    // 也必须立即取消——旧实现 .then 挂在 timeout 包装链上，超时后 response 无人消费，
    // 跨重连会累积半开 socket
    var timedOut = false;
    // v3.1.5 修复：`controller.isClosed` **判不出"订阅已取消"** —— Dart SDK 里流控制器
    // 的 `_STATE_CANCELED(2)` 与 `_STATE_CLOSED(4)` 是两回事，`isClosed` 只查 closed 位，
    // 取消后仍为 false，且取消后的 `add()` 不抛错（帧被静默丢弃）。窗口期内 `onCancel`
    // 跑得比这行早，`bodySub` 还是 null 什么都不做，于是晚到的响应会挂上一条**没人再取消**
    // 的响应流 → 每条泄漏连接的 TCP 都是活的（服务端靠 res.on("close") 清理，永不触发），
    // 累积到服务端 maxConnections 后手机直接 503 连不上（症状：必须把 App 划掉重开）。
    // 显式标志位补上这一位。
    var cancelled = false;
    final controller = StreamController<Map<String, dynamic>>(
      onCancel: () {
        cancelled = true;
        bodySub?.cancel();
        closeClient();
      },
    );
    final req = http.Request('GET', _uri('/api/events'))
      ..followRedirects = false;
    req.headers.addAll(_headers);
    // 连接超时：地址不可达但"黑洞"（不拒绝也不响应，如组网 IP 在手机端隧道关闭时）会让
    // send() 永久挂起，旧版因此卡死在 connecting 状态、看门狗与地址轮换全部失效。
    // 8 秒足够（正常服务器毫秒级回响应），失败越快轮换越快。
    final timeoutWatchdog = Timer(const Duration(seconds: 8), () {
      timedOut = true;
      closeClient();
      if (!controller.isClosed) {
        controller.addError(ApiException('SSE 连接超时'));
        controller.close();
      }
    });
    client
        .send(req)
        .then((res) {
          if (timedOut || cancelled || controller.isClosed) {
            // 晚到的响应/已取消：立即消费并释放，不留半开 socket
            res.stream.listen((_) {}).cancel();
            closeClient();
            return;
          }
          if (res.statusCode != 200) {
            // 503/401 等：必须把 body 读完并关闭独立 client，否则服务端连接的 close
            // 事件可能迟迟不触发；这是 16 条连接泄漏的另一条路径。
            res.stream.listen((_) {}).cancel();
            closeClient();
            if (!controller.isClosed) {
              controller.addError(ApiException('SSE HTTP ${res.statusCode}'));
              controller.close();
            }
            return;
          }
          final stream = res.stream.transform(utf8.decoder);
          final buf = StringBuffer();
          bodySub = stream.listen(
            (chunk) {
              buf.write(chunk);
              var s = buf.toString();
              var idx = s.indexOf('\n\n');
              while (idx >= 0) {
                final frame = s.substring(0, idx);
                s = s.substring(idx + 2);
                idx = s.indexOf('\n\n');
                if (frame.startsWith('data: ')) {
                  onSseKeepalive?.call();
                  try {
                    controller.add(
                      jsonDecode(frame.substring(6)) as Map<String, dynamic>,
                    );
                  } catch (_) {
                    /* 忽略坏帧 */
                  }
                } else if (frame.trim() == ': ping') {
                  onSseKeepalive?.call();
                }
              }
              buf
                ..clear()
                ..write(s);
            },
            onDone: () {
              closeClient();
              if (!controller.isClosed) controller.close();
            },
            onError: (e) {
              closeClient();
              if (!controller.isClosed) controller.addError(e);
            },
            cancelOnError: true,
          );
        })
        .catchError((e) {
          closeClient();
          if (!controller.isClosed) {
            controller.addError(e);
            controller.close();
          }
        })
        .whenComplete(() {
          timeoutWatchdog.cancel();
        });
    return controller.stream;
  }
}
