// #249 T11：电脑端设置修改记录（只读审计查询页；分页/空/错误/刷新/加载更多）。
//
// 安全边界：仅展示宿主白名单 DTO（时间/来源/命名空间/字段路径模板/动作/结果/请求 ID/revision/
// 稳定结果码）；绝不展示设置值、密钥、引用名、摘要、掩码、草稿或原始异常。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../host_settings_v2.dart';
import '../l10n.dart';
import '../store.dart';
import '../theme.dart';

class ApiHostSettingV2AuditSource implements HostSettingV2AuditSource {
  final Api api;
  const ApiHostSettingV2AuditSource(this.api);
  @override
  Future<HostSettingV2AuditPage> fetchAudit({
    int limit = 50,
    String? cursor,
    String? ns,
    String? requestId,
  }) => api.hostSettingsV2Audit(limit: limit, cursor: cursor, ns: ns, requestId: requestId);
}

String _auditErrorKind(Object error) {
  if (error is FormatException) return 'invalid';
  if (error is ApiException) {
    if (error.status == 401) return 'auth';
    if (error.status == 403) return 'denied';
    if (error.status == 404 || error.status == 405) return 'unsupported';
    if (error.status == 429) return 'rate';
    if (error.code == 'audit-unavailable' || error.status == 503) return 'unavailable';
    if (error.status == null) return 'offline';
    return 'server';
  }
  return 'server';
}

String _auditErrorTitle(String kind) => switch (kind) {
  'auth' => L10n.t('访问口令未通过验证', 'Authentication failed'),
  'denied' => L10n.t('电脑端拒绝了修改记录查询', 'The computer denied the change log request'),
  'rate' => L10n.t('请求过于频繁', 'Too many requests'),
  'offline' => L10n.t('无法连接电脑端', 'Cannot reach the computer'),
  'invalid' => L10n.t('电脑端返回了无法识别的修改记录数据', 'The computer returned unrecognized change log data'),
  'unsupported' => L10n.t('当前电脑端不支持查看修改记录', 'This computer does not support the change log'),
  'unavailable' => L10n.t('修改记录暂不可用', 'Change log is unavailable'),
  _ => L10n.t('读取修改记录失败', 'Failed to read the change log'),
};

String _auditErrorHint(String kind) => switch (kind) {
  'auth' => L10n.t('请在电脑上重新扫码连接后再试', 'Scan the QR code on the computer again, then retry'),
  'denied' => L10n.t('请检查电脑端插件状态后重试', 'Check the plugin on the computer and retry'),
  'rate' => L10n.t('请稍后重试', 'Try again later'),
  'offline' => L10n.t('请检查连接后重试', 'Check the connection and retry'),
  'invalid' => L10n.t(
    '请在电脑端 DSH 插件页更新 dsh-mobile-remote 后重试，或稍后再试',
    'Update dsh-mobile-remote on the desktop DSH Plugins page and retry, or try again later',
  ),
  'unsupported' => L10n.t(
    '请在电脑端 DSH 插件页更新 dsh-mobile-remote 后重试',
    'Update dsh-mobile-remote on the desktop DSH Plugins page and retry',
  ),
  'unavailable' => L10n.t('电脑端审计存储不可用，请检查电脑端后重试', 'Audit storage is unavailable on the computer; check it and retry'),
  _ => L10n.t('请稍后重试', 'Try again later'),
};

String _formatLocalTime(DateTime? value) {
  if (value == null) return '—';
  String two(int n) => n.toString().padLeft(2, '0');
  return '${value.year}-${two(value.month)}-${two(value.day)} ${two(value.hour)}:${two(value.minute)}:${two(value.second)}';
}

class HostSettingsAuditScreen extends StatefulWidget {
  final AppStore store;
  final HostSettingV2AuditSource dataSource;

  const HostSettingsAuditScreen({
    super.key,
    required this.store,
    required this.dataSource,
  });

  @override
  State<HostSettingsAuditScreen> createState() => _HostSettingsAuditScreenState();
}

