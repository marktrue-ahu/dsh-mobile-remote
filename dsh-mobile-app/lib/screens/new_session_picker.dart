// GitLab #201：新建会话的「模型与推理强度 / 权限预设」入口。
//
// 与会话内**共用** #189 的全屏抽屉（`model_permission_drawer.dart`），区别只有提交目标：
// 抽屉把选择写进 `NewSessionModelDraft` / `NewSessionPermissionDraft`，点「创建」时由
// `showNewSessionSheet` 随创建请求提交，不修改当前会话的 `sessionConfig`。
//
// 本文件独立于 `sheets.dart` 的新建会话段，避免与并行任务（#200 团队开关）在同一区域冲突。
import 'package:flutter/material.dart';

import '../fmt.dart';
import '../l10n.dart';
import '../models.dart';
import '../store.dart';
import '../theme.dart';
import 'model_permission_drawer.dart';

/// 打开新建会话模式的模型/权限抽屉。[initialTab] 0 = 模型与推理；1 = 权限预设。
Future<void> showNewSessionModelPermissionDrawer(
  BuildContext context,
  AppStore store, {
  required NewSessionModelDraft draft,
  required NewSessionPermissionDraft permissionDraft,
  int initialTab = 0,
  VoidCallback? onDraftChanged,
}) {
  return showModelPermissionDrawer(
    context,
    store,
    initialTab: initialTab,
    draft: draft,
    permissionDraft: permissionDraft,
    onDraftChanged: onDraftChanged,
  );
}

/// 新建会话弹层里的两行入口（模型与推理强度 / 权限预设）。
///
/// 两行打开同一个抽屉，只决定初始 Tab——与会话内两个图标入口的语义一致。
class NewSessionPickerRows extends StatelessWidget {
  final AppStore store;
  final NewSessionModelDraft draft;
  final NewSessionPermissionDraft permissionDraft;
  final VoidCallback? onChanged;

  const NewSessionPickerRows({
    super.key,
    required this.store,
    required this.draft,
    required this.permissionDraft,
    this.onChanged,
  });

  String _effortLabel(CatalogModel? model, String? effortId) {
    if (effortId == null) return L10n.t('模型默认', 'Model default');
    for (final effort
        in model?.reasoning?.efforts ?? const <ReasoningEffort>[]) {
      if (effort.id == effortId) return effort.name;
    }
    return effortId;
  }

  String get _modelSummary {
    if (draft.needsModelReselection) {
      return L10n.t(
        '原选模型已不可用，请重新选择',
        'Selected model unavailable; choose again',
      );
    }
    if (draft.needsEffortReselection) {
      return L10n.t(
        '原选强度已不可用，请重新选择',
        'Selected effort unavailable; choose again',
      );
    }
    final model = draft.model;
    if (model == null) return L10n.t('电脑端默认', 'Desktop default');
    return '${model.name} · ${_effortLabel(model, draft.reasoningEffort)}';
  }

  String get _permissionSummary {
    final id = permissionDraft.permissionPreset;
    // 与抽屉一致：优先用目录里的本地化预设名，未知预设回退到固定文案。
    final preset = store.catalog?.permissionPresets
        .where((p) => p.id == id)
        .firstOrNull;
    final name = preset?.name ??
        permNameOf(id) ??
        L10n.t('默认（工作区写入）', 'Default (Workspace Write)');
    final needsConfirm =
        id == 'danger-full-access' && !permissionDraft.confirmed;
    return '$name${needsConfirm ? L10n.t(' · 需风险确认', ' · confirm required') : ''}';
  }

  void _open(BuildContext context, int initialTab) {
    showNewSessionModelPermissionDrawer(
      context,
      store,
      draft: draft,
      permissionDraft: permissionDraft,
      initialTab: initialTab,
      onDraftChanged: onChanged,
    );
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _row(
          context,
          key: const ValueKey('new-session-model-row'),
          icon: Icons.smart_toy_outlined,
          title: L10n.t('模型与推理强度', 'Model & Reasoning Effort'),
          summary: _modelSummary,
          onTap: () => _open(context, 0),
        ),
        _row(
          context,
          key: const ValueKey('new-session-permission-row'),
          icon: Icons.shield_outlined,
          title: L10n.t('权限预设', 'Permission Preset'),
          summary: _permissionSummary,
          onTap: () => _open(context, 1),
        ),
      ],
    );
  }

  Widget _row(
    BuildContext context, {
    required Key key,
    required IconData icon,
    required String title,
    required String summary,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: key,
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 2),
        child: Row(
          children: [
            Icon(icon, size: 15, color: DshColors.ink3(context)),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: const TextStyle(fontSize: 14)),
                  Text(
                    summary,
                    style: TextStyle(
                      fontSize: 11.5,
                      color: DshColors.ink3(context),
                    ),
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            Text(
              L10n.t('选择 ▸', 'Choose ▸'),
              style: TextStyle(fontSize: 12, color: DshColors.brand(context)),
            ),
          ],
        ),
      ),
    );
  }
}
