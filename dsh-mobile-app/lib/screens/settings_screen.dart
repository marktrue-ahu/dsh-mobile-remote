// 设置页（对齐网页端 settings screen）：连接/默认配置/账户/显示/关于
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api.dart';
import '../app_icon.dart';
import '../app_icon_switcher.dart';
import '../floating.dart';
import '../git_models.dart';
import '../attention.dart';
import '../keep_alive.dart';
import '../l10n.dart';
import '../local_notifications.dart';
import '../logger.dart';
import '../notify_diag.dart';
import '../models.dart';
import '../plugin_update_resume.dart';
import '../plugin_update_log.dart';
import '../plugin_update_progress.dart';
import '../plugin_update_status.dart';
import '../turn_process.dart';
import '../store.dart';
import '../theme.dart';
import '../toast.dart';
import '../fmt.dart';
import '../update_core.dart';
import '../update_flow.dart';
import '../updater.dart';
import '../version_alignment.dart';
import '../voice_flow.dart';
import '../voice_input.dart';
import '../voice_native.dart';
import '../voice_prefs.dart';
import '../voice_settings.dart';
import '../widgets/voice_input.dart' show
    openSystemVoiceSettingsWithToast,
    recheckVoiceRecognizerWithToast,
    voiceReasonText;
import '../widgets/voice_settings_card.dart';
import 'sheets.dart';
import 'log_sheet.dart';
import 'providers_screen.dart';
import 'host_settings_v2_screen.dart';
import 'usage_screen.dart';

/// issue #116：宿主拒绝后的稳定动作 → 可执行文案（未知动作返回空串，由调用方回退到 reason 文案）。
///
/// 只透传宿主 `error.code`，绝不展示宿主 diagnostic 原文（可能含路径/凭据）。
String pluginUpdateNextActionText(String nextAction, String hostErrorCode) {
  final known = <String, String>{
    'restart-host': L10n.t(
      '另有插件变更待重启，请先重启 DSH 后再试',
      'Another plugin change is waiting for a restart — restart DSH and retry',
    ),
    'version-incompatible': L10n.t(
      '目标版本与当前 DSH 不兼容',
      'The target version is incompatible with this DSH',
    ),
    'invalid-target': L10n.t(
      'DSH 不接受该更新目标（不是可更新插件或版本非法）',
      'DSH rejected the update target (not an updatable plugin or invalid version)',
    ),
    'retry-or-diagnose': L10n.t(
      'DSH 执行更新失败，可重试或查看诊断',
      'DSH failed to apply the update — retry or check diagnostics',
    ),
    'diagnose': L10n.t(
      'DSH 拒绝了更新，请查看诊断',
      'DSH rejected the update — check diagnostics',
    ),
  };
  final text = known[nextAction];
  if (text == null) return '';
  final code = hostErrorCode.trim();
  return code.isEmpty ? text : '$text（$code）';
}

/// 失败原因的稳定码 → 可读文案（未知码原样显示，绝不隐藏）。
///
/// issue #116：宿主拒绝时优先按 `nextAction` 给可执行提示（并附 `hostErrorCode` 原码）；
/// 旧插件没有两个新字段时回退到既有 reason 文案。
String pluginUpdateFailureReasonText(
  String reason, {
  String hostErrorCode = '',
  String nextAction = '',
}) {
  final actionText = pluginUpdateNextActionText(nextAction, hostErrorCode);
  if (actionText.isNotEmpty) return actionText;
  const known = <String, String>{
    'npm-carrier-plugin-identity-mismatch': '载体清单与 NPM 包身份不一致（版本/大小校验失败）',
    'npm-carrier-manifest-unreadable': '载体清单不可读',
    'npm-carrier-extract-failed': '载体解包失败',
    'npm-plugin-tarball-sha256-mismatch': '插件 tarball 字节哈希与载体清单不一致',
    'npm-plugin-content-sha256-mismatch': '插件内容标识与载体清单不一致',
    'npm-packument-content-sha256-mismatch': 'NPM 包内容与载体清单不一致',
    'npm-packument-app-version-mismatch': 'NPM 包 App build 与载体清单不一致',
    'npm-pack-failed': '宿主机 npm pack 下载插件/载体失败',
    'npm-pack-integrity-mismatch': 'npm pack 产物完整性不符（registry 返回异常）',
    'npm-pack-metadata-mismatch': 'npm pack 返回的包版本/完整性不符',
    'npm-pack-tarball-missing': 'npm pack 产物缺失',
    'install-failed': 'pnpm 安装失败',
    'health-check-failed': '新插件健康检查失败，已回滚',
    'rollback-failed': '回滚失败，需要人工处理',
    'restart-unsupported': '宿主形态不支持自动重启',
  };
  return known[reason] != null ? '${known[reason]}（$reason）' : reason;
}

class _PluginUpdateDetailsPanel extends StatefulWidget {
  const _PluginUpdateDetailsPanel({
    super.key,
    required this.checkLines,
    required this.opId,
    required this.client,
    this.transaction,
  });
  final List<String> checkLines;
  final String opId;
  final Api client;
  final PluginTransaction? transaction;
  @override
  State<_PluginUpdateDetailsPanel> createState() =>
      _PluginUpdateDetailsPanelState();
}

class _PluginUpdateDetailsPanelState extends State<_PluginUpdateDetailsPanel> {
  Timer? _timer;
  int _cursor = 0;
  final List<PluginUpdateLogLine> _installLines = [];
  String _phase = '';
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    if (widget.opId.isNotEmpty) {
      _loading = true;
      _poll();
      _timer = Timer.periodic(const Duration(seconds: 3), (_) => _poll());
    }
  }

  Future<void> _poll() async {
    try {
      final data = await widget.client.pluginUpdateLog(
        opId: widget.opId,
        afterSeq: _cursor,
      );
      if (!mounted || !PluginUpdateLog.matchesOperation(data, widget.opId)) {
        return;
      }
      final page = PluginUpdateLog.fromJson(data);
      setState(() {
        _phase = page.phase;
        _installLines.addAll(page.lines.where((line) => line.seq > _cursor));
        if (page.cursor > _cursor) _cursor = page.cursor;
        if (_installLines.length > 400) {
          _installLines.removeRange(0, _installLines.length - 400);
        }
        _loading = false;
      });
      if (const {'settled', 'failed', 'rolled-back'}.contains(page.phase)) {
        _timer?.cancel();
        _timer = null;
      }
    } catch (_) {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  String get _combinedText {
    final lines = <String>[...widget.checkLines];
    if (_installLines.isNotEmpty) {
      lines.add('# 安装详情（宿主 pnpm 输出，已脱敏）');
      lines.addAll(_installLines.map((line) => line.text));
    }
    final reason = widget.transaction?.reason ?? '';
    if (reason.isNotEmpty) {
      final phase = widget.transaction?.phase ?? 'failed';
      lines.add(
        '# 安装结果：$phase · 原因：${pluginUpdateFailureReasonText(reason, hostErrorCode: widget.transaction?.hostErrorCode ?? '', nextAction: widget.transaction?.nextAction ?? '')}',
      );
    }
    return lines.join('\n');
  }

  @override
  Widget build(BuildContext context) {
    final text = _combinedText;
    final summary = widget.opId.isEmpty
        ? L10n.t('最近一次检查', 'Last check')
        : '${L10n.t('操作', 'Operation')}: ${widget.opId} · ${_phase.isEmpty ? L10n.t('等待日志', 'waiting for logs') : _phase}';
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          summary,
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
        ),
        const SizedBox(height: 8),
        ConstrainedBox(
          constraints: const BoxConstraints(maxHeight: 360),
          child: SingleChildScrollView(
            child: SelectableText(
              text.isEmpty
                  ? (_loading
                        ? L10n.t('正在读取…', 'Loading…')
                        : L10n.t('（暂无更新详情）', '(No update details)'))
                  : text,
              style: TextStyle(
                fontSize: 11.5,
                height: 1.6,
                color: DshColors.ink(context),
                fontFamily: 'monospace',
              ),
            ),
          ),
        ),
        const SizedBox(height: 12),
        FilledButton.icon(
          onPressed: text.isEmpty ? null : () => _copy(text),
          icon: const Icon(Icons.copy),
          label: Text(L10n.t('复制', 'Copy')),
        ),
      ],
    );
  }

  Future<void> _copy(String text) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (mounted) showToast(context, L10n.t('已复制', 'Copied'));
  }
}

/// issue #135：环境诊断的中文名与纯文本渲染（从 State 抽出，便于单测）。
///
/// 约束：
/// - 已知 key 只显示本地化名称，不再重复 `中文（key）`；未知 key 原样回退，便于复制排障。
/// - 常用状态值友好化（ok→正常、up-to-date→已是最新、config→配置；npm 源保留）。
/// - 不删版本号/路径/IP/插件名，保留可对照信息。

String diagnosticFormText(Object? form) {
  if (form == 'desktop') return L10n.t('桌面版', 'DSH Desktop');
  if (form == 'cli') return L10n.t('命令行 / 网页', 'CLI / Web');
  if (form == null || '$form'.isEmpty) return L10n.t('未知', 'unknown');
  return '$form';
}

String diagnosticMetricName(String key) {
  switch (key) {
    case 'mobileOnline':
      return L10n.t('手机在线连接', 'Phone connections');
    case 'mobileOldestAgeMs':
      return L10n.t('最旧连接年龄（毫秒）', 'Oldest connection age (ms)');
    case 'mobileOldestIdleMs':
      return L10n.t('最久未写连接（毫秒）', 'Longest idle connection (ms)');
    case 'mobileStalled':
      return L10n.t('停滞连接', 'Stalled connections');
    case 'mobileEvicted':
      return L10n.t('累计驱逐连接', 'Connections evicted');
    case 'mobileRejected':
      return L10n.t('累计拒绝连接', 'Connections rejected');
    case 'agents':
      return L10n.t('运行中 Agent', 'Live agents');
    case 'sessions':
      return L10n.t('会话数', 'Sessions');
    case 'workspaces':
      return L10n.t('工作区数', 'Workspaces');
    case 'pushChannels':
      return L10n.t('推送通道', 'Push channels');
    default:
      return key;
  }
}

String diagnosticItemName(String section, String key) {
  if (section == 'services') {
    switch (key) {
      case 'webServer':
        return L10n.t('网页服务', 'Web server');
      case 'agents':
        return L10n.t('Agent 服务', 'Agents');
      case 'sessions':
        return L10n.t('会话服务', 'Sessions');
      case 'llm':
        return L10n.t('模型服务', 'LLM');
      case 'permissionPresets':
        return L10n.t('权限预设', 'Permission presets');
      case 'agentPresets':
        return L10n.t('Agent 预设', 'Agent presets');
      case 'workspaceRegistry':
        return L10n.t('工作区服务', 'Workspaces');
      case 'approval':
        return L10n.t('审批服务', 'Approval');
      case 'credentials':
        return L10n.t('凭据服务', 'Credentials');
      case 'messageFeedback':
        return L10n.t('消息反馈', 'Message feedback');
      case 'userQuestions':
        return L10n.t('问询服务', 'Questions');
      case 'pluginManager':
        return L10n.t('插件管理（免重启更新）', 'Plugin manager (restart-free)');
      case 'hmr':
        return L10n.t('热更新（HMR）', 'Hot reload (HMR)');
      case 'apiProxy':
        return L10n.t(
          '旧帧桥 apiProxy（0.1.1 内核）',
          'Legacy apiProxy (0.1.1 kernel)',
        );
      default:
        return key;
    }
  }
  switch (key) {
    case 'modelsRpc':
      return L10n.t('模型目录 RPC', 'Model catalog RPC');
    case 'sessionsList':
      return L10n.t('会话列表', 'Session list');
    case 'directories':
      return L10n.t('目录浏览', 'Directory browse');
    case 'workspaces':
      return L10n.t('工作区列表', 'Workspace list');
    case 'notifications':
      return L10n.t('通知中心', 'Notifications');
    case 'actions':
      return L10n.t('动作区', 'Actions');
    case 'approvalMode':
      return L10n.t('审批策略', 'Approval mode');
    case 'remoteEvents':
      return L10n.t('双端审批通道', 'Dual-end channel');
    case 'respondBridge':
      return L10n.t('旧帧桥应答（0.1.1 内核）', 'Legacy respond (0.1.1 kernel)');
    case 'frameBridge':
      return L10n.t('旧帧桥循环（0.1.1 内核）', 'Legacy frame loop (0.1.1 kernel)');
    case 'pendingFrames':
      return L10n.t('挂起待答', 'Pending frames');
    case 'pendingApprovals':
      return L10n.t('待处理审批', 'Pending approvals');
    case 'pendingQuestions':
      return L10n.t('待处理问询', 'Pending questions');
    case 'sseConnections':
      return L10n.t('SSE 连接', 'SSE connections');
    case 'hostCapabilities':
      return L10n.t('宿主能力', 'Host capabilities');
    case 'hostCapabilityReasons':
      return L10n.t('能力降级原因', 'Capability reasons');
    case 'hostGeneration':
      return L10n.t('宿主代际', 'Host generation');
    case 'appAlignment':
      return L10n.t('两端版本对齐', 'App/plugin alignment');
    case 'pluginUpdate':
      return L10n.t('插件更新', 'Plugin update');
    case 'appArtifact':
      return L10n.t('App 分发包', 'App artifact');
    case 'currentRelease':
      return L10n.t('当前发布', 'Current release');
    case 'currentReleaseHealth':
      return L10n.t('当前发布健康', 'Current release health');
    case 'updateTarget':
      return L10n.t('更新目标', 'Update target');
    case 'updateDir':
      return L10n.t('更新目录', 'Update dir');
    default:
      return key;
  }
}

/// 单个稳定状态码/短语的友好文案（未知码原样返回，便于对照日志）。
String diagnosticStatusToken(String token) {
  switch (token) {
    case 'ok':
      return L10n.t('正常', 'OK');
    case 'fail':
    case 'failed':
      return L10n.t('失败', 'failed');
    case 'up-to-date':
      return L10n.t('已是最新', 'up to date');
    case 'outdated':
      return L10n.t('有更新', 'update available');
    case 'config':
      return L10n.t('配置', 'config');
    case 'generated':
      return L10n.t('已生成', 'generated');
    case 'default':
      return L10n.t('默认', 'default');
    case 'npm':
      return 'npm';
    case 'ready':
      return L10n.t('就绪', 'ready');
    case 'not-ready':
      return L10n.t('未就绪', 'not ready');
    case 'missing':
      return L10n.t('缺失', 'missing');
    case 'drift':
      return L10n.t('状态漂移', 'drift');
    case 'unknown':
      return L10n.t('未知', 'unknown');
    case 'none':
      return L10n.t('无', 'none');
    case 'unavailable':
      return L10n.t('不可用', 'unavailable');
    case 'idle':
      return L10n.t('空闲', 'idle');
    case 'stalled':
      return L10n.t('停滞', 'stalled');
    case 'legacy':
      return L10n.t('旧代', 'legacy');
    case 'controlArg':
      return L10n.t('控制参数', 'control arg');
    case 'legacyArg':
      return L10n.t('旧参数', 'legacy arg');
    case 'get':
      return L10n.t('读取', 'get');
    case 'describe':
      return L10n.t('描述', 'describe');
    case 'sessionId':
      return L10n.t('按会话', 'sessionId');
    case 'agent':
      return L10n.t('按 Agent', 'agent');
    case 'createPeer':
      return L10n.t('进程内 Peer', 'in-process Peer');
    case 'operatorPeer':
      return L10n.t('网关 Peer', 'gateway Peer');
    case 'descendants':
      return L10n.t('后代目录', 'descendants');
    case 'children':
      return L10n.t('子会话', 'children');
    case 'user':
      return L10n.t('用户中断', 'user');
    case 'parent':
      return L10n.t('父级中断', 'parent');
    case 'both':
      return L10n.t('双端同卡，先答生效', 'both ends, first answer wins');
    case 'mobile':
      return L10n.t('手机在线独占', 'phone-exclusive while online');
    case 'desktop':
      return L10n.t('仅桌面 GUI', 'desktop GUI only');
    default:
      return token;
  }
}

/// 状态字符串友好化：**只做确切 token 映射**。
///
/// 路径/URL/版本/任意 unknown 字符串原样返回。禁止对任意字符串做逐词替换——
/// 那会把 `/home/u/config/npm` 改成 `/home/u/配置/npm`、把 `https://host/ready`
/// 改成 `https://host/就绪`，破坏可复制排障（review P2）。
String diagnosticStatusText(String value) => diagnosticStatusToken(value);