class _HostSettingsAuditScreenState extends State<HostSettingsAuditScreen> {
  final List<HostSettingV2AuditEntry> _items = [];
  final Set<String> _expanded = {};
  String? _nextCursor;
  int _maxRecords = 500;
  int _maxDays = 90;
  bool _loading = true;
  bool _loadingMore = false;
  bool _refreshing = false;
  String _errorKind = '';
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load(refresh: true, initial: true));
  }

  Future<void> _load({required bool refresh, bool initial = false, bool more = false}) async {
    if (!mounted) return;
    if (more && (_loadingMore || _nextCursor == null)) return;
    final requestId = ++_generation;
    setState(() {
      if (more) {
        _loadingMore = true;
      } else {
        _loadingMore = false;
        if (initial) {
          _loading = true;
        } else {
          _refreshing = true;
        }
      }
    });
    try {
      final page = await widget.dataSource.fetchAudit(
        limit: 50,
        cursor: more ? _nextCursor : null,
      );
      // 请求序号/generation：刷新或更新的请求已发起时忽略过期响应（含更早的加载更多）。
      if (!mounted || requestId != _generation) return;
      setState(() {
        _maxRecords = page.maxRecords;
        _maxDays = page.maxDays;
        _nextCursor = page.nextCursor;
        if (more) {
          final seen = _items.map((item) => item.id).toSet();
          for (final item in page.items) {
            if (seen.add(item.id)) _items.add(item);
          }
        } else {
          _items
            ..clear()
            ..addAll(page.items);
          _expanded.clear();
        }
        _loading = false;
        _loadingMore = false;
        _refreshing = false;
        _errorKind = '';
      });
    } catch (error) {
      if (!mounted || requestId != _generation) return;
      final isStaleCursor = more &&
          error is ApiException &&
          (error.status == 410 ||
              error.status == 400 ||
              error.code == 'cursor-expired' ||
              error.code == 'invalid-cursor');
      if (isStaleCursor) {
        // 游标过期/淘汰/重启/校验不通过（服务端 410 cursor-expired 或 400 invalid-cursor）：
        // 从首页重新拉取替换，不提示为写入失败、不展示旧游标页。
        _loadingMore = false;
        await _load(refresh: true);
        return;
      }
      setState(() {
        _loading = false;
        _loadingMore = false;
        _refreshing = false;
        _errorKind = _auditErrorKind(error);
      });
    }
  }

  Future<void> _refresh() => _load(refresh: true);

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final line = DshColors.line(context);
    final surface = DshColors.surface(context);
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('host-settings-v2-audit-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(
          L10n.t('修改记录', 'Change log'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        actions: [
          if (_refreshing)
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 16),
              child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
            )
          else
            IconButton(
              key: const ValueKey('host-settings-v2-audit-refresh'),
              tooltip: L10n.t('刷新', 'Refresh'),
              icon: const Icon(Icons.refresh),
              onPressed: () => unawaited(_refresh()),
            ),
        ],
      ),
      body: _buildBody(context, ink2: ink2, line: line, surface: surface),
    );
  }

  Widget _buildBody(BuildContext context, {required Color ink2, required Color line, required Color surface}) {
    if (_loading && _items.isEmpty) {
      return const Center(
        key: ValueKey('host-settings-v2-audit-loading'),
        child: CircularProgressIndicator(),
      );
    }
    if (_errorKind.isNotEmpty && _items.isEmpty) {
      return Center(
        key: const ValueKey('host-settings-v2-audit-error'),
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.error_outline, size: 32, color: DshColors.danger(context)),
              const SizedBox(height: 8),
              Text(
                _auditErrorTitle(_errorKind),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
              ),
              const SizedBox(height: 4),
              Text(
                _auditErrorHint(_errorKind),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, color: ink2, height: 1.4),
              ),
              const SizedBox(height: 12),
              FilledButton(
                key: const ValueKey('host-settings-v2-audit-retry'),
                onPressed: () => unawaited(_load(refresh: true, initial: true)),
                child: Text(L10n.t('重试', 'Retry')),
              ),
            ],
          ),
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: _refresh,
      child: ListView(
        key: const PageStorageKey<String>('host-settings-v2-audit-list'),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          Container(
            key: const ValueKey('host-settings-v2-audit-retention'),
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
            decoration: BoxDecoration(
              color: surface,
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: line),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.info_outline, size: 16, color: ink2),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    L10n.t(
                      '仅记录通过手机发起的修改，不包含设置值或密钥。保留最近 $_maxRecords 条或 $_maxDays 天（以电脑端为准）。',
                      'Only changes made from this phone are recorded; values and secrets are not included. Keeps the latest $_maxRecords entries or $_maxDays days, as set by the computer.',
                    ),
                    style: TextStyle(fontSize: 12, height: 1.45, color: ink2),
                  ),
                ),
              ],
            ),
          ),
          if (_errorKind.isNotEmpty) ...[
            const SizedBox(height: 10),
            Container(
              key: const ValueKey('host-settings-v2-audit-stale'),
              padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
              decoration: BoxDecoration(
                color: surface,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: DshColors.warn(context)),
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      _auditErrorHint(_errorKind),
                      style: TextStyle(fontSize: 12, color: ink2),
                    ),
                  ),
                  TextButton(
                    onPressed: () => unawaited(_load(refresh: true)),
                    child: Text(L10n.t('重试', 'Retry')),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 10),
          if (_items.isEmpty)
            Container(
              key: const ValueKey('host-settings-v2-audit-empty'),
              padding: const EdgeInsets.symmetric(vertical: 36, horizontal: 16),
              alignment: Alignment.center,
              child: Text(
                L10n.t('暂无修改记录', 'No changes yet'),
                style: TextStyle(fontSize: 13.5, color: ink2),
              ),
            )
          else
            for (final item in _items) ...[
              _AuditCard(
                key: ValueKey('host-settings-audit-item-${item.id}'),
                item: item,
                expanded: _expanded.contains(item.id),
                onToggle: () => setState(() {
                  if (!_expanded.add(item.id)) _expanded.remove(item.id);
                }),
              ),
              const SizedBox(height: 8),
            ],
          if (_nextCursor != null) ...[
            const SizedBox(height: 4),
            Center(
              child: OutlinedButton(
                key: const ValueKey('host-settings-v2-audit-load-more'),
                onPressed: _loadingMore ? null : () => unawaited(_load(refresh: false, more: true)),
                child: _loadingMore
                    ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                    : Text(L10n.t('加载更多', 'Load more')),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _AuditCard extends StatelessWidget {
  final HostSettingV2AuditEntry item;
  final bool expanded;
  final VoidCallback onToggle;

  const _AuditCard({
    super.key,
    required this.item,
    required this.expanded,
    required this.onToggle,
  });

  Color _resultColor(BuildContext context) => switch (item.result) {
    'applied' => DshColors.ok(context),
    'pending' => DshColors.warn(context),
    'unknown' => DshColors.warn(context),
    'conflict' => DshColors.warn(context),
    'validation-failed' => DshColors.warn(context),
    'rejected' => DshColors.danger(context),
    'failed' => DshColors.danger(context),
    _ => DshColors.ink3(context),
  };

  @override
  Widget build(BuildContext context) {
    final ink = DshColors.ink(context);
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final line = DshColors.line(context);
    final surface = DshColors.surface(context);
    final resultColor = _resultColor(context);
    final fieldsText = item.fields.isEmpty
        ? '—'
        : item.fields
            .map((field) => '${hostSettingV2AuditActionLabel(field.action)} ${field.pathTemplate}')
            .join('、');
    final revisions = <String>[
      if (item.revisionBefore != null) 'rev ${item.revisionBefore}',
      if (item.revisionAfter != null) '→ ${item.revisionAfter}',
    ].join(' ');
    return Container(
      decoration: BoxDecoration(
        color: surface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: line),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: onToggle,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: Text(
                      item.ns,
                      style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: ink),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                    decoration: BoxDecoration(
                      color: resultColor.withValues(alpha: 0.14),
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      hostSettingV2AuditResultLabel(item.result),
                      style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: resultColor),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Text(
                fieldsText,
                maxLines: expanded ? null : 2,
                overflow: expanded ? null : TextOverflow.ellipsis,
                style: TextStyle(fontSize: 12, color: ink2, height: 1.4),
              ),
              const SizedBox(height: 4),
              Row(
                children: [
                  Expanded(
                    child: Text(
                      _formatLocalTime(item.atLocal),
                      style: TextStyle(fontSize: 11, color: ink3),
                    ),
                  ),
                  if (revisions.isNotEmpty)
                    Text(revisions, style: TextStyle(fontSize: 11, color: ink3)),
                  const SizedBox(width: 4),
                  Icon(expanded ? Icons.expand_less : Icons.expand_more, size: 16, color: ink3),
                ],
              ),
              if (expanded) ...[
                const SizedBox(height: 8),
                Divider(height: 1, color: line),
                const SizedBox(height: 8),
                Text(
                  '${L10n.t('来源：', 'Source: ')}${hostSettingV2AuditSourceLabel(item.source)}',
                  style: TextStyle(fontSize: 11.5, color: ink2, height: 1.45),
                ),
                Text(
                  '${L10n.t('设备标识：', 'Device: ')}${item.deviceAlias.isNotEmpty ? item.deviceAlias : L10n.t('移动端（电脑端未提供可信配对别名）', 'Mobile (no trusted pairing alias provided)')}',
                  key: const ValueKey('host-settings-v2-audit-device'),
                  style: TextStyle(fontSize: 11.5, color: ink2, height: 1.45),
                ),
                Text(
                  '${L10n.t('请求 ID：', 'Request ID: ')}${item.requestId}',
                  style: TextStyle(fontSize: 11.5, color: ink2, height: 1.45),
                ),
                if (item.reasonCode.isNotEmpty)
                  Text(
                    '${L10n.t('结果码：', 'Reason: ')}${item.reasonCode}',
                    style: TextStyle(fontSize: 11.5, color: ink2, height: 1.45),
                  ),
                if (item.result == 'unknown')
                  Padding(
                    padding: const EdgeInsets.only(top: 4),
                    child: Text(
                      L10n.t(
                        '结果未知：不自动重试；当前状态即使与草稿一致也不代表本次提交成功，请刷新核对。',
                        'Outcome unknown: no automatic retry; matching current values do not prove this save succeeded. Refresh to verify.',
                      ),
                      style: TextStyle(fontSize: 11.5, color: DshColors.warn(context), height: 1.45),
                    ),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
