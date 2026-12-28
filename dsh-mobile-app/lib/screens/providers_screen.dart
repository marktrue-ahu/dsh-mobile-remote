// 模型提供商管理页（v2.6）：与 PC 端 设置→模型 同一配置通道。
// 列表：搜索 + 已连接（卡片）/ 未配置（默认折叠紧凑行）；
// 点击可编辑 baseURL / API Key / 模型目录 / 探测模型。
import 'package:flutter/material.dart';
import '../api.dart';
import '../l10n.dart';
import '../store.dart';
import 'dsh_settings_center_screen.dart';
import '../theme.dart';

/// Phase 2：统一打开「模型提供商」管理页（设置页与模型弹层共用入口）。
void openProviders(BuildContext context, AppStore store) {
  // #263 A1：旧模型提供商入口统一收口到 DSH 设置中心 → 模型分区；不再打开第二套独立页面。
  openDshSettingsCenter(context, store, initialSection: DshSettingsSection.models);
}

class ProvidersScreen extends StatefulWidget {
  final AppStore store;
  const ProvidersScreen({super.key, required this.store});

  @override
  State<ProvidersScreen> createState() => _ProvidersScreenState();
}

class _ProvidersScreenState extends State<ProvidersScreen> {
  List<Map<String, dynamic>>? _providers;
  String? _error;
  String _query = '';
  bool _dormantExpanded = false;
  final _searchCtrl = TextEditingController();

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _providers = null;
      _error = null;
    });
    try {
      final list = await api.llmProviders();
      if (!mounted) return;
      setState(() => _providers = list);
    } catch (e) {
      if (!mounted) return;
      final msg = '$e';
      // 旧插件没有 /api/llm-providers 端点（404 not-found）：给出可操作的提示
      if (msg.contains('not-found') || msg.contains('404')) {
        setState(() => _error = L10n.t('电脑端插件版本过旧：缺少「模型提供商」接口。\n请在电脑端 DSH 插件页更新 dsh-mobile-remote 后重试（已配置的模型不受影响）。', 'The desktop plugin is outdated: the "Model Providers" API is missing.\nUpdate dsh-mobile-remote on the desktop DSH Plugins page, then retry (configured models are unaffected).'));
      } else {
        setState(() => _error = msg);
      }
    }
  }

  bool _match(Map<String, dynamic> p, String q) {
    if (q.isEmpty) return true;
    final name = (p['name'] as String? ?? '').toLowerCase();
    final id = (p['id'] as String? ?? '').toLowerCase();
    return name.contains(q) || id.contains(q);
  }

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final line = DshColors.line(context);
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(L10n.t('模型提供商', 'Model Providers'), style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
      ),
      body: _error != null
          ? Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 32),
                    child: Text('$_error', style: TextStyle(fontSize: 13, color: ink2, height: 1.5), textAlign: TextAlign.center),
                  ),
                  const SizedBox(height: 10),
                  FilledButton(onPressed: _load, child: Text(L10n.t('重试', 'Retry'))),
                ],
              ),
            )
          : _providers == null
              ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(
                    padding: const EdgeInsets.fromLTRB(16, 10, 16, 20),
                    children: [
                      Text(
                        L10n.t('与 PC 端「设置 → 模型」同一配置通道。', 'Same configuration channel as "Settings → Model" on the desktop.'),
                        style: TextStyle(fontSize: 12, color: ink3, height: 1.5),
                      ),
                      const SizedBox(height: 8),
                      Container(
                        key: const ValueKey('providers-write-upgrade-hint'),
                        padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
                        decoration: BoxDecoration(
                          color: DshColors.surface(context),
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: line),
                        ),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Icon(Icons.lock_outline, size: 16, color: ink2),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                L10n.t(
                                  '当前版本已关闭旧模型写入/探测入口，仅保留浏览；请在电脑端 DSH 设置中修改，或到电脑端 DSH 插件页更新 dsh-mobile-remote 后使用专用编辑通道。',
                                  'Legacy model write/probe entry is disabled in this version; browsing only. Change models in DSH settings on the computer, or update dsh-mobile-remote on the desktop DSH Plugins page to use the dedicated editor.',
                                ),
                                style: TextStyle(fontSize: 11.5, color: ink2, height: 1.45),
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 10),
                      // 搜索框
                      TextField(
                        controller: _searchCtrl,
                        style: const TextStyle(fontSize: 14),
                        onChanged: (v) => setState(() => _query = v.trim().toLowerCase()),
                        decoration: InputDecoration(
                          hintText: L10n.t('搜索提供商（名称 / ID）', 'Search providers (name / ID)'),
                          hintStyle: TextStyle(fontSize: 13, color: ink3),
                          prefixIcon: const Icon(Icons.search, size: 18),
                          suffixIcon: _query.isEmpty
                              ? null
                              : IconButton(
                                  icon: const Icon(Icons.close, size: 16),
                                  onPressed: () {
                                    _searchCtrl.clear();
                                    setState(() => _query = '');
                                  },
                                ),
                          isDense: true,
                          border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: line)),
                          enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide(color: line)),
                        ),
                      ),
                      const SizedBox(height: 12),
                      _buildSections(),
                    ],
                  ),
                ),
    );
  }

  Widget _buildSections() {
    final all = _providers ?? [];
    final live = all.where((p) => p['dormant'] != true && _match(p, _query)).toList();
    final dormant = all.where((p) => p['dormant'] == true && _match(p, _query)).toList();
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    if (live.isEmpty && dormant.isEmpty) {
      return Padding(
        padding: const EdgeInsets.only(top: 40),
        child: Center(child: Text(L10n.t('没有匹配的提供商', 'No matching providers'), style: TextStyle(fontSize: 13, color: ink3))),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (live.isNotEmpty) ...[
          _sectionHeader('${L10n.t('已连接（', 'Connected (')}${live.length}${L10n.t('）', ')')}'),
          for (final p in live) _ProviderCard(provider: p, onEdit: null),
          const SizedBox(height: 6),
        ],
        if (dormant.isNotEmpty) ...[
          // 未配置区：默认折叠
          InkWell(
            onTap: () => setState(() => _dormantExpanded = !_dormantExpanded),
            borderRadius: BorderRadius.circular(10),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 2),
              child: Row(
                children: [
                  Icon(_dormantExpanded ? Icons.expand_more : Icons.expand_less, size: 18, color: ink2),
                  const SizedBox(width: 4),
                  Expanded(
                    child: Text(
                      '${L10n.t('未配置提供商（', 'Not configured (')}${dormant.length}${L10n.t('）', ')')}',
                      style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700, color: ink2),
                    ),
                  ),
                  Text(_dormantExpanded ? L10n.t('收起', 'Collapse') : L10n.t('展开', 'Expand'), style: TextStyle(fontSize: 11.5, color: ink3)),
                ],
              ),
            ),
          ),
          if (_dormantExpanded)
            for (final p in dormant) _DormantRow(provider: p, onEdit: null),
        ],
      ],
    );
  }

  Widget _sectionHeader(String text) {
    final ink2 = DshColors.ink2(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Text(text, style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700, color: ink2)),
    );
  }

}