/// 允许做状态友好化的顶层 check key 白名单（其余 key 的值一律原样）。
const Set<String> _diagStatusStringKeys = {'currentReleaseHealth'};

/// 单条 check 值渲染：仅白名单字段/语义化格式做翻译；Map 按明确子 key 白名单；
/// 未知 key/value 原样保留。
String diagnosticCheckValueText(String key, Object? value) {
  if (value is Map) {
    final parts = <String>[];
    value.forEach((k, v) {
      parts.add('$k: ${_diagnosticNestedValueText(key, '$k', v)}');
    });
    return '{${parts.join(', ')}}';
  }
  if (value is Iterable) {
    return '[${value.map(diagnosticValueText).join(', ')}]';
  }
  if (value is String) return _diagnosticCheckString(key, value);
  return '$value';
}

String _diagnosticCheckString(String key, String value) {
  if (key == 'sseConnections') {
    // 服务端摘要已是中文，只替换独立词 stalled；数字/路径/URL 不碰。
    return value.replaceAll(
      RegExp(r'(?<![A-Za-z-])stalled(?![A-Za-z-])'),
      L10n.t('停滞', 'stalled'),
    );
  }
  if (key == 'currentRelease') {
    if (value.startsWith('current ')) {
      return '${L10n.t('当前', 'current')} ${value.substring(8)}';
    }
    return diagnosticStatusToken(value);
  }
  if (key == 'updateTarget') {
    if (value.startsWith('target ')) {
      return '${L10n.t('目标', 'target')} ${value.substring(7)}';
    }
    return diagnosticStatusToken(value);
  }
  if (key == 'appArtifact' || key == 'updateDir') {
    final pair = RegExp(r'^([a-z][a-z-]*)\(([^()]*)\)$').firstMatch(value);
    if (pair != null) {
      return '${diagnosticStatusToken(pair.group(1)!)}（${diagnosticStatusToken(pair.group(2)!)}）';
    }
    return diagnosticStatusToken(value);
  }
  if (key.startsWith('push:')) {
    final prefix = RegExp(r'^(ok|fail|idle)(?=\s|$)').firstMatch(value);
    if (prefix != null) {
      return '${diagnosticStatusToken(prefix.group(1)!)}${value.substring(prefix.end)}';
    }
    return value;
  }
  if (_diagStatusStringKeys.contains(key)) {
    return diagnosticStatusToken(value);
  }
  return value;
}

String _diagnosticNestedValueText(
  String parentKey,
  String childKey,
  Object? value,
) {
  if (value is Map || value is Iterable) return diagnosticValueText(value);
  if (value is! String) return '$value';
  // 明确白名单：只有这些父/子字段的值是稳定状态码。
  switch (parentKey) {
    case 'hostCapabilities':
    case 'hostCapabilityReasons':
    case 'hostGeneration':
      return diagnosticStatusToken(value);
    case 'appAlignment':
      return (childKey == 'state' || childKey == 'reason')
          ? diagnosticStatusToken(value)
          : value;
    case 'pluginUpdate':
      return (childKey == 'state' || childKey == 'installShape')
          ? diagnosticStatusToken(value)
          : value;
    default:
      return value;
  }
}

/// 仅保留结构的通用值渲染（**不做任何状态词替换**）；未知/任意字符串原样。
String diagnosticValueText(Object? value) {
  if (value is Map) {
    final parts = <String>[];
    value.forEach((k, v) {
      parts.add('$k: ${diagnosticValueText(v)}');
    });
    return '{${parts.join(', ')}}';
  }
  if (value is Iterable) {
    return '[${value.map(diagnosticValueText).join(', ')}]';
  }
  return '$value';
}

/// 环境诊断纯文本（设置页「环境诊断」与复制按钮共用）。
String buildDiagnosticsText(Map<String, dynamic>? d) {
  if (d == null) return L10n.t('检测失败', 'Check failed');
  final buf = StringBuffer();
  final runtime = d['runtime'] as Map<String, dynamic>? ?? {};
  final formText = diagnosticFormText(runtime['form']);
  buf.writeln(
    '${L10n.t('运行形态: ', 'Mode: ')}$formText${runtime['authEnabled'] == true ? L10n.t(' · 口令已启用', ' · auth on') : L10n.t(' · 口令未启用', ' · auth off')}',
  );
  buf.writeln(
    '${L10n.t('监听: ', 'Listen: ')}${runtime['host']}:${runtime['port']}',
  );
  buf.writeln('${L10n.t('进程目录: ', 'CWD: ')}${runtime['cwd']}');
  final metrics = runtime['metrics'] as Map<String, dynamic>?;
  if (metrics != null && metrics.isNotEmpty) {
    buf.writeln();
    buf.writeln(L10n.t('实时指标:', 'Live metrics:'));
    metrics.forEach((k, v) {
      buf.writeln('  • ${diagnosticMetricName(k)} = $v');
    });
  }
  buf.writeln();
  final services = d['services'] as Map<String, dynamic>? ?? {};
  buf.writeln(L10n.t('服务:', 'Services:'));
  services.forEach((k, v) {
    buf.writeln(
      '  ${v == true ? '✅' : '❌'} ${diagnosticItemName('services', k)}',
    );
  });
  buf.writeln();
  final checks = d['checks'] as Map<String, dynamic>? ?? {};
  buf.writeln(L10n.t('端点实测:', 'Endpoint checks:'));
  checks.forEach((k, v) {
    final shown = diagnosticItemName('checks', k);
    if (k == 'approvalMode') {
      final m = v == 'both'
          ? L10n.t('双端同卡，先答生效', 'both ends, first answer wins')
          : v == 'mobile'
          ? L10n.t('手机在线独占', 'phone-exclusive while online')
          : v == 'desktop'
          ? L10n.t('仅桌面 GUI', 'desktop GUI only')
          : '${v ?? '?'}';
      buf.writeln('  ℹ $shown：$m');
    } else if (v == true) {
      buf.writeln('  ✅ $shown');
    } else if (v == false) {
      buf.writeln('  ❌ $shown');
    } else if (v is num) {
      buf.writeln(
        '  ${v == 0 ? '✅' : '⚠'} $shown = $v${v == 0 ? '' : L10n.t('（有审批/问询待处理）', ' (approval/question pending)')}',
      );
    } else {
      buf.writeln('  ℹ $shown = ${diagnosticCheckValueText(k, v)}');
    }
  });
  final notes = d['notes'] as List? ?? [];
  if (notes.isNotEmpty) {
    buf.writeln();
    buf.writeln(L10n.t('备注:', 'Notes:'));
    for (final n in notes) {
      buf.writeln('  • $n');
    }
  }
  final plugin = d['plugin'] as Map<String, dynamic>? ?? {};
  buf.writeln();
  buf.writeln(
    '${L10n.t('插件: ', 'Plugin: ')}${plugin['name']} v${plugin['version']}',
  );
  return buf.toString();
}

class SettingsScreen extends StatefulWidget {
  final AppStore store;
  final Future<void> Function() onReconfigure;
  final Duration pluginCheckTotalTimeout;

  /// GitLab #190：语音方式设置的能力来源（测试注入假实现；生产用原生通道）。
  final VoicePlatform? voicePlatform;
  final VoicePrefs? voicePrefs;

