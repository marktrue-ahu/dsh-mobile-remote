// GitLab #200（F4）：会话内「智能体团队」开关（对齐上游 eafd991 / 4a106e6）。
//
// 契约（docs/03-api.md §6.32）：
// - `config.teamMode == null` = 宿主不支持（或该会话没有投影）→ 隐藏开关，不渲染假开关；
// - 子代理会话不拥有团队选择（只认 `origin`；用户 fork 出来的独立会话仍是新的根）；
// - `enabled` 只认插件回传的投影，不做乐观更新——切换失败时开关保持原状并提示；
// - 与代理面板（#142/#180）划界：本开关只管「当前根会话是否启用团队模式」，
//   代理/子代理树与团队任务板仍由代理面板呈现；两者写同一个内核选择（setEnabled），
//   宿主侧共用同一把 pending 锁，不各自维护状态。
import 'package:flutter/material.dart';

import '../l10n.dart';
import '../store.dart';
import '../theme.dart';
import '../toast.dart';

/// 会话级团队开关。放在模型与权限抽屉的 Tab1（会话入口），不进入新建会话草稿。
class TeamModeSwitch extends StatefulWidget {
  final AppStore store;

  /// #201：新建会话复用抽屉时传 false——团队选择不属于新建草稿（内核创建时定默认）。
  final bool enabled;

  const TeamModeSwitch({super.key, required this.store, this.enabled = true});

  @override
  State<TeamModeSwitch> createState() => _TeamModeSwitchState();
}

class _TeamModeSwitchState extends State<TeamModeSwitch> {
  bool _saving = false;

  AppStore get _store => widget.store;

  Future<void> _toggle(bool value) async {
    if (_saving) return;
    final messenger = ScaffoldMessenger.of(context);
    setState(() => _saving = true);
    try {
      // 与模型/强度同一条写入路径（`POST /m/api/session-config`）。
      await _store.applySessionConfig({'teamEnabled': value});
    } catch (e) {
      showToastAt(messenger, '${L10n.t('切换失败：', 'Switch failed: ')}$e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  String _subtitle(bool enabled, int tasks) {
    if (!enabled) {
      return L10n.t(
        '开启后子代理共用任务板；只影响当前根会话',
        'Teammates share a task board; root session only',
      );
    }
    if (tasks > 0) {
      return L10n.t(
        '共享任务板 · $tasks 个任务',
        'Shared task board · $tasks tasks',
      );
    }
    return L10n.t(
      '共享任务板已开启，子代理共同认领任务',
      'Shared task board on — teammates claim tasks',
    );
  }

  @override
  Widget build(BuildContext context) {
    final mode = _store.sessionConfig.teamMode;
    // 旧宿主/无投影（null）不显示；子代理会话不拥有选择；新建草稿不显示。
    if (!widget.enabled || mode == null) return const SizedBox.shrink();
    if (_store.currentSessionIsSubagent) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Container(
        key: const ValueKey('team-mode-section'),
        padding: const EdgeInsets.fromLTRB(14, 10, 8, 10),
        decoration: BoxDecoration(
          color: DshColors.surface(context),
          borderRadius: BorderRadius.circular(14),
        ),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    L10n.t('智能体团队', 'Agent Team'),
                    style: const TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    L10n.t('启用智能体团队协作', 'Enable agent team collaboration'),
                    style: const TextStyle(fontSize: 14),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    _subtitle(mode.enabled, mode.tasks),
                    style: TextStyle(
                      fontSize: 11.5,
                      color: DshColors.ink2(context),
                    ),
                  ),
                  if (mode.failure != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 4),
                      child: Text(
                        '${L10n.t('任务板状态异常：', 'Task board error: ')}${mode.failure}',
                        style: TextStyle(
                          fontSize: 11.5,
                          color: DshColors.danger(context),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            Semantics(
              label: L10n.t('启用智能体团队协作', 'Enable agent team collaboration'),
              child: Switch(
                key: const ValueKey('team-mode-toggle'),
                value: mode.enabled,
                onChanged: _saving ? null : _toggle,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