/// 已连接提供商卡片（信息密度高：状态 / baseURL / 密钥 / 模型数）。
class _ProviderCard extends StatelessWidget {
  final Map<String, dynamic> provider;
  final VoidCallback? onEdit;
  const _ProviderCard({required this.provider, required this.onEdit});

  @override
  Widget build(BuildContext context) {
    final ok = DshColors.ok(context);
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final line = DshColors.line(context);
    final surface = DshColors.surface(context);
    final baseURL = provider['baseURL'] as String?;
    final keyConfigured = provider['keyConfigured'] == true;
    final catalogModels = provider['catalogModels'] as List?;
    final subs = <String>[
      provider['id'] as String? ?? '',
      if (provider['id'] == 'deepseek-official')
        L10n.t('内置模型已可用，无需探测', 'Built-in models are ready; no probing needed'),
      if (baseURL != null && baseURL.isNotEmpty) baseURL,
      keyConfigured ? L10n.t('密钥已配置', 'API key set') : L10n.t('未设置密钥', 'No API key set'),
      if (catalogModels != null) '${L10n.t('目录 ', 'Catalog: ')}${catalogModels.length}${L10n.t(' 个模型', ' models')}',
    ];
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      decoration: BoxDecoration(
        color: surface,
        border: Border.all(color: line),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        provider['name'] as String? ?? provider['id'] as String? ?? '',
                        style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                      decoration: BoxDecoration(
                        color: ok.withValues(alpha: 0.14),
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(L10n.t('已连接', 'Connected'), style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: ok)),
                    ),
                  ],
                ),
                const SizedBox(height: 3),
                Text(
                  subs.join(' · '),
                  style: TextStyle(fontSize: 11.5, color: ink3, height: 1.45),
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          if (onEdit != null) ...[
            const SizedBox(width: 8),
            InkWell(
              onTap: onEdit,
              borderRadius: BorderRadius.circular(8),
              child: Padding(
                padding: const EdgeInsets.all(6),
                child: Icon(Icons.edit_outlined, size: 18, color: ink2),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// 未配置提供商紧凑行（状态点 + 名称 + ID）。
class _DormantRow extends StatelessWidget {
  final Map<String, dynamic> provider;
  final VoidCallback? onEdit;
  const _DormantRow({required this.provider, required this.onEdit});

  @override
  Widget build(BuildContext context) {
    final warn = DshColors.warn(context);
    final ink3 = DshColors.ink3(context);
    final line = DshColors.line(context);
    return InkWell(
      onTap: onEdit,
      borderRadius: BorderRadius.circular(10),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
        decoration: BoxDecoration(
          border: Border(bottom: BorderSide(color: line.withValues(alpha: 0.5), width: 0.5)),
        ),
        child: Row(
          children: [
            Container(width: 8, height: 8, decoration: BoxDecoration(color: warn, shape: BoxShape.circle)),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                provider['name'] as String? ?? provider['id'] as String? ?? '',
                style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w500),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            Text(provider['id'] as String? ?? '', style: TextStyle(fontSize: 11.5, color: ink3)),
            if (onEdit != null) ...[
              const SizedBox(width: 6),
              Icon(Icons.chevron_right, size: 16, color: ink3),
            ],
          ],
        ),
      ),
    );
  }
}