  const SettingsScreen({
    super.key,
    required this.store,
    required this.onReconfigure,
    this.pluginCheckTotalTimeout = const Duration(seconds: 35),
    this.voicePlatform,
    this.voicePrefs,
  });

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen>
    with SingleTickerProviderStateMixin {
  static int _lastTabIndex = 0;
  late final TabController _tabController;
  int _tabIndex = 0;

  UsageSnapshot? _usage;
  String? _usageError; // partial | outdated | failed；build 时再翻译
  bool _usageBusy = false; // 用量与额度刷新中
  bool _alertShown = false; // 本次会话内余额预警已提示过
  Map<String, dynamic>? _diag;
  bool _diagLoaded = false;
  String _diagTime = '';
  String _appVersion = ''; // App 自身版本（package_info_plus，构建时打包）
  bool _bubbleOn = false; // 悬浮球开关状态（与服务实际运行状态同步）
  bool _updateFlowBusy = false;
  bool _pluginCheckRunning = false;
  String? _pendingPluginCheckId; // 超时保留的 checkId，供“继续检查”
  String? _settingsSessionId;
  bool _keepAliveOn = false; // 后台保活（常驻通知）开关，默认关
  Timer? _diagTimer; // 设置页打开时每 5s 刷新原生轮询状态

  // GitLab #190：语音识别方式（唯一入口；与语音面板同一份偏好/能力投影）。
  VoiceFlow? _voiceFlow;
  bool _voiceCloudConsentGiven = false;
  bool _voiceSettingsLoading = true;

  /// GitLab #217：语音 flow 当前绑定的连接身份/连接状态快照。
  ///
  /// 身份（profileId/hostId/连接代/地址+口令）变化即重绑刷新；`offline/connecting
  /// → connected` 也补一次（首次连上/断链重连后宿主投影才可读）。
  String _voiceConnectionKey = '';
  String _voiceConnState = '';

  /// 已提示过「进行中，结束后自动刷新」的身份；避免反复 toast。
  String _voiceDeferredNoticeKey = '';

  /// flow.init() 是否已完成（完成前不做重绑，避免和 init 的首次拉取重复/交错）。
  bool _voiceFlowReady = false;

  // 插件更新进度：只在更新进行中轮询，终态后保留结果卡片。
  Timer? _progressTimer;
  String _progressOpId = '';
  String _progressStage = '';
  String _progressLine = '';
  int _progressCursor = 0;
  String _lastProgressPhase = '';
  DateTime? _progressTerminalAt;
  bool _releaseReadyAnnounced = false;

  @override
  void initState() {
    super.initState();
    _tabIndex = _lastTabIndex.clamp(0, 3);
    _tabController = TabController(
      length: 4,
      vsync: this,
      initialIndex: _tabIndex,
    )..addListener(_onTabChanged);
    _refreshUsage();
    _loadAppVersion();
    _initBubbleState();
    _initKeepAliveState();
    // 连接状态等 store 变化实时刷新（修复：旧版离开页面重进才能看到状态更新）
    widget.store.addListener(_onStoreChanged);
    _syncUpdateProgressWatcher();
    unawaited(_initVoiceSettings());
  }

  /// GitLab #190：设置页的语音方式 flow（与 ChatScreen 各建一个实例，共享同一份
  /// VoicePrefs 偏好；方式变更通过 VoicePrefs.methodRevision 双向同步）。
  Future<void> _initVoiceSettings() async {
    final api = widget.store.api;
    // GitLab #217：记下建 flow 时的连接身份，随后的 store 通知据此判定是否换主机。
    _voiceConnectionKey = VoiceFlow.connectionKeyOf(api);
    _voiceConnState = widget.store.connState;
    final flow = VoiceFlow(
      api: api,
      platform: widget.voicePlatform ?? const MethodChannelVoicePlatform(),
      prefs: widget.voicePrefs ?? const VoicePrefs(),
    );
    // 立即持有引用：init 尚未完成时页面被销毁，dispose 也能取消能力探测定时器。
    _voiceFlow = flow;
    try {
      await flow.init();
      _voiceCloudConsentGiven = await flow.cloudConsentGiven();
    } catch (_) {
      // 能力/偏好读取失败：保留卡片但显示 fail-closed 状态，文字输入不受影响。
    }
    if (!mounted) {
      if (identical(_voiceFlow, flow)) _voiceFlow = null;
      flow.dispose();
      return;
    }
    // init 期间也可能已经换了主机/连上：补一次自动刷新，避免停在启动时的快照。
    _voiceFlowReady = true;
    _syncVoiceConnection();
    setState(() => _voiceSettingsLoading = false);
  }

  /// GitLab #217：连接身份/连接状态变化 → 让语音 flow 重绑并刷新宿主相关状态。
  void _syncVoiceConnection() {
    final flow = _voiceFlow;
    if (flow == null || !_voiceFlowReady) return;
    final api = widget.store.api;
    final key = VoiceFlow.connectionKeyOf(api);
    final conn = widget.store.connState;
    final identityChanged = key != _voiceConnectionKey;
    final reconnected = conn == 'connected' && _voiceConnState != 'connected';
    _voiceConnectionKey = key;
    _voiceConnState = conn;
    if (!identityChanged && !reconnected) return;
    unawaited(_refreshVoiceForConnection(api));
  }

  Future<void> _refreshVoiceForConnection(Api api) async {
    final flow = _voiceFlow;
    if (flow == null) return;
    final applied = await flow.rebindApi(api);
    if (!mounted) return;
    if (!applied) {
      // 另一次刷新正在进行：它收尾时会自动补上最新连接，不重复提示。
      if (flow.phase == VoiceUiPhase.idle) return;
      // 录音/识别/准备进行中：不打断会话，结束后自动补刷新（轻提示一次）。
      final key = VoiceFlow.connectionKeyOf(api);
      if (_voiceDeferredNoticeKey == key) return;
      _voiceDeferredNoticeKey = key;
      showToast(
        context,
        L10n.t(
          '正在录音/识别，结束后会自动刷新语音状态。',
          'Recording or recognizing; voice settings refresh when it finishes.',
        ),
      );
      return;
    }
    _voiceDeferredNoticeKey = '';
    final consent = await flow.cloudConsentGiven();
    if (!mounted) return;
    setState(() => _voiceCloudConsentGiven = consent);
  }

  Future<void> _refreshVoiceSettings() async {
    final flow = _voiceFlow;
    if (flow == null) return;
    await flow.refreshSystemCapability();
    // GitLab #192：手动刷新/进入设置时必须现取（忽略失败退避窗口）。
    await flow.refreshCatalog(force: true);
    final consent = await flow.cloudConsentGiven();
    if (!mounted) return;
    setState(() => _voiceCloudConsentGiven = consent);
  }

  /// GitLab #193：手动「重新检测」系统识别预检（毫秒级；结果用 toast 回报）。
  Future<void> _recheckVoiceRecognizer() async {
    final flow = _voiceFlow;
    if (flow == null) return;
    await recheckVoiceRecognizerWithToast(context, flow);
  }

  /// GitLab #193：打开系统语音输入设置；没有该入口时退化为文字指引（不假装已打开）。
  Future<void> _openSystemVoiceSettings() async {
    final flow = _voiceFlow;
    if (flow == null) return;
    await openSystemVoiceSettingsWithToast(context, flow);
  }

  Future<void> _selectVoiceMethod(VoiceMethod method) async {
    final flow = _voiceFlow;
    if (flow == null) return;
    final changed = await flow.chooseMethod(method);
    if (!mounted) return;
    if (!changed) {
      showToast(
        context,
        L10n.t(
          '当前状态不允许切换语音识别方式，请先结束录音/识别。',
          'Cannot switch voice recognition method right now; finish recording or recognition first.',
        ),
      );
      return;
    }
    showToast(
      context,
      L10n.t(
        '已切换为「${voiceMethodTitle(method)}」，立即生效并记住。',
        'Switched to "${voiceMethodTitle(method)}"; applied immediately and remembered.',
      ),
    );
    // GitLab #193：目标方式不可用时立刻展示它的现有引导（不静默失败、不自动换回）。
    if (flow.capsFor(method) == VoiceAvailability.unavailable) {
      final guidance = switch (method) {
        VoiceMethod.system =>
          voiceSystemUnavailableText(flow.systemCapability.recognizerStatus),
        VoiceMethod.hostLocal =>
          voiceHostLocalStateText(voiceHostLocalStateOf(flow.capabilities)),
        VoiceMethod.deepSeekCloud =>
          flow.capabilities.providerOf(method)?.configured == false
              ? voiceReasonText(VoiceReason.credentialsMissing)
              : voiceReasonText(VoiceReason.methodUnavailable),
      };
      showToast(
        context,
        L10n.t(
          '但该方法当前不可用：$guidance',
          'That method is currently unavailable: $guidance',
        ),
      );
    }
  }

  Future<void> _initBubbleState() async {
    final on = await Floating.isRunning();
    // 互斥兜底（build 31）：设置页在 IndexedStack 里随 App 启动就 initState，
    // 保活开着时不能按残留的旧偏好把宠物拉回来。
    final prefs = await SharedPreferences.getInstance();
    final keepAliveOn = prefs.getBool(BackgroundKeepAlive.prefKey) ?? false;
    if (keepAliveOn && widget.store.floatingEnabled) {
      await widget.store.setFloatingEnabled(false); // 纠正偏好，下次启动不再冲突
    }
    final want = keepAliveOn ? false : widget.store.floatingEnabled;
    final canOverlay = await Floating.canDrawOverlay();
    // v2.7.2：偏好是开但服务没跑（清理后台/重启后）→ 自动拉起，开关保持开
    if (want && !on && canOverlay) {
      await Floating.setPetConfig(
        height: widget.store.petHeight,
        reducedMotion: widget.store.petReducedMotion,
        edgeHide: widget.store.petEdgeHide,
        hideInApp: widget.store.petHideInApp,
      );
      await Floating.start();
      unawaited(
        Floating.setBalanceAlert(
          widget.store.balanceAlert,
          widget.store.balanceThreshold,
        ),
      );
    }
    // v2.7.2 review(M7)：权限被撤销时开关显示关（此前 want||on 会假开——球实际不在）
    if (mounted) setState(() => _bubbleOn = on || (want && canOverlay));
  }

  /// 桌面宠物开关：打开需悬浮窗权限（未授权 → 居中弹窗引导），关闭即停止服务。
  /// 读取后台保活开关（默认关）。
  Future<void> _initKeepAliveState() async {
    final prefs = await SharedPreferences.getInstance();
    final on = prefs.getBool(BackgroundKeepAlive.prefKey) ?? false;
    if (!mounted) return;
    setState(() => _keepAliveOn = on);
    // 开关是"开"但服务没跑（冷启动时 Activity 尚未 resumed、或被系统杀过）：
    // 设置页在前台，这里补一次启动，失败把原因显示出来。
    if (on && !BackgroundKeepAlive.instance.running) {
      final ok = await BackgroundKeepAlive.instance.setEnabled(
        true,
        appVisible: true,
      );
      NotifyDiag.keepAliveRunning = ok;
      AppLog.instance.log(
        '保活：设置页补启动 → $ok（${BackgroundKeepAlive.instance.lastError ?? "无错误"}）',
      );
      if (mounted) setState(() {});
    }
    // 读一次原生状态（服务是否真在跑、跑了多久），并每 5 秒刷新，便于现场观察。
    await BackgroundKeepAlive.instance.refreshStatus();
    if (mounted) setState(() {});
    _diagTimer?.cancel();
    _diagTimer = Timer.periodic(const Duration(seconds: 5), (_) async {
      await BackgroundKeepAlive.instance.refreshStatus();
      if (mounted) setState(() {});
    });
  }

  /// 后台保活开关：与桌面宠物互斥（同时开会有两条常驻通知）。
  Future<void> _toggleKeepAlive(bool v) async {
    if (v) {
      // 评审 P1-4：通知权限被拒时服务能跑但提醒看不见，插件还会误判"在线"。
      // 先把权限要到，拿不到就不启动，并说明原因。
      final granted = await LocalNotifier.instance.ensurePermission();
      if (!granted) {
        if (!mounted) return;
        setState(() => _keepAliveOn = false);
        showToast(
          context,
          L10n.t(
            '需要通知权限才能后台提醒，请在系统设置中允许',
            'Notification permission is required for background alerts',
          ),
        );
        return;
      }
      if (_bubbleOn) {
        // 互斥：先停掉宠物服务（它会自己管理前台服务与 SSE）。
        await Floating.stop();
        // 持久化也要一起改，否则重启后 restoreFloating() 会按旧偏好把宠物拉回来。
        await widget.store.setFloatingEnabled(false);
        if (!mounted) return;
        setState(() => _bubbleOn = false);
        showToast(
          context,
          L10n.t(
            '已关闭桌面宠物（两者互斥）',
            'Desktop pet turned off (mutually exclusive)',
          ),
        );
      }
    }
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(BackgroundKeepAlive.prefKey, v);
    final ok = await BackgroundKeepAlive.instance.setEnabled(
      v,
      appVisible: true,
    );
    if (!mounted) return;
    setState(() => _keepAliveOn = v);
    if (v && !ok) {
      // 失败就把开关退回去：之前是"点了开着、实际没跑"，用户无从判断。
      await prefs.setBool(BackgroundKeepAlive.prefKey, false);
      if (!mounted) return;
      setState(() => _keepAliveOn = false);
      showToast(
        context,
        '${L10n.t('启动失败：', 'Start failed: ')}'
        '${BackgroundKeepAlive.instance.lastError ?? L10n.t('请回到前台后再试', 'try again in the foreground')}',
      );
    }
  }

  Future<void> _toggleBubble(bool v) async {
    if (v) {
      // 互斥的另一半（评审 P1-7）：开宠物要先停保活，否则两条常驻通知并存。
      if (_keepAliveOn) {
        await BackgroundKeepAlive.instance.setEnabled(false, appVisible: true);
        final prefs = await SharedPreferences.getInstance();
        await prefs.setBool(BackgroundKeepAlive.prefKey, false);
        if (mounted) {
          setState(() => _keepAliveOn = false);
          showToast(
            context,
            L10n.t(
              '已关闭后台提醒（两者互斥）',
              'Background alerts turned off (mutually exclusive)',
            ),
          );
        }
      }
      final ok = await Floating.canDrawOverlay();
      if (!ok) {
        if (!mounted) return;
        final go = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: Text(L10n.t('需要悬浮窗权限', 'Overlay permission needed')),
            content: Text(
              L10n.t(
                '开启桌面宠物需要在系统设置中允许「显示在其他应用上层」。\n点击【去开启】跳转系统设置。',
                'The desktop pet needs the "display over other apps" permission.\nTap Open Settings to grant it.',
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(false),
                child: Text(L10n.t('取消', 'Cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.of(ctx).pop(true),
                child: Text(L10n.t('去开启', 'Open Settings')),
              ),
            ],
          ),
        );
        if (go == true) {
          await Floating.openOverlaySettings();
        }
        return; // 授权后由用户重新打开开关（或重进页面状态同步）
      }
      try {
        await Floating.setPetConfig(
          height: widget.store.petHeight,
          reducedMotion: widget.store.petReducedMotion,
          edgeHide: widget.store.petEdgeHide,
          hideInApp: widget.store.petHideInApp,
        );
        await Floating.start();
      } catch (e) {
        if (mounted) {
          setState(() => _bubbleOn = false);
          showToast(context, '${L10n.t('桌面宠物启动失败：', 'Pet start failed: ')}$e');
        }
        return;
      }
      await widget.store.setFloatingEnabled(true); // v2.7.2：持久化开关（await 确保落盘）
      if (mounted) setState(() => _bubbleOn = true);
    } else {
      await Floating.stop();
      await widget.store.setFloatingEnabled(false); // v2.7.2：持久化开关
      if (mounted) setState(() => _bubbleOn = false);
    }
  }

  @override
  void dispose() {
    _tabController.removeListener(_onTabChanged);
    _tabController.dispose();
    _diagTimer?.cancel();
    _progressTimer?.cancel();
    _voiceFlowReady = false;
    _voiceFlow?.dispose();
    _voiceFlow = null;
    widget.store.removeListener(_onStoreChanged);
    super.dispose();
  }

  void _onTabChanged() {
    if (_tabController.indexIsChanging) return;
    final next = _tabController.index;
    if (next == _tabIndex) return;
    setState(() => _tabIndex = next);
    _lastTabIndex = next;
    // GitLab #190：进入「对话」时刷新语音能力（设置页在 IndexedStack 里常驻，
    // 连接建立/宿主状态变化后需要现取一次，不能拿启动时的 fail-closed 快照）。
    if (next == 0) unawaited(_refreshVoiceSettings());
  }

  void _onStoreChanged() {
    _syncUpdateProgressWatcher();
    // GitLab #217：切主机/重连后自动重绑并刷新语音状态（不要求用户手动「刷新状态」）。
    _syncVoiceConnection();
    if (mounted) setState(() {});
  }

  /// 宿主事务或本地接续记录仍在进行时，每 2 秒刷新一次状态与最新日志。
  bool _updateInFlight() {
    final store = widget.store;
    final tx = store.api.pluginUpdate.transaction;
    if (tx != null &&
        !tx.rolledBack &&
        !const {'settled', 'failed', 'rolled-back'}.contains(tx.phase)) {
      return true;
    }
    final journal = store.pluginUpdateJournal;
    if (journal != null &&
        !journal.isPreparationPhase &&
        const {
          UpdatePhase.pluginPending,
          UpdatePhase.pluginConfirmed,
          UpdatePhase.appPending,
        }.contains(journal.phase)) {
      return true;
    }
    // 插件已 settled，但宿主的固定 App 发布（载体导入）还没就绪：继续轮询等它可用。
    return _awaitingHostRelease(store);
  }

  /// 宿主的固定 App 发布是否已可用（App 更新门禁真正需要的状态）。
  bool _hostReleaseReady(AppStore store) {
    final release =
        store.hostReleasePointer?.release ?? store.api.currentRelease?.release;
    if (release == null) return false;
    if (release.plugin.contentSha256 != store.api.pluginContentSha256) {
      return false;
    }
    final artifact = store.api.appArtifact;
    return artifact == null || artifact.ok;
  }

  /// 事务已成功 settled，但载体/发布尚未可读（刚重启后导入需要一点时间）。
  bool _awaitingHostRelease(AppStore store) {
    final tx = store.api.pluginUpdate.transaction;
    if (tx == null ||
        tx.phase != 'settled' ||
        tx.rolledBack ||
        tx.resultOk == false) {
      return false;
    }
    if (_hostReleaseReady(store)) return false;
    final at = _progressTerminalAt;
    return at != null &&
        DateTime.now().toUtc().difference(at) < const Duration(seconds: 30);
  }

  void _syncUpdateProgressWatcher() {
    final active = _updateInFlight();
    if (active && _progressTimer == null) {
      _progressTimer = Timer.periodic(
        const Duration(seconds: 2),
        (_) => unawaited(_pollUpdateProgress()),
      );
      unawaited(_pollUpdateProgress());
    } else if (!active && _progressTimer != null) {
      _progressTimer?.cancel();
      _progressTimer = null;
    }
  }

  Future<void> _pollUpdateProgress() async {
    if (!mounted) return;
    final store = widget.store;
    try {
      // 用完整 bootstrap（不是只吸收更新字段）：这样会触发 store 的接续回调，
      // 手机端由本次更新产生的 journal 能在卡片完成时同步推进，而不是等首页刷新。
      final epoch = store.api.connectionEpoch;
      final identity = store.api.connectionIdentity;
      final data = await store.api.getJson('/api/bootstrap');
      store.api.absorbBootstrapIfCurrent(
        data,
        epoch: epoch,
        identity: identity,
      );
    } catch (_) {
      // 宿主重启期间会短暂失败：保留旧状态，等下一次轮询。
    }
    final tx = store.api.pluginUpdate.transaction;
    final journal = store.pluginUpdateJournal;
    final opId = tx?.opId ?? journal?.opId ?? '';
    if (opId.isNotEmpty && opId != _progressOpId) {
      _progressOpId = opId;
      _progressCursor = 0;
      _progressStage = '';
      _progressLine = '';
      _lastProgressPhase = '';
      _progressTerminalAt = null;
      _releaseReadyAnnounced = false;
    }
    if (opId.isNotEmpty) {
      try {
        final page = await store.api.pluginUpdateLog(
          opId: opId,
          afterSeq: _progressCursor,
        );
        if (PluginUpdateLog.matchesOperation(page, opId)) {
          final log = PluginUpdateLog.fromJson(page);
          if (log.cursor > _progressCursor) _progressCursor = log.cursor;
          if (log.lines.isNotEmpty) {
            final last = log.lines.last;
            if (last.stage.isNotEmpty) _progressStage = last.stage;
            if (last.text.isNotEmpty) _progressLine = last.text;
          }
        }
      } catch (_) {}
    }
    if (!mounted) return;
    if (tx != null &&
        tx.phase == 'settled' &&
        !tx.rolledBack &&
        tx.resultOk != false) {
      _progressTerminalAt ??= DateTime.now().toUtc();
    } else if (tx != null && (tx.phase == 'failed' || tx.rolledBack)) {
      _progressTerminalAt = null;
    }
    _syncUpdateProgressWatcher();
    setState(() {});
    _announceProgressTransition(tx);
    if (_progressTerminalAt != null &&
        !_releaseReadyAnnounced &&
        _hostReleaseReady(store)) {
      _releaseReadyAnnounced = true;
      showToast(
        context,
        L10n.t(
          '电脑端发布已就绪，可直接检查 App 更新',
          'Host release is ready — you can check app updates now',
        ),
      );
    }
  }

  void _announceProgressTransition(PluginTransaction? tx) {
    if (tx == null) return;
    final previous = _lastProgressPhase;
    _lastProgressPhase = tx.phase;
    if (previous.isEmpty || previous == tx.phase) return;
    final progress = PluginUpdateProgressView.describe(
      phase: tx.phase,
      rolledBack: tx.rolledBack,
      resultOk: tx.resultOk,
    );
    if (!progress.terminal) return;
    if (progress.failed) {
      showToast(
        context,
        '${L10n.t('插件更新失败：', 'Plugin update failed: ')}${pluginUpdateFailureReasonText(tx.reason ?? 'unknown', hostErrorCode: tx.hostErrorCode, nextAction: tx.nextAction)}',
      );
    } else {
      showToast(
        context,
        L10n.t(
          '插件更新完成（v${tx.targetVersion}）',
          'Plugin update completed (v${tx.targetVersion})',
        ),
      );
    }
  }

  static String _formatElapsed(Duration duration) {
    final seconds = duration.inSeconds.clamp(0, 86400);
    if (seconds < 60) return '${seconds}s';
    return '${seconds ~/ 60}m${seconds % 60}s';
  }

  /// 更新进度卡片：阶段时间线 + 当前阶段/用时 + 最新一行输出 + 失败原因。
  Widget _updateProgressCard(AppStore store) {
    final tx = store.api.pluginUpdate.transaction;
    final journal = store.pluginUpdateJournal;
    if (tx == null && journal == null) {
      // 只有检查结果（没有更新事务）：仍给一个可打开详情的紧凑卡片。
      final status = store.api.pluginUpdate;
      final brand = DshColors.brand(context);
      final ink3 = DshColors.ink3(context);
      final danger = DshColors.danger(context);
      final lineColor = DshColors.line(context);
      final upToDate = status.upToDate;
      final failureReason = upToDate
          ? ''
          : (status.reason.isEmpty
                ? '检查暂不可用'
                : pluginUpdateFailureReasonText(
                    status.reason,
                    hostErrorCode: status.hostErrorCode,
                    nextAction: status.nextAction,
                  ));
      final detail = status.checkLog.isNotEmpty
          ? status.checkLog.last
          : failureReason;
      return Container(
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: upToDate ? lineColor : danger, width: 1),
        ),
        child: Row(
          children: [
            Icon(
              upToDate ? Icons.check_circle_outline : Icons.error_outline,
              size: 16,
              color: upToDate ? brand : danger,
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    upToDate ? '最近一次插件更新检查：已是最新' : '最近一次插件更新检查：不可用',
                    style: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                      color: upToDate ? null : danger,
                    ),
                  ),
                  if (detail.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Text(
                        detail,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 10.5,
                          fontFamily: 'monospace',
                          color: upToDate ? ink3 : danger,
                        ),
                      ),
                    ),
                ],
              ),
            ),
            TextButton(
              onPressed: _openPluginUpdateDetails,
              child: Text(
                L10n.t('详情 ▸', 'Details ▸'),
                style: const TextStyle(fontSize: 12),
              ),
            ),
          ],
        ),
      );
    }
    final brand = DshColors.brand(context);
    final ink3 = DshColors.ink3(context);
    final danger = DshColors.danger(context);
    final lineColor = DshColors.line(context);

    PluginUpdateProgressView progress;
    String title;
    String? failureReason;
    DateTime? startedAt;
    String targetVersion = '';
    String appBuild = '';
    if (tx != null) {
      progress = PluginUpdateProgressView.describe(
        phase: tx.phase,
        rolledBack: tx.rolledBack,
        resultOk: tx.resultOk,
        logStage: _progressStage.isEmpty ? null : _progressStage,
      );
      startedAt = tx.startedAt;
      targetVersion = tx.targetVersion;
      appBuild = tx.targetAppVersion;
      if (progress.failed) {
        failureReason = pluginUpdateFailureReasonText(
          tx.reason ?? 'unknown',
          hostErrorCode: tx.hostErrorCode,
          nextAction: tx.nextAction,
        );
      }
      final awaitingRelease =
          tx.phase == 'settled' &&
          !tx.rolledBack &&
          tx.resultOk != false &&
          !_hostReleaseReady(store);
      if (awaitingRelease) {
        progress = const PluginUpdateProgressView(
          step: 5,
          stageText: '准备 App 发布',
          terminal: false,
          failed: false,
        );
        title = '插件更新完成，等待电脑端发布就绪…';
      } else {
        title = progress.terminal
            ? (progress.failed ? '最近一次插件更新：失败' : '最近一次插件更新：完成')
            : progress.stageText;
      }
    } else {
      final phase = journal!.phase;
      if (phase == UpdatePhase.pluginPending) {
        progress = const PluginUpdateProgressView(
          step: 2,
          stageText: '等待电脑端确认并安装',
          terminal: false,
          failed: false,
        );
        title = '等待电脑端确认并安装';
      } else if (phase == UpdatePhase.pluginConfirmed) {
        progress = const PluginUpdateProgressView(
          step: 4,
          stageText: '插件已更新，正在确定 App 目标',
          terminal: false,
          failed: false,
        );
        title = '插件已更新，正在确定 App 目标';
      } else if (phase == UpdatePhase.appPending) {
        progress = const PluginUpdateProgressView(
          step: 5,
          stageText: '等待安装/核验 App',
          terminal: false,
          failed: false,
        );
        title = '等待安装/核验 App';
      } else if (phase == UpdatePhase.pluginRetry) {
        progress = const PluginUpdateProgressView(
          step: 4,
          stageText: '上次更新未确认',
          terminal: true,
          failed: true,
        );
        title = '上次更新未确认';
        failureReason = '可重试，或取消并重新检查';
      } else {
        progress = const PluginUpdateProgressView(
          step: 0,
          stageText: '准备中',
          terminal: false,
          failed: false,
        );
        title = '准备中';
      }
      startedAt = journal.startedAt;
      targetVersion = journal.targetVersion;
      appBuild = journal.appVersion;
    }
    final elapsed = startedAt == null
        ? ''
        : _formatElapsed(DateTime.now().toUtc().difference(startedAt));
    final awaitingDetail =
        tx != null &&
        tx.phase == 'settled' &&
        !tx.rolledBack &&
        tx.resultOk != false &&
        !_hostReleaseReady(store) &&
        title.startsWith('插件更新完成，等待');
    // issue #123（#116 回归）：失败卡的**主行**必须是映射后的可执行原因，
    // 不是后端写进日志的英文输出。原实现优先取 `_progressLine`，于是
    // `nextAction=restart-host` 的「请先重启 DSH」被日志整行盖掉；快速拒绝时
    // 首次轮询就是 failed，`_lastProgressPhase` 为空还会跳过 toast → 用户不点详情
    // 完全不知道要重启。
    //
    // 现在：失败 → 动作指引优先；日志降为**次级行**（详情面板里仍有完整日志）。
    final failureLine = failureReason;
    final detailLine = awaitingDetail
        ? '正在导入/校验 App 载体，就绪后即可检查 App 更新…'
        : (failureLine ??
              (_progressLine.isNotEmpty ? _progressLine : progress.stageText));
    // 次级行：只在失败时把最新一行日志放到主行下方（同一次读取、不额外请求）。
    final secondaryLine =
        !awaitingDetail &&
            failureLine != null &&
            _progressLine.isNotEmpty &&
            _progressLine != failureLine
        ? _progressLine
        : null;

    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(10),
        border: Border.all(
          color: progress.failed ? danger : lineColor,
          width: 1,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              if (progress.failed)
                Icon(Icons.error_outline, size: 16, color: danger)
              else if (progress.terminal)
                Icon(Icons.check_circle_outline, size: 16, color: brand)
              else
                SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  title,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: progress.failed ? danger : null,
                  ),
                ),
              ),
              if (elapsed.isNotEmpty)
                Text(elapsed, style: TextStyle(fontSize: 11, color: ink3)),
              TextButton(
                onPressed: _openPluginUpdateDetails,
                child: Text(
                  L10n.t('详情 ▸', 'Details ▸'),
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          LinearProgressIndicator(
            value: progress.terminal ? 1 : (progress.step + 1) / 6,
            minHeight: 3,
            backgroundColor: lineColor,
            color: progress.failed ? danger : brand,
          ),
          const SizedBox(height: 6),
          Wrap(
            spacing: 8,
            runSpacing: 2,
            children: [
              for (var i = 0; i < PluginUpdateProgressView.steps.length; i++)
                Text(
                  '${i <= progress.step ? '●' : '○'} ${PluginUpdateProgressView.steps[i]}',
                  style: TextStyle(
                    fontSize: 10.5,
                    color: i <= progress.step
                        ? (progress.failed ? danger : brand)
                        : ink3,
                    fontWeight: i == progress.step
                        ? FontWeight.w700
                        : FontWeight.w400,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            detailLine,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 11,
              fontFamily: 'monospace',
              color: progress.failed ? danger : ink3,
            ),
          ),
          if (secondaryLine != null)
            Padding(
              padding: const EdgeInsets.only(top: 2),
              // 日志是次级信息：比主行更小更淡，且排在主行**下方**；完整日志
              // 仍在「详情 ▸」里（不在这里透传更多宿主原文）。
              child: Text(
                secondaryLine,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 10, color: ink3),
              ),
            ),
          if (targetVersion.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                '目标：插件 v$targetVersion${appBuild.isEmpty ? '' : ' · App build $appBuild'}',
                style: TextStyle(fontSize: 11, color: ink3),
              ),
            ),
        ],
      ),
    );
  }

  Future<void> _loadAppVersion() async {
    try {
      final info = await PackageInfo.fromPlatform();
      if (!mounted) return;
      setState(() {
        _appVersion = '${info.version}+${info.buildNumber}';
      });
    } catch (_) {
      // 读取失败时版本行显示 App 端为「…」
    }
  }

  String _gitTabName(String id) => switch (id) {
    'branches' => L10n.t('分支', 'Branches'),
    'graph' => L10n.t('图谱', 'Graph'),
    'worktree' => L10n.t('工作区', 'Worktree'),
    'fileHistory' => L10n.t('文件历史', 'History'),
    _ => id,
  };

  String get _gitTabsSummary =>
      widget.store.gitTabs.map(_gitTabName).join(' · ');

  /// issue #86：分支图选中上限（5/10/不限）的当前值文案（设置行 trailing）。
  String get _gitGraphLimitSummary =>
      switch (widget.store.gitGraphBranchLimit) {
        GitGraphBranchLimit.five => '5',
        GitGraphBranchLimit.ten => '10',
        GitGraphBranchLimit.unlimited => L10n.t('不限', 'Unlimited'),
      };

  /// issue #86：设置行说明（§2.1 文案表；下次打开分支图时生效，不暗示持久化已选）。
  /// issue #203：默认改为「不限」，并按真实边界说明（128 只是显式 tips 上限；
  /// 全部分支图受 4096 refs / 5000 commits / 每页 16 / 服务端 25s deadline 约束）。
  String get _gitGraphLimitSub => switch (widget.store.gitGraphBranchLimit) {
    GitGraphBranchLimit.five => L10n.t(
      '最多同时选中 5 个分支；下次打开分支图时生效',
      'Up to 5 selected branches; applies the next time you open the branch graph',
    ),
    GitGraphBranchLimit.ten => L10n.t(
      '最多同时选中 10 个分支；下次打开分支图时生效',
      'Up to 10 selected branches; applies the next time you open the branch graph',
    ),
    GitGraphBranchLimit.unlimited => L10n.t(
      '默认：显式勾选最多 128 个；电脑端支持时显示全部分支（4096 refs / 5000 提交 / 每页 16 / 25 秒软超时），旧版电脑端不支持则仍按勾选分支显示',
      'Default: up to 128 explicitly selected; supported desktops show all branches (4096 refs / 5000 commits / 16 per page / 25s soft timeout); older desktops keep selected branches',
    ),
  };

  Future<void> _pickGitGraphLimit() async {
    final current = widget.store.gitGraphBranchLimit;
    final choice = await showGitGraphLimitSheet(
      context,
      current: current,
      // 设置页不显示/不读取当前会话已选分支（未持久化，显示会误导）。
      currentSelectedCount: 0,
    );
    if (choice != null && choice != current) {
      await widget.store.setGitGraphBranchLimit(choice);
    }
  }

  Future<void> _pickGitTabs() async {
    var selected = List<String>.of(widget.store.gitTabs);
    final result = await showDialog<List<String>>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text(L10n.t('Git 标签页', 'Git tabs')),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                L10n.t(
                  '选择 1–3 项并调整顺序；第一项为默认页。',
                  'Choose 1–3 tabs and reorder them; the first is the default.',
                ),
              ),
              const SizedBox(height: 4),
              Text(
                L10n.t(
                  '“文件历史”需要宿主支持；旧版宿主上该 tab 会降级为不可用提示。',
                  'File history requires host support; on older hosts the tab degrades to an unavailable notice.',
                ),
                key: const Key('git-tabs-file-history-note'),
                style: Theme.of(context).textTheme.bodySmall,
              ),
              const SizedBox(height: 8),
              for (final id in [
                ...selected,
                ...AppStore.gitTabIds.where((id) => !selected.contains(id)),
              ])
                Builder(
                  builder: (context) {
                    final isSelected = selected.contains(id);
                    final index = selected.indexOf(id);
                    return Semantics(
                      label: _gitTabName(id),
                      child: CheckboxListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text(_gitTabName(id)),
                        value: isSelected,
                        onChanged:
                            (isSelected && selected.length == 1) ||
                                (!isSelected && selected.length == 3)
                            ? null
                            : (value) {
                                if (value == true && selected.length < 3) {
                                  setDialogState(() => selected.add(id));
                                } else if (value == false &&
                                    selected.length > 1) {
                                  setDialogState(() => selected.remove(id));
                                }
                              },
                        secondary: isSelected
                            ? Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  IconButton(
                                    tooltip: L10n.t(
                                      '上移 ${_gitTabName(id)}',
                                      'Move ${_gitTabName(id)} up',
                                    ),
                                    onPressed: index > 0
                                        ? () => setDialogState(() {
                                            selected.removeAt(index);
                                            selected.insert(index - 1, id);
                                          })
                                        : null,
                                    icon: const Icon(Icons.arrow_upward),
                                  ),
                                  IconButton(
                                    tooltip: L10n.t(
                                      '下移 ${_gitTabName(id)}',
                                      'Move ${_gitTabName(id)} down',
                                    ),
                                    onPressed: index < selected.length - 1
                                        ? () => setDialogState(() {
                                            selected.removeAt(index);
                                            selected.insert(index + 1, id);
                                          })
                                        : null,
                                    icon: const Icon(Icons.arrow_downward),
                                  ),
                                ],
                              )
                            : null,
                      ),
                    );
                  },
                ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, selected),
              child: Text(L10n.t('保存', 'Save')),
            ),
          ],
        ),
      ),
    );
    if (result != null) await widget.store.setGitTabs(result);
  }

  Future<void> _refreshUsage() async {
    if (_usageBusy) return;
    setState(() {
      _usageBusy = true;
      _usageError = null;
    });
    try {
      final snapshot = await api.accountUsage();
      if (!mounted) return;
      final deepSeek = snapshot.sourceOf('deepseek');
      final total = deepSeek?.amountNumber;
      setState(() {
        _usage = snapshot;
        _usageError = snapshot.failedCount > 0 ? 'partial' : null;
      });
      // 余额联动悬浮球与预警仍只使用 DeepSeek 金额余额。
      if (total != null) unawaited(Floating.notifyBalance(total));
      if (widget.store.balanceAlert &&
          total != null &&
          total < widget.store.balanceThreshold &&
          !_alertShown) {
        _alertShown = true;
        showToast(
          context,
          L10n.t('余额不足 ¥', 'Low balance ¥') +
              total.toStringAsFixed(1) +
              L10n.t('，建议及时充值', ' — consider topping up'),
        );
      }
    } catch (e) {
      if (!mounted) return;
      final oldPlugin = e is ApiException && e.code == 'not-found';
      setState(() {
        // 保留最后一次成功快照，避免短暂网络失败把账户摘要清空。
        _usageError = oldPlugin ? 'outdated' : 'failed';
      });
    } finally {
      if (mounted) setState(() => _usageBusy = false);
    }
  }

  /// 阈值显示格式：整数不带小数（¥10），非整数两位（¥12.50）。
  String _fmtThreshold(double v) =>
      v == v.roundToDouble() ? v.round().toString() : v.toStringAsFixed(2);

  /// v3.1.2：发送测试通知——逐个通道验证（服务端绕过节流）。
  Future<void> _sendTestPush() async {
    try {
      final r = await api.pushTest();
      final results = (r['results'] as List? ?? []).whereType<Map>().toList();
      final okCount = results.where((e) => e['ok'] == true).length;
      if (mounted) {
        showToast(
          context,
          L10n.t(
            '测试通知已发送（$okCount/${results.length} 个通道成功）',
            'Test sent ($okCount/${results.length} channels OK)',
          ),
        );
      }
    } catch (e) {
      if (mounted) showToast(context, '${L10n.t('发送失败：', 'Send failed: ')}$e');
    }
  }

  /// 余额预警阈值选择：¥5 / ¥10 / ¥20 / ¥50 / 自定义输入。
  Future<void> _pickThreshold() async {
    final presets = [5.0, 10.0, 20.0, 50.0];
    final current = widget.store.balanceThreshold;
    final scheme = Theme.of(context);
    final brand = DshColors.brand(context);
    final selected = await showModalBottomSheet<double>(
      context: context,
      backgroundColor: scheme.scaffoldBackgroundColor,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 16, 20, 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  L10n.t('余额预警阈值', 'Low-balance threshold'),
                  style: const TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
            ...presets.map(
              (p) => ListTile(
                dense: true,
                title: Text(
                  '¥${_fmtThreshold(p)}',
                  style: const TextStyle(fontSize: 15),
                ),
                trailing: p == current
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(p),
              ),
            ),
            ListTile(
              dense: true,
              title: Text(
                L10n.t('自定义…', 'Custom…'),
                style: const TextStyle(fontSize: 15),
              ),
              onTap: () async {
                Navigator.of(ctx).pop();
                final ctrl = TextEditingController(
                  text: current == current.roundToDouble()
                      ? current.round().toString()
                      : current.toStringAsFixed(2),
                );
                final v = await showDialog<String>(
                  context: context,
                  builder: (dctx) => AlertDialog(
                    title: Text(
                      L10n.t('自定义阈值（元）', 'Custom threshold (¥)'),
                      style: const TextStyle(fontSize: 16),
                    ),
                    content: TextField(
                      controller: ctrl,
                      autofocus: true,
                      keyboardType: const TextInputType.numberWithOptions(
                        decimal: true,
                      ),
                      decoration: const InputDecoration(hintText: '10'),
                    ),
                    actions: [
                      TextButton(
                        onPressed: () => Navigator.of(dctx).pop(),
                        child: Text(L10n.t('取消', 'Cancel')),
                      ),
                      TextButton(
                        onPressed: () => Navigator.of(dctx).pop(ctrl.text),
                        child: Text(
                          L10n.t('确定', 'OK'),
                          style: TextStyle(color: brand),
                        ),
                      ),
                    ],
                  ),
                );
                if (v != null && v.trim().isNotEmpty) {
                  final parsed = double.tryParse(v.trim());
                  if (parsed != null && parsed > 0) {
                    await widget.store.setBalanceThreshold(parsed);
                    if (mounted) {
                      showToast(
                        context,
                        L10n.t('阈值已设为 ¥', 'Threshold set to ¥') +
                            _fmtThreshold(parsed),
                      );
                    }
                  } else if (mounted) {
                    showToast(
                      context,
                      L10n.t('请输入大于 0 的金额', 'Enter an amount greater than 0'),
                    );
                  }
                }
              },
            ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (selected != null) {
      await widget.store.setBalanceThreshold(selected);
    }
  }

  bool get _deepSeekLow =>
      widget.store.balanceAlert &&
      ((_usage?.sourceOf('deepseek')?.amountNumber ?? double.infinity) <
          widget.store.balanceThreshold);

  String? get _usageErrorText => switch (_usageError) {
    'partial' => L10n.t('部分额度来源刷新失败', 'Some usage sources failed to refresh'),
    'outdated' => L10n.t('电脑端插件版本过旧', 'Desktop plugin is outdated'),
    'failed' => L10n.t('额度查询失败', 'Usage query failed'),
    _ => null,
  };

  /// 用量与额度摘要（build 时求值：语言切换后即时换语言）。
  String get _usageLabel {
    if (_usageBusy && _usage == null) return L10n.t('查询中…', 'Loading…');
    if (_usageErrorText != null) return _usageErrorText!;
    final sources = _usage?.sources;
    if (sources == null) return L10n.t('尚未查询', 'Not queried yet');
    final count = sources.where((source) => source.available).length;
    if (count == 0) return L10n.t('暂无可用额度来源', 'No usage sources');
    return L10n.t(
      '$count 个来源可用',
      '$count source${count == 1 ? '' : 's'} available',
    );
  }

  Future<void> _openUsage() async {
    await Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => UsageScreen(store: widget.store, initial: _usage),
      ),
    );
    if (mounted) unawaited(_refreshUsage());
  }

  Future<void> _loadDiag() async {
    try {
      final d = await api.diagnostics();
      if (!mounted) return;
      final now = DateTime.now();
      setState(() {
        _diag = d;
        _diagLoaded = true;
        _diagTime =
            '${now.hour.toString().padLeft(2, '0')}:${now.minute.toString().padLeft(2, '0')}:${now.second.toString().padLeft(2, '0')}';
      });
    } catch (e) {
      // 刷新失败：清空旧数据，明确显示「检测失败」而非静默展示过期结果
      if (!mounted) return;
      setState(() {
        _diag = null;
        _diagTime = '';
      });
      AppLog.instance.warn('环境诊断失败: $e');
    }
  }

  String get _diagText => buildDiagnosticsText(_diag);

  /// 外观：主题皮肤（4 选 1）+ App 图标（8 选 1，仅 Android）。
  Widget _appearanceCard() {
    final en = L10n.lang == 'en';
    final ink3 = DshColors.ink3(context);
    return _card(L10n.t('外观', 'Appearance'), [
      Padding(
        padding: const EdgeInsets.only(top: 8, bottom: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    L10n.t('主题皮肤', 'Theme skin'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 14),
                  ),
                ),
                const SizedBox(width: 8),
                Flexible(
                  child: Text(
                    widget.store.skin.labelFor(en),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.right,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: DshColors.brand(context),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Row(
              children: [
                for (var i = 0; i < DshSkin.values.length; i++) ...[
                  if (i > 0) const SizedBox(width: 8),
                  _skinTile(DshSkin.values[i]),
                ],
              ],
            ),
          ],
        ),
      ),
      const SizedBox(height: 10),
      Divider(height: 1, color: DshColors.line(context)),
      Padding(
        padding: const EdgeInsets.only(top: 12, bottom: 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    L10n.t('App 图标', 'App icon'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 14),
                  ),
                ),
                const SizedBox(width: 8),
                Flexible(
                  child: Text(
                    AppIconStyle.byId(widget.store.appIcon).labelFor(en),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.right,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: DshColors.brand(context),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 3),
            Text(
              L10n.t(
                '默认是 DSH 原图标；切换后桌面可能需刷新一次',
                'DSH default is kept; the launcher may need a refresh after switching',
              ),
              style: TextStyle(fontSize: 11, color: ink3),
            ),
            const SizedBox(height: 10),
            if (!AppIconSwitcher.supported)
              Text(
                L10n.t('当前平台不支持切换桌面图标', 'Icon switching is Android-only'),
                style: TextStyle(fontSize: 11, color: ink3),
              )
            else
              GridView.count(
                crossAxisCount: 4,
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                mainAxisSpacing: 10,
                crossAxisSpacing: 8,
                // #136 UI 矩阵：1.5x 下图标格随字号增高，避免 320dp 裁字。
                childAspectRatio:
                    MediaQuery.textScalerOf(context).scale(1) > 1.25
                    ? 0.68
                    : 0.82,
                children: [
                  for (final icon in AppIconStyle.all) _iconTile(icon),
                ],
              ),
          ],
        ),
      ),
      const SizedBox(height: 10),
      Divider(height: 1, color: DshColors.line(context)),
      // v3.2.2 build 27：从「桌面宠物」卡挪来——它同时管桌宠、首页角色与首页背景，属于外观。
      Padding(
        padding: const EdgeInsets.only(top: 4),
        child: _row(
          leading: const Icon(Icons.motion_photos_off_outlined),
          title: L10n.t('减少动效', 'Reduce motion'),
          sub: L10n.t(
            '桌面宠物、首页角色与背景动画一起静止（系统「移除动画」始终优先）',
            'Freezes the desktop pet, home character and background (system setting wins)',
          ),
          trailing: DshSwitch(
            value: widget.store.petReducedMotion,
            onChanged: (v) => widget.store.setPetReducedMotion(v),
          ),
        ),
      ),
    ]);
  }

  Widget _skinTile(DshSkin s) {
    final en = L10n.lang == 'en';
    final selected = widget.store.skin == s;
    // 预览用「签名色」：深潜/星海展示暗色，汽水/默认展示亮色，避免四张卡都发白。
    final previewBrightness = s == DshSkin.abyss || s == DshSkin.whale
        ? Brightness.dark
        : Brightness.light;
    final p = DshPalette.of(s, previewBrightness);
    return Expanded(
      child: InkWell(
        onTap: () async {
          await widget.store.setSkin(s);
          if (!mounted) return;
          showToast(context, L10n.t('已切换皮肤：${s.label}', 'Skin: ${s.labelEn}'));
        },
        borderRadius: BorderRadius.circular(12),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 180),
          padding: const EdgeInsets.symmetric(vertical: 9, horizontal: 4),
          decoration: BoxDecoration(
            color: selected ? p.brandSoft : DshColors.surface(context),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected ? p.brand : DshColors.line(context),
              width: selected ? 1.5 : 1,
            ),
          ),
          child: Stack(
            clipBehavior: Clip.none,
            children: [
              Column(
                children: [
                  Container(
                    width: 46,
                    height: 30,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(7),
                      gradient: LinearGradient(
                        begin: Alignment.topLeft,
                        end: Alignment.bottomRight,
                        colors: [p.gradientTop, p.gradientBottom],
                      ),
                      border: Border.all(color: p.line),
                    ),
                    child: Align(
                      alignment: const Alignment(0, 0.6),
                      child: Container(
                        width: 18,
                        height: 3,
                        decoration: BoxDecoration(
                          color: p.accent,
                          borderRadius: BorderRadius.circular(99),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    s.labelFor(en),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 9.5,
                      fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                      color: selected ? p.brand : DshColors.ink2(context),
                    ),
                  ),
                ],
              ),
              if (selected)
                Positioned(
                  top: -5,
                  right: -2,
                  child: Container(
                    decoration: BoxDecoration(
                      color: DshColors.surface(context),
                      shape: BoxShape.circle,
                    ),
                    child: Icon(Icons.check_circle, size: 13, color: p.brand),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _iconTile(AppIconStyle icon) {
    final en = L10n.lang == 'en';
    final selected = widget.store.appIcon == icon.id;
    return InkWell(
      onTap: () => _pickAppIcon(icon),
      borderRadius: BorderRadius.circular(12),
      child: Column(
        children: [
          Container(
            width: 52,
            height: 52,
            padding: const EdgeInsets.all(2),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(14),
              border: Border.all(
                color: selected ? DshColors.brand(context) : Colors.transparent,
                width: 2,
              ),
            ),
            child: ClipRRect(
              borderRadius: BorderRadius.circular(11),
              child: Image.asset(icon.asset, fit: BoxFit.cover),
            ),
          ),
          const SizedBox(height: 4),
          Text(
            icon.labelFor(en),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 8.5,
              fontWeight: selected ? FontWeight.w700 : FontWeight.w400,
              color: selected
                  ? DshColors.brand(context)
                  : DshColors.ink2(context),
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _pickAppIcon(AppIconStyle icon) async {
    if (!AppIconSwitcher.supported) return;
    if (widget.store.appIcon == icon.id) return;
    final ok = await AppIconSwitcher.set(icon.id);
    if (!mounted) return;
    if (!ok) {
      showToast(
        context,
        L10n.t('图标切换失败，请稍后再试', 'Failed to switch the icon. Try again later.'),
      );
      return;
    }
    await widget.store.setAppIcon(icon.id);
    if (!mounted) return;
    showToast(
      context,
      L10n.t(
        '已切换桌面图标；若桌面没变，回桌面刷新一下',
        'Icon changed. Refresh your launcher if it still shows the old one.',
      ),
    );
  }

  Widget _card(String title, List<Widget> children) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        boxShadow: Theme.of(context).brightness == Brightness.dark
            ? DshTheme.shadowDark
            : DshTheme.shadow,
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 10, bottom: 2),
              child: Text(
                title.toUpperCase(),
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  letterSpacing: 0.5,
                  color: DshColors.ink3(context),
                ),
              ),
            ),
            ...children,
          ],
        ),
      ),
    );
  }

  Widget _row({
    Key? key,
    required Widget leading,
    required String title,
    String? sub,
    Widget? trailing,
    VoidCallback? onTap,
  }) {
    final ink3 = DshColors.ink3(context);
    final line = DshColors.line(context);
    return InkWell(
      key: key,
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 12),
        decoration: BoxDecoration(
          border: Border(bottom: BorderSide(color: line, width: 1)),
        ),
        child: Row(
          children: [
            Icon(
              leading is Icon ? leading.icon : Icons.circle,
              size: 15,
              color: ink3,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: const TextStyle(fontSize: 14)),
                  if (sub != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 1),
                      child: Text(
                        sub,
                        style: TextStyle(fontSize: 11, color: ink3),
                      ),
                    ),
                ],
              ),
            ),
            if (trailing != null) ...[trailing],
            if (onTap != null) Icon(Icons.chevron_right, size: 16, color: ink3),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final store = widget.store;
    final brand = DshColors.brand(context);
    final danger = DshColors.danger(context);

    String permName(String? id) => permNameOf(id) ?? '…';
    String presetName(String? id) => switch (id) {
      'standard' => L10n.t('标准模式', 'Standard'),
      'code' => L10n.t('PTC 模式', 'PTC'),
      'minimal' => L10n.t('极简模式', 'Minimal'),
      'cordis' => L10n.t('创造模式', 'Creative'),
      _ => '…',
    };

    final factor = MediaQuery.textScalerOf(context).scale(1.0);
    final width = MediaQuery.sizeOf(context).width;
    // #163：连接入口移出设置页后为四等分；英文标签更长/大字号时退化为可滚动，
    // 不压字号、不裁字（以中文 2 字标签为四等分基准）。
    final scrollableTabs =
        factor >= 1.9 || (L10n.lang == 'en' && width <= 340 && factor >= 1.25);
    final tabLabels = [
      L10n.t('对话', 'Chat'),
      L10n.t('外观', 'Style'),
      L10n.t('通知', 'Alerts'),
      L10n.t('通用', 'General'),
    ];
    return Column(
      children: [
        TabBar(
          controller: _tabController,
          isScrollable: scrollableTabs,
          tabAlignment: scrollableTabs ? TabAlignment.center : null,
          labelPadding: const EdgeInsets.symmetric(horizontal: 2),
          labelStyle: const TextStyle(
            fontSize: 13.5,
            fontWeight: FontWeight.w600,
          ),
          unselectedLabelStyle: const TextStyle(
            fontSize: 13.5,
            fontWeight: FontWeight.w600,
          ),
          indicatorSize: TabBarIndicatorSize.tab,
          dividerColor: DshColors.line(context),
          tabs: [for (final label in tabLabels) Tab(height: 44, text: label)],
        ),
        Expanded(
          child: ListView(
            key: PageStorageKey<String>('settings-tab-$_tabIndex'),
            padding: const EdgeInsets.all(16),
            children: [
              // v3.1.2：推送通道自检（配置在电脑端 cordis.patch.yml 的 pushUrls）
              if (_tabIndex == 2)
                _card(L10n.t('通知', 'Notifications'), [
                  _row(
                    leading: const Icon(Icons.notifications_active_outlined),
                    title: L10n.t('发送测试通知', 'Send test notification'),
                    sub: L10n.t(
                      '验证推送通道（电脑端 cordis.patch.yml 配置）',
                      'Verify push channels (configured on the PC)',
                    ),
                    trailing: Text(
                      L10n.t('发送 ▸', 'Send ▸'),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: _sendTestPush,
                  ),
                  _row(
                    leading: const Icon(Icons.notifications_active_outlined),
                    title: L10n.t('余额预警', 'Low-balance alert'),
                    sub:
                        L10n.t(
                          '余额低于 ¥',
                          'Remind to top up when balance is below ¥',
                        ) +
                        _fmtThreshold(store.balanceThreshold) +
                        L10n.t(' 时提醒充值（点此修改）', ' — tap to change'),
                    onTap: _pickThreshold,
                    trailing: DshSwitch(
                      value: store.balanceAlert,
                      onChanged: (v) => store.setBalanceAlert(v),
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.ads_click_outlined),
                    title: L10n.t('App 内提醒', 'In-app alerts'),
                    sub: L10n.t(
                      '默认跟随系统通知：系统通知能到就不再弹横幅，避免同一件事提醒两遍',
                      'Follows system notifications: no duplicate banner when the system one arrives',
                    ),
                    trailing: Text(
                      _inAppAlertsLabel(),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: _pickInAppAlerts,
                  ),
                ]),
              if (_tabIndex == 0)
                _card(L10n.t('默认配置', 'Defaults'), [
                  _row(
                    leading: const Icon(Icons.security_outlined),
                    title: L10n.t('默认权限预设', 'Default permission'),
                    sub: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
                    trailing: Text(
                      permName(
                        store.catalog?.defaults['permissionPreset'] as String?,
                      ),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: () => _pickDefaultPerm(store),
                  ),
                  _row(
                    leading: const Icon(Icons.bolt_outlined),
                    title: L10n.t('默认 Agent 预设', 'Default agent preset'),
                    sub: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
                    trailing: Text(
                      presetName(
                        store.catalog?.defaults['agentPreset'] as String?,
                      ),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: () => _pickDefaultPreset(store),
                  ),
                  _row(
                    leading: const Icon(Icons.dns_outlined),
                    title: L10n.t('模型提供商', 'Model providers'),
                    sub: L10n.t(
                      '与 PC 端「设置 → 模型」同一配置通道',
                      'Same channel as PC Settings → Models',
                    ),
                    trailing: Text(
                      L10n.t('管理', 'Manage'),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: () {
                      // Phase 2：与模型弹层共用提供商页打开入口
                      openProviders(context, store);
                    },
                  ),
                ]),
              if (_tabIndex == 3)
                _card(L10n.t('账户', 'Account'), [
                  _row(
                    leading: const Icon(Icons.account_balance_wallet_outlined),
                    title: L10n.t('用量与额度', 'Usage & allowance'),
                    sub: _usageLabel,
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          _usage == null
                              ? '—'
                              : '${_usage!.sources.where((source) => source.available).length}',
                          style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w600,
                            color: _deepSeekLow ? danger : brand,
                          ),
                        ),
                        if (_usageBusy)
                          const Padding(
                            padding: EdgeInsets.only(left: 8),
                            child: SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            ),
                          ),
                      ],
                    ),
                    onTap: _openUsage,
                  ),
                  _row(
                    leading: const Icon(Icons.add_card_outlined),
                    title: L10n.t('充值', 'Top up'),
                    sub: L10n.t(
                      '跳转 DeepSeek 开放平台',
                      'Go to DeepSeek Open Platform',
                    ),
                    trailing: Text(
                      L10n.t('去充值 ▸', 'Top up ▸'),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: () => launchUrl(
                      // 以电脑端插件配置为准（catalog.rechargeUrl），缺省回退官方充值页
                      Uri.parse(
                        store.catalog?.rechargeUrl ??
                            'https://platform.deepseek.com/top_up',
                      ),
                      mode: LaunchMode.externalApplication,
                    ),
                  ),
                ]),
              if (_tabIndex == 1) _appearanceCard(),
              if (_tabIndex == 0)
                _card(L10n.t('对话行为', 'Conversation'), [
                  if (store.api.turnTailCapabilities.available) ...[
                    _row(
                      leading: const Icon(Icons.tune_outlined),
                      title: L10n.t('工作步骤展示模式', 'Work-step display mode'),
                      sub: _stepDisplayModeSummary(store.stepDisplayMode),
                      onTap: () => _pickStepDisplayMode(store),
                    ),
                    _row(
                      leading: const Icon(Icons.unfold_less_outlined),
                      title: L10n.t('过程收起时机', 'Process fold timing'),
                      sub: store.turnFoldTiming == TurnFoldTiming.onNewMessage
                          ? L10n.t(
                              '下次有新消息时收起上一轮（含电脑端发来的）',
                              'Fold the previous turn when the next message arrives (including from desktop)',
                            )
                          : L10n.t(
                              '回答结束后立即收起已完成轮次的过程',
                              'Fold a completed turn as soon as its answer ends',
                            ),
                      onTap: () => _pickTurnFoldTiming(store),
                    ),
                  ],
                  _row(
                    leading: const Icon(Icons.bug_report_outlined),
                    title: L10n.t('对话调试模式', 'Conversation debug mode'),
                    sub: L10n.t(
                      '显示工具原始参数、结果、事件序号与未知可见事件（默认关闭）',
                      'Show raw tool IO, event metadata and unknown visible events (off by default)',
                    ),
                    trailing: DshSwitch(
                      value: store.timelineDebug,
                      onChanged: (v) => store.setTimelineDebug(v),
                    ),
                  ),
                ]),
              // #176：Git / 文件浏览都是「内容与浏览」相关的行为设置，从「通用」移入「对话」，
              // 顺序为 对话行为 → Git → 文件浏览 → 外观与交互。
              if (_tabIndex == 0)
                _card(L10n.t('Git', 'Git'), [
                  _row(
                    leading: const Icon(Icons.tab_outlined),
                    title: L10n.t('Git 标签页', 'Git tabs'),
                    sub: _gitTabsSummary,
                    onTap: _pickGitTabs,
                  ),
                  _row(
                    key: const Key('settings-git-graph-limit'),
                    leading: const Icon(Icons.account_tree_outlined),
                    title: L10n.t('Git 分支图上限', 'Git branch graph limit'),
                    sub: _gitGraphLimitSub,
                    trailing: Text(
                      _gitGraphLimitSummary,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: brand,
                      ),
                    ),
                    onTap: _pickGitGraphLimit,
                  ),
                ]),
              if (_tabIndex == 0)
                _card(L10n.t('文件浏览', 'File browsing'), [
                  _row(
                    leading: const Icon(Icons.visibility_outlined),
                    title: L10n.t('显示隐藏文件', 'Show hidden files'),
                    sub: L10n.t(
                      '会话文件浏览中显示点开头的文件与目录（.git 始终隐藏；不影响目录选择器）',
                      'Show dot-prefixed files and folders in session file browsing (.git stays hidden; directory picker unaffected)',
                    ),
                    trailing: DshSwitch(
                      value: widget.store.showHiddenFiles,
                      onChanged: (v) => widget.store.setShowHiddenFiles(v),
                    ),
                  ),
                ]),
              if (_tabIndex == 0)
                _card(L10n.t('语音识别方式', 'Voice input method'), [
                  if (_voiceSettingsLoading)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 12),
                      child: Center(
                        child: SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      ),
                    )
                  else if (_voiceFlow case final flow?)
                    VoiceMethodSettingsSection(
                      flow: flow,
                      onRefresh: _refreshVoiceSettings,
                      onSelect: _selectVoiceMethod,
                      // GitLab #193：手动重查预检 / 打开系统语音设置（失败回退文字）。
                      onRecheckRecognizer: _recheckVoiceRecognizer,
                      onOpenVoiceSettings: _openSystemVoiceSettings,
                      cloudConsentGiven: _voiceCloudConsentGiven,
                    )
                  else
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 10),
                      child: Text(
                        L10n.t(
                          '语音能力暂不可用；文字输入不受影响。',
                          'Voice capability is unavailable; typing still works.',
                        ),
                        style: TextStyle(
                          fontSize: 11,
                          color: DshColors.ink3(context),
                        ),
                      ),
                    ),
                ]),
              if (_tabIndex == 1)
                _card(L10n.t('外观与交互', 'Appearance & interaction'), [
                  _row(
                    leading: const Icon(Icons.dark_mode_outlined),
                    title: L10n.t('深色模式', 'Dark mode'),
                    sub: switch (store.darkMode) {
                      'dark' => L10n.t('已选深色', 'Dark'),
                      'light' => L10n.t('已选浅色', 'Light'),
                      _ => L10n.t('跟随系统', 'System'),
                    },
                    trailing: GestureDetector(
                      onTap: () {
                        final next = switch (store.darkMode) {
                          'system' => 'dark',
                          'dark' => 'light',
                          _ => 'system',
                        };
                        store.setDarkMode(next);
                      },
                      child: Text(switch (store.darkMode) {
                        'dark' => L10n.t('深色', 'Dark'),
                        'light' => L10n.t('浅色', 'Light'),
                        _ => L10n.t('跟随系统', 'System'),
                      }, style: TextStyle(fontSize: 13, color: brand)),
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.language_outlined),
                    title: L10n.t('语言', 'Language'),
                    sub: L10n.t(
                      '界面显示语言（即时生效）',
                      'UI language (applies immediately)',
                    ),
                    onTap: () => _pickLanguage(store),
                    trailing: Text(
                      store.language == 'en' ? 'English' : '中文',
                      style: TextStyle(fontSize: 13, color: brand),
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.pets_outlined),
                    title: L10n.t('桌面宠物（大肥鱼）', 'Desktop pet (BigFish)'),
                    sub: L10n.t(
                      '显示任务状态/通知/余额，点它互动，长按打开面板（默认关）',
                      'Shows task status / notifications / balance; tap to interact, long-press for panel (off by default)',
                    ),
                    trailing: DshSwitch(
                      value: _bubbleOn,
                      onChanged: _toggleBubble,
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.straighten_outlined),
                    title: L10n.t('宠物大小', 'Pet size'),
                    sub: L10n.t('迷你 / 标准 / 大', 'Mini / Standard / Large'),
                    trailing: Text(
                      _petSizeLabel(widget.store.petHeight),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: () => _pickPetSize(widget.store),
                  ),
                  _row(
                    leading: const Icon(Icons.vertical_align_bottom_outlined),
                    title: L10n.t('贴边自动躲藏', 'Auto-hide at edge'),
                    sub: L10n.t(
                      '5 秒无操作后缩到屏幕边缘并虚化',
                      'Tuck into the edge and fade after 5s idle',
                    ),
                    trailing: DshSwitch(
                      value: widget.store.petEdgeHide,
                      onChanged: (v) => widget.store.setPetEdgeHide(v),
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.phone_iphone_outlined),
                    title: L10n.t('App 在前台时收起', 'Hide while the app is open'),
                    sub: L10n.t(
                      '避免和首页角色同屏，也不再挡住按钮',
                      'Avoids doubling with the home character and covering buttons',
                    ),
                    trailing: DshSwitch(
                      value: widget.store.petHideInApp,
                      onChanged: (v) => widget.store.setPetHideInApp(v),
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.help_outline),
                    title: L10n.t('桌面宠物操作说明', 'Pet guide'),
                    sub: L10n.t('状态含义与手势操作', 'Status meaning and gestures'),
                    trailing: Text(
                      L10n.t('查看 ▸', 'View ▸'),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: _showBubbleGuide,
                  ),
                ]),
              if (_tabIndex == 2)
                _card(L10n.t('后台提醒', 'Background alerts'), [
                  _row(
                    leading: const Icon(Icons.notifications_paused_outlined),
                    title: L10n.t(
                      '后台提醒（常驻通知）',
                      'Background alerts (persistent notice)',
                    ),
                    sub: NotifyDiag.summary(
                      keepAliveEnabled: _keepAliveOn,
                      keepAliveError: BackgroundKeepAlive.instance.lastError,
                    ),
                    trailing: DshSwitch(
                      value: _keepAliveOn,
                      onChanged: _toggleKeepAlive,
                    ),
                  ),
                  if (_keepAliveOn && !NotifyDiag.notificationsEnabled)
                    _row(
                      leading: const Icon(Icons.notifications_off_outlined),
                      title: L10n.t(
                        '通知权限未开启',
                        'Notification permission is off',
                      ),
                      sub: L10n.t(
                        '保活在跑，但提醒不会显示——点这里去开启',
                        'The service runs, but alerts stay hidden — tap to enable',
                      ),
                      trailing: const Icon(Icons.chevron_right),
                      onTap: () async {
                        final ok = await BackgroundKeepAlive.instance
                            .openNotificationSettings();
                        if (!mounted) return;
                        if (!ok) {
                          showToast(
                            this.context,
                            L10n.t(
                              '打不开系统设置，请手动进入「应用 → 通知」',
                              'Cannot open settings; go to App → Notifications',
                            ),
                          );
                        }
                      },
                    ),
                  if (_keepAliveOn)
                    _row(
                      leading: const Icon(Icons.battery_saver_outlined),
                      title: L10n.t('系统省电设置', 'Battery settings'),
                      sub: L10n.t(
                        '国产 ROM 默认会冻结后台应用，请把本应用设为「不受限制」',
                        'Some ROMs freeze background apps; set this app to "Unrestricted"',
                      ),
                      trailing: const Icon(Icons.chevron_right),
                      onTap: () async {
                        final ok = await BackgroundKeepAlive.instance
                            .openBatterySettings();
                        if (!mounted) return;
                        if (!ok) {
                          showToast(
                            this.context,
                            L10n.t(
                              '打不开系统设置，请手动进入「电池 → 应用省电策略」',
                              'Cannot open settings; go to Battery → App battery usage',
                            ),
                          );
                        }
                      },
                    ),
                ]),
              if (_tabIndex == 3)
                _card(L10n.t('电脑端设置', 'Computer settings'), [
                  // #231 / #245：电脑端设置（v2 只读发现；旧宿主降级既有只读页）。
                  _row(
                    key: const Key('settings-host-settings'),
                    leading: const Icon(Icons.tune_outlined),
                    title: L10n.t('电脑端设置', 'Computer settings'),
                    sub: L10n.t(
                      '查看这台电脑的 DSH 设置（普通字段可修改，敏感项需确认）',
                      'View DSH settings on this computer (ordinary fields editable; sensitive changes need confirmation)',
                    ),
                    trailing: Text(
                      L10n.t('进入 ▸', 'Open ▸'),
                      style: TextStyle(fontSize: 12, color: brand),
                    ),
                    onTap: () => Navigator.of(context).push(
                      MaterialPageRoute(
                        builder: (_) => HostSettingsV2Screen(store: widget.store),
                      ),
                    ),
                  ),
                ]),
              if (_tabIndex == 3)
                _card(L10n.t('关于', 'About'), [
                  _row(
                    leading: const Icon(Icons.info_outline),
                    title: L10n.t('版本', 'Version'),
                    sub:
                        'App v${_appVersion.isEmpty ? '…' : _appVersion}'
                        ' · ${L10n.t('插件', 'plugin')} v${store.api.pluginVersion.isEmpty ? '…' : store.api.pluginVersion}'
                        '${_alignmentNote()}'
                        '${store.updateCandidate != null ? ' · ${L10n.t('有新版本', 'update available')} ${store.updateCandidate!.version}' : ''}',
                    onTap: store.updateCandidate == null
                        ? null
                        : () {
                            final candidate = store.updateCandidate;
                            if (candidate != null) {
                              unawaited(
                                runUpdateFlow(context, store, candidate),
                              );
                            }
                          },
                    trailing: store.updateCandidate != null
                        ? Icon(
                            Icons.brightness_1,
                            size: 9,
                            color: DshColors.danger(context),
                          )
                        : (store.alignment.needsAttention
                              ? Icon(
                                  Icons.brightness_1,
                                  size: 9,
                                  color: DshColors.danger(context),
                                )
                              : null),
                  ),
                  // 插件更新入口常驻（与桌面「连接移动端」页一致）：即使还不知道有没有新版，
                  // 手机也必须能主动触发宿主侧只读检查；有进行中的记录时可点开「处理」。
                  // 已知候选时按本机形态给「更新」/「指引」，未检查时给「检查」。
                  // 不能自更新的形态给出**对应那一条**可复制指引（评审 R11）。
                  _row(
                    leading: const Icon(Icons.desktop_windows_outlined),
                    title: L10n.t('更新电脑端插件', 'Update desktop plugin'),
                    sub: _pluginCheckRunning
                        ? L10n.t('正在检查…', 'Checking…')
                        : _pendingPluginCheckId != null
                        ? L10n.t(
                            '上次检查仍在电脑端进行，点击继续检查',
                            'The previous check is still running; tap to continue',
                          )
                        : store.pluginUpdateJournal != null
                        ? _journalSub(store)
                        : !store.api.pluginUpdate.contentUpdateAvailable
                        ? L10n.t(
                            '检查电脑端插件是否有可用更新',
                            'Check the desktop plugin for updates',
                          )
                        : store.api.pluginUpdate.canSelfUpdate
                        ? L10n.t(
                            '电脑端插件有新版本：可在这里直接触发更新',
                            'A newer desktop plugin is available — trigger the update here',
                          )
                        : L10n.t(
                            '电脑端插件有新版本：本机形态需按指引更新',
                            'A newer desktop plugin is available — follow the guide for your install',
                          ),
                    onTap: _pluginCheckRunning
                        ? null
                        : store.pluginUpdateJournal != null
                        ? () => unawaited(_updateJournalActions(store))
                        : (!store.api.pluginUpdate.contentUpdateAvailable ||
                                  store.api.pluginUpdate.canSelfUpdate
                              ? _triggerPluginUpdate
                              : _showPluginUpdateGuidance),
                    trailing: _pluginCheckRunning
                        ? Text(
                            L10n.t('检查中…', 'Checking…'),
                            style: TextStyle(fontSize: 12, color: brand),
                          )
                        : _pendingPluginCheckId != null
                        ? Text(
                            L10n.t('继续检查 ▸', 'Continue ▸'),
                            style: TextStyle(fontSize: 12, color: brand),
                          )
                        : store.pluginUpdateJournal == null
                        ? Text(
                            !store.api.pluginUpdate.contentUpdateAvailable
                                ? L10n.t('检查 ▸', 'Check ▸')
                                : store.api.pluginUpdate.canSelfUpdate
                                ? L10n.t('更新 ▸', 'Update ▸')
                                : L10n.t('指引 ▸', 'Guide ▸'),
                            style: TextStyle(fontSize: 12, color: brand),
                          )
                        : Text(
                            L10n.t('处理 ▸', 'Manage ▸'),
                            style: TextStyle(fontSize: 12, color: brand),
                          ),
                  ),
                  if (store.api.pluginUpdate.transaction != null ||
                      store.pluginUpdateJournal != null ||
                      store.api.pluginUpdate.checkLog.isNotEmpty)
                    _updateProgressCard(store),
                  _row(
                    leading: const Icon(Icons.sync_outlined),
                    title: L10n.t('检查 App 更新', 'Check App updates'),
                    sub: store.updateChecking
                        ? L10n.t('检查中…', 'Checking…')
                        : L10n.t(
                            '检查电脑端提供的固定 App 发布',
                            'Check host-provided fixed App releases',
                          ),
                    trailing: TextButton(
                      onPressed: store.updateChecking || _updateFlowBusy
                          ? null
                          : _checkUpdate,
                      child: Text(
                        store.updateChecking
                            ? L10n.t('检查中…', 'Checking…')
                            : L10n.t('检查 ▸', 'Check ▸'),
                        style: TextStyle(fontSize: 12, color: brand),
                      ),
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.auto_awesome_outlined),
                    title: L10n.t('角色素材', 'Character assets'),
                    sub: L10n.t(
                      'PC2005-cloud/dsh-pet · MIT（经 dsh-dafeiyu 转码）',
                      'PC2005-cloud/dsh-pet · MIT (encoded via dsh-dafeiyu)',
                    ),
                  ),
                  _row(
                    leading: const Icon(Icons.monitor_heart_outlined),
                    title: L10n.t('环境诊断', 'Diagnostics'),
                    sub: _diagLoaded
                        ? '${L10n.t('检测完成 · ', 'Done · ')}$_diagTime'
                        : L10n.t(
                            '检测当前环境各项能力',
                            'Check environment capabilities',
                          ),
                    trailing: TextButton(
                      onPressed: _openDiag,
                      child: Text(
                        L10n.t('查看 ▸', 'View ▸'),
                        style: TextStyle(fontSize: 12, color: brand),
                      ),
                    ),
                  ),
                  _row(
                    key: const ValueKey('settings-log-level'),
                    leading: const Icon(Icons.tune_outlined),
                    title: L10n.t('日志记录级别', 'Log level'),
                    sub: L10n.t(
                      '影响之后写入的日志；默认 info，debug 仅排障时开启；warn/error 保留',
                      'Affects logs written from now on; default info, debug only for troubleshooting; warn/error kept',
                    ),
                    trailing: Text(
                      _logLevelName(AppLog.instance.level),
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: brand,
                      ),
                    ),
                    onTap: _pickLogLevel,
                  ),
                  _row(
                    leading: const Icon(Icons.article_outlined),
                    title: L10n.t('应用日志', 'App log'),
                    sub: L10n.t(
                      '启动/连接/加载事件（排障用）',
                      'Startup/connection/load events (troubleshooting)',
                    ),
                    trailing: TextButton(
                      onPressed: _openLog,
                      child: Text(
                        L10n.t('查看 ▸', 'View ▸'),
                        style: TextStyle(fontSize: 12, color: brand),
                      ),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.only(top: 2, bottom: 4),
                    child: Text(
                      L10n.t(
                        '日志页的“显示筛选”只影响查看，不会改变记录级别。',
                        'The log page display filter only affects the view; it never changes the recording level.',
                      ),
                      key: const ValueKey('settings-log-filter-note'),
                      style: TextStyle(
                        fontSize: 11,
                        height: 1.5,
                        color: DshColors.ink3(context),
                      ),
                    ),
                  ),
                ]),
            ],
          ),
        ),
      ],
    );
  }

  /// v3.5（issue #96 第 1 条）：App 内横幅策略的当前值。
  String _inAppAlertsLabel() {
    switch (widget.store.inAppAlerts) {
      case InAppAlertsMode.auto:
        return L10n.t('跟随系统通知', 'Follow system');
      case InAppAlertsMode.on:
        return L10n.t('总是弹出', 'Always');
      case InAppAlertsMode.off:
        return L10n.t('从不', 'Never');
    }
  }

  void _pickInAppAlerts() {
    showChoiceSheet(
      context,
      title: L10n.t('App 内提醒', 'In-app alerts'),
      items: [
        (
          id: 'auto',
          name: L10n.t('跟随系统通知（默认）', 'Follow system notifications (default)'),
          sub: L10n.t(
            '系统通知可用时不弹横幅；不可用时用横幅兜底',
            'Banner only when system notifications are unavailable',
          ),
        ),
        (
          id: 'on',
          name: L10n.t('总是弹出', 'Always'),
          sub: L10n.t(
            '即使系统通知可用也弹横幅——会同时收到两种提醒',
            'Also show the banner when system notifications work',
          ),
        ),
        (
          id: 'off',
          name: L10n.t('从不', 'Never'),
          sub: L10n.t(
            '不弹横幅；系统通知不可用时也没有兜底',
            'No banner, even without system notifications',
          ),
        ),
      ],
      selectedId: widget.store.inAppAlerts.wire,
      onPick: (id) async {
        await widget.store.setInAppAlerts(InAppAlertsMode.fromWire(id));
      },
    );
  }

  /// 修改默认 Agent 预设（作用于之后新建的会话）
  void _pickDefaultPreset(AppStore store) {
    final cat = store.catalog;
    if (cat == null) return;
    final current = cat.defaults['agentPreset'] as String?;
    final msgr = ScaffoldMessenger.of(context);
    showChoiceSheet(
      context,
      title: L10n.t('默认 Agent 预设', 'Default agent preset'),
      items: [
        for (final p in cat.agentPresets)
          (id: p.id, name: p.name, sub: p.description),
      ],
      selectedId: current,
      footnote: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
      onPick: (id) async {
        try {
          await api.updateDefaults(agentPreset: id);
          await store.refreshAll();
          showToastAt(msgr, L10n.t('已设置默认预设', 'Default preset set'));
        } catch (e) {
          showToastAt(msgr, '${L10n.t('设置失败：', 'Failed: ')}$e');
        }
      },
    );
  }

  /// 修改默认权限预设（作用于之后新建的会话）
  void _pickDefaultPerm(AppStore store) {
    final cat = store.catalog;
    if (cat == null) return;
    final current = cat.defaults['permissionPreset'] as String?;
    final msgr = ScaffoldMessenger.of(context);
    showChoiceSheet(
      context,
      title: L10n.t('默认权限预设', 'Default permission preset'),
      items: [
        for (final p in cat.permissionPresets)
          (id: p.id, name: p.name, sub: p.description),
      ],
      selectedId: current,
      footnote: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
      onPick: (id) async {
        try {
          await api.updateDefaults(permissionPreset: id);
          await store.refreshAll();
          showToastAt(msgr, L10n.t('已设置默认权限', 'Default permission set'));
        } catch (e) {
          showToastAt(msgr, '${L10n.t('设置失败：', 'Failed: ')}$e');
        }
      },
    );
  }

  /// 不能自更新时展示**与实际安装方式对应的那一条**指引（可复制），而不是先诱导点"一键更新"。
  Future<void> _showPluginUpdateGuidance() async {
    final g = widget.store.api.pluginUpdate.guidance;
    final shape = widget.store.api.pluginUpdate.installShape;
    final lines = <String>[
      if (g != null && g.summary.isNotEmpty) g.summary,
      if (g != null) ...g.steps.map((s) => '· $s'),
      if (shape.isNotEmpty) '${L10n.t('安装方式', 'install shape')}: $shape',
    ];
    final commands = g?.commands ?? const <String>[];
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(L10n.t('电脑端插件更新指引', 'Desktop plugin update guide')),
        content: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              for (final l in lines)
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: Text(l, style: const TextStyle(fontSize: 13)),
                ),
              if (commands.isNotEmpty) ...[
                const SizedBox(height: 8),
                for (final c in commands)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Row(
                      children: [
                        Expanded(
                          child: SelectableText(
                            c,
                            style: const TextStyle(
                              fontFamily: 'monospace',
                              fontSize: 12,
                            ),
                          ),
                        ),
                        TextButton(
                          onPressed: () async {
                            await Clipboard.setData(ClipboardData(text: c));
                            if (ctx.mounted)
                              showToast(ctx, L10n.t('已复制', 'Copied'));
                          },
                          child: Text(
                            L10n.t('复制', 'Copy'),
                            style: const TextStyle(fontSize: 12),
                          ),
                        ),
                      ],
                    ),
                  ),
              ],
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: Text(L10n.t('关闭', 'Close')),
          ),
        ],
      ),
    );
  }

  /// issue #96：异步更新检查（force 手动刷新）；超时保留 checkId 并提示，不弹裸超时。
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final session = widget.store.sessionId;
    if (_settingsSessionId != null && session != _settingsSessionId) {
      _pendingPluginCheckId = null;
    }
    _settingsSessionId = session;
  }

  Future<Map<String, dynamic>?> _runPluginUpdateCheck({
    String? resumeCheckId,
  }) async {
    if (_pluginCheckRunning) return null;
    setState(() => _pluginCheckRunning = true);
    try {
      var resume = resumeCheckId;
      while (true) {
        try {
          final response = resume != null
              ? await widget.store.api.resumePluginUpdateCheck(
                  resume,
                  totalTimeout: widget.pluginCheckTotalTimeout,
                )
              : await widget.store.api.checkPluginUpdateAsync(
                  force: true,
                  totalTimeout: widget.pluginCheckTotalTimeout,
                );
          _pendingPluginCheckId = null;
          return response;
        } on PluginUpdateCheckExpired {
          _pendingPluginCheckId = null;
          if (mounted) {
            showToast(
              context,
              L10n.t(
                '上次检查已过期，正在重新检查',
                'The previous check expired; starting a new check',
              ),
            );
          }
          if (resume == null) return null;
          resume = null; // 404/410：清掉旧 checkId 后自动重启检查。
          continue;
        } on PluginUpdateCheckTimeout catch (error) {
          _pendingPluginCheckId = error.checkId;
          if (mounted) {
            showToast(
              context,
              L10n.t(
                '检查仍在电脑端进行，可再次点击“继续检查”或查看更新日志',
                'The check is still running on the desktop; tap “Continue check” again or view the update log',
              ),
            );
          }
          return null;
        }
      }
    } on ApiException catch (error) {
      if (mounted) {
        showToast(
          context,
          '${L10n.t('检查暂不可用：', 'Check unavailable: ')}${error.code ?? error.message}',
        );
      }
      return null;
    } finally {
      if (mounted) setState(() => _pluginCheckRunning = false);
    }
  }

  /// 在手机上触发电脑端插件更新。
  ///
  /// Legacy prepare 可在确认前查询候选，但不启动最终插件更新 POST。prepare 失败后
  /// 保留同一 opId；prepareId 与目标版本持久化后，重启 App 仍会先显示最终确认。
  Future<void> _triggerPluginUpdate({
    String? retryPrepareOpId,
    PluginUpdateJournal? preparedJournal,
  }) async {
    final store = widget.store;
    var opId = '';
    var pluginVersion = '';
    var targetAppVersion = '';
    var targetContentSha256 = '';
    String? prepareId;
    var legacy = false;
    try {
      if (preparedJournal != null &&
          preparedJournal.phase == UpdatePhase.pluginPrepared) {
        opId = preparedJournal.opId;
        pluginVersion = preparedJournal.targetVersion;
        targetAppVersion = preparedJournal.appVersion;
        targetContentSha256 = preparedJournal.targetContentSha256;
        prepareId = preparedJournal.prepareId;
        legacy = true;
      } else if (retryPrepareOpId != null) {
        final pending = store.pluginUpdateJournal;
        if (pending == null ||
            !pending.isPreparationPhase ||
            pending.opId != retryPrepareOpId) {
          return;
        }
        opId = pending.opId;
        legacy = true;
        final prepared = await store.preparePluginUpdate(opId: opId);
        final current = store.pluginUpdateJournal;
        if ((prepared['action'] != 'prepared' &&
                prepared['action'] != 'confirmation-required') ||
            current?.prepareId == null) {
          if (mounted) {
            showToast(
              context,
              store.pluginUpdateNotice ??
                  L10n.t('无法准备插件更新', 'Could not prepare plugin update'),
            );
          }
          return;
        }
        pluginVersion = current!.targetVersion;
        targetAppVersion = current.appVersion;
        targetContentSha256 = current.targetContentSha256;
        prepareId = current.prepareId;
      } else {
        final response = await _runPluginUpdateCheck(
          resumeCheckId: _pendingPluginCheckId,
        );
        if (!mounted || response == null) return;
        final rawStatus = response['pluginUpdate'];
        if (rawStatus is Map) {
          // 检查结果也是最新状态：刷新后行文案/是否可自更新都跟着变。
          store.api.pluginUpdate = PluginUpdateStatus.fromJson(
            Map<String, dynamic>.from(rawStatus),
          );
          setState(() {});
        }
        final update = response['pluginUpdate'];
        final candidate = update is Map ? update['candidate'] : null;
        final state = update is Map ? update['state'] : null;
        if (candidate is! Map || state != 'update-available') {
          final reason = update is Map ? update['reason'] : null;
          final text = switch (state) {
            'up-to-date' || 'local-ahead' => L10n.t(
              '电脑端插件已是最新',
              'Desktop plugin is up to date',
            ),
            'disabled' => L10n.t(
              '电脑端已停用插件自动更新',
              'Automatic plugin updates are disabled on the desktop',
            ),
            _ =>
              '${L10n.t('检查暂不可用：', 'Check unavailable: ')}${reason ?? state ?? 'unknown'}',
          };
          showToast(context, text);
          return;
        }
        if (!store.api.pluginUpdate.canSelfUpdate) {
          await _showPluginUpdateGuidance();
          return;
        }
        final carrier = candidate['carrier'] is Map
            ? candidate['carrier'] as Map
            : const {};
        final plugin = candidate['plugin'] is Map
            ? candidate['plugin'] as Map
            : const {};
        pluginVersion = (plugin['version'] ?? carrier['version'] ?? '')
            .toString();
        targetContentSha256 = (plugin['contentSha256'] ?? '')
            .toString()
            .trim()
            .toLowerCase();
        targetAppVersion = (carrier['appVersion'] ?? '').toString();
        legacy = carrier['legacyMetadataMissing'] == true;
        opId = genRequestId();
        if (legacy) {
          final prepared = await store.preparePluginUpdate(
            opId: opId,
            candidate: Map<String, dynamic>.from(candidate),
          );
          final current = store.pluginUpdateJournal;
          if ((prepared['action'] != 'prepared' &&
                  prepared['action'] != 'confirmation-required') ||
              current?.prepareId == null) {
            if (mounted) {
              showToast(
                context,
                store.pluginUpdateNotice ??
                    L10n.t('无法准备插件更新', 'Could not prepare plugin update'),
              );
            }
            return;
          }
          opId = current!.opId;
          pluginVersion = current.targetVersion;
          targetAppVersion = current.appVersion;
          targetContentSha256 = current.targetContentSha256;
          prepareId = current.prepareId;
        }
      }
      if (pluginVersion.isEmpty ||
          targetAppVersion.isEmpty ||
          (legacy && prepareId == null)) {
        if (legacy && opId.isNotEmpty) {
          await store.abandonPluginUpdatePreparation(opId);
        }
        if (!mounted) return;
        showToast(
          context,
          L10n.t(
            '更新候选缺少插件或 App 目标版本',
            'Update candidate is missing a plugin or App target version',
          ),
        );
        return;
      }
      if (!mounted) return;
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(L10n.t('更新电脑端插件？', 'Update desktop plugin?')),
          content: Text(
            L10n.t(
              '插件目标版本：$pluginVersion\nApp 目标版本：$targetAppVersion\n电脑端宿主会重启，连接会短暂断开。',
              'Plugin target: $pluginVersion\nApp target: $targetAppVersion\nThe desktop host restarts and the connection briefly drops.',
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(L10n.t('开始更新', 'Update')),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) {
        if (legacy) await store.abandonPluginUpdatePreparation(opId);
        return;
      }
      await store.beginPluginUpdate(
        opId: opId,
        targetVersion: pluginVersion,
        targetContentSha256: targetContentSha256,
        targetAppVersion: targetAppVersion,
        prepareId: prepareId,
      );
      if (!mounted) return;
      final notice = store.pluginUpdateNotice;
      if (notice != null) showToast(context, notice);
    } catch (error) {
      if (mounted) showToast(context, store.pluginUpdateNotice ?? '$error');
    }
  }

  /// 进行中记录的状态说明（不同阶段该做什么不同）。
  String _journalSub(AppStore store) {
    return switch (store.pluginUpdateJournal?.phase) {
      UpdatePhase.pluginPreparePending => L10n.t(
        '正在准备插件候选；尚未提交安装',
        'Preparing the plugin candidate; installation has not been submitted',
      ),
      UpdatePhase.pluginPrepareRetry => L10n.t(
        '准备结果未确认；可用同一操作编号重试',
        'Prepare result is unknown; retry reuses the same operation id',
      ),
      UpdatePhase.pluginPrepared => L10n.t(
        '插件与 App 目标已固定；等待最终确认',
        'Plugin and App targets are fixed; waiting for final confirmation',
      ),
      UpdatePhase.appPending => L10n.t(
        '电脑端插件已确认；App 更新待安装/待核验',
        'Desktop plugin confirmed; the app update is pending install/verification',
      ),
      UpdatePhase.pluginConfirmed => L10n.t(
        '电脑端插件已更新；正在确定 App 目标…',
        'Desktop plugin updated; resolving the app target…',
      ),
      UpdatePhase.pluginRetry => L10n.t(
        '上次更新未确认；可重试，或取消并重新检查',
        'Last update was not confirmed; retry, or cancel and re-check',
      ),
      _ => L10n.t(
        '等待电脑端完成更新并重启…',
        'Waiting for the desktop plugin to restart…',
      ),
    };
  }

  /// 接续记录的出口：prepare 尚未 admission 时可同 opId 重试或安全取消；
  /// 已准备候选时回到最终确认，不提前发更新 POST。
  Future<void> _updateJournalActions(AppStore store) async {
    final journal = store.pluginUpdateJournal;
    if (journal == null) return;
    final prepared =
        journal.phase == UpdatePhase.pluginPrepared &&
        journal.prepareId != null &&
        journal.prepareId!.isNotEmpty;
    final preparing = journal.isPreparationPhase;
    final choice = await showModalBottomSheet<String>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('处理进行中的更新', 'Manage pending update'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            if (prepared)
              ListTile(
                title: Text(L10n.t('继续确认并更新', 'Review and continue update')),
                subtitle: Text(
                  L10n.t(
                    '沿用已准备的目标与操作编号；确认前不会安装',
                    'Keeps the prepared target and operation id; nothing installs before confirmation',
                  ),
                ),
                onTap: () => Navigator.of(ctx).pop('confirm-prepared'),
              )
            else if (preparing)
              ListTile(
                title: Text(L10n.t('重试准备', 'Retry preparation')),
                subtitle: Text(
                  L10n.t(
                    '使用同一操作编号安全重试；不会开始安装',
                    'Retries with the same operation id; installation does not start',
                  ),
                ),
                onTap: () => Navigator.of(ctx).pop('retry-prepare'),
              )
            else
              ListTile(
                title: Text(L10n.t('继续等待', 'Keep waiting')),
                subtitle: Text(
                  L10n.t(
                    '重连后会自动确认；不会先装 App',
                    'It continues automatically after reconnecting and never installs the app first',
                  ),
                ),
                onTap: () => Navigator.of(ctx).pop('wait'),
              ),
            ListTile(
              title: Text(
                preparing
                    ? L10n.t('取消准备', 'Cancel preparation')
                    : L10n.t('取消并重新检查', 'Cancel and re-check'),
              ),
              subtitle: Text(
                preparing
                    ? L10n.t(
                        '清除未提交的本地准备记录；不会触发插件更新',
                        'Clears the unsubmitted local preparation; no plugin update is triggered',
                      )
                    : L10n.t(
                        '清除本地旧目标，按电脑端当前状态重新检查；不会自动降级 App',
                        'Clears the local old target and re-checks the current desktop state; the app is never downgraded',
                      ),
              ),
              onTap: () =>
                  Navigator.of(ctx)
                      .pop(preparing ? 'cancel-prepare' : 'recheck'),
            ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (!mounted) return;
    if (choice == 'retry-prepare') {
      await _triggerPluginUpdate(retryPrepareOpId: journal.opId);
      return;
    }
    if (choice == 'confirm-prepared') {
      await _triggerPluginUpdate(preparedJournal: journal);
      return;
    }
    if (choice == 'cancel-prepare') {
      await store.abandonPluginUpdatePreparation(journal.opId);
      if (mounted)
        showToast(
          context,
          L10n.t('已取消插件更新准备', 'Plugin update preparation cancelled'),
        );
      return;
    }
    if (choice != 'recheck') return;
    await store.cancelUpdateAndRecheck();
    if (!mounted) return;
    final notice = store.pluginUpdateNotice;
    if (notice != null) showToast(context, notice);
  }

  /// 版本行的对齐尾注：未连接不判定；对齐时不加噪声；失配时说清**该动哪一端**。
  String _alignmentNote() {
    if (widget.store.api.pluginVersion.isEmpty) return '';
    return switch (widget.store.alignment.state) {
      AlignmentState.ok => '',
      AlignmentState.appOutdated =>
        ' · ${L10n.t('App 需更新', 'App needs update')}',
      AlignmentState.pluginOutdated =>
        ' · ${L10n.t('插件需更新', 'plugin needs update')}',
      AlignmentState.unknown => ' · ${L10n.t('对齐无法判定', 'alignment unknown')}',
    };
  }

  String _petSizeLabel(int height) {
    if (height <= 80) return L10n.t('迷你', 'Mini');
    if (height >= 106) return L10n.t('大', 'Large');
    return L10n.t('标准', 'Standard');
  }

  void _pickPetSize(AppStore store) {
    showChoiceSheet(
      context,
      title: L10n.t('宠物大小', 'Pet size'),
      items: [
        (id: '76', name: L10n.t('迷你', 'Mini'), sub: '76dp'),
        (id: '96', name: L10n.t('标准', 'Standard'), sub: '96dp'),
        (id: '116', name: L10n.t('大', 'Large'), sub: '116dp'),
      ],
      selectedId: '${store.petHeight}',
      onPick: (id) async {
        await store.setPetHeight(int.parse(id));
      },
    );
  }

  /// 桌面宠物操作说明弹窗（状态含义 + 手势操作）。
  void _showBubbleGuide() {
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(
          L10n.t('桌面宠物操作说明', 'Desktop pet guide'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
        ),
        content: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              _guideSection(L10n.t('状态', 'Status'), [
                (
                  L10n.t('动作跟随任务', 'Animation follows the task'),
                  L10n.t(
                    '空闲 / 思考 / 处理 / 待确认 / 完成 / 出错',
                    'Idle / thinking / working / waiting / done / error',
                  ),
                ),
                (
                  L10n.t('红色角标', 'Red badge'),
                  L10n.t('未读通知数（60 秒后自动消退）', 'Unread count (clears after 60s)'),
                ),
                (
                  L10n.t('状态气泡', 'Status bubble'),
                  L10n.t(
                    '显示当前任务与进度，点它打开面板',
                    'Shows the task and progress; tap for panel',
                  ),
                ),
              ]),
              const SizedBox(height: 10),
              _guideSection(L10n.t('手势', 'Gestures'), [
                (
                  L10n.t('点头部 / 身体 / 尾巴', 'Tap head / body / tail'),
                  L10n.t('摸头 / 戳一下 / 碰尾巴', 'Head pat / poke / tail'),
                ),
                (
                  L10n.t('双击', 'Double tap'),
                  L10n.t('摸头（专属台词）', 'Head pat (special line)'),
                ),
                (
                  L10n.t('拖动', 'Drag'),
                  L10n.t(
                    '悬空，松手落地并吸附到最近边缘',
                    'Lift, then land and snap to the nearest edge',
                  ),
                ),
                (
                  L10n.t('长按', 'Long press'),
                  L10n.t('打开 / 收起面板', 'Open / close panel'),
                ),
                (
                  L10n.t('贴边 5 秒', '5s at the edge'),
                  L10n.t(
                    '缩进边缘并虚化，点一下滑出',
                    'Tucks in and fades; tap to slide out',
                  ),
                ),
              ]),
              const SizedBox(height: 10),
              _guideSection(L10n.t('面板', 'Panel'), [
                (
                  L10n.t('内容', 'Content'),
                  L10n.t(
                    '运行中会话 / 最近通知 / 用量与额度 / 打开 App / 去充值',
                    'Active sessions / notifications / usage & allowance / open app / top up',
                  ),
                ),
                (
                  L10n.t('关闭', 'Close'),
                  L10n.t('点面板外任意位置', 'Tap anywhere outside'),
                ),
                (
                  L10n.t('关闭宠物', 'Turn off pet'),
                  L10n.t(
                    '面板底部的「关闭宠物」',
                    'Use "Turn off pet" at the bottom of the panel',
                  ),
                ),
              ]),
            ],
          ),
        ),
        actions: [
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text(L10n.t('知道了', 'Got it')),
          ),
        ],
      ),
    );
  }

  Widget _guideSection(String title, List<(String, String)> rows) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          title,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w700,
            color: DshColors.brand(context),
          ),
        ),
        const SizedBox(height: 4),
        for (final (k, v) in rows)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '$k：',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: ink2,
                  ),
                ),
                Expanded(
                  child: Text(v, style: TextStyle(fontSize: 13, color: ink3)),
                ),
              ],
            ),
          ),
      ],
    );
  }

  /// 选择界面语言（中文 / English），即时生效 + 持久化。
  /// issue #52：工作步骤展示模式（四档）→ 一行中文摘要（按桌面策略表写实际行为）。
  String _stepDisplayModeSummary(WorkStepDisplayMode mode) {
    switch (mode) {
      case WorkStepDisplayMode.concise:
        return L10n.t(
          '简洁：已完成轮折叠成一行；运行中只显示过程段摘要（含状态/进度），活动条隐藏',
          'Concise: completed turns fold into one line; running turns show only the segment summary (status/progress), activity bar hidden',
        );
      case WorkStepDisplayMode.standard:
        return L10n.t(
          '标准：已完成轮折叠成一行；运行中过程组收起、只显示组抬头，详情收起（默认）',
          'Standard: completed turns fold into one line; running groups stay collapsed with headers only (default)',
        );
      case WorkStepDisplayMode.detailed:
        return L10n.t(
          '详细：已完成轮展开过程段、组抬头折叠；运行中组抬头展开、行摘要、详情收起',
          'Detailed: completed turns expand segments with collapsed group headers; running groups expand with row summaries',
        );
      case WorkStepDisplayMode.expanded:
        return L10n.t(
          '完全展开：运行中当前轮不分组、详情自动展开；已完成轮行摘要、详情收起',
          'Expanded: the running turn is flat with details expanded; completed turns show row summaries only',
        );
    }
  }

  Future<void> _pickStepDisplayMode(AppStore store) async {
    final brand = DshColors.brand(context);
    final choice = await showModalBottomSheet<WorkStepDisplayMode>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('工作步骤展示模式', 'Work-step display mode'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            for (final mode in WorkStepDisplayMode.values)
              ListTile(
                title: Text(
                  switch (mode) {
                    WorkStepDisplayMode.concise => L10n.t('简洁', 'Concise'),
                    WorkStepDisplayMode.standard => L10n.t('标准', 'Standard'),
                    WorkStepDisplayMode.detailed => L10n.t('详细', 'Detailed'),
                    WorkStepDisplayMode.expanded => L10n.t('完全展开', 'Expanded'),
                  },
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: store.stepDisplayMode == mode
                        ? FontWeight.w700
                        : FontWeight.w400,
                    color: store.stepDisplayMode == mode ? brand : null,
                  ),
                ),
                subtitle: Text(
                  _stepDisplayModeSummary(mode),
                  style: const TextStyle(fontSize: 11),
                ),
                trailing: store.stepDisplayMode == mode
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(mode),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (choice != null) await store.setStepDisplayMode(choice);
  }

  Future<void> _pickTurnFoldTiming(AppStore store) async {
    final brand = DshColors.brand(context);
    final choice = await showModalBottomSheet<TurnFoldTiming>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('过程收起时机', 'Process fold timing'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            for (final timing in TurnFoldTiming.values)
              ListTile(
                title: Text(
                  timing == TurnFoldTiming.onNewMessage
                      ? L10n.t('下次有新消息时', 'When the next message arrives')
                      : L10n.t('回答结束后', 'After the answer ends'),
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: store.turnFoldTiming == timing
                        ? FontWeight.w700
                        : FontWeight.w400,
                    color: store.turnFoldTiming == timing ? brand : null,
                  ),
                ),
                trailing: store.turnFoldTiming == timing
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(timing),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (choice != null) await store.setTurnFoldTiming(choice);
  }

  Future<void> _pickLanguage(AppStore store) async {
    final brand = DshColors.brand(context);
    final choice = await showModalBottomSheet<String>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('选择语言', 'Choose language'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            for (final (id, name) in [('zh', '中文'), ('en', 'English')])
              ListTile(
                title: Text(
                  name,
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: store.language == id
                        ? FontWeight.w700
                        : FontWeight.w400,
                    color: store.language == id ? brand : null,
                  ),
                ),
                trailing: store.language == id
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(id),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (choice != null) await store.setLanguage(choice);
  }

  Future<void> _checkUpdate() async {
    final store = widget.store;
    // 先把电脑端最新状态与手机端接续记录对齐：否则刚完成插件更新时，
    // 本地 journal 仍停在“未确认”，会把 App 更新挡在门禁外。
    try {
      final epoch = store.api.connectionEpoch;
      final identity = store.api.connectionIdentity;
      final data = await store.api.getJson('/api/bootstrap');
      store.api.absorbBootstrapIfCurrent(
        data,
        epoch: epoch,
        identity: identity,
      );
    } catch (_) {}
    if (store.pluginUpdateJournal != null) {
      try {
        await store.resumePluginUpdate();
      } catch (_) {}
    }
    if (!mounted) return;
    // 刚完成插件更新时，宿主重启后载体的导入/校验可能还需要几秒：
    // 先等固定发布就绪，避免用户马上点“检查 App 更新”却拿到“缺少固定发布快照”。
    var waited = 0;
    while (mounted &&
        store.hostReleasePointer == null &&
        store.api.pluginUpdate.upToDate &&
        waited < 12) {
      await Future<void>.delayed(const Duration(milliseconds: 500));
      waited++;
      try {
        final epoch = store.api.connectionEpoch;
        final identity = store.api.connectionIdentity;
        final data = await store.api.getJson('/api/bootstrap');
        store.api.absorbBootstrapIfCurrent(
          data,
          epoch: epoch,
          identity: identity,
        );
      } catch (_) {}
    }
    if (!mounted) return;
    // 两端编排（F8）：**唯一判据在 store.appUpdateGate()**，这里只是同一个门禁的入口
    store.updateChecking = true;
    if (mounted) setState(() {});
    final outcome = await Updater.check(store);
    store.updateChecking = false;
    if (!mounted) return;
    setState(() {});
    switch (outcome.verdict) {
      case UpdateVerdict.updateAvailable:
        final candidate = outcome.candidate;
        if (candidate == null) return;
        store.setUpdateCandidate(candidate);
        _updateFlowBusy = true;
        setState(() {});
        await runUpdateFlow(context, store, candidate);
        _updateFlowBusy = false;
        if (mounted) setState(() {});
        break;
      case UpdateVerdict.upToDate:
        showToast(
          context,
          outcome.error ?? L10n.t('已是最新版本', 'Already up to date'),
        );
        break;
      case UpdateVerdict.remoteOlder:
        showToast(
          context,
          L10n.t(
            '电脑端固定发布低于当前版本，已忽略',
            'Host fixed release is older than current — ignored',
          ),
        );
        break;
    }
  }

  /// 最近一次插件更新检查的脱敏诊断：与桌面端「检查详情」显示同一份内容。
  /// 插件更新详情：检查诊断 + 安装进度合并展示（与桌面端同一份内容）。
  void _openPluginUpdateDetails() {
    final store = widget.store;
    final checkLines = store.api.pluginUpdate.checkLog;
    final opId = store.pluginUpdateLogOpId;
    if (checkLines.isEmpty && opId.isEmpty) return;
    showSheet(context, L10n.t('插件更新详情', 'Plugin update details'), [
      _PluginUpdateDetailsPanel(
        key: ValueKey('plugin-update-details-$opId'),
        checkLines: checkLines,
        opId: opId,
        client: store.api,
        transaction: store.api.pluginUpdate.transaction,
      ),
    ]);
  }

  /// #136：日志记录级别（写入/展示阈值）；失败保持原值。
  void _pickLogLevel() {
    final msgr = ScaffoldMessenger.of(context);
    showChoiceSheet(
      context,
      title: L10n.t('日志记录级别', 'Log level'),
      selectedId: AppLog.instance.level.name,
      items: [
        (
          id: AppLogLevel.debug.name,
          name: L10n.t('调试（debug）', 'Debug'),
          sub: L10n.t(
            '记录所有日志，包括高频排障信息；可能增加日志体积',
            'Record everything, including high-frequency troubleshooting data; may increase log size',
          ),
        ),
        (
          id: AppLogLevel.info.name,
          name: L10n.t('信息（info）', 'Info'),
          sub: L10n.t(
            '默认；启动、连接、关键动作',
            'Default; startup, connection, key actions',
          ),
        ),
        (
          id: AppLogLevel.warn.name,
          name: L10n.t('警告（warn）', 'Warning'),
          sub: L10n.t('仅警告与错误', 'Warnings and errors only'),
        ),
        (
          id: AppLogLevel.error.name,
          name: L10n.t('错误（error）', 'Error'),
          sub: L10n.t('仅错误', 'Errors only'),
        ),
      ],
      footnote: L10n.t(
        '只影响之后写入的日志；已有日志不删除；日志页显示筛选不会改变记录级别。',
        'Affects only logs written from now on; existing logs are kept; the log page display filter never changes the recording level.',
      ),
      onPick: (id) async {
        final level = AppLogLevel.tryParse(id) ?? AppLogLevel.info;
        final failure = await AppLog.instance.setLevel(level);
        if (!mounted) return;
        if (failure != null) {
          showToastAt(msgr, '${L10n.t('设置失败：', 'Failed: ')}$failure');
          return;
        }
        setState(() {});
      },
    );
  }

  String _logLevelName(AppLogLevel level) => switch (level) {
    AppLogLevel.debug => L10n.t('调试', 'Debug'),
    AppLogLevel.info => L10n.t('信息', 'Info'),
    AppLogLevel.warn => L10n.t('警告', 'Warning'),
    AppLogLevel.error => L10n.t('错误', 'Error'),
  };

  /// 应用日志：查看 / 复制 / 清空（#136 级别过滤）。
  Future<void> _openLog() async => showLogSheet(context);

  Future<void> _openDiag() async {
    // 每次打开都实时拉取（修复：旧版只在首次加载，之后永远显示过期版本）
    await _loadDiag();
    if (!mounted) return;
    ScaffoldMessenger.of(context).clearSnackBars();
    showSheet(context, L10n.t('环境诊断', 'Diagnostics'), [
      ConstrainedBox(
        constraints: const BoxConstraints(maxHeight: 320),
        child: SingleChildScrollView(
          child: SelectableText(
            _diagText,
            style: TextStyle(
              fontSize: 13,
              height: 1.7,
              color: DshColors.ink(context),
            ),
          ),
        ),
      ),
      const SizedBox(height: 12),
      FilledButton(
        onPressed: () => _copy(_diagText),
        child: Text(L10n.t('复制', 'Copy')),
      ),
    ]);
  }

  Future<void> _copy(String text) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (mounted) {
      showToast(context, L10n.t('已复制', 'Copied'));
    }
  }
}
