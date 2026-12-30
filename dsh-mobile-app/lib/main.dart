// DSH Remote — 手机远程操作 DeepSeek Harness
// 原生 App：抽屉导航（连接/首页/会话/设置）+ 通知 + 连接配置 + 扫码连接。
// 界面与功能对齐网页端 dsh-mobile-remote（DeepSeek 配色，Claude 式布局）。
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'l10n.dart';
import 'api.dart';
import 'connection_manager.dart';
import 'app_icon_switcher.dart';
import 'store.dart';
import 'attention.dart';
import 'attention_write_queue.dart';
import 'attention_storage.dart';
import 'floating.dart';
import 'git_graph_prefs.dart';
import 'keep_alive.dart';
import 'local_notifications.dart';
import 'notify_diag.dart';
import 'theme.dart';
import 'logger.dart';
import 'profile_namespace.dart';
import 'screens/chat_screen.dart';
import 'screens/home_screen.dart';
import 'screens/sessions_screen.dart';
import 'screens/settings_screen.dart';
import 'screens/connection_profiles_screen.dart';
import 'screens/notifications_screen.dart';
import 'screens/plugin_inventory_screen.dart';
import 'screens/sheets.dart';
import 'screens/usage_screen.dart';
import 'toast.dart';
import 'voice_prefs.dart';

final AppStore store = AppStore();

/// 全局导航 key（悬浮球面板等跨页面入口用）。
final rootNavigatorKey = GlobalKey<NavigatorState>();

/// Phase 2(A8)：打开通知页（抽屉/悬浮球/banner 三入口共用，可选"打开会话后"回调）。
void openNotificationsScreen({VoidCallback? onOpenSession}) {
  final nav = rootNavigatorKey.currentState;
  if (nav == null) return;
  nav.push(MaterialPageRoute(
    builder: (_) => NotificationsScreen(store: store, onOpenSession: onOpenSession ?? () {}),
  ));
}

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await AppLog.instance.init();
  AppLog.instance.log('main: 启动，baseUrl=${api.baseUrl.isNotEmpty ? "已配置" : "空"}');
  // GitLab #194：一次性把历史语音识别方式偏好重置为云端默认（幂等；迁移后用户的
  // 手动选择不会被覆盖）。失败不阻塞启动——loadMethod 仍以云端为默认。
  try {
    final migrated = await const VoicePrefs().ensureDefaultMethodMigration();
    if (migrated) AppLog.instance.log('语音默认迁移：已重置为 DeepSeek 云端 ASR');
  } catch (_) {
    AppLog.instance.log('语音默认迁移：失败（按云端默认继续）');
  }
  // GitLab #203：一次性把历史 git 分支图上限偏好重置为「不限制」（幂等；迁移后
  // 用户手动改回 5/10 不会被覆盖）。必须早于 store.loadPrefs 读取档位。
  try {
    final migrated =
        await const GitGraphPrefs().ensureDefaultUnlimitedMigration();
    if (migrated) AppLog.instance.log('git 分支图默认迁移：已重置为不限制');
  } catch (_) {
    AppLog.instance.log('git 分支图默认迁移：失败（按默认不限继续）');
  }
  // 全局错误边界：build/布局异常不再白屏或静默闪退，直接显示错误文本（调试用）
  ErrorWidget.builder = (details) {
    AppLog.instance.error('build 异常: ${details.exceptionAsString()}');
    return Material(
      color: const Color(0xFF0E1116),
      child: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: SelectableText(
            '${L10n.t('界面异常：', 'UI error:')}\n${details.exceptionAsString()}',
            style: const TextStyle(color: Color(0xFFE6E8EC), fontSize: 13),
          ),
        ),
      ),
    );
  };
  await api.load();
  await appConnections.load();
  store.attachConnections(appConnections);
  // 自身版本：随每个请求上报给电脑端（两端对齐判定的依据）。取不到就按"无法判定"处理，
  // 不影响任何功能。
  try {
    final info = await PackageInfo.fromPlatform();
    api.setAppVersion('${info.version}+${info.buildNumber}');
  } catch (_) {
    // 版本取不到时对齐提示显示为"无法判定"，不是错误
  }
  await store.loadPrefs();
  // 桌面图标：把上次选择同步给系统（原生侧已是目标 alias 时不会重复切换）
  unawaited(AppIconSwitcher.sync(store.appIcon));
  // v2.7.1：启动即把余额预警配置同步给宠物面板（可能已在后台运行，判定以 App 端设置为准）
  unawaited(Floating.setBalanceAlert(store.balanceAlert, store.balanceThreshold));
  // 桌面宠物配置（大小/减少动效/贴边躲藏/前台收起）同步给原生服务
  unawaited(Floating.setPetConfig(
    height: store.petHeight,
    reducedMotion: store.petReducedMotion,
    edgeHide: store.petEdgeHide,
    hideInApp: store.petHideInApp,
  ));
  // v2.7.2：上次开过宠物 → 自动恢复服务（清理后台/重启 App 后无需手动重开）
  // v3.3.3 修复：保活开着时不再恢复宠物（两者互斥，旧偏好可能残留 true）。
  final bootPrefs = await SharedPreferences.getInstance();
  final keepAlivePref = bootPrefs.getBool(BackgroundKeepAlive.prefKey) ?? false;
  if (!keepAlivePref) unawaited(store.restoreFloating());
  runApp(const DshApp());
}

class DshApp extends StatefulWidget {
  const DshApp({super.key});

  @override
  State<DshApp> createState() => _DshAppState();
}

class _DshAppState extends State<DshApp> with WidgetsBindingObserver {
  // v2.7.1：通知横幅全局状态（MaterialApp.builder 渲染在所有 route 之上；
  // 页面内 Stack 会被 push 的聊天页/通知页遮挡，OverlayEntry 又有 remove 残留 bug）
  int? _bannerCount;
  Timer? _bannerTimer;
  DateTime _lastBannerAt = DateTime.fromMillisecondsSinceEpoch(0);

  /// 后台心跳（仅诊断用）：Dart 每 30 秒 +1。
  /// 与原生服务心跳对照，可判断后台是"整个进程被冻结"还是"只有 Dart 停转"。
  Timer? _bgBeatTimer;

  /// S2：横幅对应的会话（按会话合并；点击直达该会话）。
  String? _bannerSessionId;
  String? _bannerSessionTitle;

  /// M1a：通知去重/撤销的唯一写者。
  final AttentionLedger _ledger = AttentionLedger();
  final AttentionStorage _attentionStorage = AttentionStorage();
  late final Future<void> _attentionReady;
  Future<void> _attentionQueue = Future<void>.value();
  final AttentionWriteQueue _attentionWrites = AttentionWriteQueue();

  /// 通知初始化：恢复按宿主隔离的账本，并补上系统里仍在但本地没记录的活跃行。
  Future<void> _initNotifications() async {
    await LocalNotifier.instance.init();
    await _attentionStorage.restore(_ledger, scope: ProfileNamespace.scope);
    final saved = _ledger.toJson();
    final keys = saved.map((r) => r['key']).toSet();
    final active = await LocalNotifier.instance.activeLedgerRows();
    _ledger.restore([
      ...saved,
      ...active.where((r) => !keys.contains(r['key'])),
    ]);
  }

  String _scopeOfSource(String profileId, String hostId) {
    if (profileId.isEmpty) return ProfileNamespace.scope;
    return ProfileNamespace.scopeFor(profileId, hostId);
  }

  /// #207：当前连接的来源三重身份——队列/事件复核的比对基准。
  AttentionSource get _currentAttentionSource => AttentionSource(
    profileId: api.profileId,
    hostId: api.hostIdentity,
    epoch: api.connectionEpoch,
  );

  /// #207：事件是否仍属于当前连接（档案 scope + profile/host/epoch 都未变）。
  /// 队列执行前与每个关键 await 之后都要复核，避免旧连接代的事件在重连后弹通知。
  bool _attentionStillCurrent(AttentionEvent event, String scope) =>
      attentionEventStillCurrent(
        event: event,
        scope: scope,
        currentScope: ProfileNamespace.scope,
        currentSource: _currentAttentionSource,
      );

  Future<void> _reloadAttentionForProfile() async {
    final scope = ProfileNamespace.scope;
    // 入同一写者队列，避免与旧宿主已排队的 handle/save 并发；旧任务在队列里
    // 按捕获 scope 自行丢弃。reload 不阻塞切换提交。
    unawaited(
      _queueAttention(() async {
        final ids = _ledger.entries
            .map((entry) => entry.id)
            .toList(growable: false);
        for (final id in ids) {
          await LocalNotifier.instance.cancel(id);
        }
        _ledger.clear();
        await _attentionStorage.restore(_ledger, scope: scope);
      }, scope: scope),
    );
  }

  /// 通知账本的单写者队列：restore → event → persist（回放、结算、快照对账都串行）。
  ///
  /// [source] 可选：事件发起时的连接三重身份。队列暂停期间若发生同 host 重连
  /// （epoch 递增而 scope 不变），旧任务在执行前/保存前被丢弃（GitLab #207）。
  Future<void> _queueAttention(
    Future<void> Function() action, {
    String? scope,
    AttentionSource? source,
  }) {
    final captured = scope ?? ProfileNamespace.scope;
    final task = _attentionWrites.enqueue(
      scope: captured,
      currentScope: () => ProfileNamespace.scope,
      isCurrent: source == null
          ? null
          : () => source.matches(_currentAttentionSource),
      action: () async {
        await _attentionReady;
        if (!mounted) return;
        await action();
      },
      save: (savedScope) => _attentionStorage.save(_ledger, scope: savedScope),
    );
    _attentionQueue = task.catchError((Object error) {
      AppLog.instance.log(
        '通知：处理未完成，等待下一次宿主对账（${error.runtimeType}）',
      );
    });
    return _attentionQueue;
  }

  /// 当前是否在前台（判据输入之一）。
  bool _resumed = true;

  @override
  void initState() {
    super.initState();
    store.addListener(_onStore);
    // 新增未读通知 → 全局顶部横幅
    store.onNewNotifications = _onNewNotifications;
    // issue #46：连接状态下的系统本地通知（pushUrls 仅作离线兜底）。
    // 只在 App 不在前台时真正弹出；点击通知走统一 openChat 入口。
    WidgetsBinding.instance.addObserver(this);
    _attentionReady = _initNotifications();
    // #152：切换宿主后通知账本按新 (profileId,hostId) 命名空间重载。
    store.onConnectionSwitched = _reloadAttentionForProfile;
    // M2：后台保活（默认关；开启后 onResume 会拉起前台服务）。
    unawaited(_initKeepAlive());
    LocalNotifier.instance.onOpenSession = (id) =>
        _handleFloatingAction('session:$id');
    // 冷启动是被通知点开的：回调挂好后再补派发一次（init 早于这里完成）。
    final pendingOpen = LocalNotifier.instance.consumePendingOpenSession();
    if (pendingOpen != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        AppLog.instance.log('通知：冷启动补打开 session=$pendingOpen');
        _handleFloatingAction('session:$pendingOpen');
      });
    }
    // v3.3（吸收上游 #64）：通知账本单写者——恢复 → 事件 → 持久化；回放与结算同样串行。
    // #207：事件/结算/快照都带发起连接的三重身份，队列执行前复核仍是当前连接。
    store.onAttentionEvent = (event) {
      final scope = _scopeOfSource(event.profileId, event.hostId);
      _queueAttention(
        () => _handleAttention(event, scope),
        scope: scope,
        source: event.connection,
      );
    };
    store.onAttentionResolved = (identity, profileId, hostId, epoch) {
      final source = api.notificationScope;
      final scope = _scopeOfSource(profileId, hostId);
      final captured = AttentionSource(
        profileId: profileId,
        hostId: hostId,
        epoch: epoch,
      );
      Future<void> resolveQueued() async {
        final id = _ledger.resolveByIdentity(identity, source: source);
        if (id == null) return;
        // #207：账本查询后、真正撤销通知前再复核一次连接代。
        if (!captured.matches(_currentAttentionSource)) return;
        await LocalNotifier.instance.cancel(id);
        AppLog.instance.log('通知：结算撤销 identity=$identity id=$id');
      }

      _queueAttention(resolveQueued, scope: scope, source: captured);
    };
    store.onAttentionSnapshot = (source, pending, profileId, hostId, epoch) {
      final scope = _scopeOfSource(profileId, hostId);
      final captured = AttentionSource(
        profileId: profileId,
        hostId: hostId,
        epoch: epoch,
      );
      Future<void> reconcileQueued() async {
        for (final id in _ledger.reconcile(source, pending)) {
          await LocalNotifier.instance.cancel(id);
        }
      }

      _queueAttention(reconcileQueued, scope: scope, source: captured);
    };
    // S1：进入会话 → 收掉横幅（未读标已读由 store 负责）。
    store.onChatOpened = (sessionId) {
      if (!mounted) return;
      _bannerTimer?.cancel();
      _bannerTimer = null;
      setState(() {
        _bannerCount = null;
        _bannerSessionId = null;
        _bannerSessionTitle = null;
      });
      AppLog.instance.log('通知：进入会话 $sessionId → 收起横幅');
      // v3.4：进入会话即收掉该会话的完成/失败通知——终态结果没有 resolved 帧，
      // 不由用户进会话触发就永远不会消失（issue #96 第 3 条）。
      _queueAttention(() async {
        for (final id in _ledger.resolveTerminalForSession(sessionId)) {
          await LocalNotifier.instance.cancel(id);
        }
      });
    };
    // 悬浮球迷你面板动作（原生 → Flutter）：打开会话 / 去充值
    const MethodChannel('dsh/floating').setMethodCallHandler((call) async {
      final nav = rootNavigatorKey.currentState;
      if (nav == null) return null;
      switch (call.method) {
        case 'openSessionRequested':
          final id = call.arguments as String?;
          if (id == null || id.isEmpty) break;
          await _handleFloatingAction('session:$id');
          break;
        case 'openChargeRequested':
          await _handleFloatingAction('charge');
          break;
        case 'openNotifsRequested':
          // 打开通知页（与抽屉入口同款：先切到首页再推通知页）
          await _handleFloatingAction('notifs');
          break;
        case 'openUsageRequested':
          // 悬浮球面板「用量与额度」区块 → App 用量页
          await _handleFloatingAction('usage');
          break;
      }
      return null;
    });
    // v2.7.2 review：冷启动面板动作兜底——Dart handler 注册晚于原生 deliver，
    // 首帧后主动拉取原生暂存的动作（可能已被 handler 消费，幂等）
    WidgetsBinding.instance.addPostFrameCallback((_) => _consumePendingFloatingAction());
  }

  /// 统一处理悬浮球面板动作（热启动 handler 与冷启动 consume 共用）。
  Future<void> _handleFloatingAction(String action) async {
    final nav = rootNavigatorKey.currentState;
    if (nav == null) return;
    if (action.startsWith('session:')) {
      final id = action.substring(8);
      if (id.isEmpty) return;
      final prev = store.sessionId;
      // Phase 2(A4)：统一打开会话流程；返回后恢复原会话（悬浮球进入的会话页不改变主会话）
      await openChat(nav.context, store, id,
          onReturn: () async {
        if (prev != null && prev != id) await store.setSession(prev);
      });
    } else if (action == 'charge') {
      await launchUrl(
        Uri.parse(store.catalog?.rechargeUrl ?? 'https://platform.deepseek.com/top_up'),
        mode: LaunchMode.externalApplication,
      );
    } else if (action == 'notifs') {
      // 打开通知页（与抽屉入口同款：先切到首页再推通知页）
      await store.refreshNotifs();
      openNotificationsScreen();
    } else if (action == 'usage') {
      // 悬浮球面板区块 → 用量与额度详情页（每次进入都重新拉取）
      nav.push(MaterialPageRoute(builder: (_) => UsageScreen(store: store)));
    }
  }

  /// 冷启动兜底：拉取原生暂存的面板动作（configureFlutterEngine 投递时 Dart 侧可能未就绪）。
  Future<void> _consumePendingFloatingAction() async {
    final action = await Floating.consumeOpenPanel();
    if (action == null || action.isEmpty) return;
    AppLog.instance.log('Floating: 冷启动消费动作 $action');
    await _handleFloatingAction(action);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final resumed = state == AppLifecycleState.resumed;
    _resumed = resumed;
    LocalNotifier.instance.foreground = resumed;
    // v3.3.1（可观测性）：前台/后台切换是"通知该不该弹"的关键输入，记一行便于对时间线。
    AppLog.instance.log('通知：App 生命周期 → ${state.name}（foreground=$resumed）');
    // M1a（评审指出）：这里**不再** clearAll()。
    // 回前台全清会连带清掉**其它会话**未处理的审批提醒，甚至可能清掉保活常驻通知；
    // 撤销只交给 resolved 帧按 identity 精确 cancel(id)。
    if (resumed) {
      // 回前台：停掉后台心跳，并记一行"后台期间有多少次心跳"作为冻结证据。
      if (_bgBeatTimer != null) {
        _bgBeatTimer!.cancel();
        _bgBeatTimer = null;
        AppLog.instance.log(
          '通知：后台期间 Dart 心跳共 ${NotifyDiag.dartBeats} 次'
          '（原生服务 ${NotifyDiag.serviceBeats} 次）→ ${NotifyDiag.freezeVerdict()}',
        );
      }
      AppLog.instance.log('通知：回前台，不清理未结算提醒（保留 ${_ledger.activeEntries.length} 条待处理）');
      // M2：后台保活开启时，回到前台补一次启动（被杀过也能恢复）。
      unawaited(BackgroundKeepAlive.instance.ensureStarted());
      unawaited(BackgroundKeepAlive.instance.refreshStatus());
    } else if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
      // 进后台：启动 Dart 心跳。若这里一次都不跳，说明 isolate 已被冻住。
      _bgBeatTimer ??= Timer.periodic(const Duration(seconds: 30), (_) {
        NotifyDiag.onDartBeat();
        AppLog.instance.log('通知：后台 Dart 心跳 #${NotifyDiag.dartBeats}');
      });
    }
  }

  @override
  void dispose() {
    _bannerTimer?.cancel();
    _bannerTimer = null;
    _bgBeatTimer?.cancel();
    _bgBeatTimer = null;
    WidgetsBinding.instance.removeObserver(this);
    store.onAttentionEvent = null;
    store.onAttentionResolved = null;
    store.onAttentionSnapshot = null;
    store.onChatOpened = null;
    store.removeListener(_onStore);
    super.dispose();
  }

  void _onStore() {
    if (mounted) setState(() {});
  }

  /// M2：读取保活开关（默认关），开启中则补一次启动。
  Future<void> _initKeepAlive() async {
    final prefs = await SharedPreferences.getInstance();
    await BackgroundKeepAlive.instance.load(
      () => prefs.getBool(BackgroundKeepAlive.prefKey) ?? false,
      (v) => prefs.setBool(BackgroundKeepAlive.prefKey, v),
    );
    await BackgroundKeepAlive.instance.ensureStarted();
    NotifyDiag.keepAliveRunning = BackgroundKeepAlive.instance.running;
    NotifyDiag.logSummary(keepAliveEnabled: BackgroundKeepAlive.instance.enabled);
    // 冷启动时 Activity 可能还没进入 resumed：下一帧再补一次（失败会记录原因，不静默）。
    if (BackgroundKeepAlive.instance.enabled &&
        !BackgroundKeepAlive.instance.running) {
      WidgetsBinding.instance.addPostFrameCallback((_) async {
        await Future<void>.delayed(const Duration(seconds: 2));
        await BackgroundKeepAlive.instance.ensureStarted();
        NotifyDiag.keepAliveRunning = BackgroundKeepAlive.instance.running;
        AppLog.instance.log(
          '保活：冷启动重试 → running=${BackgroundKeepAlive.instance.running} '
          'err=${BackgroundKeepAlive.instance.lastError ?? "无"}',
        );
      });
    }
  }

  /// M1a：一条审批/问询事件的完整处理链路（判据 → 去重 → 展示 → 回写 ledger）。
  ///
  /// #207：每个关键 await（availability / showAttentionEvent）前后都复核连接代，
  /// 旧连接的完成帧不得在重连后弹系统通知；已弹出的则撤掉。
  Future<void> _handleAttention(AttentionEvent event, String scope) async {
    if (!_attentionStillCurrent(event, scope)) return;
    final available = await LocalNotifier.instance.availability();
    // await 期间可能已重连（epoch 递增而 scope 不变）→ 旧事件丢弃。
    if (!_attentionStillCurrent(event, scope)) return;
    final snapshot = AttentionSnapshot(
      phase: _resumed ? AppPhase.foreground : AppPhase.background,
      permissionGranted: available.permission,
      channelEnabled: available.channel,
      visibleSession: LocalNotifier.instance.visibleSession,
      inAppAlerts: store.inAppAlerts,
    );
    final entry = _ledger.byKey(event.key);
    if (entry?.status == AttentionStatus.resolved) return;
    final seen = entry != null && entry.status != AttentionStatus.blocked;
    final decision = decideAttention(event, snapshot, seenRecently: seen);
    final reserved = _ledger.reserve(event);
    NotifyDiag.onFrame(event.kind.wire, inForeground: _resumed);
    NotifyDiag.onDecision(
      '${_resumed ? "foreground" : "background"} system=${decision.system} '
      'banner=${decision.banner} ${decision.reason}',
    );
    AppLog.instance.log(
      '通知：判据 key=${event.key} reason=${decision.reason} '
      'system=${decision.system} banner=${decision.banner} reserve=$reserved',
    );
    if (decision.banner) {
      _showBanner(1, event.sessionId, null);
    }
    if (!decision.system) {
      if (!decision.any && !seen && decision.reason == 'no-permission') {
        _ledger.mark(event.key, AttentionStatus.blocked);
      }
      return;
    }
    if (!reserved && entry?.status != AttentionStatus.blocked) return;
    if (!_attentionStillCurrent(event, scope)) {
      // #207：旧连接代不再展示。本次占位不得留在账本里，否则新连接上同 key 的
      // 真实完成事件会被当成「近期已提醒」而漏报。
      if (reserved) _ledger.forget(event.key);
      return;
    }
    String? title;
    for (final s in store.sessions) {
      if (s.id == event.sessionId) {
        title = s.title;
        break;
      }
    }
    final result = await LocalNotifier.instance.showAttentionEvent(
      id: event.notificationId,
      key: event.key,
      source: event.source,
      at: event.at,
      kind: event.kind.wire,
      sessionId: event.sessionId,
      toolName: event.toolName,
      reason: event.kind == AttentionKind.approval ? event.summary : null,
      // 问询与任务结果共用 summary 作为正文；审批用 reason。
      prompt: event.kind == AttentionKind.question || event.kind.isTerminal
          ? event.summary
          : null,
      sessionTitle: title,
    );
    if (!_attentionStillCurrent(event, scope)) {
      // 展示期间连接代变了：撤销刚弹出的通知，并清掉本次占位（理由同上）。
      await LocalNotifier.instance.cancel(event.notificationId);
      if (reserved) _ledger.forget(event.key);
      return;
    }
    final status = switch (result) {
      AttentionShowResult.shown => AttentionStatus.active,
      AttentionShowResult.blocked => AttentionStatus.blocked,
      AttentionShowResult.failed => AttentionStatus.blocked,
    };
    _ledger.mark(event.key, status);
    NotifyDiag.onShow(status.name);
    AppLog.instance.log('通知：展示结果 key=${event.key} → ${status.name}');
  }

  /// 新增未读通知横幅：顶部滑入，4 秒自动消失（可左右滑动手动关闭），点击直达会话；10 秒内不重复。
  /// force=true（悬浮球跳转/回前台）时绕过防抖——"错过的也提醒"。
  void _onNewNotifications(int count, {bool force = false}) {
    if (!_resumed) return;
    // v3.5（issue #96 第 1 条）：用户选「从不」时不再走这条兜底横幅；
    // 已知 kind 都已交给结构化判据（见下两行），这里只剩未知类型的旧路径。
    if (store.inAppAlerts == InAppAlertsMode.off) return;
    final latest = store.latestUnreadNotif;
    if (latest?.sessionId == LocalNotifier.instance.visibleSession) return;
    // 审批/问询卡片走结构化事件路径，那里会再判渠道状态。
    if (latest?.kind == 'needs-answer') return;
    // v3.4：完成/失败也走结构化判据（_handleAttention），不从这里再弹一道横幅；
    // 没通知权限时判据自己会回退到横幅（issue #96 第 1 条的同类形态）。
    if (latest?.kind == 'completed' || latest?.kind == 'failed') return;
    final now = DateTime.now();
    if (!force && now.difference(_lastBannerAt).inSeconds < 10) {
      AppLog.instance.log(
        'Banner: 防抖拦截（距上次 ${now.difference(_lastBannerAt).inSeconds}s）',
      );
      return;
    }
    _lastBannerAt = now;
    _bannerTimer?.cancel();
    _bannerTimer = null;
    if (!mounted) return;
    _showBanner(count, latest?.sessionId, latest?.title);
  }

  /// 显示全局横幅（未读通知路径与结构化 attention 路径共用）。
  void _showBanner(int count, String? sessionId, String? title) {
    if (!mounted || !_resumed) return;
    _bannerTimer?.cancel();
    _bannerSessionId = sessionId;
    _bannerSessionTitle = (title != null && title.isNotEmpty) ? title : null;
    setState(() => _bannerCount = count);
    AppLog.instance.log(
      'Banner: 出现 count=$count session=${_bannerSessionId ?? "未知"}',
    );
    // S2：横幅缩短到 4 秒（可左右滑动关闭）；到期只更新未读基线，不代替"已读"。
    _bannerTimer = Timer(const Duration(milliseconds: 4000), () {
      _bannerTimer = null;
      AppLog.instance.log('Banner: 到期 timer 触发');
      if (!mounted) return;
      setState(() => _bannerCount = null);
      store.markNotifsSeen();
      AppLog.instance.log('Banner: 到期清理完成');
    });
  }

  @override
  Widget build(BuildContext context) {
    final mode = switch (store.darkMode) {
      'dark' => ThemeMode.dark,
      'light' => ThemeMode.light,
      _ => ThemeMode.system,
    };
    return MaterialApp(
      title: 'DSH Remote',
      debugShowCheckedModeBanner: false,
      navigatorKey: rootNavigatorKey,
      theme: DshTheme.forSkin(store.skin, Brightness.light),
      darkTheme: DshTheme.forSkin(store.skin, Brightness.dark),
      themeMode: mode,
      home: const RootScreen(),
      // 全局横幅：渲染在 Navigator（所有 route）之上
      builder: (context, child) {
        final bannerCount = _bannerCount;
        if (bannerCount != null) {
          AppLog.instance.log('Banner: builder 渲染中 count=$bannerCount');
        }
        if (bannerCount == null) return child!;
        return Stack(
          children: [
            child!,
            Positioned(
              top: 0,
              left: 0,
              right: 0,
              child: SafeArea(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                  // v2.8.0：左右滑动关闭横幅（Dismissible，横向双向）；滑掉即消失+清未读基线
                  child: Dismissible(
                    key: const ValueKey('notif-banner'),
                    direction: DismissDirection.horizontal,
                    onDismissed: (_) {
                      AppLog.instance.log('Banner: 滑动关闭');
                      _bannerTimer?.cancel();
                      _bannerTimer = null;
                      if (!mounted) return;
                      setState(() {
                        _bannerCount = null;
                        _bannerSessionId = null;
                        _bannerSessionTitle = null;
                      });
                      store.markNotifsSeen();
                    },
                    child: Material(
                      color: Colors.transparent,
                      child: GestureDetector(
                        onTap: () {
                          AppLog.instance.log(
                            'Banner: 点击打开 session=${_bannerSessionId ?? "通知页"}',
                          );
                          _bannerTimer?.cancel();
                          _bannerTimer = null;
                          final sid = _bannerSessionId;
                          if (!mounted) return;
                          setState(() {
                            _bannerCount = null;
                            _bannerSessionId = null;
                            _bannerSessionTitle = null;
                          });
                          store.markNotifsSeen();
                          if (sid != null && sid.isNotEmpty) {
                            // S2：直接进该会话（以前只跳通知页，还要再点一次）
                            _handleFloatingAction('session:$sid');
                          } else {
                            openNotificationsScreen();
                          }
                        },
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
                          decoration: BoxDecoration(
                            // 跟随主题：浅色=白底深字，深色=深底浅字
                            color: DshColors.surface(context),
                            borderRadius: BorderRadius.circular(DshTheme.radiusMd),
                            boxShadow: const [
                              BoxShadow(color: Color(0x33000000), blurRadius: 12, offset: Offset(0, 4)),
                            ],
                            border: Theme.of(context).brightness == Brightness.dark
                                ? null
                                : Border.all(color: DshColors.line(context)),
                          ),
                          child: Row(
                            children: [
                              Icon(Icons.notifications_active, size: 17, color: DshColors.brand(context)),
                              const SizedBox(width: 8),
                              Expanded(
                                child: Text(
                                  _bannerSessionTitle != null
                                      ? L10n.t(
                                          '「$_bannerSessionTitle」新增 $bannerCount 条提醒',
                                          '$bannerCount new in "$_bannerSessionTitle"',
                                        )
                                      : L10n.t(
                                          '有 $bannerCount 条新通知',
                                          '$bannerCount new notification${bannerCount > 1 ? 's' : ''}',
                                        ),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                                ),
                              ),
                              Icon(Icons.chevron_right, size: 16, color: DshColors.ink3(context)),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}

class RootScreen extends StatefulWidget {
  const RootScreen({super.key, this.storeOverride, this.apiOverride});

  /// 测试注入；生产为 null → 使用全局 [store]/[api]。
  final AppStore? storeOverride;
  final Api? apiOverride;

  @override
  State<RootScreen> createState() => _RootScreenState();
}

class _RootScreenState extends State<RootScreen> with WidgetsBindingObserver {
  bool _configured = false;
  int _index = 0;
  bool _retryingCredentials = false;
  String? _credentialRetryError;
  final _drawerKey = GlobalKey<ScaffoldState>();

  AppStore get _store => widget.storeOverride ?? store;
  Api get _api => widget.apiOverride ?? api;

  /// “已配置”以当前 Api 是否拿到地址+口令为准；不能在首装时假设有连接。
  bool get _hasConnection => _api.baseUrl.isNotEmpty && _api.token.isNotEmpty;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // 全局状态变化（工作区切换、未读数、连接状态等）→ 重建自身（含抽屉），
    // 否则 const RootScreen 会被父级重建跳过，抽屉里的工作区选中态不会跟着变。
    _store.addListener(_onStore);
    // 首页/会话变化回调与“是否已连接”解耦：连接成功后激活流程自己会重连，
    // RootScreen 只需要在 store 通知时切换到已配置壳层。
    _store.onSessionsChanged = () {
      if (mounted) setState(() {});
    };
    _configured = _hasConnection;
    if (_configured) {
      _boot();
    }
    // v3.2.2 build 27：升级后一次性说明「图标入口已换成 alias」——
    // 老桌面快捷方式指向的是旧组件名，会点不开一次，提前说比让用户自己猜好。
    WidgetsBinding.instance.addPostFrameCallback((_) => _maybeShowIconMigrationTip());
  }

  /// 首次启动弹一次图标入口迁移说明；已提示过则直接返回。
  Future<void> _maybeShowIconMigrationTip() async {
    if (_store.iconMigrationTipShown) return;
    // 只在支持切换图标的平台提示（Android）；其它平台不涉及 alias 迁移
    if (!AppIconSwitcher.supported) {
      await _store.markIconMigrationTipShown();
      return;
    }
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(L10n.t('桌面图标入口已更新', 'Launcher entry updated')),
        content: Text(
          L10n.t(
            '这一版把启动图标换成了可切换的入口。抽屉里的 App 图标正常；'
            '但如果桌面上的旧快捷方式点开提示「应用未安装」，'
            '把它删掉、从抽屉里重新拖一个出来即可，之后切换图标不会再出现。',
            'This build moved the launcher entry so icons can be switched. '
            'The app in your drawer still works; if an old home-screen shortcut '
            'says "App isn\'t installed", remove it and drag a fresh one from the '
            'drawer. It will not happen again after that.',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text(L10n.t('知道了', 'Got it')),
          ),
        ],
      ),
    );
    await _store.markIconMigrationTipShown();
  }

  void _onStore() {
    if (!mounted) return;
    final configured = _hasConnection;
    if (configured != _configured) {
      setState(() => _configured = configured);
    } else {
      setState(() {});
    }
  }

  @override
  void dispose() {
    _store.removeListener(_onStore);
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // App 回到前台：主动探测电脑端在线状态（PC 退出/恢复实时反映，无需清后台重进）
    if (state == AppLifecycleState.resumed && _configured) {
      _store.resume().then((_) {
        // GitLab #236：回到前台且连接确认后静默检查一次 App 更新（未连上不触发）。
        if (mounted && _store.connState == 'connected') {
          unawaited(_store.autoCheckAppUpdate());
        }
        // v2.7.1：错过的也提醒——悬浮球跳转/切回 App 时若有未读（后台期间错过的），
        // 强制弹横幅（绕过防抖；后台时横幅已触发过但用户没看到，基线已同步所以增量不触发）
        if (_store.unread > 0) {
          _store.onNewNotifications?.call(_store.unread, force: true);
        }
      });
    }
  }

  void _boot() {
    _store.connect();
    unawaited(_autoCheckAfterStartupBootstrap());
  }

  /// GitLab #236：启动后等 bootstrap 拉取成功（连接就绪）再静默检查 App 更新；
  /// 连接未就绪/失败/页面已销毁时静默跳过，不阻断启动。
  Future<void> _autoCheckAfterStartupBootstrap() async {
    bool ok = false;
    try {
      ok = await _store.refreshAll();
    } catch (_) {
      return;
    }
    if (!ok || !mounted) return;
    await _store.autoCheckAppUpdate();
  }

  /// 首装/无有效主机时的根壳内容：保留 AppBar/Drawer，用户能通过 Drawer
  /// 「连接」或本按钮进入统一的连接档案添加表单（不再只剩旧单连接页）。
  Widget _unconfiguredBody(BuildContext context) {
    final ink3 = DshColors.ink3(context);
    final brand = DshColors.brand(context);
    final manager = _store.connections;
    // 迁移/Keystore/descriptor 失败时只显示 manager 的脱敏原因，不透传异常。
    final securityError = manager?.connectionStateError ?? '';
    return Center(
      key: const ValueKey('root-unconfigured'),
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.computer_outlined, size: 42, color: ink3),
            const SizedBox(height: 12),
            Text(
              L10n.t('尚未连接电脑', 'No computer connected'),
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 8),
            Text(
              L10n.t(
                '通过左上角菜单的「连接」或下方按钮添加电脑；添加成功后会自动进入首页。',
                'Open “Connections” from the menu or use the button below to add a computer; the app opens Home after connecting.',
              ),
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12.5, height: 1.5, color: ink3),
            ),
            if (securityError.isNotEmpty) ...[
              const SizedBox(height: 16),
              Container(
                key: const ValueKey('root-credential-error'),
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: DshColors.brandSoft(context),
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: DshColors.line(context)),
                ),
                child: Column(
                  children: [
                    Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(
                          Icons.warning_amber_rounded,
                          size: 18,
                          color: DshColors.warn(context),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            L10n.t(
                              '连接凭据需要恢复：$securityError',
                              'Connection credential needs recovery: $securityError',
                            ),
                            key: const ValueKey('root-credential-reason'),
                            style: const TextStyle(fontSize: 12, height: 1.5),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    Text(
                      L10n.t(
                        '旧凭据仍保留；重试不会删除。',
                        'The old credential is kept; retry never deletes it.',
                      ),
                      style: TextStyle(fontSize: 11, color: ink3),
                    ),
                    if (_credentialRetryError != null) ...[
                      const SizedBox(height: 6),
                      Text(
                        L10n.t(
                          '重试失败：$_credentialRetryError',
                          'Retry failed: $_credentialRetryError',
                        ),
                        key: const ValueKey('root-credential-retry-error'),
                        style: TextStyle(
                          fontSize: 11.5,
                          color: DshColors.danger(context),
                        ),
                      ),
                    ],
                    const SizedBox(height: 8),
                    OutlinedButton(
                      key: const ValueKey('root-retry-credentials'),
                      onPressed: _retryingCredentials
                          ? null
                          : _retryConnectionCredentials,
                      child: _retryingCredentials
                          ? const SizedBox(
                              width: 16,
                              height: 16,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : Text(
                              L10n.t('重试恢复凭据', 'Retry credential recovery'),
                            ),
                    ),
                  ],
                ),
              ),
            ],
            const SizedBox(height: 20),
            FilledButton.icon(
              key: const ValueKey('root-add-computer'),
              onPressed: _openConnections,
              icon: const Icon(Icons.add, size: 18),
              label: Text(L10n.t('添加电脑', 'Add computer')),
              style: FilledButton.styleFrom(
                backgroundColor: brand,
                minimumSize: const Size(180, 44),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _retryConnectionCredentials() async {
    setState(() {
      _retryingCredentials = true;
      _credentialRetryError = null;
    });
    final error = await _store.retryConnectionLoad();
    if (!mounted) return;
    setState(() {
      _retryingCredentials = false;
      _credentialRetryError = error;
    });
    if (error == null) {
      showToast(context, L10n.t('已恢复连接', 'Connection recovered'));
    }
  }

  void _openConnections() {
    unawaited(showConnectionProfilesScreen(context, _store));
  }

  /// #153：插件页是**一级全屏页**（push），不是第四个 IndexedStack Tab；
  /// 设置页里的同一入口只是快捷方式，页面只有一个。
  void _openPlugins() {
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => PluginInventoryScreen(store: _store),
        ),
      ),
    );
  }

  void _openNewSession() {
    showNewSessionSheet(context, _store, (id) async {
      // Phase 2(A4)：openChat 内统一 setSession+refreshSessionConfig+push，这里只刷列表
      _store.refreshSessions();
      if (!mounted) return;
      await openChat(context, _store, id);
    });
  }

  @override
  Widget build(BuildContext context) {
    final titles = ['DSH', L10n.t('会话', 'Sessions'), L10n.t('设置', 'Settings')];
    // 返回键：非首页 tab 按返回 → 先回首页；首页再按返回 → 退出 App
    return PopScope(
      canPop: _index == 0,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && _index != 0) {
          setState(() => _index = 0);
        }
      },
      child: Scaffold(
      key: _drawerKey,
      appBar: AppBar(
        leading: IconButton(
          icon: const Icon(Icons.menu, size: 20),
          onPressed: () => _drawerKey.currentState?.openDrawer(),
        ),
        // 去掉默认 16px 标题间距：状态点紧贴抽屉菜单按钮右侧
        titleSpacing: 0,
        title: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            // 电脑在线状态点：贴靠抽屉图标；点按立即探测/重连，长按看状态文字
            Transform.translate(
              offset: const Offset(-6, 0), // 再向抽屉菜单靠近一点
              child: Tooltip(
                message: switch (_store.connState) {
                  'connected' => L10n.t('电脑在线', 'PC online'),
                  'connecting' => L10n.t('连接中…', 'Connecting…'),
                  _ => L10n.t('电脑离线 · 点按重连', 'PC offline · tap to reconnect'),
                },
                child: InkWell(
                  customBorder: const CircleBorder(),
                  onTap: () => _store.resume(),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 4),
                    child: Container(
                      width: 10,
                      height: 10,
                      decoration: BoxDecoration(
                        color: switch (_store.connState) {
                          'connected' => DshColors.ok(context),
                          'connecting' => DshColors.warn(context),
                          _ => DshColors.ink3(context),
                        },
                        shape: BoxShape.circle,
                        border: Border.all(color: DshColors.line(context), width: 1),
                      ),
                    ),
                  ),
                ),
              ),
            ),
            const SizedBox(width: 5),
            Text(
              _configured ? titles[_index] : titles[0],
              style: TextStyle(
                fontSize: _index == 0 ? 20 : 17,
                fontWeight: FontWeight.w700,
                fontFamily: _index == 0 ? 'Georgia' : null,
                color: _index == 0 && DshColors.skin(context).isBigFish
                    ? DshColors.accent(context)
                    : null,
              ),
            ),
          ],
        ),
        actions: [
          IconButton(
            icon: Badge(
              isLabelVisible: _store.unread > 0,
              backgroundColor: DshColors.danger(context),
              label: Text(
                '${_store.unread}',
                style: const TextStyle(fontSize: 9, fontWeight: FontWeight.w700, color: Colors.white),
              ),
              child: const Icon(Icons.notifications_none, size: 20),
            ),
            onPressed: () => openNotificationsScreen(onOpenSession: () {
              // 通知页里打开会话后回到首页 tab（原抽屉入口行为）
              if (mounted) setState(() => _index = 0);
            }),
          ),
          const SizedBox(width: 8),
        ],
      ),
      drawer: AppDrawer(
        store: _store,
        selectedIndex: _index,
        onSelect: (index) => setState(() => _index = index),
        onNewSession: _openNewSession,
        onOpenConnections: _openConnections,
        onOpenPlugins: _openPlugins,
      ),
      body: _configured
          ? IndexedStack(
              index: _index,
              children: [
                // v3.1.6（issue #14）：IndexedStack 让三个页面同时活着，所以"本页是否可见"
                // 必须显式告知——列表页据此暂停状态标识的旋转动效（页面不可见不耗电）。
                HomeScreen(
                  store: _store,
                  visible: _index == 0,
                  onOpenSession: () {
                    if (mounted) setState(() {});
                  },
                ),
                SessionsScreen(
                  store: _store,
                  visible: _index == 1,
                  onOpenSession: () {
                    if (mounted) setState(() {});
                  },
                ),
                SettingsScreen(store: _store, onReconfigure: () async {}),
              ],
            )
          : _unconfiguredBody(context),
      ),
    );
  }

}

/// 首页抽屉：新建会话、工作区、连接入口（仅文字，始终显示）与主导航。
///
/// 「连接」是独立入口而不是主 Tab：点击关抽屉后由 RootScreen push
/// ConnectionProfilesScreen；无活动主机时也显示，用户可进入添加电脑。
class AppDrawer extends StatelessWidget {
  const AppDrawer({
    super.key,
    required this.store,
    required this.selectedIndex,
    required this.onSelect,
    required this.onNewSession,
    required this.onOpenConnections,
    this.onOpenPlugins,
  });

  final AppStore store;
  final int selectedIndex;
  final ValueChanged<int> onSelect;
  final VoidCallback onNewSession;
  final VoidCallback onOpenConnections;

  /// #153：Drawer 一级「插件」入口；为 null 时不渲染（旧调用方/测试不受影响）。
  final VoidCallback? onOpenPlugins;

  @override
  Widget build(BuildContext context) {
    return Drawer(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      child: SafeArea(
        // 整体可滚：320dp/2.0x + 多工作区时，连接与底部设置仍然可达，不靠 Spacer 硬撑。
        child: ListView(
          padding: EdgeInsets.zero,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 20, 20, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'DSH',
                    style: TextStyle(
                      fontSize: 26,
                      fontWeight: FontWeight.w700,
                      fontFamily: 'Georgia',
                    ),
                  ),
                  const SizedBox(height: 12),
                  FilledButton(
                    style: FilledButton.styleFrom(
                      minimumSize: const Size.fromHeight(42),
                    ),
                    onPressed: () {
                      Navigator.of(context).pop();
                      onNewSession();
                    },
                    child: Text(L10n.t('＋ 新建会话', '+ New Session')),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 4),
            // 工作区快速切换（对齐 PC 端 workspace 切换；≥2 个工作区时显示）。
            // 不再嵌套 35% 高 ListView：所有工作区随抽屉一起滚动，避免大字号下
            // 固定高度 + Spacer 把连接/设置挤出屏幕。
            if (store.workspaces.length >= 2) ...[
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 4),
                child: Text(
                  L10n.t('工作区', 'Workspaces'),
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w600,
                    letterSpacing: 0.5,
                    color: DshColors.ink3(context),
                  ),
                ),
              ),
              _workspaceItem(context, null),
              for (final w in store.workspaces) _workspaceItem(context, w),
              const SizedBox(height: 8),
            ],
            _connectionItem(context),
            _drawerItem(context, Icons.home_outlined, L10n.t('首页', 'Home'), 0),
            _drawerItem(
              context,
              Icons.history,
              L10n.t('会话', 'Sessions'),
              1,
            ),
            if (onOpenPlugins != null)
              _drawerAction(
                context,
                Icons.extension_outlined,
                L10n.t('插件', 'Plugins'),
                onOpenPlugins!,
                key: const ValueKey('drawer-plugins'),
                semanticsLabel: L10n.t('插件', 'Plugins'),
              ),
            _drawerItem(
              context,
              Icons.settings_outlined,
              L10n.t('设置', 'Settings'),
              2,
            ),
            Padding(
              padding: const EdgeInsets.all(16),
              child: Text(
                L10n.t(
                  '本机直连 · DeepSeek Harness',
                  'Direct connection · DeepSeek Harness',
                ),
                style: TextStyle(
                  fontSize: 12,
                  color: DshColors.ink3(context),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 「连接」一级入口：与「插件」共用 [_drawerAction]，图标/间距/命中高度与其它
  /// 一级入口一致。动作型入口，不显示选中态。不根据主机/连接状态隐藏
  /// （无主机时也能进入添加页）。
  Widget _connectionItem(BuildContext context) {
    return _drawerAction(
      context,
      Icons.computer_outlined,
      L10n.t('连接', 'Connections'),
      onOpenConnections,
      key: const ValueKey('drawer-connection'),
      semanticsLabel: L10n.t('连接', 'Connections'),
    );
  }

  Widget _drawerItem(
    BuildContext context,
    IconData icon,
    String label,
    int index,
  ) {
    final brand = DshColors.brand(context);
    final brandSoft = DshColors.brandSoft(context);
    final ink2 = DshColors.ink2(context);
    final selected = selectedIndex == index;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 1),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: () {
          Navigator.of(context).pop();
          onSelect(index);
        },
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
          decoration: BoxDecoration(
            color: selected ? brandSoft : null,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Row(
            children: [
              Icon(icon, size: 20, color: selected ? brand : ink2),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 14.5,
                    color: selected ? brand : ink2,
                    fontWeight: selected
                        ? FontWeight.w600
                        : FontWeight.w400,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 非 Tab 的一级入口（如「插件」「连接」）：点击关抽屉后执行动作，不改当前 Tab。
  ///
  /// [semanticsLabel] 非空时包一层 `Semantics`：动作型入口没有可见的选中态，读屏需要
  /// 明确的按钮语义与标签（issue #168）。不传则不包，保持既有调用方行为不变。
  Widget _drawerAction(
    BuildContext context,
    IconData icon,
    String label,
    VoidCallback onTap, {
    Key? key,
    String? semanticsLabel,
  }) {
    final ink2 = DshColors.ink2(context);
    void open() {
      Navigator.of(context).pop();
      onTap();
    }

    final item = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 1),
      child: InkWell(
        key: key,
        borderRadius: BorderRadius.circular(10),
        onTap: open,
        child: Container(
          constraints: const BoxConstraints(minHeight: 44),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
          child: Row(
            children: [
              Icon(icon, size: 20, color: ink2),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 14.5, color: ink2),
                ),
              ),
            ],
          ),
        ),
      ),
    );
    if (semanticsLabel == null) return item;
    return Semantics(
      button: true,
      excludeSemantics: true,
      label: semanticsLabel,
      onTap: open,
      child: item,
    );
  }

  /// 工作区切换项（null = 全部工作区）。
  Widget _workspaceItem(BuildContext context, Map<String, dynamic>? w) {
    final brand = DshColors.brand(context);
    final brandSoft = DshColors.brandSoft(context);
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final isAll = w == null;
    final rawPath = w?['path'];
    final path = rawPath is String ? rawPath : '';
    final hasPath = path.isNotEmpty;
    final rawTitle = w?['title'];
    final title = isAll
        ? L10n.t('全部工作区', 'All Workspaces')
        : (rawTitle is String && rawTitle.isNotEmpty
              ? rawTitle
              : (hasPath ? path : L10n.t('工作区', 'Workspace')));
    // v3.1.1(issue #5)：原始路径做展示，规范化后与 workspacePath（归一存储）匹配
    // GitLab #280：缺/空 path 的条目仍显示标题，但不可选中、不显示对勾。
    final selected = isAll
        ? !store.hasWorkspaceSelection
        : (hasPath &&
              store.hasWorkspaceSelection &&
              store.workspacePath == AppStore.normPath(path));
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 1),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: (!isAll && !hasPath)
            ? null
            : () {
                store.setWorkspace(isAll ? null : path);
                Navigator.of(context).pop();
              },
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          decoration: BoxDecoration(
            color: selected ? brandSoft : null,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Row(
            children: [
              Icon(
                isAll ? Icons.folder_open_outlined : Icons.folder_outlined,
                size: 18,
                color: selected ? brand : ink2,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13.5,
                        color: selected ? brand : ink2,
                        fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                      ),
                    ),
                    if (!isAll && hasPath)
                      Text(
                        path,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 10.5, color: ink3),
                      ),
                  ],
                ),
              ),
              if (selected) Icon(Icons.check, size: 15, color: brand),
            ],
          ),
        ),
      ),
    );
  }
}
