// #263 A1 + #264 A2 + #265 C1：DSH 设置中心（5 个分区 + Plugins 独立入口；账户/远程只读，
// 模型列表、Agent 默认、权限默认、官方卡片安全字段与第三方 schema 字段按证明安全写入）。
//
// 信息架构对齐 DSH Web：账户 / 通用设置 / 模型 / Agent 预设 / 远程连接；Plugins 从
// AppBar 图标、通用设置行与现有 Drawer 进入同一页，不占第 6 个顶部标签。
// 专用写：模型列表（显示名/删除/末尾追加）、Agent 默认、权限默认（独立目标/动作/审计）
// 与官方卡片安全字段走 prepare/确认/mutate 共享安全内核；Creator 仅按能力打开新会话草稿。
// baseURL、密钥、添加/删除提供商、发现、任意 ref、组合编辑仍只读/电脑端；
// 第三方 schema 字段复用「通用设置 → 高级」与 Plugins 的第三方插件设置入口（不渲染 React 页）。
import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:http/http.dart' show ClientException;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api.dart';
import '../dedicated_outcome.dart';
import '../host_settings_v2.dart';
import '../l10n.dart';
import '../models.dart';
import '../store.dart';
import '../theme.dart';
import 'chat_screen.dart';
import 'host_settings_audit_screen.dart';
import 'host_settings_v2_screen.dart';
import 'plugin_inventory_screen.dart';
import 'sheets.dart';

enum DshSettingsSection { account, general, models, agentPresets, remote }

extension DshSettingsSectionX on DshSettingsSection {
  String get wire => name == 'agentPresets' ? 'agent-presets' : name;
  String label() => switch (this) {
        DshSettingsSection.account => L10n.t('账户', 'Account'),
        DshSettingsSection.general => L10n.t('通用设置', 'General'),
        DshSettingsSection.models => L10n.t('模型', 'Models'),
        DshSettingsSection.agentPresets => L10n.t('Agent 预设', 'Agent presets'),
        DshSettingsSection.remote => L10n.t('远程连接', 'Remote connection'),
      };
  IconData get icon => switch (this) {
        DshSettingsSection.account => Icons.account_circle_outlined,
        DshSettingsSection.general => Icons.tune_outlined,
        DshSettingsSection.models => Icons.hub_outlined,
        DshSettingsSection.agentPresets => Icons.smart_toy_outlined,
        DshSettingsSection.remote => Icons.devices_outlined,
      };
}

/// 设置中心只读数据源（测试可注入 fake；生产走 [Api]）。
abstract class DshSettingsCenterDataSource {
  Future<Map<String, dynamic>> fetchAccount({String locale});
  Future<Map<String, dynamic>> fetchGeneral({String locale});
  Future<Map<String, dynamic>> fetchRemote();
  Future<Map<String, dynamic>> fetchPluginCards();
  Future<Map<String, dynamic>> fetchAgentPresets();
  Future<Map<String, dynamic>> fetchAgentPresetComposition(String id);
  Future<List<Map<String, dynamic>>> fetchProviders();
  Future<Catalog> fetchCatalog();
}

/// #264 A2：专用页面安全写入数据源（独立接口，旧只读 fake 不实现即自动降级只读）。
abstract class DshSettingsDedicatedSource
    implements DshSettingsCenterDataSource {
  Future<Map<String, dynamic>> fetchDedicatedModels();
  Future<Map<String, dynamic>> fetchDedicatedAgentPresets();
  Future<Map<String, dynamic>> fetchDedicatedOfficialCards();
  Future<Map<String, dynamic>> fetchCatalogCandidates(String providerId);
  Future<Map<String, dynamic>> prepareDedicated(
    String domain,
    Map<String, dynamic> body,
  );
  Future<Map<String, dynamic>> mutateDedicated(
    String domain,
    Map<String, dynamic> body,
  );
  Future<Map<String, dynamic>> writeModelCredential(Map<String, dynamic> body);
}

class ApiDshSettingsCenterDataSource
    implements DshSettingsCenterDataSource, DshSettingsDedicatedSource {
  final Api api;
  const ApiDshSettingsCenterDataSource(this.api);

  @override
  Future<Map<String, dynamic>> fetchAccount({String locale = 'zh'}) =>
      api.dshSettingsAccount(locale: locale);
  @override
  Future<Map<String, dynamic>> fetchGeneral({String locale = 'zh'}) =>
      api.dshSettingsGeneral(locale: locale);
  @override
  Future<Map<String, dynamic>> fetchRemote() => api.dshSettingsRemote();
  @override
  Future<Map<String, dynamic>> fetchPluginCards() => api.dshSettingsPluginCards();
  @override
  Future<Map<String, dynamic>> fetchAgentPresets() => api.dshSettingsAgentPresets();
  @override
  Future<Map<String, dynamic>> fetchAgentPresetComposition(String id) =>
      api.dshSettingsAgentPresetComposition(id);
  @override
  Future<List<Map<String, dynamic>>> fetchProviders() => api.llmProviders();
  @override
  Future<Catalog> fetchCatalog() => api.catalog();
  @override
  Future<Map<String, dynamic>> fetchDedicatedModels() =>
      api.dshSettingsDedicatedModels();
  @override
  Future<Map<String, dynamic>> fetchDedicatedAgentPresets() =>
      api.dshSettingsDedicatedAgentPresets();
  @override
  Future<Map<String, dynamic>> fetchDedicatedOfficialCards() =>
      api.dshSettingsDedicatedOfficialCards();
  @override
  Future<Map<String, dynamic>> fetchCatalogCandidates(String providerId) =>
      api.dshSettingsDedicatedCatalogCandidates(providerId);
  @override
  Future<Map<String, dynamic>> prepareDedicated(
    String domain,
    Map<String, dynamic> body,
  ) => api.dshSettingsDedicatedPrepare(domain, body);
  @override
  Future<Map<String, dynamic>> mutateDedicated(
    String domain,
    Map<String, dynamic> body,
  ) => api.dshSettingsDedicatedMutate(domain, body);
  @override
  Future<Map<String, dynamic>> writeModelCredential(Map<String, dynamic> body) =>
      api.dshSettingsModelCredential(body);
}

String _newDshRequestId() {
  final rnd = Random.secure();
  final bytes = List<int>.generate(16, (_) => rnd.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  String hex(int from, int to) => bytes
      .sublist(from, to)
      .map((b) => b.toRadixString(16).padLeft(2, '0'))
      .join();
  return '${hex(0, 4)}-${hex(4, 6)}-${hex(6, 8)}-${hex(8, 10)}-${hex(10, 16)}';
}

bool _dedicatedTargetReady(Map<String, dynamic>? target, String action) {
  if (target == null) return false;
  final actions = target['actions'];
  final targetId = '${target['targetId'] ?? ''}';
  final revision = target['revision'];
  return target['canWrite'] == true &&
      targetId.isNotEmpty &&
      revision is int &&
      revision >= 0 &&
      actions is List &&
      actions.contains(action);
}

String _dedicatedValidationText(Object? fieldErrors) {
  if (fieldErrors is! List || fieldErrors.isEmpty) {
    return L10n.t(
      '输入内容不符合要求，请检查后重试',
      'Some fields are invalid; check and try again',
    );
  }
  final codes = <String>{};
  for (final item in fieldErrors) {
    if (item is Map) {
      final code = '${item['code'] ?? ''}';
      if (code.isNotEmpty) codes.add(code);
    }
  }
  if (codes.contains('no-changes')) {
    return L10n.t('没有需要保存的修改', 'No changes to save');
  }
  if (codes.contains('order-unsupported')) {
    return L10n.t(
      '暂不支持调整模型顺序；可修改显示名、添加或删除模型',
      'Changing model order is not supported; edit names, add or remove models instead',
    );
  }
  if (codes.contains('duplicate-id')) {
    return L10n.t('模型 ID 不能重复', 'Model IDs must be unique');
  }
  if (codes.contains('too-long')) {
    return L10n.t('模型 ID 或显示名过长', 'A model ID or display name is too long');
  }
  if (codes.contains('too-many-ops')) {
    return L10n.t('一次修改的模型项过多，请分批保存', 'Too many model changes at once; save in smaller batches');
  }
  if (codes.contains('disabled')) {
    return L10n.t('该选项当前不可用', 'This choice is currently unavailable');
  }
  if (codes.contains('not-in-enum')) {
    return L10n.t(
      '该选项不在可选列表中，请刷新后重试',
      'This choice is not available; refresh and try again',
    );
  }
  if (codes.contains('destination-not-allowed')) {
    return L10n.t(
      'API 地址只允许修改为同源（协议、主机、端口不变），且必须是公网 HTTPS 地址',
      'API base URL may only change within the same origin (scheme, host and port unchanged) and must be a public HTTPS URL',
    );
  }
  if (codes.contains('https-required') || codes.contains('invalid-url')) {
    return L10n.t('API 地址必须是有效的公网 HTTPS 地址', 'API base URL must be a valid public HTTPS URL');
  }
  if (codes.contains('credentials-not-allowed') || codes.contains('query-or-fragment-not-allowed') || codes.contains('path-not-allowed')) {
    return L10n.t(
      'API 地址不得包含账号密码、查询参数、片段或可疑路径',
      'API base URL must not contain credentials, query parameters, fragments or unsafe path segments',
    );
  }
  if (codes.contains('base-url-unproven')) {
    return L10n.t('当前无法证明 API 地址可安全修改，保持只读', 'The API base URL cannot be safely changed; read-only');
  }
  if (codes.contains('reasoning-current-invalid')) {
    return L10n.t('当前推理等级值不合法/不在真实 schema 允许范围，推理字段保持只读', 'The current reasoning value is invalid or outside the real schema choices; reasoning stays read-only');
  }
  if (codes.contains('retry-current-invalid')) {
    return L10n.t('当前重试策略值不合法/超出范围，相关重试字段保持只读', 'The current retry value is invalid or out of range; related retry fields stay read-only');
  }
  if (codes.contains('settings-unavailable')) {
    return L10n.t('电脑端设置服务不可用，当前只读', 'The desktop settings service is unavailable; read-only');
  }
  if (codes.contains('reasoning-unproven')) {
    return L10n.t('无法证明推理等级字段，保持只读', 'Reasoning level cannot be proven; read-only');
  }
  if (codes.contains('retry-unproven')) {
    return L10n.t('无法证明重试策略字段，保持只读', 'Retry policy fields cannot be proven; read-only');
  }
  if (codes.contains('provider-builtin')) {
    return L10n.t('内置提供商不可删除', 'Built-in providers cannot be removed');
  }
  if (codes.contains('provider-default')) {
    return L10n.t('默认提供商不可删除', 'The default provider cannot be removed');
  }
  if (codes.contains('provider-in-use')) {
    return L10n.t('提供商仍被其它配置引用，影响不明，拒绝删除', 'The provider is still referenced elsewhere; removal refused');
  }
  if (codes.contains('default-provider-unproven')) {
    return L10n.t('无法证明当前默认提供商，拒绝删除', 'The default provider cannot be proven; removal refused');
  }
  if (codes.contains('already-exists')) {
    return L10n.t('提供商 ID 已存在或是内置/保留 ID', 'Provider ID already exists or is reserved');
  }
  if (codes.contains('invalid-id')) {
    return L10n.t('提供商 ID 需小写字母开头，仅含小写字母、数字和连字符', 'Provider ID must start with a lowercase letter and contain only lowercase letters, digits and hyphens');
  }
  if (codes.contains('required')) {
    return L10n.t('缺少必填字段', 'A required field is missing');
  }
  if (codes.contains('schema-unverified')) {
    return L10n.t('缺少可信 schema 证明，相关字段保持只读', 'Trusted schema proof is missing; related fields stay read-only');
  }
  if (codes.contains('write-identity-unproven')) {
    return L10n.t('无法证明该来源/身份，保持只读', 'The source and identity cannot be proven; read-only');
  }
  if (codes.contains('provider-not-supported')) {
    return L10n.t('当前提供商不在可信配置策略内，只读', 'This provider is outside the trusted configuration policy; read-only');
  }
  if (codes.contains('port-not-allowed')) {
    return L10n.t('自定义提供商地址只允许 HTTPS 默认端口 443（不接受显式非默认端口）', 'Custom provider URLs must use the default HTTPS port 443 (explicit non-default ports are not accepted)');
  }
  if (codes.contains('too-few')) {
    return L10n.t('至少需要 1 个模型', 'At least one model is required');
  }
  if (codes.contains('too-many')) {
    return L10n.t('模型数量超过上限（最多 100 个）', 'Too many models (at most 100)');
  }
  if (codes.contains('custom-api-unproven')) {
    return L10n.t('无法从真实 schema 证明自定义协议枚举（含 api union const），自定义添加保持只读', 'The custom protocol enum (api union const) cannot be proven from the real schema; custom add is read-only');
  }
  if (codes.contains('custom-schema-unproven')) {
    return L10n.t('无法从真实 schema 证明自定义提供商字段（displayName/baseURL/models/apiKeyEnv），保持只读', 'The custom provider fields (displayName/baseURL/models/apiKeyEnv) cannot be proven from the real schema; read-only');
  }
  if (codes.contains('credential-service-unavailable')) {
    return L10n.t('电脑端凭据服务不可用或无法证明无已存凭据，禁止创建新自定义提供商', 'The desktop credential service is unavailable or cannot prove the new ref is unused; custom provider creation is refused');
  }
  if (codes.contains('credential-ambient-present')) {
    return L10n.t('该自定义提供商已存在环境/非受管凭据；手机端不会覆盖或清除这类凭据', 'This custom provider already has an ambient/unmanaged credential; the phone will not overwrite or clear it');
  }
  if (codes.contains('credential-state-unknown')) {
    return L10n.t('密钥状态未知（电脑端返回的凭据状态不完整/不可信），保持只读', 'The credential state is unknown (incomplete/untrusted status from the computer); read-only');
  }
  if (codes.contains('custom-provider-disabled')) {
    return L10n.t('当前宿主或策略未开放自定义提供商添加', 'Custom provider add is not enabled by the current host or policy');
  }
  if (codes.contains('default-endpoint-unavailable')) {
    return L10n.t('目录未声明受信任的默认端点，不能安全添加', 'The directory declares no trusted default endpoint; it cannot be added safely');
  }
  if (codes.contains('mode-change-unsupported')) {
    return L10n.t('当前版本不开放重试模式切换（仅可调整当前分支的已证明字段）', 'Switching retry mode is not supported in this version (only proven fields of the current branch are editable)');
  }
  if (codes.contains('credential-ref-custom')) {
    return L10n.t('当前 apiKeyEnv 是自定义引用，手机端只写默认/派生凭据引用；密钥只读', 'The current apiKeyEnv is a custom reference; the phone only writes the default/derived credential reference, so the key is read-only');
  }
  if (codes.contains('credential-provider-unverified')) {
    return L10n.t('仅官方 DeepSeek、目录声明内置或已创建的自定义 provider 允许写入 API Key；当前路由只读', 'API keys can only be written for official DeepSeek, catalog-declared built-ins, or created custom providers; this route is read-only');
  }
  if (codes.contains('credential-identity-unproven') || codes.contains('credential-ref-unproven')) {
    return L10n.t('无法证明该 provider 的凭据身份/字段来源，密钥只读', 'The provider credential identity or field source cannot be proven; the key is read-only');
  }
  if (codes.contains('credential-ref-missing')) {
    return L10n.t('该 provider 尚未绑定凭据引用，请先绑定（写入配置），再保存 API Key', 'This provider has no bound credential reference yet; bind it in config first, then save the API key');
  }
  if (codes.contains('credential-shared-ref')) {
    return L10n.t('该凭据引用仍被其它配置/功能共享；为避免影响其它用途，拒绝写入或清除', 'This credential reference is shared with other configuration/features; writing or clearing it is refused to avoid affecting them');
  }
  if (codes.contains('credential-shared-unconfirmed')) {
    return L10n.t('无法完整确认凭据引用是否被共享；保守拒绝写入或清除', 'Shared use of the credential reference cannot be fully verified; writing or clearing is conservatively refused');
  }
  if (codes.contains('credentials-unavailable')) {
    return L10n.t('电脑端受管凭据服务不可用，暂不能读写密钥状态', 'The managed credential service on the computer is unavailable; key state cannot be read or written');
  }
  if (codes.contains('credential-not-writable')) {
    return L10n.t('该凭据当前不可写（只读来源）', 'This credential is not writable (read-only source)');
  }
  if (codes.contains('credential-source-unknown')) {
    return L10n.t('无法确认该凭据的来源，保守保持只读', 'The credential source cannot be confirmed; conservatively read-only');
  }
  if (codes.contains('credential-not-managed')) {
    return L10n.t('只有受管文件中的凭据可清除；环境/项目环境凭据为 ambient，不会被清除', 'Only credentials in the managed file can be cleared; environment/project-environment credentials are ambient and are not removed');
  }
  if (codes.contains('credential-state-unavailable')) {
    return L10n.t('密钥状态尚未读取，请刷新核对', 'Key state has not been read yet; refresh to verify');
  }
  if (codes.contains('credential-state-unknown')) {
    return L10n.t('密钥状态未知（电脑端返回的凭据状态不完整/不可信），保持只读', 'The credential state is unknown (incomplete/untrusted status from the computer); read-only');
  }
  if (codes.contains('insecure-transport')) {
    return L10n.t('当前连接不是回环/HTTPS（LAN 明文）；默认禁止密钥写入，需电脑端显式允许不安全写入 opt-in 并确认风险', 'The current transport is not loopback/HTTPS (plain LAN); key writes are disabled by default and require explicit desktop insecure-write opt-in and risk confirmation');
  }
  if (codes.contains('credential-write-not-enabled')) {
    return L10n.t('当前 provider 未开放 API Key 写入', 'API key writing is not enabled for this provider');
  }
  if (codes.contains('settings-not-writable') || codes.contains('capability-unavailable') || codes.contains('audit-unavailable')) {
    return L10n.t('电脑端暂不可写（只读或审计不可用）', 'Writing is unavailable on the computer (read-only or audit unavailable)');
  }
  return L10n.t(
    '输入内容不符合要求，请检查后重试',
    'Some fields are invalid; check and try again',
  );
}

String _credentialReasonText(String code) {
  if (code.isEmpty) return '';
  if (code == 'invalid-value') {
    return L10n.t(
      '密钥值无效：仅允许可见 ASCII 字符（不能含内部空白、控制字符或非 ASCII），最长 4096 字符',
      'The key value is invalid: only visible ASCII characters are allowed (no inner whitespace, control characters or non-ASCII), up to 4096 characters',
    );
  }
  return _dedicatedValidationText([
    {'code': code},
  ]);
}

String _sharedCredentialKindsText(List<String> kinds) {
  final labels = kinds.map((kind) {
    switch (kind) {
      case 'web-search-deepseek':
        return L10n.t('DeepSeek 网页搜索', 'DeepSeek web search');
      case 'web-deepseek-api/searchApiKeyEnv':
        return L10n.t('网页搜索 API（搜索）', 'Web search API (search)');
      case 'web-deepseek-api/fetchApiKeyEnv':
        return L10n.t('网页抓取 API（抓取）', 'Web fetch API (fetch)');
      default:
        return kind;
    }
  }).where((item) => item.isNotEmpty).toList();
  return labels.join(L10n.t('、', ', '));
}

String _sharedCredentialWarning(int count, List<String> kinds) {
  if (count <= 0) return '';
  final who = _sharedCredentialKindsText(kinds);
  return L10n.t(
    '注意：此密钥被 $count 个内置功能共用（$who）；修改或清除将影响全部这些功能。',
    'Warning: this key is shared by $count built-in feature(s) ($who); changing or clearing it will affect all of them.',
  );
}

String _credentialErrorText(Object error) {
  if (error is ApiException) {
    final errors = error.body?['fieldErrors'];
    if (errors is List) {
      for (final item in errors) {
        final map = _mapOf(item);
        if (map != null && '${map['code'] ?? ''}' == 'invalid-value') {
          return _credentialReasonText('invalid-value');
        }
      }
    }
  }
  return _dedicatedErrorText(error);
}

String _dedicatedErrorText(Object error) {
  if (error is ApiException) {
    final code = error.code ?? '';
    if (code == 'confirmation-required' || code == 'ticket-expired') {
      return L10n.t(
        '确认已过期或已失效，请重新确认',
        'Confirmation expired or is no longer valid; confirm again',
      );
    }
    if (code == 'revision-conflict' ||
        code == 'target-changed' ||
        code == 'epoch-changed' ||
        code == 'schema-changed') {
      return L10n.t(
        '配置已在电脑端或其他设备上变化，草稿已保留；请核对最新内容后重试',
        'Configuration changed elsewhere; your draft is kept — review the latest state and try again',
      );
    }
    if (code == 'rate-limited') {
      return L10n.t('请求过于频繁，请稍后重试', 'Too many requests; try again later');
    }
    if (code == 'auth-required' || error.status == 401) {
      return L10n.t(
        '访问口令未通过验证，请重新扫码连接',
        'Authentication failed; reconnect from the QR code',
      );
    }
    if (const {
      'credential-shared-ref',
      'credential-shared-unconfirmed',
      'credential-ref-custom',
      'credential-provider-unverified',
      'credential-ref-unproven',
      'credential-identity-unproven',
      'credential-ref-missing',
      'credential-not-managed',
      'credential-not-writable',
      'credential-source-unknown',
      'credential-state-unknown',
      'credential-ambient-present',
      'credential-service-unavailable',
      'credentials-unavailable',
      'insecure-transport',
    }.contains(code)) {
      return _credentialReasonText(code);
    }
    if (error.status == 403) {
      return L10n.t('当前连接无权执行此修改', 'This connection cannot make this change');
    }
    if (error.status == 404 || error.status == 405) {
      return L10n.t(
        '当前电脑的 DSH 版本不支持此操作',
        'This DSH version does not support this action',
      );
    }
    if (code == 'validation') {
      return _dedicatedValidationText(error.body?['fieldErrors']);
    }
    if (error.status == 503) {
      return L10n.t(
        '电脑端暂时无法保存，请稍后重试',
        'The computer cannot save right now; try again later',
      );
    }
  }
  if (error is TimeoutException)
    return L10n.t('请求超时，请重试', 'Request timed out; try again');
  if (error is SocketException || error is ClientException) {
    return L10n.t(
      '无法连接电脑端，请检查网络后重试',
      'Cannot reach the computer; check the connection and try again',
    );
  }
  return L10n.t('保存失败，请稍后重试', 'Save failed; try again later');
}

Map<String, dynamic>? _mapOf(Object? value) {
  if (value is Map) {
    return value.map((key, val) => MapEntry('$key', val));
  }
  return null;
}

String _targetComputerName(AppStore store) {
  final name = store.connections?.active?.displayName.trim() ?? '';
  if (name.isNotEmpty) return name;
  return L10n.t('当前电脑', 'This computer');
}

String _dshErrorKind(Object error) {
  // 真实网络/超时/畸形响应分类：Api.getJson 直接 rethrow 的 SocketException /
  // ClientException / TimeoutException 与解析 FormatException 都要独立识别。
  if (error is TimeoutException) return 'timeout';
  if (error is SocketException || error is HttpException || error is ClientException) return 'offline';
  if (error is FormatException) return 'invalid';
  if (error is ApiException) {
    if (error.code == 'agent-preset-not-found') return 'preset-not-found';
    if (error.status == 401) return 'auth';
    if (error.status == 403) return 'forbidden';
    if (error.status == 404 || error.status == 405) return 'unsupported';
    if (error.status == 429) return 'rate';
    if (error.status == null) return 'offline';
    if (error.status == 200) return 'invalid';
    if (error.status! >= 500) return 'server';
    return 'server';
  }
  return 'server';
}

bool _dshClearsSnapshot(String kind) => kind == 'auth' || kind == 'forbidden' || kind == 'unsupported';

String _dshErrorTitle(String kind, {String? unsupported}) => switch (kind) {
      'auth' => L10n.t('访问口令未通过验证，请重新扫码连接', 'Authentication failed; reconnect from the QR code'),
      'forbidden' => L10n.t('当前连接无权查看', 'This connection cannot view this'),
      'unsupported' => unsupported ?? L10n.t('当前电脑的 DSH 版本不支持此页', 'This DSH version does not support this page'),
      'preset-not-found' => L10n.t('预设不存在或已删除', 'Preset not found or deleted'),
      'rate' => L10n.t('请求过于频繁', 'Too many requests'),
      'timeout' => L10n.t('请求超时', 'Request timed out'),
      'offline' => L10n.t('无法连接电脑端', 'Cannot reach the computer'),
      'invalid' => L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data'),
      'server' => L10n.t('电脑端处理失败', 'The computer failed to handle the request'),
      _ => L10n.t('读取失败', 'Failed to load'),
    };

String _dshErrorHint(String kind) => switch (kind) {
      'offline' => L10n.t('请检查连接后重试', 'Check the connection and retry'),
      'timeout' => L10n.t('电脑端响应超时，请稍后重试', 'The computer timed out; try again later'),
      'forbidden' => L10n.t('请确认电脑端允许当前连接查看，或重新扫码连接', 'Check that this connection is allowed to view it, or reconnect from the QR code'),
      'auth' => L10n.t('请在电脑端重新获取二维码后扫码连接', 'Scan a fresh QR code from the computer to reconnect'),
      'unsupported' => L10n.t(
        '请在电脑端 DSH 插件页更新 dsh-mobile-remote（或升级 DSH）后再试',
        'Update dsh-mobile-remote on the desktop DSH Plugins page (or upgrade DSH), then try again',
      ),
      'preset-not-found' => L10n.t('该预设可能已在电脑端删除，请返回预设列表刷新', 'The preset may have been removed on the computer; go back and refresh the list'),
      'rate' => L10n.t('稍后再试', 'Try again later'),
      'server' => L10n.t('电脑端处理失败，请稍后重试', 'The computer failed; try again later'),
      _ => L10n.t('请稍后重试', 'Try again later'),
    };

bool _dshRetryable(String kind) =>
    kind == 'offline' || kind == 'timeout' || kind == 'server' || kind == 'invalid' || kind == 'rate';

String _dshStaleText(String kind) {
  if (kind == 'offline') return L10n.t('离线，显示最近一次数据', 'Offline; showing the last data');
  if (kind == 'timeout') return L10n.t('请求超时，显示最近一次数据', 'Request timed out; showing the last data');
  return L10n.t('刷新失败，显示最近一次数据（可能已过期）', 'Refresh failed; showing the last data (may be stale)');
}

String _maskContact(String raw) {
  final text = raw.trim();
  if (text.isEmpty) return '';
  if (text.contains('*')) {
    return RegExp(r'^[A-Za-z0-9@._+*-]{1,120}$').hasMatch(text) ? text : '';
  }
  final email = RegExp(r'^([^@\s]+)@([^@\s]+\.[^@\s]+)$').firstMatch(text);
  if (email != null) {
    final local = email.group(1)!;
    return '${local.substring(0, 1)}***@${email.group(2)}';
  }
  final digits = text.replaceAll(RegExp(r'[\s-]'), '');
  if (RegExp(r'^[+]?[0-9]{5,20}$').hasMatch(digits)) {
    return '${digits.substring(0, 3)}****${digits.substring(digits.length - 4)}';
  }
  return L10n.t('（已脱敏）', '(masked)');
}

class _Pill extends StatelessWidget {
  final String label;
  final bool strong;
  final Color? color;
  const _Pill(this.label, {this.strong = false, this.color});
  @override
  Widget build(BuildContext context) {
    final tone = color ?? DshColors.brand(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: strong ? tone.withValues(alpha: 0.18) : tone.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: tone),
      ),
    );
  }
}

class _CenterCard extends StatelessWidget {
  final List<Widget> children;
  final EdgeInsetsGeometry padding;
  const _CenterCard({super.key, required this.children, this.padding = const EdgeInsets.fromLTRB(14, 4, 14, 4)});
  @override
  Widget build(BuildContext context) {
    final line = DshColors.line(context);
    return Container(
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        border: Border.all(color: line),
      ),
      padding: padding,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
    );
  }
}

class _GroupTitle extends StatelessWidget {
  final String text;
  const _GroupTitle(this.text);
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(2, 18, 2, 8),
        child: Text(
          text,
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink2(context)),
        ),
      );
}

class _CenterRow extends StatelessWidget {
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;
  final IconData? leading;
  const _CenterRow({Key? key, required this.title, this.subtitle, this.trailing, this.onTap, this.leading}) : super(key: key);

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink2(context);
    final content = ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 52),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            if (leading != null) ...[
              Icon(leading, size: 20, color: ink2),
              const SizedBox(width: 10),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: DshColors.ink(context))),
                  if (subtitle != null && subtitle!.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(subtitle!, style: TextStyle(fontSize: 12, height: 1.4, color: ink2)),
                  ],
                ],
              ),
            ),
            if (trailing != null) ...[
              const SizedBox(width: 8),
              Flexible(
                fit: FlexFit.loose,
                child: Align(alignment: Alignment.centerRight, child: trailing!),
              ),
            ],
            if (onTap != null) ...[
              const SizedBox(width: 4),
              Icon(Icons.chevron_right, size: 18, color: ink3),
            ],
          ],
        ),
      ),
    );
    if (onTap == null) return content;
    return InkWell(onTap: onTap, borderRadius: BorderRadius.circular(8), child: content);
  }
}

class _CenterBanner extends StatelessWidget {
  final String text;
  final IconData icon;
  final Widget? action;
  const _CenterBanner({key, required this.text, this.icon = Icons.info_outline, this.action}) : super(key: key);
  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    return Semantics(
      liveRegion: true,
      container: true,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        decoration: BoxDecoration(
          color: DshColors.surface(context),
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: DshColors.line(context)),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(icon, size: 16, color: ink2),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(text, style: TextStyle(fontSize: 12, height: 1.4, color: ink2)),
                  if (action != null) ...[
                    const SizedBox(height: 6),
                    action!,
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _CenterError extends StatelessWidget {
  final String title;
  final String? hint;
  final VoidCallback? onRetry;
  const _CenterError({super.key, required this.title, this.hint, this.onRetry});
  @override
  Widget build(BuildContext context) {
    return Semantics(
      liveRegion: true,
      container: true,
      child: Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.cloud_off_outlined, size: 34, color: DshColors.ink2(context)),
            const SizedBox(height: 10),
            Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
            if (hint != null) ...[
              const SizedBox(height: 6),
              Text(hint!, textAlign: TextAlign.center, style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context))),
            ],
            if (onRetry != null) ...[
              const SizedBox(height: 12),
              OutlinedButton(onPressed: onRetry, child: Text(L10n.t('重试', 'Retry'))),
            ],
          ],
        ),
      ),
      ),
    );
  }
}

class _CenterEmpty extends StatelessWidget {
  final IconData icon;
  final String title;
  final String? hint;
  const _CenterEmpty({super.key, this.icon = Icons.inbox_outlined, required this.title, this.hint});
  @override
  Widget build(BuildContext context) {
    return Semantics(
      liveRegion: true,
      container: true,
      child: Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 34, color: DshColors.ink2(context)),
            const SizedBox(height: 10),
            Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
            if (hint != null) ...[
              const SizedBox(height: 6),
              Text(hint!, textAlign: TextAlign.center, style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context))),
            ],
          ],
        ),
      ),
      ),
    );
  }
}

class _PageHeading extends StatelessWidget {
  final String title;
  final String description;
  const _PageHeading({required this.title, required this.description});
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(title, style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, height: 1.3, color: DshColors.ink(context))),
            const SizedBox(height: 4),
            Text(description, style: TextStyle(fontSize: 12.5, height: 1.45, color: DshColors.ink2(context))),
          ],
        ),
      );
}

class _CenterAuditSource implements HostSettingV2AuditSource {
  final Api api;
  const _CenterAuditSource(this.api);
  @override
  Future<HostSettingV2AuditPage> fetchAudit({int limit = 50, String? cursor, String? ns, String? requestId}) =>
      api.hostSettingsV2Audit(limit: limit, cursor: cursor, ns: ns, requestId: requestId);
}

/// 打开 DSH 设置中心（旧入口/Drawer/模型弹层统一切到这个全屏页）。
Future<void> openDshSettingsCenter(
  BuildContext context,
  AppStore store, {
  DshSettingsSection? initialSection,
}) {
  return Navigator.of(context).push(
    MaterialPageRoute<void>(
      builder: (_) => DshSettingsCenterScreen(
        store: store,
        initialSection: initialSection,
      ),
    ),
  );
}

class DshSettingsCenterScreen extends StatefulWidget {
  final AppStore store;
  final DshSettingsCenterDataSource? dataSource;
  final DshSettingsSection? initialSection;
  final WidgetBuilder? pluginsBuilder;

  const DshSettingsCenterScreen({
    super.key,
    required this.store,
    this.dataSource,
    this.initialSection,
    this.pluginsBuilder,
  });

  @override
  State<DshSettingsCenterScreen> createState() => _DshSettingsCenterScreenState();
}

class _DshSettingsCenterScreenState extends State<DshSettingsCenterScreen> {
  static const _rememberKey = 'dsh_settings_center_section';
  late final DshSettingsCenterDataSource _source =
      widget.dataSource ?? ApiDshSettingsCenterDataSource(widget.store.api);
  late DshSettingsSection _section;
  final Map<DshSettingsSection, Widget> _pages = {};
  final Map<DshSettingsSection, GlobalKey> _tabKeys = {
    for (final s in DshSettingsSection.values) s: GlobalKey(),
  };
  final ScrollController _tabScroll = ScrollController();
  bool _userPicked = false;

  bool _initialized = false;

  @override
  void initState() {
    super.initState();
    _section = widget.initialSection ?? DshSettingsSection.models;
    if (widget.initialSection != null) {
      _initialized = true;
      _ensurePage(_section);
      WidgetsBinding.instance.addPostFrameCallback((_) => _scrollSelectedIntoView());
    } else {
      // 读取记住的分区前不预加载默认 Models 页（避免无谓请求与错误状态闪烁）。
      unawaited(_restoreRemembered());
    }
  }

  Future<void> _restoreRemembered() async {
    var target = DshSettingsSection.models;
    try {
      final prefs = await SharedPreferences.getInstance();
      final saved = prefs.getString(_rememberKey);
      final found = DshSettingsSection.values.where((s) => s.wire == saved || s.name == saved).firstOrNull;
      if (found != null) target = found;
    } catch (_) {
      // 偏好读取失败不阻断默认分区。
    }
    if (!mounted || _userPicked) {
      if (mounted && _initialized) _scrollSelectedIntoView();
      return;
    }
    setState(() {
      _section = target;
      _initialized = true;
      _ensurePage(target);
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _scrollSelectedIntoView());
  }

  void _ensurePage(DshSettingsSection section) {
    _pages[section] ??= switch (section) {
      DshSettingsSection.account => _AccountSection(source: _source),
      DshSettingsSection.general => _GeneralSection(
          source: _source,
          store: widget.store,
          onOpenPlugins: _openPlugins,
          onOpenPermission: _openPermissionFromGeneral,
        ),
      DshSettingsSection.models => _ModelsSection(source: _source, store: widget.store),
      DshSettingsSection.agentPresets => _AgentPresetsSection(
          source: _source,
          store: widget.store,
          permissionKey: _permissionCardKey,
          onPermissionCardBuilt: _onPermissionCardBuilt,
        ),
      DshSettingsSection.remote => _RemoteSection(source: _source),
    };
  }

  final GlobalKey _permissionCardKey = GlobalKey();
  bool _pendingPermissionScroll = false;

  void _openPermissionFromGeneral() {
    _pendingPermissionScroll = true;
    _select(DshSettingsSection.agentPresets);
  }

  void _onPermissionCardBuilt() {
    if (!_pendingPermissionScroll) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_pendingPermissionScroll) return;
      final ctx = _permissionCardKey.currentContext;
      if (ctx == null) return; // 页面/数据尚未就绪；后续构建再触发
      _pendingPermissionScroll = false;
      Scrollable.ensureVisible(ctx, duration: const Duration(milliseconds: 250), alignment: 0.12);
    });
  }

  void _select(DshSettingsSection section) {
    if (section == _section) return;
    _userPicked = true;
    setState(() {
      _section = section;
      _initialized = true;
      _ensurePage(section);
    });
    unawaited(_remember(section));
    _scrollSelectedIntoView();
  }

  Future<void> _remember(DshSettingsSection section) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_rememberKey, section.wire);
    } catch (_) {}
  }

  void _scrollSelectedIntoView() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final ctx = _tabKeys[_section]?.currentContext;
      if (ctx != null) {
        Scrollable.ensureVisible(ctx, alignment: 0.35);
      }
    });
  }

  void _openPlugins() {
    if (!mounted) return;
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: widget.pluginsBuilder ?? (_) => PluginInventoryScreen(store: widget.store),
      ),
    );
  }

  @override
  void dispose() {
    _tabScroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final online = widget.store.connState != 'offline';
    final target = _targetComputerName(widget.store);
    final ink3 = DshColors.ink2(context);
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('dsh-settings-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          tooltip: L10n.t('返回', 'Back'),
          onPressed: () => Navigator.of(context).pop(),
        ),
        titleSpacing: 0,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Text(L10n.t('DSH 设置', 'DSH settings'), maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
            Text(
              online ? '${L10n.t('当前电脑', 'Computer')} · $target' : L10n.t('离线', 'Offline'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11.5, color: online ? ink3 : DshColors.warn(context)),
            ),
          ],
        ),
        actions: [
          IconButton(
            key: const ValueKey('dsh-settings-plugins'),
            tooltip: L10n.t('插件', 'Plugins'),
            icon: const Icon(Icons.extension_outlined, size: 22),
            onPressed: _openPlugins,
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: Column(
        children: [
          _buildTabBar(context),
          Expanded(
            child: SafeArea(
              top: false,
              child: _initialized
                  ? IndexedStack(
                      index: _section.index,
                      children: [
                        for (final section in DshSettingsSection.values)
                          _pages[section] ?? const SizedBox.shrink(),
                      ],
                    )
                  : const Center(child: CircularProgressIndicator(strokeWidth: 2)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTabBar(BuildContext context) {
    final line = DshColors.line(context);
    return Container(
      decoration: BoxDecoration(border: Border(bottom: BorderSide(color: line, width: 1))),
      child: SingleChildScrollView(
        key: const ValueKey('dsh-settings-tabs-scroll'),
        controller: _tabScroll,
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.fromLTRB(12, 2, 12, 2),
        child: Row(
          children: [
            for (final section in DshSettingsSection.values)
              Padding(
                key: _tabKeys[section],
                padding: const EdgeInsets.only(right: 8),
                child: Semantics(
                  container: true,
                  button: true,
                  selected: _section == section,
                  inMutuallyExclusiveGroup: true,
                  label: section.label(),
                  onTap: () => _select(section),
                  child: ExcludeSemantics(
                    child: InkWell(
                    key: ValueKey('dsh-settings-tab-${section.wire}'),
                    borderRadius: BorderRadius.circular(10),
                    onTap: () => _select(section),
                    child: Container(
                      constraints: const BoxConstraints(minHeight: 48),
                      padding: const EdgeInsets.symmetric(horizontal: 14),
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: _section == section ? DshColors.brandSoft(context) : Colors.transparent,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(section.icon, size: 16, color: _section == section ? DshColors.brand(context) : DshColors.ink2(context)),
                          const SizedBox(width: 6),
                          Text(
                            section.label(),
                            maxLines: 1,
                            softWrap: false,
                            style: TextStyle(
                              fontSize: 14,
                              fontWeight: _section == section ? FontWeight.w600 : FontWeight.w500,
                              color: _section == section ? DshColors.brand(context) : DshColors.ink2(context),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// ── 账户 ─────────────────────────────────────────────────────────────────────
class _AccountSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  const _AccountSection({required this.source});
  @override
  State<_AccountSection> createState() => _AccountSectionState();
}

class _AccountSectionState extends State<_AccountSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    try {
      final data = await widget.source.fetchAccount(locale: L10n.lang);
      if (!mounted) return;
      setState(() {
        _data = data;
        _errorKind = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        if (_data == null || _dshClearsSnapshot(kind)) {
          _data = null;
          _errorKind = kind;
          _staleKind = null;
        } else {
          _staleKind = kind;
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && _data == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _data == null) {
      return _CenterError(
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑不支持账户摘要', 'This computer does not support the account summary')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final available = data['available'] == true;
    final signedIn = data['signedIn'] == true;
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-account'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('账户', 'Account'),
            description: L10n.t(
              '这是当前电脑上 DSH 的账号，与手机 App 的用量与额度不同。',
              'This is the DSH account on this computer, separate from this app\'s usage and allowance.',
            ),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-account-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('登录、退出和充值请在电脑端完成；此页仅显示当前状态。', 'Sign in, sign out and top up on the computer; this page only shows the current state.'),
            icon: Icons.desktop_windows_outlined,
          ),
          const SizedBox(height: 10),
          if (!available)
            _CenterCard(children: [
              const SizedBox(height: 12),
              Icon(Icons.lock_outline, size: 30, color: DshColors.ink2(context)),
              const SizedBox(height: 8),
              Text(
                L10n.t('当前连接无法查看 DSH 账户', 'This connection cannot view the DSH account'),
                key: const ValueKey('dsh-account-unavailable'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
              ),
              const SizedBox(height: 4),
              Text(
                L10n.t('电脑端可能未提供账户服务，或当前连接无权读取；请稍后重试。', 'The desktop may not provide an account service, or this connection is not allowed; try again later.'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context)),
              ),
              const SizedBox(height: 12),
            ])
          else if (!signedIn)
            _CenterCard(children: [
              const SizedBox(height: 12),
              Icon(Icons.account_circle_outlined, size: 30, color: DshColors.ink2(context)),
              const SizedBox(height: 8),
              Text(
                '${data['status']}' == 'unknown'
                    ? L10n.t('账户状态未知', 'Account status unknown')
                    : L10n.t('电脑端尚未登录 DSH 账户', 'DSH is not signed in on the computer'),
                key: ValueKey('${data['status']}' == 'unknown' ? 'dsh-account-status-unknown' : 'dsh-account-signed-out'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
              ),
              const SizedBox(height: 4),
              Text(
                '${data['status']}' == 'unknown'
                    ? L10n.t('暂时无法确认电脑端 DSH 的登录状态；请稍后刷新，或到电脑端确认。', 'Could not confirm the DSH sign-in state; refresh later or check on the computer.')
                    : L10n.t('请在电脑端登录；登录后可在此查看资料与余额。', 'Sign in on the computer; profile and balance will appear here.'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context)),
              ),
              if ('${data['status']}' == 'unknown') ...[
                const SizedBox(height: 6),
                TextButton(key: const ValueKey('dsh-account-status-retry'), onPressed: _load, child: Text(L10n.t('重试', 'Retry'))),
              ],
              const SizedBox(height: 12),
            ])
          else ...[
            _buildProfileCard(data),
            const SizedBox(height: 12),
            _buildBalanceCard(data),
            const SizedBox(height: 16),
            _GroupTitle(L10n.t('电脑端操作', 'On the computer')),
            _CenterCard(children: [
              _CenterRow(
                key: const ValueKey('dsh-account-action-signin'),
                leading: Icons.login_outlined,
                title: L10n.t('登录', 'Sign in'),
                subtitle: L10n.t('登录由电脑端浏览器完成，手机端不启动登录流程。', 'Sign-in completes in the computer browser; this phone does not start it.'),
                trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
              ),
              _CenterRow(
                key: const ValueKey('dsh-account-action-signout'),
                leading: Icons.logout_outlined,
                title: L10n.t('退出登录', 'Sign out'),
                subtitle: L10n.t('为避免误操作，退出登录请在电脑端进行。', 'Sign out on the computer to avoid accidental changes.'),
                trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
              ),
              _CenterRow(
                key: const ValueKey('dsh-account-action-topup'),
                leading: Icons.account_balance_wallet_outlined,
                title: L10n.t('充值', 'Top up'),
                subtitle: L10n.t('手机端不显示充值链接或支付入口。', 'This phone does not show top-up links or payment entry.'),
                trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
              ),
            ]),
          ],
          const SizedBox(height: 16),
          Text(
            L10n.t('手机端用量与额度在 App 设置 → 通用 → 用量与额度；DSH 账户登录不影响手机连接。', 'This app\'s usage and allowance are in Settings → General → Usage & allowance; DSH sign-in does not affect the phone connection.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildProfileCard(Map<String, dynamic> data) {
    final status = '${data['profileStatus'] ?? 'unavailable'}';
    final profile = data['profile'];
    final ready = status == 'ready' && profile is Map;
    final name = ready ? ('${profile['name'] ?? ''}'.trim()) : '';
    final contact = ready ? _maskContact('${profile['contact'] ?? ''}') : '';
    return _CenterCard(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(0, 12, 0, 8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            CircleAvatar(
              radius: 20,
              backgroundColor: DshColors.brandSoft(context),
              child: Icon(Icons.person_outline, size: 22, color: DshColors.brand(context)),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: ready
                  ? Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            Text(name.isNotEmpty ? name : (contact.isNotEmpty ? contact : L10n.t('已登录的 DSH 账户', 'Signed-in DSH account')), style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
                            _Pill(L10n.t('已登录', 'Signed in'), color: DshColors.ok(context)),
                          ],
                        ),
                        if (contact.isNotEmpty && contact != name) ...[
                          const SizedBox(height: 2),
                          Text(contact, style: TextStyle(fontSize: 12, color: DshColors.ink2(context))),
                        ],
                      ],
                    )
                  : Row(
                      children: [
                        Expanded(
                          child: Text(
                            status == 'failed'
                                ? L10n.t('资料暂时不可用', 'Profile is temporarily unavailable')
                                : L10n.t('资料暂不可用', 'Profile is unavailable'),
                            key: const ValueKey('dsh-account-profile-unavailable'),
                            style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                          ),
                        ),
                        if (status == 'failed')
                          TextButton(key: const ValueKey('dsh-account-profile-retry'), onPressed: _load, child: Text(L10n.t('重试', 'Retry'))),
                      ],
                    ),
            ),
          ],
        ),
      ),
    ]);
  }

  bool _positiveAmount(String value) {
    final n = double.tryParse(value.trim());
    return n != null && n > 0;
  }

  List<Map<String, dynamic>> _wallets(dynamic raw, {bool bonus = false}) {
    if (raw is! List) return const [];
    return raw
        .whereType<Map>()
        .map((e) => Map<String, dynamic>.from(e))
        .where((w) => !bonus || _positiveAmount('${w['balance'] ?? ''}'))
        .toList();
  }

  Widget _buildBalanceCard(Map<String, dynamic> data) {
    final status = '${data['balanceStatus'] ?? 'unavailable'}';
    final balance = data['balance'];
    final ready = status == 'ready' && balance is Map;
    final wallets = ready ? _wallets(balance['wallets']) : const <Map<String, dynamic>>[];
    final bonus = ready ? _wallets(balance['bonusWallets'], bonus: true) : const <Map<String, dynamic>>[];
    return _CenterCard(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(0, 12, 0, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(child: Text(L10n.t('余额', 'Balance'), style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink2(context)))),
                _Pill(L10n.t('只读', 'Read-only')),
              ],
            ),
            const SizedBox(height: 8),
            if (!ready) ...[
              if (status == 'failed')
                Row(
                  key: const ValueKey('dsh-account-balance-failed'),
                  children: [
                    Expanded(child: Text(L10n.t('余额暂时无法读取', 'Balance is temporarily unavailable'), style: TextStyle(fontSize: 13, color: DshColors.ink2(context)))),
                    TextButton(key: const ValueKey('dsh-account-balance-retry'), onPressed: _load, child: Text(L10n.t('重试', 'Retry'))),
                  ],
                )
              else
                Text(L10n.t('余额暂不可用', 'Balance is unavailable'), key: const ValueKey('dsh-account-balance-unavailable'), style: TextStyle(fontSize: 13, color: DshColors.ink2(context))),
            ] else ...[
              _walletLine(L10n.t('充值余额', 'Top-up balance'), wallets, key: const ValueKey('dsh-account-wallet-main')),
              if (bonus.isNotEmpty) ...[
                const SizedBox(height: 6),
                _walletLine(L10n.t('赠金余额', 'Bonus balance'), bonus, key: const ValueKey('dsh-account-wallet-bonus')),
              ],
            ],
          ],
        ),
      ),
    ]);
  }

  Widget _walletLine(String label, List<Map<String, dynamic>> wallets, {Key? key}) {
    final text = wallets.isEmpty
        ? '—'
        : wallets.map((w) => '${w['currency'] ?? ''} ${w['balance'] ?? ''}'.trim()).join(' · ');
    return Row(
      key: key,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context))),
        const SizedBox(width: 12),
        Expanded(
          child: Text(text, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
        ),
      ],
    );
  }
}

// ── 通用设置 ─────────────────────────────────────────────────────────────────
class _GeneralSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  final AppStore store;
  final VoidCallback onOpenPlugins;
  final VoidCallback onOpenPermission;
  const _GeneralSection({required this.source, required this.store, required this.onOpenPlugins, required this.onOpenPermission});
  @override
  State<_GeneralSection> createState() => _GeneralSectionState();
}

class _GeneralSectionState extends State<_GeneralSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;
  Map<String, Map<String, dynamic>> _writeTargets = const {};
  String? _writeEpoch;
  int? _writePolicyVersion;
  String? _writeErrorKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    Map<String, dynamic>? official;
    String? writeErrorKind;
    if (widget.source is DshSettingsDedicatedSource) {
      try {
        official = await (widget.source as DshSettingsDedicatedSource).fetchDedicatedOfficialCards();
      } catch (e) {
        official = null;
        writeErrorKind = _dshErrorKind(e);
      }
    }
    Map<String, Map<String, dynamic>> targets = const {};
    String? epoch;
    int? policy;
    if (official != null) {
      final raw = official['targets'];
      if (raw is List) {
        final map = <String, Map<String, dynamic>>{};
        for (final item in raw) {
          final target = _mapOf(item);
          if (target != null && '${target['fieldId'] ?? ''}'.isNotEmpty) {
            map['${target['fieldId']}'] = target;
          }
        }
        targets = map;
      }
      if (official['epoch'] is String) epoch = official['epoch'] as String;
      if (official['policyVersion'] is int) policy = official['policyVersion'] as int;
    }
    try {
      final data = await widget.source.fetchGeneral(locale: L10n.lang);
      if (!mounted) return;
      setState(() {
        _data = data;
        _errorKind = null;
        _loading = false;
        _writeTargets = targets;
        _writeEpoch = epoch;
        _writePolicyVersion = policy;
        _writeErrorKind = writeErrorKind;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        _writeTargets = targets;
        _writeEpoch = epoch;
        _writePolicyVersion = policy;
        _writeErrorKind = writeErrorKind;
        if (_data == null || _dshClearsSnapshot(kind)) {
          _data = null;
          _errorKind = kind;
          _staleKind = null;
        } else {
          _staleKind = kind;
        }
      });
    }
  }

  Map<String, dynamic>? _writeTargetForRow(String rowId) {
    final fieldId = rowId == 'code-work-view'
        ? 'general:code-work-view'
        : rowId == 'session-log-upload'
            ? 'session-log:enabled'
            : '';
    if (fieldId.isEmpty) return null;
    return _writeTargets[fieldId];
  }

  bool _writeTargetReady(Map<String, dynamic>? target) =>
      target != null &&
      target['canWrite'] == true &&
      '${target['targetId'] ?? ''}'.isNotEmpty &&
      _writeEpoch != null &&
      _writePolicyVersion != null &&
      target['actions'] is List &&
      (target['actions'] as List).contains('setOfficialCardField');

  Future<void> _openGeneralBoolEdit(String rowId, Map<String, dynamic> target, String title) async {
    final source = widget.source;
    if (source is! DshSettingsDedicatedSource) return;
    final changed = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => _GeneralBoolEditSheet(
        source: source,
        target: target,
        epoch: _writeEpoch!,
        policyVersion: _writePolicyVersion!,
        title: title,
      ),
    );
    if (!mounted) return;
    if (changed == true) await _load();
  }

  String _generalWriteUnavailableText() {
    if (_writeErrorKind == 'auth') {
      return L10n.t('专用写入鉴权失败（401），请重新扫码连接后再试', 'Dedicated write authentication failed (401); reconnect from the QR code and try again');
    }
    if (_writeErrorKind == 'forbidden') {
      return L10n.t('当前连接无权使用专用写入（403），请检查权限', 'This connection cannot use dedicated writes (403); check permissions');
    }
    if (_writeErrorKind == 'unsupported') {
      return L10n.t('当前电脑版本不支持在手机上修改这些通用设置', 'This DSH version does not support changing these general settings on the phone');
    }
    if (_writeErrorKind != null) {
      return L10n.t('读取专用写入目标失败，当前保持只读', 'Failed to read dedicated write targets; staying read-only');
    }
    return '';
  }

  String _generalReasonText(String code) => switch (code) {
        'write-identity-unproven' => L10n.t('无法证明可信来源，保持只读', 'Trusted source is not proven; read-only'),
        'schema-unverified' => L10n.t('字段类型/来源未证明，保持只读', 'Field schema is not proven; read-only'),
        'field-unavailable' => L10n.t('当前值不可用，保持只读', 'Current value is unavailable; read-only'),
        'settings-unavailable' => L10n.t('电脑端配置暂不可用，保持只读', 'Desktop setting is unavailable; read-only'),
        'settings-not-writable' || 'capability-unavailable' || 'audit-unavailable' => L10n.t('电脑端暂不可写，保持只读', 'Writing is currently unavailable; read-only'),
        _ => L10n.t('当前无法安全修改，保持只读', 'Cannot be safely changed; read-only'),
      };

  void _openAdvancedEditor() {
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => HostSettingsV2Screen(store: widget.store),
    ));
  }

  void _openThirdPartyEditor() {
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => HostSettingsV2Screen(
        store: widget.store,
        thirdPartyOnly: true,
      ),
    ));
  }

  void _openAudit() {
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => HostSettingsAuditScreen(
        store: widget.store,
        dataSource: _CenterAuditSource(widget.store.api),
      ),
    ));
  }

  String _groupLabel(String group) => switch (group) {
        'session' => L10n.t('会话偏好', 'Session preferences'),
        'data' => L10n.t('数据管理', 'Data management'),
        'about' => L10n.t('版本与更新', 'Version & updates'),
        _ => L10n.t('其他', 'Other'),
      };

  @override
  Widget build(BuildContext context) {
    if (_loading && _data == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _data == null) {
      return _CenterError(
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑不支持在手机上查看这些通用设置', 'This computer does not support viewing these general settings on the phone')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final rawRows = data['rows'];
    final rows = rawRows is List ? rawRows.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : const <Map<String, dynamic>>[];
    final grouped = <String, List<Map<String, dynamic>>>{};
    for (final row in rows) {
      final group = '${row['group'] ?? 'other'}';
      grouped.putIfAbsent(group, () => []).add(row);
    }
    const groupOrder = ['session', 'data', 'about'];
    final groups = [
      ...groupOrder.where(grouped.containsKey),
      ...grouped.keys.where((g) => !groupOrder.contains(g)),
    ];
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-general'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('通用设置', 'General settings'),
            description: L10n.t('电脑端 DSH 的通用偏好；仅显示与手机使用相关的项目。', 'General preferences of DSH on the computer; only items relevant to phone use are shown.'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-general-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          if (_writeErrorKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-general-write-error'),
              text: _generalWriteUnavailableText(),
              icon: Icons.lock_outline,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('本机外观、语言、通知、用量与 App 更新在 App 设置中管理；此处为电脑端 DSH 偏好，仅已证明的少量宿主行可按确认修改，其余只读。', 'This app\'s appearance, language, notifications, usage and updates live in App settings; these are DSH preferences on the computer — only a few proven host rows can be changed with confirmation, the rest are read-only.'),
            icon: Icons.lock_outline,
          ),
          if (rows.isEmpty) ...[
            const SizedBox(height: 16),
            _CenterCard(children: [
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 16),
                child: Column(
                  children: [
                    Text(L10n.t('这台电脑没有需要在手机上显示的通用设置', 'No general settings need to be shown on the phone'), key: const ValueKey('dsh-general-empty'), textAlign: TextAlign.center, style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
                    const SizedBox(height: 4),
                    Text(L10n.t('电脑端 DSH 的更多设置请在电脑端查看。', 'View more DSH settings on the computer.'), textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: DshColors.ink2(context))),
                  ],
                ),
              ),
            ]),
          ] else
            for (final group in groups) ...[
              _GroupTitle(_groupLabel(group)),
              _CenterCard(children: [
                for (var i = 0; i < grouped[group]!.length; i += 1) ...[
                  if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                  _buildSummaryRow(grouped[group]![i]),
                ],
              ]),
            ],
          _GroupTitle(L10n.t('扩展', 'Extensions')),
          _CenterCard(children: [
            _CenterRow(
              key: const ValueKey('dsh-settings-general-plugins'),
              leading: Icons.extension_outlined,
              title: L10n.t('插件', 'Plugins'),
              subtitle: L10n.t('官方插件安全字段可按证明修改；可管理已安装/实验性插件、安装更新与启停', 'Safe official plugin fields are editable when proven; manage installed/experimental plugins, install/update and enablement'),
              trailing: _Pill(L10n.t('管理', 'Manage')),
              onTap: widget.onOpenPlugins,
            ),
          ]),
          _GroupTitle(L10n.t('高级', 'Advanced')),
          _CenterCard(children: [
            _CenterRow(
              key: const ValueKey('dsh-settings-third-party-schema'),
              leading: Icons.extension_outlined,
              title: L10n.t('第三方插件设置', 'Third-party plugin settings'),
              subtitle: L10n.t(
                '编辑第三方插件 schema 字段（含 autoGenerate:false）；自定义 React 页面请在电脑端使用',
                'Edit third-party plugin schema fields (including autoGenerate:false); use custom React pages on the computer',
              ),
              trailing: _Pill(L10n.t('插件', 'Plugins')),
              onTap: _openThirdPartyEditor,
            ),
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(
              key: const ValueKey('dsh-settings-advanced-editor'),
              leading: Icons.tune_outlined,
              title: L10n.t('通用设置编辑器', 'General settings editor'),
              subtitle: L10n.t('高级：直接查看或修改电脑端通用字段；含未适配专用页的插件命名空间兜底', 'Advanced: view or edit general desktop fields directly; fallback for plugin namespaces without a dedicated page'),
              trailing: _Pill(L10n.t('高级', 'Advanced')),
              onTap: _openAdvancedEditor,
            ),
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(
              key: const ValueKey('dsh-settings-advanced-audit'),
              leading: Icons.history_outlined,
              title: L10n.t('修改记录', 'Change log'),
              subtitle: L10n.t('查看电脑端设置的修改与结果（只读）', 'View desktop setting changes and outcomes (read-only)'),
              onTap: _openAudit,
            ),
          ]),
          const SizedBox(height: 14),
          Text(
            L10n.t('以上为电脑端设置；手机本机偏好请返回 App 设置。', 'The above are desktop settings; return to App settings for phone preferences.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildSummaryRow(Map<String, dynamic> row) {
    final status = '${row['status'] ?? ''}';
    final value = row['value'];
    final title = '${row['title'] ?? ''}';
    final id = '${row['id'] ?? ''}';
    final available = status == 'available' && value != null && '$value'.trim().isNotEmpty;
    if (id == 'default-permission') {
      return _CenterRow(
        key: const ValueKey('dsh-general-row-default-permission'),
        title: title,
        subtitle: available
            ? '$value'
            : status == 'desktop-only'
                ? L10n.t('请在电脑端查看或修改', 'View or change this on the computer')
                : L10n.t('当前不可用', 'Unavailable now'),
        trailing: _Pill(L10n.t('查看', 'View')),
        onTap: widget.onOpenPermission,
      );
    }
    final target = _writeTargetForRow(id);
    final writable = available && _writeTargetReady(target);
    final reason = '${target?['reason'] ?? ''}';
    final unavailable = _writeErrorKind != null && (id == 'code-work-view' || id == 'session-log-upload')
        ? _generalWriteUnavailableText()
        : '';
    final subtitle = available
        ? (writable
            ? '$value'
            : reason.isNotEmpty
                ? '$value · ${_generalReasonText(reason)}'
                : unavailable.isNotEmpty
                    ? '$value · $unavailable'
                    : '$value')
        : status == 'desktop-only'
            ? L10n.t('请在电脑端查看或修改', 'View or change this on the computer')
            : L10n.t('当前不可用', 'Unavailable now');
    final trailing = status == 'desktop-only'
        ? _Pill(L10n.t('电脑端操作', 'On computer'))
        : status == 'unavailable'
            ? _Pill('—')
            : writable
                ? _Pill(L10n.t('可修改', 'Editable'))
                : _Pill(L10n.t('只读', 'Read-only'));
    return _CenterRow(
      key: ValueKey('dsh-general-row-$id'),
      title: title,
      subtitle: subtitle,
      trailing: trailing,
      onTap: writable ? () => _openGeneralBoolEdit(id, target!, title) : null,
    );
  }
}

// ── 远程连接 ─────────────────────────────────────────────────────────────────
class _RemoteSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  const _RemoteSection({required this.source});
  @override
  State<_RemoteSection> createState() => _RemoteSectionState();
}

class _RemoteSectionState extends State<_RemoteSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    try {
      final data = await widget.source.fetchRemote();
      if (!mounted) return;
      setState(() {
        _data = data;
        _errorKind = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        if (_data == null || _dshClearsSnapshot(kind)) {
          _data = null;
          _errorKind = kind;
          _staleKind = null;
        } else {
          _staleKind = kind;
        }
      });
    }
  }

  String _availabilityLabel(String value) => switch (value) {
        'available' => L10n.t('可用', 'Available'),
        'unreachable-host' => L10n.t('当前访问地址不可达（请检查电脑端地址）', 'The advertised address is unreachable (check the computer address)'),
        'untrusted-host' => L10n.t('当前访问地址不受信任（仅本机可用）', 'The advertised address is untrusted (local use only)'),
        _ => L10n.t('不可用', 'Unavailable'),
      };

  @override
  Widget build(BuildContext context) {
    if (_loading && _data == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _data == null) {
      return _CenterError(
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑不支持远程连接管理', 'This computer does not support remote connection management')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final available = data['available'] == true;
    final url = '${data['url'] ?? ''}'.trim();
    final loopbackOnly = data['loopbackOnly'] == true;
    final availability = '${data['availability'] ?? 'unavailable'}';
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-remote'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('远程连接', 'Remote connection'),
            description: L10n.t('管理其他设备访问这台电脑的 DSH。当前手机与电脑的连接在 App「连接」中管理。', 'Manage other devices accessing DSH on this computer. The current phone-to-computer connection is managed in App "Connections".'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-remote-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: L10n.t('二维码登录、登录链接、配对审批与退出设备请在电脑端操作；此页不显示登录链接或凭据。', 'QR login, login links, pairing approval and device sign-out are on the computer; this page never shows login links or credentials.'),
            icon: Icons.desktop_windows_outlined,
          ),
          const SizedBox(height: 10),
          if (!available) ...[
            _CenterCard(children: [
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 16),
                child: Column(
                  children: [
                    Icon(Icons.devices_other_outlined, size: 30, color: DshColors.ink2(context)),
                    const SizedBox(height: 8),
                    Text(L10n.t('当前电脑不支持远程连接管理', 'This computer does not support remote connection management'), key: const ValueKey('dsh-remote-unavailable'), textAlign: TextAlign.center, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: DshColors.ink(context))),
                    const SizedBox(height: 4),
                    Text(L10n.t('电脑端可能未安装或未启用远程连接能力。', 'The desktop may not have remote connection capabilities installed or enabled.'), textAlign: TextAlign.center, style: TextStyle(fontSize: 12, color: DshColors.ink2(context))),
                  ],
                ),
              ),
            ]),
          ] else ...[
            _GroupTitle(L10n.t('访问地址', 'Access address')),
            _CenterCard(children: [
              _CenterRow(
                key: const ValueKey('dsh-remote-address'),
                leading: Icons.language_outlined,
                title: L10n.t('其他设备访问地址', 'Address for other devices'),
                subtitle: loopbackOnly
                    ? L10n.t('当前访问地址仅本机可用', 'The current access address is local-only')
                    : url.isEmpty
                        ? L10n.t('尚未配置公开访问地址', 'No public access address is configured')
                        : url,
                trailing: _Pill(L10n.t('只读', 'Read-only')),
              ),
            ]),
            _GroupTitle(L10n.t('状态', 'Status')),
            _CenterCard(children: [
              _CenterRow(
                key: const ValueKey('dsh-remote-status'),
                leading: Icons.wifi_tethering_outlined,
                title: L10n.t('远程访问', 'Remote access'),
                subtitle: _availabilityLabel(availability),
                trailing: _Pill(L10n.t('只读', 'Read-only')),
              ),
            ]),
          ],
          _GroupTitle(L10n.t('电脑端操作', 'On the computer')),
          _CenterCard(children: [
            _CenterRow(
              key: const ValueKey('dsh-remote-action-qr'),
              leading: Icons.qr_code_2_outlined,
              title: L10n.t('生成二维码登录', 'Generate QR login'),
              subtitle: L10n.t('登录二维码属于凭据，仅电脑端生成与展示。', 'The login QR is a credential and is generated only on the computer.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
            _CenterRow(
              key: const ValueKey('dsh-remote-action-link'),
              leading: Icons.link_outlined,
              title: L10n.t('复制登录链接', 'Copy login link'),
              subtitle: L10n.t('手机端不展示或复制登录链接。', 'This phone never shows or copies login links.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
            _CenterRow(
              key: const ValueKey('dsh-remote-action-pairing'),
              leading: Icons.verified_user_outlined,
              title: L10n.t('审批配对申请', 'Approve pairing requests'),
              subtitle: L10n.t('配对审批在电脑端完成，手机端不显示申请内容或来源地址。', 'Pairing approval happens on the computer; this phone shows no request details or source addresses.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
            _CenterRow(
              key: const ValueKey('dsh-remote-action-logout'),
              leading: Icons.devices_outlined,
              title: L10n.t('退出其他设备', 'Sign out other devices'),
              subtitle: L10n.t('设备列表与退出操作仅在电脑端提供。', 'The device list and sign-out actions are available only on the computer.'),
              trailing: _Pill(L10n.t('电脑端操作', 'On computer')),
            ),
          ]),
          const SizedBox(height: 14),
          Text(
            L10n.t('此页管理其他浏览器/设备访问这台电脑；不是当前手机到电脑的连接方案。', 'This page manages other browsers/devices accessing this computer; it is not the current phone-to-computer connection.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }
}

// ── 模型（只读 + 按证明编辑模型列表） ─────────────────────────────────────────
String _safeBaseUrl(Object? raw) {
  final text = raw is String ? raw.trim() : '';
  if (text.isEmpty) return '';
  final uri = Uri.tryParse(text);
  if (uri == null || (uri.scheme != 'http' && uri.scheme != 'https') || uri.host.isEmpty) return '';
  // 只读展示不需要路径：仅显示 origin（scheme+host+port），避免旧宿主/原始 baseURL 泄漏 path。
  return uri.origin;
}

bool _isDeepSeekAccount(Map<String, dynamic> provider) => provider['id'] == 'deepseek-account';

String _providerName(Map<String, dynamic> provider) {
  final id = '${provider['id'] ?? ''}'.trim();
  final name = '${provider['name'] ?? ''}'.trim();
  if (id == 'deepseek-account') return L10n.t('DeepSeek 账号', 'DeepSeek account');
  if (name.isNotEmpty) return name;
  return id;
}

String _keyStatusLabel(Map<String, dynamic> provider) {
  if (_isDeepSeekAccount(provider)) return L10n.t('账号', 'Account');
  final status = '${provider['keyStatus'] ?? ''}';
  if (status == 'configured' || (status.isEmpty && provider['keyConfigured'] == true)) {
    return L10n.t('密钥已配置', 'API key configured');
  }
  if (status == 'unconfigured' || (status.isEmpty && provider['keyConfigured'] == false)) {
    return L10n.t('密钥未配置', 'API key not configured');
  }
  return L10n.t('密钥状态未知', 'API key status unknown');
}

int? _providerModelCount(Map<String, dynamic> provider, Catalog? catalog) {
  // 模型数优先 provider 自带列表；空/缺失且目录也没有可用模型时返回 unknown（不伪造 0）。
  final raw = provider['catalogModels'];
  if (raw is List && raw.isNotEmpty) return raw.length;
  if (catalog != null) {
    final count = catalog.models.where((m) => m.provider == provider['id']).length;
    if (count > 0) return count;
  }
  return null;
}

class _ModelsSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  final AppStore store;
  const _ModelsSection({required this.source, required this.store});
  @override
  State<_ModelsSection> createState() => _ModelsSectionState();
}

class _ModelsSectionState extends State<_ModelsSection> {
  List<Map<String, dynamic>>? _providers;
  Catalog? _catalog;
  bool _catalogUnavailable = false;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;
  String? _catalogStaleKind;
  bool _dormantExpanded = false;
  int _loadGeneration = 0;
  String? _fatalCatalogKind;
  Map<String, Map<String, dynamic>> _dedicatedTargets = const {};
  List<Map<String, dynamic>> _addTargets = const [];
  String? _dedicatedEpoch;
  int? _dedicatedPolicyVersion;
  Map<String, dynamic>? _dedicatedCredentialWrite;

  bool get _hasWritableModel => _dedicatedTargets.values.any(
    (target) => _dedicatedTargetReady(target, 'editModels'),
  );

  Future<Map<String, dynamic>?> _fetchDedicated() async {
    final source = widget.source;
    if (source is! DshSettingsDedicatedSource) return null;
    try {
      return await source.fetchDedicatedModels();
    } catch (_) {
      return null;
    }
  }

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    final gen = ++_loadGeneration;
    setState(() {
      _loading = _providers == null;
      _staleKind = null;
      _catalogStaleKind = null;
      _fatalCatalogKind = null;
    });
    // 专用写目标（只读发现）异步加载；失败/旧宿主时保持只读，不阻塞 provider 列表。
    unawaited(() async {
      final dedicated = await _fetchDedicated();
      if (!mounted || gen != _loadGeneration) return;
      final targets = <String, Map<String, dynamic>>{};
      final rawTargets = dedicated?['targets'];
      if (rawTargets is List) {
        for (final item in rawTargets) {
          final map = _mapOf(item);
          final providerId = '${map?['providerId'] ?? ''}';
          if (map != null && providerId.isNotEmpty) targets[providerId] = map;
        }
      }
      final addTargets = <Map<String, dynamic>>[];
      final rawAddTargets = dedicated?['addTargets'];
      if (rawAddTargets is List) {
        for (final item in rawAddTargets) {
          final map = _mapOf(item);
          if (map != null) addTargets.add(map);
        }
      }
      setState(() {
        _dedicatedTargets = targets;
        _addTargets = addTargets;
        _dedicatedEpoch = dedicated?['epoch'] is String
            ? dedicated!['epoch'] as String
            : null;
        _dedicatedPolicyVersion = dedicated?['policyVersion'] is int
            ? dedicated!['policyVersion'] as int
            : null;
        _dedicatedCredentialWrite = _mapOf(dedicated?['credentialWrite']);
      });
    }());
    // catalog 异步加载/刷新，不阻塞 provider 列表首次显示与刷新。
    unawaited(() async {
      try {
        final catalog = await widget.source.fetchCatalog();
        if (!mounted || gen != _loadGeneration) return;
        setState(() {
          _catalog = catalog;
          _catalogUnavailable = false;
          _catalogStaleKind = null;
        });
      } catch (e) {
        if (!mounted || gen != _loadGeneration) return;
        final kind = _dshErrorKind(e);
        setState(() {
          if (_dshClearsSnapshot(kind)) {
            _providers = null;
            _catalog = null;
            _errorKind = kind;
            _staleKind = null;
            _catalogStaleKind = null;
            _catalogUnavailable = false;
            _loading = false;
            _fatalCatalogKind = kind;
            return;
          }
          // 目录刷新失败不拖死提供商列表；保留旧 catalog 并标明 stale kind。
          _catalogStaleKind = kind;
          _catalogUnavailable = _catalog == null;
        });
      }
    }());
    try {
      final providers = await widget.source.fetchProviders();
      if (!mounted || gen != _loadGeneration) return;
      setState(() {
        _loading = false;
        if (_fatalCatalogKind != null) {
          _providers = null;
          _catalog = null;
          _errorKind = _fatalCatalogKind;
          _staleKind = null;
          _catalogStaleKind = null;
          return;
        }
        _providers = providers;
        _errorKind = null;
        _staleKind = null;
      });
    } catch (e) {
      if (!mounted || gen != _loadGeneration) return;
      final kind = _dshErrorKind(e);
      setState(() {
        _loading = false;
        if (_providers == null || _dshClearsSnapshot(kind)) {
          _providers = null;
          _catalog = null;
          _errorKind = kind;
          _staleKind = null;
          _catalogStaleKind = null;
          _catalogUnavailable = false;
          return;
        }
        _staleKind = kind;
        _catalogUnavailable = _catalog == null;
      });
    }
  }

  Future<void> _openAddProvider() async {
    final source = widget.source;
    final epoch = _dedicatedEpoch;
    final policyVersion = _dedicatedPolicyVersion;
    if (source is! DshSettingsDedicatedSource ||
        _addTargets.isEmpty ||
        epoch == null ||
        policyVersion == null) {
      return;
    }
    final result = await showModalBottomSheet<Object?>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => _AddProviderSheet(
        source: source,
        addTargets: _addTargets,
        epoch: epoch,
        policyVersion: policyVersion,
      ),
    );
    if (!mounted) return;
    if (result == true || result == 'refresh') await _load();
  }

  @override
  Widget build(BuildContext context) {
    if (_loading && _providers == null) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    if (_errorKind != null && _providers == null) {
      return _CenterError(
        key: const ValueKey('dsh-models-error'),
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑的 DSH 版本不支持模型设置', 'This DSH version does not support model settings')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final all = _providers ?? const <Map<String, dynamic>>[];
    final live = all.where((p) => p['dormant'] != true).toList();
    final dormant = all.where((p) => p['dormant'] == true).toList();
    int order(Map<String, dynamic> p) {
      final id = p['id'];
      if (id == 'deepseek-account') return 0;
      if (id == 'deepseek-official') return 1;
      return 2;
    }
    live.sort((a, b) => order(a) != order(b) ? order(a).compareTo(order(b)) : _providerName(a).compareTo(_providerName(b)));
    dormant.sort((a, b) => _providerName(a).compareTo(_providerName(b)));
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-models'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('模型', 'Models'),
            description: _hasWritableModel
                ? L10n.t('查看当前电脑的模型提供商配置；可在手机上编辑支持的模型列表、同源 API 地址、推理/重试与安全添加/删除自定义提供商。', 'View model provider configuration on this computer; edit supported model lists, same-origin API URLs, reasoning/retry and safe custom provider add/remove on this phone.')
                : L10n.t('查看当前电脑的模型提供商配置。当前版本暂不支持在手机上修改。', 'View model provider configuration on this computer. Editing on this phone is not supported in this version.'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-models-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: _hasWritableModel
                ? L10n.t('可编辑模型列表、同源 API 地址、推理等级/重试策略，并安全添加/删除自定义提供商；内置目录 provider 的离线候选可加入本地草稿（不自动保存）；自定义/声明提供商的联网发现与测试连接仍在电脑端。API Key 只写不回显、不复制/继承已有密钥。', 'Edit model lists, same-origin API URLs, reasoning/retry policies, and safely add/remove custom providers; offline candidates from the built-in catalog can be added to the local draft (never auto-saved); networked discovery/probing for custom/declared providers stays on the computer. Keys are write-only, never shown, and never copied or inherited.')
                : L10n.t('修改模型配置需在电脑端操作，或等待后续版本提供手机端编辑。密钥仅显示是否已配置，不显示值、长度或引用名。', 'Change model settings on the computer, or wait for a later version. Keys only show configured status; values, length and references are never shown.'),
            icon: _hasWritableModel ? Icons.edit_outlined : Icons.desktop_windows_outlined,
            action: _Pill(
              _hasWritableModel
                  ? L10n.t('部分可编辑', 'Editable')
                  : L10n.t('只读', 'Read-only'),
            ),
          ),
          if (all.isEmpty) ...[
            const SizedBox(height: 24),
            _CenterEmpty(
              key: const ValueKey('dsh-models-empty'),
              icon: Icons.hub_outlined,
              title: L10n.t('尚未配置模型提供商', 'No model providers configured'),
              hint: L10n.t('请在电脑端添加模型提供商。', 'Add model providers on the computer.'),
            ),
          ] else ...[
            const SizedBox(height: 4),
            _GroupTitle(L10n.t('模型提供商', 'Model providers')),
            _CenterCard(children: [
              for (var i = 0; i < live.length; i += 1) ...[
                if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                _buildProviderRow(live[i], context),
              ],
              if (live.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 14),
                  child: Text(L10n.t('没有已配置的模型提供商', 'No configured model providers'), style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context))),
                ),
            ]),
            if (_addTargets.isNotEmpty) ...[
              const SizedBox(height: 8),
              if (_addTargets.any(
                (target) =>
                    target['canWrite'] == true &&
                    target['actions'] is List &&
                    (target['actions'] as List).isNotEmpty,
              ))
                Align(
                  alignment: Alignment.centerLeft,
                  child: OutlinedButton.icon(
                    key: const ValueKey('dsh-models-add-provider'),
                    onPressed: _openAddProvider,
                    icon: const Icon(Icons.add, size: 18),
                    label: Text(L10n.t('添加模型提供商', 'Add model provider')),
                  ),
                )
              else
                Text(
                  key: const ValueKey('dsh-models-add-unavailable'),
                  L10n.t(
                    '当前没有可安全添加的模型提供商模板（自定义模板需真实 schema 与凭据服务证明；目录模板需受信任默认端点）。',
                    'No safely addable model provider templates are available (custom templates require real schema and credential-service proof; catalog templates require a trusted default endpoint).',
                  ),
                  style: TextStyle(
                    fontSize: 11.5,
                    height: 1.4,
                    color: DshColors.ink2(context),
                  ),
                ),
            ],
            if (dormant.isNotEmpty) ...[
              const SizedBox(height: 8),
              Semantics(
                button: true,
                expanded: _dormantExpanded,
                label: L10n.t('未配置的提供商（${dormant.length}）', 'Not configured (${dormant.length})'),
                child: InkWell(
                key: const ValueKey('dsh-models-dormant-toggle'),
                borderRadius: BorderRadius.circular(8),
                onTap: () => setState(() => _dormantExpanded = !_dormantExpanded),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 48),
                  child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 2),
                  child: Row(
                    children: [
                      Icon(_dormantExpanded ? Icons.expand_more : Icons.chevron_right, size: 18, color: DshColors.ink2(context)),
                      const SizedBox(width: 4),
                      Expanded(
                        child: Text(
                          L10n.t('未配置的提供商（${dormant.length}）', 'Not configured (${dormant.length})'),
                          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink2(context)),
                        ),
                      ),
                      Text(_dormantExpanded ? L10n.t('收起', 'Collapse') : L10n.t('展开', 'Expand'), style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context))),
                    ],
                  ),
                ),
                ),
              ),
              ),
              if (_dormantExpanded)
                _CenterCard(children: [
                  for (var i = 0; i < dormant.length; i += 1) ...[
                    if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                    _buildProviderRow(dormant[i], context),
                  ],
                ]),
            ],
            if (_catalogUnavailable && _catalog == null) ...[
              const SizedBox(height: 10),
              _CenterBanner(
                key: const ValueKey('dsh-models-catalog-unavailable'),
                text: L10n.t('模型目录暂不可用；提供商摘要仍可查看，模型列表可能不完整。', 'The model catalog is unavailable; the provider summary is still shown and the model list may be incomplete.'),
                icon: Icons.info_outline,
              ),
            ] else if (_catalogStaleKind != null) ...[
              const SizedBox(height: 10),
              _CenterBanner(
                key: const ValueKey('dsh-models-catalog-stale'),
                text: L10n.t('模型目录可能不是最新（刷新失败），仍显示最近一次可用数据。', 'The model catalog may be stale (refresh failed); the last available data is shown.'),
                icon: Icons.info_outline,
              ),
            ],
          ],
          const SizedBox(height: 14),
          Text(
            _hasWritableModel
                ? L10n.t('模型列表、同源 API 地址、推理/重试与自定义提供商添加/删除使用强确认和版本校验；API Key 在详情页或添加流程中独立写入（只写不回显）；获取模型/发现与探测仍在电脑端。', 'Model lists, same-origin API URLs, reasoning/retry and custom provider add/remove use strong confirmation and revision checks; API keys are written independently on the detail page or in the add flow (write-only, never shown); model fetching/discovery and probing stay on the computer.')
                : L10n.t('只读：添加或修改提供商、密钥、模型与重试策略请在电脑端完成。', 'Read-only: add or change providers, keys, models and retry policies on the computer.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildProviderRow(Map<String, dynamic> provider, BuildContext context) {
    final id = '${provider['id'] ?? ''}';
    final name = _providerName(provider);
    final isAccount = _isDeepSeekAccount(provider);
    final subs = <String>[
      if (id.isNotEmpty && id != name) id,
      if (!isAccount) _keyStatusLabel(provider),
      if (_providerModelCount(provider, _catalog) != null) L10n.t('${_providerModelCount(provider, _catalog)} 个模型', '${_providerModelCount(provider, _catalog)} models'),
    ];
    return _CenterRow(
      key: ValueKey('dsh-models-provider-$id'),
      leading: isAccount ? Icons.account_circle_outlined : Icons.hub_outlined,
      title: name,
      subtitle: subs.join(' · '),
      trailing: isAccount
          ? _Pill(L10n.t('账号', 'Account'))
          : _Pill(
              _keyStatusLabel(provider),
              color: provider['keyStatus'] == 'configured' || (provider['keyStatus'] == null && provider['keyConfigured'] == true)
                  ? DshColors.ok(context)
                  : null,
            ),
      onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(
        builder: (_) => DshModelProviderDetailPage(
          provider: provider,
          catalog: _catalog,
          catalogUnavailable: _catalogUnavailable,
          dedicatedTarget: _dedicatedTargets[id],
          dedicatedEpoch: _dedicatedEpoch,
          dedicatedPolicyVersion: _dedicatedPolicyVersion,
          dedicatedCredentialWrite: _dedicatedCredentialWrite,
          dedicatedSource: widget.source is DshSettingsDedicatedSource
              ? widget.source as DshSettingsDedicatedSource
              : null,
          onChanged: _load,
        ),
      )),
    );
  }
}

class DshModelProviderDetailPage extends StatelessWidget {
  final Map<String, dynamic> provider;
  final Catalog? catalog;
  final bool catalogUnavailable;
  final Map<String, dynamic>? dedicatedTarget;
  final String? dedicatedEpoch;
  final int? dedicatedPolicyVersion;
  final Map<String, dynamic>? dedicatedCredentialWrite;
  final DshSettingsDedicatedSource? dedicatedSource;
  final Future<void> Function()? onChanged;
  const DshModelProviderDetailPage({
    super.key,
    required this.provider,
    this.catalog,
    this.catalogUnavailable = false,
    this.dedicatedTarget,
    this.dedicatedEpoch,
    this.dedicatedPolicyVersion,
    this.dedicatedCredentialWrite,
    this.dedicatedSource,
    this.onChanged,
  });

  Future<void> _openEditSheet(BuildContext context) async {
    final source = dedicatedSource;
    final target = dedicatedTarget;
    if (source == null ||
        target == null ||
        dedicatedEpoch == null ||
        dedicatedPolicyVersion == null)
      return;
    final result = await showModalBottomSheet<Object?>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => _ModelListEditSheet(
        source: source,
        target: target,
        epoch: dedicatedEpoch!,
        policyVersion: dedicatedPolicyVersion!,
      ),
    );
    if (!context.mounted) return;
    if (result == true || result == 'refresh') {
      await onChanged?.call();
      if (context.mounted) Navigator.of(context).pop();
    }
  }

  @override
  Widget build(BuildContext context) {
    final id = '${provider['id'] ?? ''}';
    final name = _providerName(provider);
    final isAccount = _isDeepSeekAccount(provider);
    final baseUrl = _safeBaseUrl(provider['baseURL']);
    final canEditModels =
        _dedicatedTargetReady(dedicatedTarget, 'editModels') &&
        dedicatedSource != null &&
        (dedicatedEpoch ?? '').isNotEmpty &&
        dedicatedPolicyVersion != null;
    final cfg = _mapOf(_mapOf(dedicatedTarget?['values'])?['config']);
    final baseOrigin = '${cfg?['apiBaseOrigin'] ?? ''}';
    final cfgReasoning = _mapOf(cfg?['reasoning']);
    final cfgRetry = _mapOf(cfg?['retry']);
    final cfgRetryValues = _mapOf(cfgRetry?['values']);
    final fromCatalog = catalog?.models.where((m) => m.provider == id).toList() ?? const <CatalogModel>[];
    final rawCatalog = provider['catalogModels'];
    final fallbackModels = rawCatalog is List ? rawCatalog.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : const <Map<String, dynamic>>[];
    final modelCount = fromCatalog.isNotEmpty
        ? fromCatalog.length
        : (fallbackModels.isNotEmpty ? fallbackModels.length : null);
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('dsh-model-detail-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(name, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              _Pill(canEditModels ? L10n.t('模型列表可编辑', 'Model list editable') : L10n.t('只读', 'Read-only')),
              if (isAccount) _Pill(L10n.t('DeepSeek 账号', 'DeepSeek account')),
              _Pill(
                isAccount ? L10n.t('由电脑端登录状态决定', 'Set by desktop sign-in') : _keyStatusLabel(provider),
                color: !isAccount && (provider['keyStatus'] == 'configured' || (provider['keyStatus'] == null && provider['keyConfigured'] == true))
                    ? DshColors.ok(context)
                    : null,
              ),
            ],
          ),
          const SizedBox(height: 10),
          _CenterBanner(
            text: canEditModels || cfg != null
                ? L10n.t('可编辑支持的模型列表、同源 API 地址、推理/重试，并安全删除自定义提供商配置（不删除凭据）；内置目录 provider 的离线候选可加入本地草稿（不自动保存）；自定义/声明提供商的联网发现/测试连接仍在电脑端。', 'Edit supported model lists, same-origin API URLs, reasoning/retry and safely remove custom provider config (credentials are not deleted); offline candidates from the built-in catalog can be added to the local draft (never auto-saved); networked discovery/probing for custom/declared providers stays on the computer.')
                : L10n.t('只读：修改模型配置、密钥、模型列表或重试策略请在电脑端完成。', 'Read-only: change model configuration, keys, model lists or retry policies on the computer.'),
            icon: canEditModels ? Icons.edit_outlined : Icons.desktop_windows_outlined,
          ),
          if (canEditModels) ...[
            const SizedBox(height: 10),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton.icon(
                key: const ValueKey('dsh-models-edit'),
                onPressed: () => _openEditSheet(context),
                icon: const Icon(Icons.edit_outlined, size: 18),
                label: Text(L10n.t('编辑模型列表', 'Edit model list')),
              ),
            ),
          ],
          if (dedicatedSource != null &&
              dedicatedTarget != null &&
              (dedicatedEpoch ?? '').isNotEmpty &&
              dedicatedPolicyVersion != null)
            _ProviderConfigActions(
              source: dedicatedSource!,
              target: dedicatedTarget,
              epoch: dedicatedEpoch,
              policyVersion: dedicatedPolicyVersion,
              providerName: name,
              onChanged: onChanged,
            ),
          if (!isAccount &&
              dedicatedSource != null &&
              dedicatedTarget != null &&
              (dedicatedEpoch ?? '').isNotEmpty &&
              dedicatedPolicyVersion != null)
            _ProviderKeyCard(
              source: dedicatedSource!,
              target: dedicatedTarget!,
              epoch: dedicatedEpoch,
              policyVersion: dedicatedPolicyVersion,
              credentialWrite: dedicatedCredentialWrite,
              providerName: name,
              onChanged: onChanged,
            ),
          _GroupTitle(L10n.t('提供商信息', 'Provider')),
          _CenterCard(children: [
            _CenterRow(title: L10n.t('名称', 'Name'), subtitle: name),
            if (id.isNotEmpty) ...[Divider(height: 1, color: DshColors.line(context)), _CenterRow(title: 'Provider ID', subtitle: id)],
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(title: L10n.t('密钥状态', 'Key status'), subtitle: isAccount ? L10n.t('DeepSeek 账号不使用 API Key 配置卡', 'DeepSeek account does not use the API-key card') : _keyStatusLabel(provider)),
            if (baseUrl.isNotEmpty) ...[
              Divider(height: 1, color: DshColors.line(context)),
              _CenterRow(title: L10n.t('API 地址', 'API base URL'), subtitle: baseUrl),
            ],
          ]),
          _GroupTitle(L10n.t('模型', 'Models')),
          _CenterCard(children: [
            if (fromCatalog.isNotEmpty)
              for (var i = 0; i < fromCatalog.length; i += 1) ...[
                if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                _buildCatalogModel(context, fromCatalog[i]),
              ]
            else if (fallbackModels.isNotEmpty)
              for (var i = 0; i < fallbackModels.length; i += 1) ...[
                if (i > 0) Divider(height: 1, color: DshColors.line(context)),
                _CenterRow(
                  key: ValueKey('dsh-model-item-${fallbackModels[i]['id'] ?? i}'),
                  title: '${fallbackModels[i]['name'] ?? fallbackModels[i]['id'] ?? '—'}',
                  subtitle: '${fallbackModels[i]['id'] ?? ''}',
                ),
              ]
            else
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 14),
                child: Text(
                  catalogUnavailable ? L10n.t('模型目录暂不可用，仅显示提供商摘要', 'The model catalog is unavailable; only the provider summary is shown') : L10n.t('没有可显示的模型', 'No models to show'),
                  key: const ValueKey('dsh-models-no-models'),
                  style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
                ),
              ),
          ]),
          _GroupTitle(L10n.t('高级信息', 'Advanced')),
          _CenterCard(children: [
            _CenterRow(title: L10n.t('模型数量', 'Model count'), subtitle: modelCount == null ? '—' : '$modelCount'),
            if (baseOrigin.isNotEmpty) ...[
              Divider(height: 1, color: DshColors.line(context)),
              _CenterRow(
                key: const ValueKey('dsh-model-api-origin'),
                title: L10n.t('API 地址策略', 'API URL policy'),
                subtitle: L10n.t('当前源：$baseOrigin（仅允许同源修改，协议/主机/端口不变）', 'Current origin: $baseOrigin (same-origin edits only; scheme/host/port unchanged)'),
              ),
            ],
            if (cfgReasoning == null && (cfgRetryValues == null || cfgRetryValues.isEmpty)) ...[
              Divider(height: 1, color: DshColors.line(context)),
              _CenterRow(
                title: L10n.t('重试策略与推理等级', 'Retry policy & reasoning'),
                subtitle: L10n.t('请在电脑端 DSH 设置查看；手机端只读', 'View in DSH settings on the computer; read-only here'),
              ),
            ] else ...[
              Divider(height: 1, color: DshColors.line(context)),
              _CenterRow(
                key: const ValueKey('dsh-model-reasoning'),
                title: L10n.t('推理等级', 'Reasoning level'),
                subtitle: cfgReasoning == null
                    ? L10n.t('未证明可编辑，当前只读', 'Not proven editable; read-only')
                    : '${cfgReasoning['value'] ?? L10n.t('未设置', 'not set')}',
              ),
              Divider(height: 1, color: DshColors.line(context)),
              _CenterRow(
                key: const ValueKey('dsh-model-retry'),
                title: L10n.t('重试策略', 'Retry policy'),
                subtitle: cfgRetryValues == null || cfgRetryValues.isEmpty
                    ? L10n.t('未证明可编辑，当前只读', 'Not proven editable; read-only')
                    : cfgRetryValues.entries.map((e) => '${e.key}=${e.value}').join(' · '),
              ),
            ],
            Divider(height: 1, color: DshColors.line(context)),
            _CenterRow(title: L10n.t('获取可用模型', 'Discover models'), subtitle: L10n.t('获取模型与探测端点需在电脑端操作', 'Discovering models and probing endpoints requires the computer')),
          ]),
          const SizedBox(height: 14),
          Text(
            canEditModels || cfg != null
                ? L10n.t('密钥/凭据写入、添加/删除内置提供商、模型发现/探测与未证明字段仍在电脑端；删除提供商仅移除配置实例，不删除凭据。', 'Key/credential writes, built-in provider add/remove, model discovery/probing and unproven fields stay on the computer; removing a provider only deletes its config instance, not credentials.')
                : L10n.t('只读：修改请在电脑端完成。', 'Read-only: make changes on the computer.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildCatalogModel(BuildContext context, CatalogModel model) {
    final meta = <String>[
      if (model.id != model.name) model.id,
      if (model.contextWindow != null) L10n.t('上下文 ${model.contextWindow}', 'Context ${model.contextWindow}'),
      if (model.imageSupported) L10n.t('支持图片', 'Image input'),
      if (model.reasoning != null && model.reasoning!.efforts.isNotEmpty)
        L10n.t('推理等级：${model.reasoning!.efforts.map((e) => e.name).join('/')}', 'Reasoning: ${model.reasoning!.efforts.map((e) => e.name).join('/')}'),
    ];
    return _CenterRow(
      key: ValueKey('dsh-model-item-${model.id}'),
      title: model.name,
      subtitle: meta.join(' · '),
    );
  }
}

// ── #264 A2：模型列表编辑（底部弹层；非新页面/导航） ─────────────────────────
class _ModelDraft {
  final bool isNew;
  final TextEditingController id;
  final TextEditingController name;
  _ModelDraft({
    required String idValue,
    String nameValue = '',
    this.isNew = false,
  }) : id = TextEditingController(text: idValue),
       name = TextEditingController(text: nameValue);
  void dispose() {
    id.dispose();
    name.dispose();
  }
}

String _permissionSandboxLabel(String raw) => switch (raw) {
  'read-only' => L10n.t('只读', 'Read-only'),
  'workspace-write' => L10n.t('工作区写入', 'Workspace write'),
  'danger-full-access' => L10n.t('完全访问', 'Full access'),
  '' => L10n.t('未知', 'Unknown'),
  _ => raw,
};

String _permissionApprovalLabel(String raw) => switch (raw) {
  'ask' => L10n.t('每次询问', 'Ask'),
  'never' => L10n.t('不询问', 'Never'),
  'on-request' => L10n.t('按请求', 'On request'),
  '' => L10n.t('未知', 'Unknown'),
  _ => raw,
};

String _readOnlyAgentReason(Map<String, dynamic>? target) {
  final reason = '${target?['reason'] ?? ''}';
  return switch (reason) {
    'agent-presets-forbidden' =>
      L10n.t('当前连接无权读取 Agent 预设，当前只读。', 'This connection cannot read Agent presets; read-only.'),
    'agent-preset-generation-ambiguous' =>
      L10n.t('电脑端 Agent 预设注册代际不明确，当前只读。', 'The Agent preset generation on the desktop is ambiguous; read-only.'),
    'write-identity-unproven' =>
      L10n.t('无法证明默认 Agent 预设的来源与身份，当前只读。', 'The source and identity of the default Agent preset cannot be proven; read-only.'),
    'schema-unverified' =>
      L10n.t('默认 Agent 预设 schema 未通过验证，当前只读。', 'The default Agent preset schema could not be verified; read-only.'),
    'settings-unavailable' =>
      L10n.t('电脑端设置服务不可用，当前只读。', 'The desktop settings service is unavailable; read-only.'),
    'settings-not-writable' || 'capability-unavailable' || 'audit-unavailable' =>
      L10n.t('电脑端暂不可写（只读或审计不可用），当前只读。', 'Writing is unavailable (read-only or audit unavailable).'),
    'agent-presets-unavailable' =>
      L10n.t('电脑端 Agent 预设服务不可用，当前只读。', 'The Agent preset service is unavailable; read-only.'),
    'default-effective-unproven' =>
      L10n.t('无法证明当前默认 Agent 预设，当前只读。', 'The effective default Agent preset cannot be proven; read-only.'),
    'default-preset-unavailable' =>
      L10n.t('默认 Agent 预设不可用，当前只读。', 'The default Agent preset is unavailable; read-only.'),
    _ => L10n.t('当前无法安全修改默认 Agent 预设，保持只读。', 'The default Agent preset cannot be safely changed; read-only.'),
  };
}

String _readOnlyPermissionReason(Map<String, dynamic>? target) {
  final reason = '${target?['reason'] ?? ''}';
  return switch (reason) {
    'permission-presets-unavailable' =>
      L10n.t('电脑端权限预设服务不可用，当前只读。', 'Permission preset service is unavailable; read-only.'),
    'permission-presets-forbidden' =>
      L10n.t('当前连接无权读取权限预设，当前只读。', 'This connection cannot read permission presets; read-only.'),
    'default-effective-unproven' =>
      L10n.t('无法证明当前默认权限预设，当前只读。', 'The effective permission default cannot be proven; read-only.'),
    'default-preset-unavailable' =>
      L10n.t('默认权限预设不可用，当前只读。', 'The default permission preset is unavailable; read-only.'),
    'settings-not-writable' || 'capability-unavailable' || 'audit-unavailable' =>
      L10n.t('电脑端暂不可写（只读或审计不可用），当前只读。', 'Writing is unavailable (read-only or audit unavailable).'),
    _ => L10n.t('当前无法安全修改默认权限预设，保持只读。', 'The permission default cannot be safely changed; read-only.'),
  };
}

String _permissionColon() => L10n.lang == 'en' ? ': ' : '：';

String _dedicatedDiffLine(Object? raw) {
  final item = _mapOf(raw);
  if (item == null) return '—';
  final kind = '${item['kind'] ?? ''}';
  final id = '${item['id'] ?? ''}';
  final name = '${item['name'] ?? ''}';
  if (kind == 'add-provider') {
    final apiBase = '${item['apiBase'] ?? ''}';
    final modelCount = item['models'];
    if (item['staticDestinationOnly'] == true || item.containsKey('api')) {
      final api = '${item['api'] ?? ''}';
      return L10n.t(
        '新增自定义模型提供商：${item['provider'] ?? ''}（${item['name'] ?? ''}，协议 $api，目标地址 $apiBase，模型 ${modelCount ?? 0} 个）；将绑定新的独立凭据引用（尚未设置 API Key）；地址仅做静态格式校验，不验证实际 DNS/重定向，密钥将发送到该地址',
        'Add custom model provider: ${item['provider'] ?? ''} (${item['name'] ?? ''}, protocol $api, destination $apiBase, ${modelCount ?? 0} model(s)); a new independent credential reference is bound (no API key is set yet); the URL is statically validated only — actual DNS/redirects are not verified and the key will be sent to that destination',
      );
    }
    final nativeNote = item['nativeAuthMayApply'] == true
        ? L10n.t(
            '；该 provider 自身声明的原生环境/账号认证如适用将由宿主用于此默认端点',
            '; the provider\'s own declared native env/account auth, if any, applies at this default endpoint',
          )
        : '';
    return L10n.t(
      '新增模型提供商：${item['provider'] ?? ''}（${item['name'] ?? ''}，采用目录声明的默认端点：$apiBase，模型 ${modelCount ?? 0} 个；不写入/不复制凭据引用$nativeNote）',
      'Add model provider: ${item['provider'] ?? ''} (${item['name'] ?? ''}, uses the directory-declared default endpoint: $apiBase, ${modelCount ?? 0} model(s); no credential reference is written or copied$nativeNote)',
    );
  }
  if (kind == 'remove-provider') {
    return L10n.t(
      '删除模型提供商配置：${item['name'] ?? item['provider'] ?? ''}（仅移除配置实例；不删除凭据，已存凭据或环境变量可能保留；建议先在详情页清除 API Key）',
      'Remove model provider config: ${item['name'] ?? item['provider'] ?? ''} (config instance only; credentials are not deleted and stored credentials or environment values may remain; clear the API key on the detail page first)',
    );
  }
  if (kind == 'add') {
    return name.isEmpty
        ? L10n.t('新增模型：$id', 'Add model: $id')
        : L10n.t('新增模型：$id（$name）', 'Add model: $id ($name)');
  }
  if (kind == 'remove') {
    return name.isEmpty
        ? L10n.t('删除模型：$id', 'Remove model: $id')
        : L10n.t('删除模型：$id（$name）', 'Remove model: $id ($name)');
  }
  if (kind == 'edit' && item.containsKey('field')) {
    final field = '${item['field'] ?? ''}';
    if (field == 'apiBase') {
      return L10n.t(
        'API 地址（仅允许同源，协议/主机/端口不变）：${item['before'] ?? '—'} → ${item['after'] ?? '—'}（不改变已有密钥引用）',
        'API base URL (same origin only; scheme/host/port unchanged): ${item['before'] ?? '—'} → ${item['after'] ?? '—'} (existing key reference unchanged)',
      );
    }
    if (field == 'reasoning') {
      return L10n.t(
        '推理等级：${item['before'] ?? '未设置'} → ${item['after'] ?? '—'}',
        'Reasoning level: ${item['before'] ?? 'not set'} → ${item['after'] ?? '—'}',
      );
    }
    if (field.startsWith('retry.')) {
      return L10n.t(
        '重试策略 ${field.substring('retry.'.length)}：${item['before'] ?? '未设置'} → ${item['after'] ?? '—'}',
        'Retry policy ${field.substring('retry.'.length)}: ${item['before'] ?? 'not set'} → ${item['after'] ?? '—'}',
      );
    }
    if (item['field'] == 'defaultPreset') {
      String effect(Object? raw) {
        final map = _mapOf(raw);
        final sandbox = _permissionSandboxLabel('${map?['sandbox'] ?? ''}');
        final approval = _permissionApprovalLabel('${map?['approval'] ?? ''}');
        final colon = _permissionColon();
        return '${L10n.t('沙箱', 'Sandbox')}$colon$sandbox / ${L10n.t('审批', 'Approval')}$colon$approval';
      }
      final colon = _permissionColon();
      return L10n.t(
        '默认权限预设$colon${item['before'] ?? '—'}（${effect(item['beforeEffect'])}） → ${item['after'] ?? '—'}（${effect(item['afterEffect'])}）',
        'Default permission preset$colon${item['before'] ?? '—'} (${effect(item['beforeEffect'])}) → ${item['after'] ?? '—'} (${effect(item['afterEffect'])})',
      );
    }
    final fieldLabel = item['field'] == 'selectedDefault'
        ? L10n.t('默认预设', 'Default preset')
        : '${item['field']}';
    return L10n.t(
      '$fieldLabel：${item['before'] ?? '—'} → ${item['after'] ?? '—'}',
      '$fieldLabel: ${item['before'] ?? '—'} → ${item['after'] ?? '—'}',
    );
  }
  if (kind == 'edit') {
    final before = '${item['before'] ?? ''}';
    final after = '${item['after'] ?? ''}';
    if (item['inherit'] == true || after.isEmpty) {
      return L10n.t(
        '清除显示名：$id（${before.isEmpty ? '未设置' : before} → 恢复继承/默认或留空）',
        'Clear display name: $id (${before.isEmpty ? 'not set' : before} → inherited/default or unset)',
      );
    }
    return L10n.t(
      '修改显示名：$id（${before.isEmpty ? '未设置' : before} → $after）',
      'Change display name: $id (${before.isEmpty ? 'not set' : before} → $after)',
    );
  }
  return '—';
}

class _DedicatedConfirmDialog extends StatelessWidget {
  final String title;
  final Object? diff;
  final Object? riskReasons;
  final String confirmLabel;
  final String? message;
  const _DedicatedConfirmDialog({
    required this.title,
    required this.diff,
    required this.riskReasons,
    required this.confirmLabel,
    this.message,
  });

  @override
  Widget build(BuildContext context) {
    final diffValue = diff;
    final lines = diffValue is List
        ? diffValue.whereType<Object>().map(_dedicatedDiffLine).toList()
        : const <String>[];
    final riskValue = riskReasons;
    final risks = riskValue is List
        ? riskValue
              .whereType<Object>()
              .map((e) => '$e')
              .where((e) => e.isNotEmpty)
              .toList()
        : const <String>[];
    return AlertDialog(
      title: Text(title),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if ((message ?? '').isNotEmpty) ...[
              Text(
                message!,
                key: const ValueKey('dsh-dedicated-confirm-message'),
                style: TextStyle(fontSize: 13, height: 1.45, color: DshColors.ink(context)),
              ),
              const SizedBox(height: 8),
            ],
            for (final line in lines)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Text(
                  line,
                  style: TextStyle(
                    fontSize: 13,
                    height: 1.4,
                    color: DshColors.ink(context),
                  ),
                ),
              ),
            if (lines.isEmpty)
              Text(
                L10n.t(
                  '将提交脱敏变更摘要；请确认后继续。',
                  'A redacted change summary will be submitted; confirm to continue.',
                ),
                style: TextStyle(
                  fontSize: 13,
                  height: 1.4,
                  color: DshColors.ink2(context),
                ),
              ),
            if (risks.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                L10n.t(
                  '此操作需要显式强确认，保存前会再次校验身份与版本。',
                  'This action requires explicit strong confirmation; identity and revision are rechecked before saving.',
                ),
                style: TextStyle(
                  fontSize: 12,
                  height: 1.4,
                  color: DshColors.ink2(context),
                ),
              ),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(
          key: const ValueKey('dsh-dedicated-confirm-cancel'),
          onPressed: () => Navigator.of(context).pop(false),
          child: Text(L10n.t('取消', 'Cancel')),
        ),
        FilledButton(
          key: const ValueKey('dsh-dedicated-confirm-ok'),
          onPressed: () => Navigator.of(context).pop(true),
          child: Text(confirmLabel),
        ),
      ],
    );
  }
}

class _DedicatedMessageBanner extends StatelessWidget {
  final String text;
  final bool error;
  const _DedicatedMessageBanner({super.key, required this.text, this.error = false});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.fromLTRB(16, 6, 16, 4),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: error
            ? DshColors.danger(context).withValues(alpha: 0.10)
            : DshColors.ink2(context).withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 12.5,
          height: 1.4,
          color: error ? DshColors.danger(context) : DshColors.ink2(context),
        ),
      ),
    );
  }
}

String _modelDeleteReasonText(String code) {
  if (code.isEmpty) return '';
  return _dedicatedValidationText([
    {'code': code},
  ]);
}

String _modelAddActionFor(Map<String, dynamic> target) =>
    '${target['kind'] ?? ''}' == 'custom'
        ? 'addCustomProvider'
        : 'addCatalogProvider';

String _modelAddTitle(Map<String, dynamic> target) =>
    '${target['kind'] ?? ''}' == 'custom'
        ? L10n.t('自定义提供商', 'Custom provider')
        : '${target['name'] ?? target['providerId'] ?? ''}';

String _modelRetryFieldLabel(String key) => switch (key) {
  'mode' => L10n.t('重试模式', 'Retry mode'),
  'maxRetries' => L10n.t('最大重试次数（0–10）', 'Max retries (0–10)'),
  'initialDelayMs' => L10n.t('初始延迟毫秒（1–60000）', 'Initial delay ms (1–60000)'),
  'maxDelayMs' => L10n.t('最大延迟毫秒（1–60000）', 'Max delay ms (1–60000)'),
  'jitterRatio' => L10n.t('抖动比例（0–1）', 'Jitter ratio (0–1)'),
  _ => key,
};

Map<String, dynamic>? _modelDiscoveryOf(Map<String, dynamic> target) => _mapOf(target['discovery']);

bool _catalogCandidatesAvailable(Map<String, dynamic> target) {
  final discovery = _modelDiscoveryOf(target);
  return '${target['kind'] ?? ''}' == 'catalog' && '${discovery?['mode'] ?? ''}' == 'catalog-inventory';
}

bool _discoveryDesktopOnly(Map<String, dynamic> target) {
  final discovery = _modelDiscoveryOf(target);
  if (discovery == null) return false;
  return '${target['kind'] ?? ''}' == 'custom' || '${discovery['mode'] ?? ''}' == 'desktop-only';
}

class _CatalogCandidatesSheet extends StatefulWidget {
  final DshSettingsDedicatedSource source;
  final String providerId;
  final String title;
  final Set<String> existingIds;
  final int maxSelectable;
  const _CatalogCandidatesSheet({
    required this.source,
    required this.providerId,
    required this.title,
    required this.existingIds,
    required this.maxSelectable,
  });

  @override
  State<_CatalogCandidatesSheet> createState() => _CatalogCandidatesSheetState();
}

class _CatalogCandidatesSheetState extends State<_CatalogCandidatesSheet> {
  final _search = TextEditingController();
  final Set<String> _selected = {};
  List<Map<String, String>> _candidates = const [];
  bool _loading = true;
  bool _failed = false;
  bool _unavailable = false;
  String? _notice;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _failed = false;
      _unavailable = false;
      _notice = null;
    });
    try {
      final data = await widget.source.fetchCatalogCandidates(widget.providerId);
      if (!mounted) return;
      final raw = data['candidates'];
      if (raw is! List) {
        setState(() {
          _loading = false;
          _failed = true;
        });
        return;
      }
      final list = <Map<String, String>>[];
      for (final item in raw) {
        final map = _mapOf(item);
        if (map == null) continue;
        final id = '${map['id'] ?? ''}'.trim();
        if (id.isEmpty) continue;
        final name = '${map['name'] ?? ''}'.trim();
        list.add({'id': id, if (name.isNotEmpty) 'name': name});
      }
      final reason = data['reason'] is String ? (data['reason'] as String).trim() : '';
      setState(() {
        _candidates = list;
        _unavailable = list.isEmpty && reason.isNotEmpty;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _failed = true;
      });
    }
  }

  bool _isExisting(Map<String, String> item) => widget.existingIds.contains(item['id']);

  List<Map<String, String>> _visible() {
    final query = _search.text.trim().toLowerCase();
    return _candidates.where((item) {
      if (_isExisting(item)) return false;
      if (query.isEmpty) return true;
      return item['id']!.toLowerCase().contains(query) ||
          (item['name'] ?? '').toLowerCase().contains(query);
    }).toList();
  }

  void _toggle(String id) {
    if (_selected.contains(id)) {
      setState(() {
        _selected.remove(id);
        _notice = null;
      });
      return;
    }
    if (_selected.length >= widget.maxSelectable) {
      setState(() => _notice = widget.maxSelectable <= 0
          ? L10n.t('已达到模型数量上限（最多 100 个）；请先移除已有草稿模型。', 'Model limit reached (at most 100); remove draft models first.')
          : L10n.t('最多还能选择 ${widget.maxSelectable} 个模型。', 'You can select at most ${widget.maxSelectable} more model(s).'));
      return;
    }
    setState(() {
      _selected.add(id);
      _notice = null;
    });
  }

  void _selectAll() {
    if (widget.maxSelectable <= 0) {
      setState(() => _notice = L10n.t('已达到模型数量上限（最多 100 个）。', 'Model limit reached (at most 100).'));
      return;
    }
    var skipped = false;
    for (final item in _visible()) {
      if (_selected.length >= widget.maxSelectable) {
        skipped = true;
        break;
      }
      _selected.add(item['id']!);
    }
    setState(() {
      _notice = skipped
          ? L10n.t('已选择到上限（最多新增 ${widget.maxSelectable} 个）。', 'Selection limit reached (at most ${widget.maxSelectable} new model(s)).')
          : null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final visible = _visible();
    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.85),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 8, 4),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      widget.title,
                      style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                    ),
                  ),
                  IconButton(
                    key: const ValueKey('dsh-catalog-candidates-cancel'),
                    tooltip: L10n.t('关闭', 'Close'),
                    onPressed: () => Navigator.of(context).pop(<Map<String, String>>[]),
                    icon: const Icon(Icons.close, size: 20),
                  ),
                ],
              ),
            ),
            if (_loading)
              const Padding(padding: EdgeInsets.all(24), child: CircularProgressIndicator(strokeWidth: 2))
            else if (_failed || _unavailable)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      L10n.t('暂未取得内置目录候选，可手动输入模型。', 'Could not fetch built-in catalog candidates; enter models manually.'),
                      key: const ValueKey('dsh-catalog-candidates-error'),
                      style: TextStyle(fontSize: 12.5, height: 1.45, color: DshColors.ink2(context)),
                    ),
                    const SizedBox(height: 8),
                    OutlinedButton(
                      key: const ValueKey('dsh-catalog-candidates-retry'),
                      onPressed: _load,
                      child: Text(L10n.t('重试', 'Retry')),
                    ),
                  ],
                ),
              )
            else ...[
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 6),
                child: TextField(
                  key: const ValueKey('dsh-catalog-candidates-search'),
                  controller: _search,
                  onChanged: (_) => setState(() {}),
                  decoration: InputDecoration(
                    labelText: L10n.t('搜索候选模型', 'Search candidates'),
                    isDense: true,
                  ),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
                child: Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    OutlinedButton(
                      key: const ValueKey('dsh-catalog-candidates-select-all'),
                      onPressed: widget.maxSelectable <= 0 ? null : _selectAll,
                      child: Text(L10n.t('全选当前结果', 'Select all shown')),
                    ),
                    Text(
                      L10n.t('已选 ${_selected.length}/${widget.maxSelectable}', '${_selected.length}/${widget.maxSelectable} selected'),
                      style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                    ),
                  ],
                ),
              ),
              if (_notice != null)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 2, 16, 4),
                  child: Text(
                    _notice!,
                    key: const ValueKey('dsh-catalog-candidates-notice'),
                    style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                  ),
                ),
              Flexible(
                child: _candidates.isEmpty
                    ? Padding(
                        padding: const EdgeInsets.fromLTRB(16, 8, 16, 20),
                        child: Text(
                          L10n.t('内置目录暂无候选，可手动输入模型。', 'No built-in catalog candidates; enter models manually.'),
                          key: const ValueKey('dsh-catalog-candidates-empty'),
                          style: TextStyle(fontSize: 12.5, height: 1.45, color: DshColors.ink2(context)),
                        ),
                      )
                    : visible.isEmpty
                        ? Padding(
                            padding: const EdgeInsets.fromLTRB(16, 8, 16, 20),
                            child: Text(
                              L10n.t('没有匹配或尚未添加的候选，可手动输入模型。', 'No matching or addable candidates; enter models manually.'),
                              key: const ValueKey('dsh-catalog-candidates-empty'),
                              style: TextStyle(fontSize: 12.5, height: 1.45, color: DshColors.ink2(context)),
                            ),
                          )
                        : ListView(
                            shrinkWrap: true,
                            padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                            children: [
                              for (final item in visible)
                                CheckboxListTile(
                                  key: ValueKey('dsh-catalog-candidate-${item['id']}'),
                                  dense: true,
                                  value: _selected.contains(item['id']),
                                  onChanged: widget.maxSelectable <= 0 ? null : (_) => _toggle(item['id']!),
                                  title: Text(item['id']!, style: const TextStyle(fontSize: 13)),
                                  subtitle: (item['name'] ?? '').isEmpty ? null : Text(item['name']!, style: const TextStyle(fontSize: 11.5)),
                                ),
                            ],
                          ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
                child: Wrap(
                  alignment: WrapAlignment.end,
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    TextButton(
                      key: const ValueKey('dsh-catalog-candidates-dismiss'),
                      onPressed: () => Navigator.of(context).pop(<Map<String, String>>[]),
                      child: Text(L10n.t('取消', 'Cancel')),
                    ),
                    FilledButton(
                      key: const ValueKey('dsh-catalog-candidates-confirm'),
                      onPressed: _selected.isEmpty
                          ? null
                          : () => Navigator.of(context).pop([
                                for (final item in _candidates)
                                  if (_selected.contains(item['id'])) item,
                              ]),
                      child: Text(L10n.t('加入草稿', 'Add to draft')),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _AddProviderSheet extends StatefulWidget {
  final DshSettingsDedicatedSource source;
  final List<Map<String, dynamic>> addTargets;
  final String epoch;
  final int policyVersion;
  const _AddProviderSheet({
    required this.source,
    required this.addTargets,
    required this.epoch,
    required this.policyVersion,
  });

  @override
  State<_AddProviderSheet> createState() => _AddProviderSheetState();
}

class _AddProviderSheetState extends State<_AddProviderSheet> {
  late List<Map<String, dynamic>> _targets;
  late String _epoch;
  late int _policyVersion;
  int? _selected;
  final _baseURL = TextEditingController();
  final _displayName = TextEditingController();
  final _modelId = TextEditingController();
  final _modelName = TextEditingController();
  final _apiKey = TextEditingController();
  final List<Map<String, String>> _selectedCandidates = [];
  String? _api;
  bool _busy = false;
  bool _unknown = false;
  String? _error;
  String? _notice;

  @override
  void initState() {
    super.initState();
    _targets = widget.addTargets.map((item) => Map<String, dynamic>.from(item)).toList();
    _epoch = widget.epoch;
    _policyVersion = widget.policyVersion;
  }

  @override
  void dispose() {
    _baseURL.dispose();
    _displayName.dispose();
    _modelId.dispose();
    _modelName.dispose();
    _apiKey.dispose();
    super.dispose();
  }

  List<String> _protocolsOf(Map<String, dynamic> target) {
    final config = _mapOf(_mapOf(target['values'])?['config']);
    final raw = config?['protocols'];
    if (raw is! List) return const <String>[];
    return raw.whereType<Object>().map((item) => '$item').where((item) => item.isNotEmpty).toList();
  }

  void _selectTarget(int index) {
    final target = _targets[index];
    final protocols = _protocolsOf(target);
    setState(() {
      _selected = index;
      _api = protocols.isNotEmpty ? protocols.first : null;
      _selectedCandidates.clear();
      _error = null;
      _notice = null;
    });
  }

  Future<void> _openCatalogCandidates(Map<String, dynamic> target) async {
    final providerId = '${target['providerId'] ?? ''}';
    if (providerId.isEmpty) return;
    final manualModelId = _modelId.text.trim();
    final existing = <String>{
      for (final item in _selectedCandidates) item['id']!,
      if (manualModelId.isNotEmpty) manualModelId,
    };
    final remaining = 100 - _selectedCandidates.length - (manualModelId.isNotEmpty ? 1 : 0);
    final picked = await showModalBottomSheet<List<Map<String, String>>>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => _CatalogCandidatesSheet(
        source: widget.source,
        providerId: providerId,
        title: L10n.t('从内置目录选择模型', 'Choose models from built-in catalog'),
        existingIds: existing,
        maxSelectable: remaining < 0 ? 0 : remaining,
      ),
    );
    if (!mounted || picked == null || picked.isEmpty) return;
    setState(() {
      for (final item in picked) {
        if (_selectedCandidates.length >= 100) break;
        if (_selectedCandidates.any((existingItem) => existingItem['id'] == item['id'])) continue;
        _selectedCandidates.add(Map<String, String>.from(item));
      }
      _error = null;
      _notice = L10n.t('候选仅加入本地草稿；保存仍会显示差异并强确认。', 'Candidates were added to the local draft only; saving still shows a diff and strong confirmation.');
    });
  }

  void _removeCandidate(String id) {
    setState(() {
      _selectedCandidates.removeWhere((item) => item['id'] == id);
    });
  }

  String? _addedProviderId(Map<String, dynamic> prepared) {
    final raw = prepared['diff'];
    if (raw is! List) return null;
    for (final item in raw) {
      final map = _mapOf(item);
      if (map != null && '${map['kind'] ?? ''}' == 'add-provider') {
        final id = '${map['provider'] ?? ''}';
        if (id.startsWith('custom-')) return id;
      }
    }
    return null;
  }

  Map<String, dynamic>? get _target {
    final index = _selected;
    if (index == null || index < 0 || index >= _targets.length) return null;
    return _targets[index];
  }

  Future<void> _refreshTargets() async {
    try {
      final data = await widget.source.fetchDedicatedModels();
      if (!mounted) return;
      final raw = data['addTargets'];
      final next = <Map<String, dynamic>>[];
      if (raw is List) {
        for (final item in raw) {
          final map = _mapOf(item);
          if (map != null) next.add(map);
        }
      }
      final selected = _target;
      int? nextIndex;
      if (selected != null) {
        final kind = '${selected['kind'] ?? ''}';
        final providerId = '${selected['providerId'] ?? ''}';
        for (var i = 0; i < next.length; i += 1) {
          if ('${next[i]['kind'] ?? ''}' == kind &&
              '${next[i]['providerId'] ?? ''}' == providerId) {
            nextIndex = i;
            break;
          }
        }
      }
      setState(() {
        _targets = next;
        _selected = nextIndex;
        if (nextIndex != null) {
          final protocols = _protocolsOf(next[nextIndex]);
          if (_api == null || !protocols.contains(_api)) {
            _api = protocols.isNotEmpty ? protocols.first : null;
          }
        }
        if (data['epoch'] is String) _epoch = data['epoch'] as String;
        if (data['policyVersion'] is int) _policyVersion = data['policyVersion'] as int;
        if (nextIndex == null && selected != null) {
          _notice = L10n.t('该添加模板已变化或不再可用，请重新选择。', 'The add template changed or is no longer available; choose again.');
        }
      });
    } catch (_) {
      // 保留原目标；错误由后续提交提示。
    }
  }

  Future<void> _handleError(Object error, {required bool mutating}) async {
    if (dedicatedUnknownOutcome(error, mutating: mutating)) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _unknown = true;
        _error = null;
        _notice = L10n.t(
          '保存结果未知，请先刷新核对；不会自动重试。',
          'Save outcome is unknown; refresh to verify first. It will not retry automatically.',
        );
      });
      await _refreshTargets();
      return;
    }
    if (error is ApiException) {
      final code = error.code ?? '';
      if (code == 'revision-conflict' || code == 'target-changed' || code == 'epoch-changed' || code == 'schema-changed') {
        await _refreshTargets();
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = _dedicatedErrorText(error);
          _notice = L10n.t('已刷新目标；请核对草稿后重新保存并确认。', 'Targets refreshed; review the draft and save again to confirm.');
        });
        return;
      }
      if (code == 'confirmation-required' || code == 'ticket-expired') {
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = _dedicatedErrorText(error);
          _notice = L10n.t('请重新点击保存并确认。', 'Tap save again to confirm.');
        });
        return;
      }
    }
    if (!mounted) return;
    setState(() {
      _busy = false;
      _error = _dedicatedErrorText(error);
    });
  }

  String? _validateLocal(Map<String, dynamic> target) {
    final custom = '${target['kind'] ?? ''}' == 'custom';
    final modelId = _modelId.text.trim();
    final modelName = _modelName.text.trim();
    if (custom) {
      final displayName = _displayName.text.trim();
      if (displayName.isEmpty) {
        return L10n.t('请输入提供商名称', 'Enter a provider display name');
      }
      if (RegExp(r'[\u0000-\u001f\u007f]').hasMatch(_displayName.text) || displayName.length > 80) {
        return L10n.t('提供商名称不能含控制字符且不能超过 80 个字符', 'Provider name must not contain control characters and must be at most 80 characters');
      }
      final protocols = _protocolsOf(target);
      if (_api == null || !protocols.contains(_api)) {
        return L10n.t('请选择受支持的 API 协议', 'Choose a supported API protocol');
      }
      final baseURL = _baseURL.text.trim();
      if (baseURL.isEmpty) {
        return L10n.t('请输入 API 地址', 'Enter the API base URL');
      }
      if (baseURL.length > 512) {
        return L10n.t('API 地址过长（最多 512 个字符）', 'API base URL is too long (max 512 characters)');
      }
    } else {
      final cfg = _mapOf(_mapOf(target['values'])?['config']);
      if ('${cfg?['defaultApiOrigin'] ?? ''}'.isEmpty) {
        return L10n.t('目录未声明受信任的默认端点', 'The directory declares no trusted default endpoint');
      }
    }
    if (modelId.isEmpty && _selectedCandidates.isEmpty) {
      return L10n.t('至少需要一个模型（可手动输入或从内置目录选择）', 'At least one model is required (enter one manually or choose from the built-in catalog)');
    }
    if (modelId.isNotEmpty && !RegExp(r'^[A-Za-z0-9][A-Za-z0-9._:@+/\-]{0,119}$').hasMatch(modelId)) {
      return L10n.t('模型 ID 需为 1–120 位字母、数字或 . _ : @ + / -', 'Model ID must be 1–120 letters, digits or . _ : @ + / -');
    }
    if (modelName.length > 120) {
      return L10n.t('显示名不能超过 120 个字符', 'Display name must be at most 120 characters');
    }
    final totalModels = _selectedCandidates.length + (modelId.isNotEmpty ? 1 : 0);
    if (totalModels > 100) {
      return L10n.t('模型数量不能超过 100 个', 'No more than 100 models are allowed');
    }
    if (!custom && _displayName.text.trim().length > 80) {
      return L10n.t('提供商名称不能超过 80 个字符', 'Provider name must be at most 80 characters');
    }
    return null;
  }

  Map<String, dynamic> _payload(Map<String, dynamic> target) {
    final custom = '${target['kind'] ?? ''}' == 'custom';
    final models = <Map<String, dynamic>>[];
    final seen = <String>{};
    for (final item in _selectedCandidates) {
      final id = '${item['id'] ?? ''}'.trim();
      if (id.isEmpty || seen.contains(id)) continue;
      seen.add(id);
      models.add({'id': id, if ((item['name'] ?? '').trim().isNotEmpty) 'name': item['name']!.trim()});
    }
    final manualId = _modelId.text.trim();
    if (manualId.isNotEmpty && !seen.contains(manualId)) {
      models.add({'id': manualId, if (_modelName.text.trim().isNotEmpty) 'name': _modelName.text.trim()});
    }
    if (custom) {
      return {
        'displayName': _displayName.text.trim(),
        'api': _api,
        'baseURL': _baseURL.text.trim(),
        'models': models,
      };
    }
    return {'models': models};
  }

  Future<void> _partialAfterAdd(String message) async {
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      barrierDismissible: false,
      builder: (dialogContext) => AlertDialog(
        key: const ValueKey('dsh-add-key-partial-dialog'),
        title: Text(
          L10n.t('提供商已添加，API Key 未完成', 'Provider added, API key not completed'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        content: SingleChildScrollView(
          child: Text(message, style: const TextStyle(fontSize: 13, height: 1.45)),
        ),
        actions: [
          FilledButton(
            key: const ValueKey('dsh-add-key-partial-close'),
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: Text(L10n.t('知道了', 'Got it')),
          ),
        ],
      ),
    );
    if (!mounted) return;
    Navigator.of(context).pop('refresh');
  }

  Future<void> _writeKeyAfterAdd(String providerId, String secretValue) async {
    Map<String, dynamic> data;
    try {
      data = await widget.source.fetchDedicatedModels();
    } catch (e) {
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但读取新提供商目标失败：${_credentialErrorText(e)}。请刷新后在详情页设置 API Key；不会自动重试。',
        'The provider was added, but reading the new target failed: ${_credentialErrorText(e)}. Refresh and set the API key from the detail page; no automatic retry.',
      ));
      return;
    }
    Map<String, dynamic>? target;
    final rawTargets = data['targets'];
    if (rawTargets is List) {
      for (final item in rawTargets) {
        final map = _mapOf(item);
        if (map != null && '${map['providerId'] ?? ''}' == providerId) {
          target = map;
          break;
        }
      }
    }
    if (target == null) {
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但刷新后未找到刚创建的提供商；API Key 未写入。请刷新核对后重试。',
        'The provider was added, but the newly created provider was not found after refresh; the API key was not written. Refresh and verify before retrying.',
      ));
      return;
    }
    final key = _mapOf(target['key']);
    final targetId = '${target['targetId'] ?? ''}';
    final revision = target['revision'];
    final epoch = data['epoch'];
    final policyVersion = data['policyVersion'];
    if (key?['canSet'] != true || targetId.isEmpty || revision is! int || epoch is! String || policyVersion is! int) {
      final reason = '${key?['reason'] ?? ''}';
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但当前无法设置 API Key：${_credentialReasonText(reason)}。请刷新后在详情页核对。',
        'The provider was added, but the API key cannot be set now: ${_credentialReasonText(reason)}. Refresh and verify on the detail page.',
      ));
      return;
    }
    final body = <String, dynamic>{
      'targetId': targetId,
      'epoch': epoch,
      'policyVersion': policyVersion,
      'expectedRevision': revision,
      'requestId': _newDshRequestId(),
      'action': 'setKey',
      'payload': <String, dynamic>{},
    };
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.source.writeModelCredential(body);
    } catch (e) {
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但 API Key 未写入：${_credentialErrorText(e)}。请到详情页核对后重试。',
        'The provider was added, but the API key was not written: ${_credentialErrorText(e)}. Verify on the detail page before retrying.',
      ));
      return;
    }
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但电脑端返回了无法识别的 API Key 预检数据；密钥未写入，请刷新核对。',
        'The provider was added, but the computer returned unrecognized API key preflight data; the key was not written. Refresh to verify.',
      ));
      return;
    }
    if (!mounted) return;
    final origin = '${_mapOf(_mapOf(target['values'])?['config'])?['apiBaseOrigin'] ?? ''}';
    final risks = prepared['riskReasons'] is List
        ? (prepared['riskReasons'] as List).map((item) => '$item').toList()
        : const <String>[];
    final insecureOptIn = risks.contains('insecure-transport');
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认写入新的 API Key', 'Confirm writing the new API key'),
        message: L10n.t(
          '自定义提供商已添加${origin.isEmpty ? '' : '（目标 origin：$origin）'}。将把 API Key 写入电脑端受管凭据存储（只写替换、不回显、不保存到本机）；该地址仅做静态格式校验，不验证实际 DNS/重定向，密钥将发送到该地址。${insecureOptIn ? ' 当前为显式允许的不安全传输（LAN 明文 opt-in），请仅在可信网络继续。' : ''}',
          'The custom provider was added${origin.isEmpty ? '' : ' (target origin: $origin)'}. The API key will be written to the computer managed credential store (write-only replace; never shown or stored on this phone); the URL was statically validated only — actual DNS/redirects are not verified and the key will be sent to that destination.${insecureOptIn ? ' This connection is explicitly opted into an insecure LAN transport; continue only on a trusted network.' : ''}',
        ),
        diff: const <Object>[],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认写入', 'Confirm write'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但已取消写入 API Key；可稍后在详情页设置。',
        'The provider was added, but writing the API key was cancelled; set it later from the detail page.',
      ));
      return;
    }
    try {
      final done = await widget.source.writeModelCredential({
        ...body,
        'payload': {'value': secretValue},
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        final configured = done['configured'];
        final effect = '${done['effect'] ?? ''}';
        final effectOk = effect == 'replaced' || effect == 'overriddenAmbient';
        if (done['refreshRequired'] == true || configured != true || !effectOk) {
          await _partialAfterAdd(L10n.t(
            '提供商已添加；API Key 操作已提交，但状态需刷新核对或未确认设置成功。请到详情页核对，不会自动重试。',
            'The provider was added; the API key operation was submitted, but its state requires refresh verification or is not confirmed as set. Verify on the detail page; no automatic retry.',
          ));
          return;
        }
        Navigator.of(context).pop(true);
        return;
      }
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但 API Key 保存结果未知（非 applied）；已停止且不会自动重试，请刷新核对。',
        'The provider was added, but the API key save outcome is unknown (not applied); stopped with no automatic retry — refresh to verify.',
      ));
    } catch (e) {
      if (!mounted) return;
      if (e is ApiException && e.body?['result'] == 'applied') {
        await _partialAfterAdd(L10n.t(
          '提供商已添加；API Key 操作响应异常，结果需刷新核对。不会自动重试。',
          'The provider was added; the API key response was abnormal and requires refresh verification. No automatic retry.',
        ));
        return;
      }
      await _partialAfterAdd(L10n.t(
        '提供商已添加，但 API Key 写入失败或结果未知：${_credentialErrorText(e)}。请到详情页核对，不会自动重试。',
        'The provider was added, but the API key write failed or its outcome is unknown: ${_credentialErrorText(e)}. Verify on the detail page; no automatic retry.',
      ));
    }
  }

  Future<void> _save() async {
    if (_busy || _unknown) return;
    final target = _target;
    if (target == null) return;
    final action = _modelAddActionFor(target);
    if (!_dedicatedTargetReady(target, action)) {
      setState(() => _error = L10n.t('当前添加模板不可写，请关闭后刷新。', 'This add template is not writable; close and refresh.'));
      return;
    }
    final localError = _validateLocal(target);
    if (localError != null) {
      setState(() {
        _error = localError;
        _notice = null;
      });
      return;
    }
    final custom = '${target['kind'] ?? ''}' == 'custom';
    final secretValue = custom ? _apiKey.text.trim() : '';
    if (custom) _apiKey.clear();
    final body = <String, dynamic>{
      'targetId': target['targetId'],
      'epoch': _epoch,
      'policyVersion': _policyVersion,
      'expectedRevision': target['revision'],
      'requestId': _newDshRequestId(),
      'action': action,
      'payload': _payload(target),
    };
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.source.prepareDedicated('models', body);
    } catch (e) {
      await _handleError(e, mutating: false);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data');
      });
      return;
    }
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认添加模型提供商', 'Confirm adding a model provider'),
        message: custom
            ? L10n.t(
                '自定义目的地仅做静态地址格式校验，不验证 DNS 解析结果或后续 HTTP 重定向；密钥将发送到该地址。仅绑定新的独立凭据引用，尚未设置 API Key。',
                'The custom destination is statically validated only; DNS resolution and later HTTP redirects are not verified, and the key will be sent to that address. A new independent credential reference is bound only; no API key is set yet.',
              )
            : null,
        diff: prepared['diff'],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认添加', 'Confirm add'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _error = null;
        _notice = L10n.t('已取消确认，未添加提供商。', 'Confirmation cancelled; no provider was added.');
      });
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await widget.source.mutateDedicated('models', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        final addedProviderId = _addedProviderId(prepared);
        if (custom && secretValue.isNotEmpty) {
          if (addedProviderId == null) {
            await _partialAfterAdd(L10n.t(
              '提供商已添加，但无法识别新提供商 ID（配置回读不完整）；API Key 未写入，请刷新核对后在详情页设置，不会自动重试。',
              'The provider was added, but the new provider ID could not be identified (incomplete config readback); the API key was not written. Refresh and set it on the detail page; no automatic retry.',
            ));
            return;
          }
          await _writeKeyAfterAdd(addedProviderId, secretValue);
          return;
        }
        Navigator.of(context).pop(true);
        return;
      }
      setState(() {
        _busy = false;
        _unknown = true;
        _error = L10n.t('保存结果未知，请先刷新核对；不会自动重试。', 'Save outcome is unknown; refresh to verify first. It will not retry automatically.');
      });
      await _refreshTargets();
    } catch (e) {
      if (e is ApiException && e.body?['result'] == 'applied') {
        final addedProviderId = _addedProviderId(prepared);
        if (custom && secretValue.isNotEmpty) {
          if (addedProviderId == null) {
            await _partialAfterAdd(L10n.t(
              '提供商已添加，但无法识别新提供商 ID（配置回读不完整）；API Key 未写入，请刷新核对后在详情页设置，不会自动重试。',
              'The provider was added, but the new provider ID could not be identified (incomplete config readback); the API key was not written. Refresh and set it on the detail page; no automatic retry.',
            ));
            return;
          }
          await _writeKeyAfterAdd(addedProviderId, secretValue);
          return;
        }
        if (mounted) Navigator.of(context).pop(true);
        return;
      }
      await _handleError(e, mutating: true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final target = _target;
    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    return Padding(
      padding: EdgeInsets.only(bottom: bottomInset),
      child: SafeArea(
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.9),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 8, 4),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        L10n.t('添加模型提供商', 'Add model provider'),
                        style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                      ),
                    ),
                    IconButton(
                      key: const ValueKey('dsh-add-provider-close'),
                      tooltip: L10n.t('关闭', 'Close'),
                      onPressed: _busy ? null : () => Navigator.of(context).pop(_unknown ? 'refresh' : false),
                      icon: const Icon(Icons.close, size: 20),
                    ),
                  ],
                ),
              ),
              if (_error != null) _DedicatedMessageBanner(text: _error!, error: true),
              if (_notice != null) _DedicatedMessageBanner(text: _notice!),
              Flexible(
                child: ListView(
                  shrinkWrap: true,
                  padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
                  children: [
                    Text(
                      L10n.t(
                        '仅支持安全子集：自定义提供商由服务端生成不可猜测的内部 ID 与独立凭据引用，客户端只提交展示名、协议、公网 HTTPS 地址与初始模型（不提交/不接受 id、ref、apiKeyEnv 或任意配置键）；API Key 为可选项，留空则不写入，也可添加后在详情页独立设置。目录模板仅可按目录声明的受信任默认端点采用；目录 provider 自身声明的原生环境/账号认证如适用仍会用于其默认端点。',
                        'Safe subset only: custom providers use a server-generated unpredictable internal ID and independent credential reference; the client submits only display name, protocol, public HTTPS URL and initial model (never id, ref, apiKeyEnv or arbitrary config keys). The API key is optional; leaving it empty writes nothing and it can be set later from the detail page. Catalog templates may only be adopted at the directory-declared trusted default endpoint; a catalog provider\'s own declared native env/account auth may still apply at its default endpoint.',
                      ),
                      style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context)),
                    ),
                    if (target == null) ...[
                      const SizedBox(height: 8),
                      if (_targets.isEmpty)
                        Text(L10n.t('当前没有可证明安全的添加模板。', 'No safely provable add templates are available.'))
                      else
                        for (var i = 0; i < _targets.length; i += 1)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: _AddTargetTile(
                              key: ValueKey('dsh-add-target-${_targets[i]['kind']}-${_targets[i]['providerId']}'),
                              target: _targets[i],
                              onTap: _busy || _unknown
                                  ? null
                                  : () {
                                      final action = _modelAddActionFor(_targets[i]);
                                      if (!_dedicatedTargetReady(_targets[i], action)) return;
                                      _selectTarget(i);
                                    },
                            ),
                          ),
                    ] else ...[
                      const SizedBox(height: 8),
                      if ('${target['kind'] ?? ''}' == 'custom') ...[
                        TextField(
                          key: const ValueKey('dsh-add-provider-display-name'),
                          controller: _displayName,
                          enabled: !_busy && !_unknown,
                          decoration: InputDecoration(labelText: L10n.t('提供商展示名（必填，1–80 字符）', 'Provider display name (required, 1–80 characters)'), isDense: true),
                        ),
                        const SizedBox(height: 6),
                        if (_protocolsOf(target).isEmpty)
                          Text(
                            L10n.t('当前无法从真实 schema 证明 API 协议枚举，自定义添加保持只读。', 'The API protocol enum cannot be proven from the real schema; custom add is read-only.'),
                            style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                          )
                        else
                          DropdownButtonFormField<String>(
                            key: const ValueKey('dsh-add-provider-api'),
                            isExpanded: true,
                            value: _protocolsOf(target).contains(_api) ? _api : _protocolsOf(target).first,
                            decoration: InputDecoration(labelText: L10n.t('API 协议（来自真实 schema）', 'API protocol (from real schema)'), isDense: true),
                            items: [
                              for (final protocol in _protocolsOf(target))
                                DropdownMenuItem<String>(value: protocol, child: Text(protocol)),
                            ],
                            onChanged: (_busy || _unknown)
                                ? null
                                : (value) => setState(() => _api = value),
                          ),
                        const SizedBox(height: 6),
                        TextField(
                          key: const ValueKey('dsh-add-provider-base-url'),
                          controller: _baseURL,
                          enabled: !_busy && !_unknown,
                          autocorrect: false,
                          enableSuggestions: false,
                          decoration: InputDecoration(labelText: L10n.t('API 地址（公网 HTTPS 443，不含账号/查询/片段）', 'API base URL (public HTTPS port 443; no credentials/query/fragment)'), isDense: true),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          L10n.t(
                            '仅静态校验地址格式：不验证实际 DNS 解析结果，也不禁止或验证后续 HTTP 重定向；API Key 将发送到该地址。请确认目标地址可信。',
                            'URL format is statically validated only: actual DNS resolution and later HTTP redirects are neither verified nor blocked; the API key will be sent to that address. Confirm the destination is trusted.',
                          ),
                          key: const ValueKey('dsh-add-provider-static-warning'),
                          style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                        ),
                        const SizedBox(height: 6),
                        TextField(
                          key: const ValueKey('dsh-add-provider-api-key'),
                          controller: _apiKey,
                          enabled: !_busy && !_unknown,
                          obscureText: true,
                          autocorrect: false,
                          enableSuggestions: false,
                          decoration: InputDecoration(labelText: L10n.t('API Key（可选；留空不写入，可稍后在详情页设置）', 'API key (optional; leave empty to write nothing, set later on the detail page)'), isDense: true),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          L10n.t(
                            'API Key 不会包含在提供商配置中：配置先经强确认保存，若填写了密钥再单独预检/确认并写入受管凭据存储（只写、不回显、不保存到本机）；配置成功但密钥未完成会明确提示，不会自动重试或补偿。',
                            'The API key is not part of provider config: config is saved first with strong confirmation; if a key was entered it is separately preflighted/confirmed and written to the managed credential store (write-only, never shown or stored on this phone). If config succeeds but the key is not completed, the result is shown explicitly with no automatic retry or compensation.',
                          ),
                          style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                        ),
                      ] else ...[
                        Text(
                          L10n.t(
                            '采用目录声明的默认端点：${_mapOf(_mapOf(target['values'])?['config'])?['defaultApiOrigin'] ?? '—'}',
                            'Uses the directory-declared default endpoint: ${_mapOf(_mapOf(target['values'])?['config'])?['defaultApiOrigin'] ?? '—'}',
                          ),
                          key: const ValueKey('dsh-add-provider-default-endpoint'),
                          style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
                        ),
                        if (_mapOf(_mapOf(target['values'])?['config'])?['nativeAuthMayApply'] == true) ...[
                          const SizedBox(height: 4),
                          Text(
                            L10n.t(
                              '该目录 provider 声明了原生环境/账号认证：如适用，宿主会在上述默认端点使用它；本操作不写入也不复制凭据引用。',
                              'This catalog provider declares native env/account auth; if applicable the host uses it at the default endpoint above. This action writes and copies no credential reference.',
                            ),
                            style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                          ),
                        ],
                      ],
                      if (_catalogCandidatesAvailable(target)) ...[
                        const SizedBox(height: 8),
                        OutlinedButton.icon(
                          key: const ValueKey('dsh-add-provider-catalog-candidates'),
                          onPressed: _busy || _unknown ? null : () => _openCatalogCandidates(target),
                          icon: const Icon(Icons.travel_explore_outlined, size: 18),
                          label: Text(L10n.t('从内置目录选择模型', 'Choose models from built-in catalog')),
                        ),
                        if (_selectedCandidates.isNotEmpty) ...[
                          const SizedBox(height: 6),
                          Wrap(
                            spacing: 6,
                            runSpacing: 4,
                            children: [
                              for (final item in _selectedCandidates)
                                InputChip(
                                  key: ValueKey('dsh-add-provider-candidate-${item['id']}'),
                                  label: Text(
                                    (item['name'] ?? '').isEmpty
                                        ? item['id']!
                                        : '${item['id']} · ${item['name']}',
                                    style: const TextStyle(fontSize: 11.5),
                                  ),
                                  onDeleted: _busy || _unknown ? null : () => _removeCandidate(item['id']!),
                                ),
                            ],
                          ),
                        ],
                        Text(
                          L10n.t('候选仅加入本地草稿；保存仍走原有差异确认、强确认与版本校验，不会自动保存。', 'Candidates are only added to the local draft; saving still uses the existing diff/strong confirmation and revision checks, never auto-saved.'),
                          style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                        ),
                      ] else if (_discoveryDesktopOnly(target)) ...[
                        const SizedBox(height: 6),
                        Text(
                          L10n.t('自定义/声明提供商的联网获取模型需在电脑端操作；手机端只读，不发起探测。', 'Fetching models for custom/declared providers must be done on the computer; the phone is read-only and does not probe.'),
                          key: const ValueKey('dsh-add-provider-discovery-desktop'),
                          style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                        ),
                      ] else if (_modelDiscoveryOf(target) != null) ...[
                        const SizedBox(height: 6),
                        Text(
                          L10n.t('当前无法获取内置目录候选，可手动输入模型。', 'Built-in catalog candidates are unavailable; enter models manually.'),
                          key: const ValueKey('dsh-add-provider-discovery-unavailable'),
                          style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                        ),
                      ],
                      const SizedBox(height: 6),
                      TextField(
                        key: const ValueKey('dsh-add-provider-model-id'),
                        controller: _modelId,
                        enabled: !_busy && !_unknown,
                        decoration: InputDecoration(labelText: L10n.t('初始模型 ID（必填）', 'Initial model ID (required)'), isDense: true),
                      ),
                      const SizedBox(height: 6),
                      TextField(
                        key: const ValueKey('dsh-add-provider-model-name'),
                        controller: _modelName,
                        enabled: !_busy && !_unknown,
                        decoration: InputDecoration(labelText: L10n.t('模型显示名（可选）', 'Model display name (optional)'), isDense: true),
                      ),
                      const SizedBox(height: 8),
                      Wrap(
                        spacing: 8,
                        runSpacing: 6,
                        children: [
                          OutlinedButton(
                            key: const ValueKey('dsh-add-provider-back'),
                            onPressed: _busy || _unknown ? null : () => setState(() => _selected = null),
                            child: Text(L10n.t('返回', 'Back')),
                          ),
                          FilledButton(
                            key: const ValueKey('dsh-add-provider-submit'),
                            onPressed: _busy || _unknown ? null : _save,
                            child: Text(L10n.t('保存并确认', 'Save and confirm')),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _AddTargetTile extends StatelessWidget {
  final Map<String, dynamic> target;
  final VoidCallback? onTap;
  const _AddTargetTile({super.key, required this.target, this.onTap});

  @override
  Widget build(BuildContext context) {
    final action = _modelAddActionFor(target);
    final ready = _dedicatedTargetReady(target, action);
    final reason = '${target['reason'] ?? ''}';
    final subtitle = ready
        ? ('${target['kind'] ?? ''}' == 'custom'
            ? L10n.t('服务端生成 ID/凭据引用；不复制已有密钥', 'Server-generated ID/credential ref; no existing key copied')
            : L10n.t('安全添加（不复制密钥）', 'Safe add (no key copied)'))
        : _modelDeleteReasonText(reason).isEmpty
            ? L10n.t('当前不可添加', 'Not available')
            : _modelDeleteReasonText(reason);
    return Material(
      color: DshColors.surface(context),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(10),
        side: BorderSide(color: DshColors.line(context)),
      ),
      child: ListTile(
        enabled: ready && onTap != null,
        onTap: ready ? onTap : null,
        title: Text(_modelAddTitle(target)),
        subtitle: Text(subtitle, style: TextStyle(fontSize: 12, color: DshColors.ink2(context))),
        trailing: Icon(ready ? Icons.chevron_right : Icons.lock_outline, size: 20),
      ),
    );
  }
}

class _ProviderConfigEditSheet extends StatefulWidget {
  final DshSettingsDedicatedSource source;
  final Map<String, dynamic> target;
  final String epoch;
  final int policyVersion;
  const _ProviderConfigEditSheet({
    required this.source,
    required this.target,
    required this.epoch,
    required this.policyVersion,
  });

  @override
  State<_ProviderConfigEditSheet> createState() => _ProviderConfigEditSheetState();
}

class _ProviderConfigEditSheetState extends State<_ProviderConfigEditSheet> {
  late Map<String, dynamic> _target;
  late String _epoch;
  late int _policyVersion;
  final _baseURL = TextEditingController();
  final Map<String, TextEditingController> _retryControllers = {};
  final Set<String> _dirtyRetry = {};
  String? _reasoning;
  bool _reasoningDirty = false;
  Map<String, dynamic> _cfg = const {};
  bool _busy = false;
  bool _unknown = false;
  String? _error;
  String? _notice;

  bool get _canEditTarget => _dedicatedTargetReady(_target, 'editProvider') && _epoch.isNotEmpty;

  @override
  void initState() {
    super.initState();
    _target = Map<String, dynamic>.from(widget.target);
    _epoch = widget.epoch;
    _policyVersion = widget.policyVersion;
    _readConfig(resetDraft: true);
  }

  /// 重新读取目标配置；冲突/未知重载只保留用户实际修改过的草稿字段，
  /// 未修改的预填 reasoning/retry 采用最新 view 的基线值（不把旧预填值当草稿提交）。
  void _readConfig({bool resetDraft = false}) {
    final values = _mapOf(_target['values']);
    _cfg = _mapOf(values?['config']) ?? const {};
    final reasoning = _mapOf(_cfg['reasoning']);
    final currentReasoning = '${reasoning?['value'] ?? ''}';
    final baselineReasoning = currentReasoning.isEmpty ? null : currentReasoning;
    if (resetDraft) {
      _reasoning = baselineReasoning;
      _reasoningDirty = false;
    } else if (!_reasoningDirty) {
      _reasoning = baselineReasoning;
    }
    final retry = _mapOf(_cfg['retry']);
    final retryValues = _mapOf(retry?['values']);
    final editable = retry?['editable'] is List ? (retry!['editable'] as List).whereType<String>() : const <String>[];
    if (resetDraft) _dirtyRetry.clear();
    final next = <String, TextEditingController>{};
    for (final key in editable) {
      if (key == 'mode') continue;
      final value = retryValues?[key];
      final text = value == null ? '' : '$value';
      final existing = _retryControllers[key];
      if (!resetDraft && existing != null) {
        next[key] = existing;
        if (!_dirtyRetry.contains(key)) existing.text = text;
      } else {
        existing?.dispose();
        next[key] = TextEditingController(text: text);
      }
    }
    for (final entry in _retryControllers.entries) {
      if (!next.containsKey(entry.key)) {
        entry.value.dispose();
        _dirtyRetry.remove(entry.key);
      }
    }
    _retryControllers
      ..clear()
      ..addAll(next);
    if (resetDraft) _dirtyRetry.clear();
  }

  @override
  void dispose() {
    _baseURL.dispose();
    for (final controller in _retryControllers.values) {
      controller.dispose();
    }
    super.dispose();
  }

  Future<void> _refreshTarget() async {
    try {
      final data = await widget.source.fetchDedicatedModels();
      if (!mounted) return;
      final providerId = '${_target['providerId'] ?? ''}';
      Map<String, dynamic>? found;
      final raw = data['targets'];
      if (raw is List) {
        for (final item in raw) {
          final map = _mapOf(item);
          if (map != null && '${map['providerId'] ?? ''}' == providerId) {
            found = map;
            break;
          }
        }
      }
      setState(() {
        if (data['epoch'] is String) _epoch = data['epoch'] as String;
        if (data['policyVersion'] is int) _policyVersion = data['policyVersion'] as int;
        if (found != null) {
          _target = found;
          _readConfig(resetDraft: false);
        }
      });
    } catch (_) {
      // 保留原目标与草稿，由用户决定关闭/重试。
    }
  }

  Future<void> _handleError(Object error, {required bool mutating}) async {
    if (dedicatedUnknownOutcome(error, mutating: mutating)) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _unknown = true;
        _error = null;
        _notice = L10n.t('保存结果未知，请先刷新核对；不会自动重试。', 'Save outcome is unknown; refresh to verify first. It will not retry automatically.');
      });
      await _refreshTarget();
      return;
    }
    if (error is ApiException) {
      final code = error.code ?? '';
      if (code == 'revision-conflict' || code == 'target-changed' || code == 'epoch-changed' || code == 'schema-changed') {
        final view = _mapOf(error.body?['view']);
        if (view != null && _dedicatedTargetReady(view, 'editProvider')) {
          if (mounted) {
            setState(() {
              _target = view;
              _readConfig(resetDraft: false);
            });
          }
        } else {
          await _refreshTarget();
        }
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = _dedicatedErrorText(error);
          _notice = L10n.t('已载入最新版本，草稿值保留；请核对后重新保存并确认。', 'Latest revision loaded; draft values are kept — review and save again to confirm.');
        });
        return;
      }
      if (code == 'confirmation-required' || code == 'ticket-expired') {
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = _dedicatedErrorText(error);
          _notice = L10n.t('请重新点击保存并确认。', 'Tap save again to confirm.');
        });
        return;
      }
    }
    if (!mounted) return;
    setState(() {
      _busy = false;
      _error = _dedicatedErrorText(error);
    });
  }

  Map<String, dynamic>? _buildChanges() {
    final changes = <String, dynamic>{};
    final baseText = _baseURL.text.trim();
    if (baseText.isNotEmpty) changes['baseURL'] = baseText;
    final reasoning = _mapOf(_cfg['reasoning']);
    if (reasoning != null && _reasoningDirty) {
      if (_reasoning == null) {
        setState(() => _error = L10n.t('请选择推理等级或撤销修改', 'Choose a reasoning level or cancel the change'));
        return null;
      }
      final choices = reasoning['choices'] is List
          ? (reasoning['choices'] as List).whereType<String>().toList()
          : const <String>[];
      if (!choices.contains(_reasoning)) {
        setState(() => _error = L10n.t('保留的推理等级已不在最新可选范围，请重新选择', 'The kept reasoning level is no longer in the latest allowed choices; choose again'));
        return null;
      }
      final current = '${reasoning['value'] ?? ''}';
      final initial = current.isEmpty ? null : current;
      if (_reasoning != initial) changes['reasoning'] = _reasoning;
    }
    final retry = _mapOf(_cfg['retry']);
    if (retry != null) {
      final retryValues = _mapOf(retry['values']) ?? const <String, dynamic>{};
      final out = <String, dynamic>{};
      for (final entry in _retryControllers.entries) {
        final key = entry.key;
        if (!_dirtyRetry.contains(key)) continue;
        final text = entry.value.text.trim();
        final before = retryValues[key];
        final beforeText = before == null ? '' : '$before';
        if (text == beforeText) continue;
        if (text.isEmpty) continue;
        if (key == 'jitterRatio') {
          final parsed = double.tryParse(text);
          if (parsed == null || !parsed.isFinite || parsed < 0 || parsed > 1) {
            setState(() => _error = L10n.t('抖动比例需为 0–1 的数字', 'Jitter ratio must be a number from 0 to 1'));
            return null;
          }
          out[key] = parsed;
        } else {
          final parsed = int.tryParse(text);
          final min = key == 'maxRetries' ? 0 : 1;
          final max = key == 'maxRetries' ? 10 : 60000;
          if (parsed == null || parsed < min || parsed > max) {
            setState(() => _error = L10n.t('${_modelRetryFieldLabel(key)} 超出范围', '${_modelRetryFieldLabel(key)} is out of range'));
            return null;
          }
          out[key] = parsed;
        }
      }
      if (out.isNotEmpty) changes['retry'] = out;
    }
    if (changes.isEmpty) {
      setState(() => _error = L10n.t('没有需要保存的修改', 'No changes to save'));
      return null;
    }
    return changes;
  }

  Future<void> _save() async {
    if (_busy || _unknown) return;
    if (!_canEditTarget) {
      setState(() => _error = L10n.t('当前提供商配置已变为只读，请关闭后刷新。', 'This provider config is now read-only; close and refresh.'));
      return;
    }
    final changes = _buildChanges();
    if (changes == null) return;
    final body = <String, dynamic>{
      'targetId': _target['targetId'],
      'epoch': _epoch,
      'policyVersion': _policyVersion,
      'expectedRevision': _target['revision'],
      'requestId': _newDshRequestId(),
      'action': 'editProvider',
      'payload': {'changes': changes},
    };
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.source.prepareDedicated('models', body);
    } catch (e) {
      await _handleError(e, mutating: false);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data');
      });
      return;
    }
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认修改提供商配置', 'Confirm provider configuration changes'),
        diff: prepared['diff'],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认保存', 'Confirm save'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _error = null;
        _notice = L10n.t('已取消确认，未保存任何修改。', 'Confirmation cancelled; nothing was saved.');
      });
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await widget.source.mutateDedicated('models', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        Navigator.of(context).pop(true);
        return;
      }
      setState(() {
        _busy = false;
        _unknown = true;
        _error = null;
        _notice = L10n.t(
          '保存结果未确认（非 applied），请先刷新核对；不会自动重试。',
          'Save outcome was not confirmed as applied; refresh to verify first. It will not retry automatically.',
        );
      });
      await _refreshTarget();
    } catch (e) {
      if (e is ApiException && e.body?['result'] == 'applied') {
        if (mounted) Navigator.of(context).pop(true);
        return;
      }
      await _handleError(e, mutating: true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    final canWrite = _canEditTarget;
    final editable = canWrite && !_busy && !_unknown;
    final baseEditable = _cfg['apiBaseEditable'] == true && _cfg['apiBaseOrigin'] is String;
    final baseReason = '${_cfg['apiBaseReason'] ?? ''}';
    final reasoning = _mapOf(_cfg['reasoning']);
    final reasoningChoices = reasoning?['choices'] is List ? (reasoning!['choices'] as List).whereType<String>().toList() : const <String>[];
    final retry = _mapOf(_cfg['retry']);
    final retryValues = _mapOf(retry?['values']) ?? const <String, dynamic>{};
    return Padding(
      padding: EdgeInsets.only(bottom: bottomInset),
      child: SafeArea(
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.9),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 8, 4),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        L10n.t('编辑提供商配置', 'Edit provider configuration'),
                        style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                      ),
                    ),
                    IconButton(
                      key: const ValueKey('dsh-provider-config-close'),
                      tooltip: L10n.t('关闭', 'Close'),
                      onPressed: _busy ? null : () => Navigator.of(context).pop(_unknown ? 'refresh' : false),
                      icon: const Icon(Icons.close, size: 20),
                    ),
                  ],
                ),
              ),
              if (!canWrite && !_unknown)
                _DedicatedMessageBanner(
                  text: L10n.t('当前提供商配置已变为只读，请关闭后刷新。', 'This provider config is now read-only; close and refresh.'),
                  error: true,
                ),
              if (_error != null) _DedicatedMessageBanner(text: _error!, error: true),
              if (_notice != null) _DedicatedMessageBanner(text: _notice!),
              if (_unknown)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: OutlinedButton.icon(
                      key: const ValueKey('dsh-provider-config-refresh'),
                      onPressed: () async {
                        await _refreshTarget();
                        if (context.mounted) Navigator.of(context).pop('refresh');
                      },
                      icon: const Icon(Icons.refresh, size: 18),
                      label: Text(L10n.t('刷新状态', 'Refresh status')),
                    ),
                  ),
                ),
              Flexible(
                child: ListView(
                  shrinkWrap: true,
                  padding: const EdgeInsets.fromLTRB(16, 6, 16, 10),
                  children: [
                    Text(
                      L10n.t(
                        'API 地址仅允许同源修改（协议/主机/端口不变，最多改路径）；不同源即使强确认也会拒绝。推理/重试仅按已证明 schema 定点修改并保留未知兄弟字段；API Key/凭据不在此处修改。',
                        'API base URL may only change within the same origin (scheme/host/port unchanged; path only). Cross-origin changes are rejected even with strong confirmation. Reasoning/retry edits are point updates proven by schema and preserve unknown siblings; API keys/credentials are never edited here.',
                      ),
                      style: TextStyle(fontSize: 12, height: 1.45, color: DshColors.ink2(context)),
                    ),
                    const SizedBox(height: 8),
                    if (baseEditable) ...[
                      Text(
                        L10n.t('当前源：${_cfg['apiBaseOrigin']}（仅同源修改）', 'Current origin: ${_cfg['apiBaseOrigin']} (same-origin edits only)'),
                        style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
                      ),
                      const SizedBox(height: 4),
                      TextField(
                        key: const ValueKey('dsh-provider-edit-baseurl'),
                        controller: _baseURL,
                        enabled: editable,
                        decoration: InputDecoration(
                          labelText: L10n.t('新 API 地址（留空不修改）', 'New API base URL (leave blank to keep)'),
                          hintText: '${_cfg['apiBaseOrigin']}/v1',
                          isDense: true,
                        ),
                      ),
                    ] else
                      Text(
                        baseReason.isEmpty
                            ? L10n.t('API 地址不可安全修改，保持只读。', 'API base URL cannot be safely changed; read-only.')
                            : _modelDeleteReasonText(baseReason),
                        key: const ValueKey('dsh-provider-edit-baseurl-readonly'),
                        style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
                      ),
                    if (reasoning != null) ...[
                      const SizedBox(height: 8),
                      InputDecorator(
                        decoration: InputDecoration(
                          labelText: L10n.t('推理等级（不改请保持）', 'Reasoning level'),
                          isDense: true,
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<String?>(
                            key: const ValueKey('dsh-provider-edit-reasoning'),
                            value: reasoningChoices.contains(_reasoning) ? _reasoning : null,
                            isExpanded: true,
                            items: [
                              DropdownMenuItem<String?>(value: null, child: Text(L10n.t('不修改', 'Keep unchanged'))),
                              for (final choice in reasoningChoices)
                                DropdownMenuItem<String?>(value: choice, child: Text(choice)),
                            ],
                            onChanged: editable
                                ? (value) => setState(() {
                                    _reasoning = value;
                                    _reasoningDirty = value != null;
                                  })
                                : null,
                          ),
                        ),
                      ),
                    ],
                    if (retry != null) ...[
                      const SizedBox(height: 8),
                      for (final entry in _retryControllers.entries) ...[
                        const SizedBox(height: 6),
                        TextField(
                          key: ValueKey('dsh-provider-edit-retry-${entry.key}'),
                          controller: entry.value,
                          enabled: editable,
                          onChanged: (_) => _dirtyRetry.add(entry.key),
                          keyboardType: TextInputType.numberWithOptions(decimal: entry.key == 'jitterRatio'),
                          decoration: InputDecoration(
                            labelText: _modelRetryFieldLabel(entry.key),
                            hintText: retryValues[entry.key] == null ? L10n.t('未设置（留空不修改）', 'Not set (leave blank to keep)') : '${retryValues[entry.key]}',
                            isDense: true,
                          ),
                        ),
                      ],
                    ],
                    const SizedBox(height: 8),
                    Align(
                      alignment: Alignment.centerLeft,
                      child: FilledButton(
                        key: const ValueKey('dsh-provider-edit-save'),
                        onPressed: editable ? _save : null,
                        child: Text(L10n.t('保存并确认', 'Save and confirm')),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ProviderConfigActions extends StatefulWidget {
  final DshSettingsDedicatedSource source;
  final Map<String, dynamic>? target;
  final String? epoch;
  final int? policyVersion;
  final String providerName;
  final Future<void> Function()? onChanged;
  const _ProviderConfigActions({
    required this.source,
    required this.target,
    required this.epoch,
    required this.policyVersion,
    required this.providerName,
    this.onChanged,
  });

  @override
  State<_ProviderConfigActions> createState() => _ProviderConfigActionsState();
}

class _ProviderConfigActionsState extends State<_ProviderConfigActions> {
  bool _busy = false;
  bool _unknown = false;
  String? _error;
  String? _notice;
  Map<String, dynamic>? _target;
  String? _epoch;
  int? _policyVersion;

  @override
  void initState() {
    super.initState();
    _target = widget.target;
    _epoch = widget.epoch;
    _policyVersion = widget.policyVersion;
  }

  bool get _canEditConfig =>
      _target != null &&
      '${_epoch ?? ''}'.isNotEmpty &&
      _policyVersion != null &&
      _dedicatedTargetReady(_target, 'editProvider');

  bool get _canDelete =>
      _target != null &&
      '${_epoch ?? ''}'.isNotEmpty &&
      _policyVersion != null &&
      _dedicatedTargetReady(_target, 'deleteProvider');

  /// 409/未知结果后回读专用目标；返回最新目标是否仍存在。保留本地提示由调用方展示。
  Future<bool> _refreshTarget() async {
    try {
      final data = await widget.source.fetchDedicatedModels();
      if (!mounted) return false;
      final providerId = '${widget.target?['providerId'] ?? ''}';
      Map<String, dynamic>? found;
      final raw = data['targets'];
      if (raw is List) {
        for (final item in raw) {
          final map = _mapOf(item);
          if (map != null && '${map['providerId'] ?? ''}' == providerId) {
            found = map;
            break;
          }
        }
      }
      setState(() {
        if (data['epoch'] is String) _epoch = data['epoch'] as String;
        if (data['policyVersion'] is int) _policyVersion = data['policyVersion'] as int;
        _target = found;
      });
      return found != null;
    } catch (_) {
      return false;
    }
  }

  Future<void> _handleDeleteError(Object error) async {
    if (!mounted) return;
    if (error is ApiException) {
      final code = error.code ?? '';
      if (code == 'revision-conflict' || code == 'target-changed' || code == 'epoch-changed' || code == 'schema-changed') {
        final found = await _refreshTarget();
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = _dedicatedErrorText(error);
          _notice = found
              ? L10n.t('已载入最新目标，请核对当前状态后重新确认。', 'Latest target loaded; review the current state and confirm again.')
              : L10n.t('提供商目标已变化或不存在，请返回刷新列表核对。', 'The provider target changed or no longer exists; go back and refresh the list.');
        });
        return;
      }
    }
    if (!mounted) return;
    setState(() {
      _busy = false;
      _error = _dedicatedErrorText(error);
    });
  }

  Future<void> _openEditConfig() async {
    final source = widget.source;
    final target = _target;
    final epoch = _epoch;
    final policy = _policyVersion;
    if (!_canEditConfig || target == null || epoch == null || policy == null) return;
    final result = await showModalBottomSheet<Object?>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => _ProviderConfigEditSheet(
        source: source,
        target: target,
        epoch: epoch,
        policyVersion: policy,
      ),
    );
    if (!mounted) return;
    if (result == true || result == 'refresh') {
      await widget.onChanged?.call();
      if (mounted) Navigator.of(context).pop();
    }
  }

  Future<void> _delete() async {
    final source = widget.source;
    final target = _target;
    final epoch = _epoch;
    final policy = _policyVersion;
    if (_busy || _unknown || !_canDelete || target == null || epoch == null || policy == null) return;
    final body = <String, dynamic>{
      'targetId': target['targetId'],
      'epoch': epoch,
      'policyVersion': policy,
      'expectedRevision': target['revision'],
      'requestId': _newDshRequestId(),
      'action': 'deleteProvider',
      'payload': <String, dynamic>{},
    };
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await source.prepareDedicated('models', body);
    } catch (e) {
      await _handleDeleteError(e);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data');
      });
      return;
    }
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认删除模型提供商', 'Confirm removing the model provider'),
        diff: prepared['diff'],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认删除', 'Confirm remove'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _notice = L10n.t('已取消删除，配置未修改。', 'Removal cancelled; configuration unchanged.');
      });
      return;
    }
    setState(() => _busy = true);
    Future<void> handleUnknownOutcome() async {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _unknown = true;
        _error = null;
        _notice = L10n.t('删除结果未确认（未知/非 applied），请先刷新核对；不会自动重试。', 'Removal outcome was not confirmed (unknown / not applied); refresh to verify first. It will not retry automatically.');
      });
      final found = await _refreshTarget();
      if (mounted) {
        setState(() {
          _notice = found
              ? L10n.t('删除结果未确认；已刷新目标，请核对当前状态；不会自动重试。', 'Removal outcome unconfirmed; target refreshed — review the current state. It will not retry automatically.')
              : L10n.t('删除结果未确认且目标已不在最新列表（可能已删除/变化）；请返回刷新列表核对，不会自动重试。', 'Removal outcome unconfirmed and the target is no longer listed (it may have been removed or changed); go back and refresh. It will not retry automatically.');
        });
      }
      await widget.onChanged?.call();
    }
    try {
      final done = await source.mutateDedicated('models', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        await widget.onChanged?.call();
        if (mounted) Navigator.of(context).pop();
        return;
      }
      await handleUnknownOutcome();
    } catch (e) {
      if (!mounted) return;
      if (e is ApiException && e.body?['result'] == 'applied') {
        await widget.onChanged?.call();
        if (mounted) Navigator.of(context).pop();
        return;
      }
      if (dedicatedUnknownOutcome(e, mutating: true)) {
        await handleUnknownOutcome();
        return;
      }
      await _handleDeleteError(e);
    }
  }

  @override
  Widget build(BuildContext context) {
    final target = _target;
    final deleteReason = '${target?['deleteReason'] ?? ''}';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (_error != null) _DedicatedMessageBanner(text: _error!, error: true),
        if (_notice != null) _DedicatedMessageBanner(text: _notice!),
        if (_canEditConfig || _canDelete || deleteReason.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Wrap(
              spacing: 8,
              runSpacing: 6,
              children: [
                if (_canEditConfig)
                  OutlinedButton.icon(
                    key: const ValueKey('dsh-models-edit-provider'),
                    onPressed: _busy || _unknown ? null : _openEditConfig,
                    icon: const Icon(Icons.tune_outlined, size: 18),
                    label: Text(L10n.t('编辑 API/推理/重试', 'Edit API/reasoning/retry')),
                  ),
                if (_canDelete)
                  OutlinedButton.icon(
                    key: const ValueKey('dsh-models-delete-provider'),
                    onPressed: _busy || _unknown ? null : _delete,
                    icon: Icon(Icons.delete_outline, size: 18, color: DshColors.danger(context)),
                    label: Text(L10n.t('删除提供商配置', 'Remove provider config')),
                  ),
              ],
            ),
          ),
        if (deleteReason.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(
              key: const ValueKey('dsh-models-delete-reason'),
              _modelDeleteReasonText(deleteReason),
              style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
            ),
          ),
      ],
    );
  }
}


class _ProviderKeyCard extends StatefulWidget {
  final DshSettingsDedicatedSource source;
  final Map<String, dynamic> target;
  final String? epoch;
  final int? policyVersion;
  final Map<String, dynamic>? credentialWrite;
  final String providerName;
  final Future<void> Function()? onChanged;
  const _ProviderKeyCard({
    required this.source,
    required this.target,
    required this.epoch,
    required this.policyVersion,
    this.credentialWrite,
    required this.providerName,
    this.onChanged,
  });

  @override
  State<_ProviderKeyCard> createState() => _ProviderKeyCardState();
}

class _ProviderKeyCardState extends State<_ProviderKeyCard> {
  final TextEditingController _keyController = TextEditingController();
  Map<String, dynamic>? _target;
  String? _epoch;
  int? _policyVersion;
  Map<String, dynamic>? _credentialWrite;
  bool _busy = false;
  bool _unknown = false;
  String? _error;
  String? _notice;

  @override
  void initState() {
    super.initState();
    _target = widget.target;
    _epoch = widget.epoch;
    _policyVersion = widget.policyVersion;
    _credentialWrite = widget.credentialWrite;
  }

  @override
  void dispose() {
    _keyController.dispose();
    super.dispose();
  }

  Map<String, dynamic>? get _key => _mapOf(_target?['key']);

  bool get _ready =>
      _target != null &&
      '${_epoch ?? ''}'.isNotEmpty &&
      _policyVersion != null &&
      '${_target?['targetId'] ?? ''}'.isNotEmpty;

  Future<bool> _refreshTarget() async {
    try {
      final data = await widget.source.fetchDedicatedModels();
      if (!mounted) return false;
      final providerId = '${widget.target['providerId'] ?? ''}';
      Map<String, dynamic>? found;
      final raw = data['targets'];
      if (raw is List) {
        for (final item in raw) {
          final map = _mapOf(item);
          if (map != null && '${map['providerId'] ?? ''}' == providerId) {
            found = map;
            break;
          }
        }
      }
      setState(() {
        if (data['epoch'] is String) _epoch = data['epoch'] as String;
        if (data['policyVersion'] is int) _policyVersion = data['policyVersion'] as int;
        _credentialWrite = _mapOf(data['credentialWrite']) ?? _credentialWrite;
        _target = found;
      });
      return found != null;
    } catch (_) {
      return false;
    }
  }

  Map<String, dynamic> _body(String action) => {
    'targetId': _target!['targetId'],
    'epoch': _epoch,
    'policyVersion': _policyVersion,
    'expectedRevision': _target!['revision'],
    'requestId': _newDshRequestId(),
    'action': action,
    'payload': <String, dynamic>{},
  };

  Future<void> _handleUnknown(String action) async {
    _keyController.clear();
    if (!mounted) return;
    setState(() {
      _busy = false;
      _unknown = true;
      _error = null;
      final bind = action == 'bindCredentialRef';
      _notice = bind
          ? L10n.t('绑定结果未确认（未知/非 applied）：配置可能已保存，但不会自动重试，也不会继续写入密钥；请返回刷新核对后重新操作。', 'Bind outcome unconfirmed (unknown / not applied): config may be saved, but it will not retry automatically and no key will be written; go back, refresh and verify before retrying.')
          : L10n.t('API Key 操作结果未确认（未知/非 applied）：已清空输入，不会自动重试；请核对刷新后的密钥状态。', 'API key outcome unconfirmed (unknown / not applied): the input was cleared and no automatic retry will occur; verify the refreshed key state.');
    });
    final found = await _refreshTarget();
    if (mounted) {
      setState(() {
        if (!found) {
          _notice = L10n.t('结果未确认且目标已不在最新列表；请返回刷新核对，不会自动重试。', 'Outcome unconfirmed and the target is no longer listed; go back and refresh. No automatic retry will occur.');
        }
      });
    }
    await widget.onChanged?.call();
  }

  Future<void> _handleAppliedUnconfirmed(String action) async {
    _keyController.clear();
    if (!mounted) return;
    setState(() {
      _busy = false;
      _unknown = true;
      _error = null;
      _notice = action == 'bindCredentialRef'
          ? L10n.t('凭据引用绑定已执行，但确认未完成；已刷新状态，不会自动重试。请核对后仅在显示可写密钥时再单独操作。', 'Credential reference bind ran but confirmation was incomplete; state refreshed and no automatic retry. Verify, then only write the key separately once it is shown as writable.')
          : L10n.t('密钥操作已执行，但确认未完成；已清空输入并刷新状态，不会自动重试。请核对当前已设置/未设置状态。', 'The key operation ran but confirmation was incomplete; input cleared and state refreshed, with no automatic retry. Verify the current set/unset state.');
    });
    await _refreshTarget();
    await widget.onChanged?.call();
  }

  Future<void> _handleError(Object error) async {
    if (!mounted) return;
    _keyController.clear();
    final code = error is ApiException ? (error.code ?? '') : '';
    if (code == 'revision-conflict' || code == 'target-changed' || code == 'epoch-changed' || code == 'schema-changed') {
      final found = await _refreshTarget();
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = _credentialErrorText(error);
        _notice = found
            ? L10n.t('已载入最新目标；请核对后重新输入密钥并确认（输入框保持为空）。', 'Latest target loaded; review, then re-enter the key and confirm (the input stays empty).')
            : L10n.t('目标已变化或不存在，请返回刷新列表核对。', 'The target changed or no longer exists; go back and refresh the list.');
      });
      return;
    }
    setState(() {
      _busy = false;
      _error = _credentialErrorText(error);
    });
  }

  Future<void> _bindCredentialRef() async {
    if (_busy || _unknown || !_ready) return;
    final target = _target!;
    if (!_dedicatedTargetReady(target, 'bindCredentialRef')) return;
    final body = _body('bindCredentialRef');
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.source.prepareDedicated('models', body);
    } catch (e) {
      await _handleError(e);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data');
      });
      return;
    }
    setState(() => _busy = false);
    int bindSharedCount = 0;
    List<String> bindSharedKinds = const [];
    final bindDiff = prepared['diff'];
    if (bindDiff is List && bindDiff.isNotEmpty) {
      final firstDiff = _mapOf(bindDiff.first);
      if (firstDiff?['sharedBuiltinConsumers'] is num) {
        bindSharedCount = (firstDiff!['sharedBuiltinConsumers'] as num).toInt();
      }
      if (firstDiff?['sharedBuiltinKinds'] is List) {
        bindSharedKinds = (firstDiff!['sharedBuiltinKinds'] as List).map((e) => '$e').toList();
      }
    }
    final bindSharedWarning = _sharedCredentialWarning(bindSharedCount, bindSharedKinds);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认绑定凭据引用', 'Confirm binding the credential reference'),
        message: L10n.t(
          '将把服务端派生的凭据引用写入该目录 provider 的配置（CAS，强确认）；不会显示引用名，也不会在此步写入 API Key。绑定成功后需另行输入并保存密钥。${bindSharedWarning.isEmpty ? '' : ' $bindSharedWarning'}',
          'The server-derived credential reference will be written to this catalog provider config (CAS, strong confirmation); the reference name is not shown and no API key is written in this step. After binding succeeds, enter and save the key separately.${bindSharedWarning.isEmpty ? '' : ' $bindSharedWarning'}',
        ),
        diff: prepared['diff'],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认绑定', 'Confirm bind'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _notice = L10n.t('已取消绑定，配置未修改。', 'Binding cancelled; configuration unchanged.');
      });
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await widget.source.mutateDedicated('models', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        setState(() {
          _busy = false;
          _unknown = false;
          _error = null;
          _notice = L10n.t('凭据引用已绑定（配置已保存）；尚未写入 API Key，请继续输入并保存密钥。', 'Credential reference bound (config saved); no API key has been written yet. Enter and save the key next.');
        });
        await _refreshTarget();
        await widget.onChanged?.call();
        return;
      }
      await _handleUnknown('bindCredentialRef');
    } catch (e) {
      if (!mounted) return;
      if (e is ApiException && e.body?['result'] == 'applied') {
        await _handleAppliedUnconfirmed('bindCredentialRef');
        return;
      }
      if (dedicatedUnknownOutcome(e, mutating: true)) {
        await _handleUnknown('bindCredentialRef');
        return;
      }
      await _handleError(e);
    }
  }

  Future<void> _submitKey(String action) async {
    if (_busy || _unknown || !_ready) return;
    final key = _key ?? const <String, dynamic>{};
    if (action == 'setKey' && key['canSet'] != true) return;
    if (action == 'unsetKey' && key['canUnset'] != true) return;
    final secretValue = action == 'setKey' ? _keyController.text.trim() : '';
    if (action == 'setKey' && secretValue.isEmpty) {
      setState(() => _error = L10n.t('请输入 API Key（留空不会写入）', 'Enter an API key (leaving it empty writes nothing)'));
      return;
    }
    // 输入仅保存在本次内存局部变量中；立即清空输入框，任何结果后都不保留/不记录/不回显。
    _keyController.clear();
    final body = _body(action);
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.source.writeModelCredential(body);
    } catch (e) {
      await _handleError(e);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data');
      });
      return;
    }
    final risks = prepared['riskReasons'] is List
        ? (prepared['riskReasons'] as List).map((e) => '$e').toList()
        : const <String>[];
    final insecureOptIn = risks.contains('insecure-transport');
    final ambientOverridden = action == 'setKey' && risks.contains('credential-ambient-overridden');
    int submitSharedCount = 0;
    List<String> submitSharedKinds = const [];
    if (prepared['sharedBuiltinConsumers'] is num) {
      submitSharedCount = (prepared['sharedBuiltinConsumers'] as num).toInt();
    }
    if (prepared['sharedBuiltinKinds'] is List) {
      submitSharedKinds = (prepared['sharedBuiltinKinds'] as List).map((e) => '$e').toList();
    }
    final submitSharedWarning = _sharedCredentialWarning(submitSharedCount, submitSharedKinds);
    final ambientWarning = ambientOverridden
        ? L10n.t(
            '当前已有环境/项目环境（ambient）凭据生效；本次替换将写入受管文件并覆盖该 ambient 来源，之后生效来源变为受管文件，请确认影响。',
            'An ambient environment/project credential is currently in effect; this replacement writes the managed file and overrides that ambient source, so the effective source becomes the managed file — confirm this impact.',
          )
        : '';
    final message = action == 'setKey'
        ? L10n.t(
            '将把新 API Key 写入电脑端受管凭据存储（只写替换、不回显、不保存到本机）。${submitSharedWarning.isEmpty ? '' : ' $submitSharedWarning'}${ambientWarning.isEmpty ? '' : ' $ambientWarning'}${insecureOptIn ? '当前为显式允许的不安全传输（LAN 明文 opt-in），密钥将经该连接发送，请仅在可信网络继续。' : ''}',
            'The new API key will be written to the computer managed credential store (write-only replace; never shown or stored on this phone).${submitSharedWarning.isEmpty ? '' : ' $submitSharedWarning'}${ambientWarning.isEmpty ? '' : ' $ambientWarning'}${insecureOptIn ? ' This connection is an explicitly opted-in insecure LAN transport; the key will be sent over it, so continue only on a trusted network.' : ''}',
          )
        : L10n.t(
            '将清除电脑端受管凭据文件中的该 API Key。环境/项目环境中的 ambient 凭据不受影响，清除后可能仍回落到已配置状态；请输入框保持为空。${submitSharedWarning.isEmpty ? '' : ' $submitSharedWarning'}${insecureOptIn ? '当前为显式允许的不安全传输（LAN 明文 opt-in）。' : ''}',
            'The managed credential file entry for this API key will be cleared. Ambient environment/project credentials are unaffected and may remain configured afterwards; the input stays empty.${submitSharedWarning.isEmpty ? '' : ' $submitSharedWarning'}${insecureOptIn ? ' This connection is explicitly opted in to insecure LAN transport.' : ''}',
          );
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: action == 'setKey'
            ? L10n.t('确认替换模型 API Key', 'Confirm replacing the model API key')
            : L10n.t('确认清除模型 API Key', 'Confirm clearing the model API key'),
        message: message,
        diff: const <Object>[],
        riskReasons: prepared['riskReasons'],
        confirmLabel: action == 'setKey' ? L10n.t('确认写入', 'Confirm write') : L10n.t('确认清除', 'Confirm clear'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _notice = L10n.t('已取消，密钥未修改。', 'Cancelled; the key was not changed.');
      });
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await widget.source.writeModelCredential({
        ...body,
        'payload': action == 'setKey' ? {'value': secretValue} : <String, dynamic>{},
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        final configured = done['configured'];
        final effect = '${done['effect'] ?? ''}';
        if (done['refreshRequired'] == true) {
          setState(() {
            _busy = false;
            _unknown = false;
            _error = null;
            _notice = L10n.t('密钥操作已提交并可能已生效，但电脑端状态需刷新核对，当前生效状态未知；已刷新状态，请勿自动重试。', 'The key operation was submitted and may have taken effect, but the state requires refresh verification and the effective state is unknown; state refreshed — do not retry automatically.');
          });
          await _refreshTarget();
          await widget.onChanged?.call();
          return;
        }
        final effectOk = action == 'setKey'
            ? (effect == 'replaced' || effect == 'overriddenAmbient')
            : (effect == 'managedRemoved' || effect == 'overrideRemoved');
        final configuredValue = done['configured'];
        final configuredOk = configuredValue is bool || configuredValue == null;
        final fallbackOk = done['fallbackRemaining'] != true || (action == 'unsetKey' && configuredValue == true);
        if (!effectOk || !configuredOk || !fallbackOk || (configuredValue == null && done['refreshRequired'] != true)) {
          // 成功响应必须带与 action 匹配的 effect 与合理状态；不一致按未确认/未知处理并冻结/刷新。
          await _handleUnknown(action);
          return;
        }
        String notice;
        if (action == 'setKey') {
          if (configured == true) {
            notice = done['overriddenAmbient'] == true
                ? L10n.t('API Key 已替换为受管文件凭据（已覆盖 ambient 来源）。', 'The API key was replaced with the managed file credential (overriding an ambient source).')
                : L10n.t('API Key 已替换（已设置）；不会显示或回显。', 'The API key was replaced (configured) and is never shown or echoed.');
          } else if (configured == false) {
            notice = L10n.t('请求已提交，但回读显示仍未设置，请刷新核对。', 'The request was submitted, but readback still shows unset; refresh to verify.');
          } else {
            notice = L10n.t('请求已提交，但状态未能回读，请刷新核对。', 'The request was submitted, but the state could not be read back; refresh to verify.');
          }
        } else if (done['fallbackRemaining'] == true) {
          notice = L10n.t('受管 API Key 已清除，但仍检测到 ambient（环境/项目）凭据，可能继续显示已配置。', 'The managed API key was cleared, but ambient (environment/project) credentials remain, so it may still show as configured.');
        } else if (configured == false) {
          notice = L10n.t('受管 API Key 已清除（未设置）。', 'The managed API key was cleared (unset).');
        } else {
          notice = L10n.t('清除请求已提交，但状态未能确认未设置，请刷新核对来源。', 'The clear request was submitted, but the unset state could not be confirmed; refresh and verify the source.');
        }
        setState(() {
          _busy = false;
          _unknown = false;
          _error = null;
          _notice = notice;
        });
        await _refreshTarget();
        await widget.onChanged?.call();
        return;
      }
      await _handleUnknown(action);
    } catch (e) {
      if (!mounted) return;
      if (e is ApiException && e.body?['result'] == 'applied') {
        await _handleAppliedUnconfirmed(action);
        return;
      }
      if (dedicatedUnknownOutcome(e, mutating: true)) {
        await _handleUnknown(action);
        return;
      }
      await _handleError(e);
    }
  }

  @override
  Widget build(BuildContext context) {
    final target = _target;
    final key = _key;
    if (target == null || key == null) return const SizedBox.shrink();
    final canSet = key['canSet'] == true;
    final canUnset = key['canUnset'] == true;
    final canBind = key['canBind'] == true && _dedicatedTargetReady(target, 'bindCredentialRef');
    final reasonCode = '${key['reason'] ?? ''}';
    if (reasonCode == 'credential-write-not-enabled' && !canSet && !canUnset && !canBind) {
      return const SizedBox.shrink();
    }
    var reason = reasonCode;
    if (reason.isEmpty && !canUnset && '${key['state'] ?? ''}' == 'configured') {
      reason = '${key['unsetReason'] ?? ''}';
    }
    if (reason.isEmpty && canBind && !canSet) reason = 'credential-ref-missing';
    final state = '${key['state'] ?? 'unknown'}';
    final stateLabel = state == 'configured'
        ? L10n.t('已设置', 'Configured')
        : state == 'missing'
            ? L10n.t('未设置', 'Not set')
            : L10n.t('未知', 'Unknown');
    final insecureOptIn = _credentialWrite?['optedIn'] == true && _credentialWrite?['secureTransport'] != true;
    final keyValue = _keyController.text.trim();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _GroupTitle(L10n.t('API Key（凭据）', 'API Key (credential)')),
        _CenterCard(
          padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    L10n.t('密钥状态：$stateLabel', 'Key state: $stateLabel'),
                    key: const ValueKey('dsh-provider-key-state'),
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: DshColors.ink(context)),
                  ),
                ),
                if (_unknown) Icon(Icons.help_outline, size: 18, color: DshColors.ink2(context)),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              L10n.t('API Key 只写不读：不会显示、回显、复制或保存在本机；输入框每次为空，留空不会写入。',
                  'API keys are write-only: never shown, echoed, copied or saved on this phone; the input starts empty each time and leaving it empty writes nothing.'),
              style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
            ),
            if (insecureOptIn) ...[
              const SizedBox(height: 8),
              Text(
                L10n.t('风险提示：当前为 LAN 明文连接，电脑端已显式开启不安全写入 opt-in；密钥会经该连接发送，请仅在可信网络使用。',
                    'Risk: this is a plain LAN connection with insecure secret writes explicitly opted in on the computer; the key is sent over it, so use only on a trusted network.'),
                key: const ValueKey('dsh-provider-key-insecure-banner'),
                style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.danger(context)),
              ),
            ],
            if ((key['sharedBuiltinConsumers'] is num && (key['sharedBuiltinConsumers'] as num) > 0)) ...[
              const SizedBox(height: 8),
              Text(
                _sharedCredentialWarning(
                  (key['sharedBuiltinConsumers'] as num).toInt(),
                  key['sharedBuiltinKinds'] is List
                      ? (key['sharedBuiltinKinds'] as List).map((e) => '$e').toList()
                      : const <String>[],
                ),
                key: const ValueKey('dsh-provider-key-shared-warning'),
                style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.danger(context)),
              ),
            ],
            if (reason.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                _credentialReasonText(reason),
                key: const ValueKey('dsh-provider-key-reason'),
                style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 8),
              _DedicatedMessageBanner(text: _error!, error: true),
            ],
            if (_notice != null) ...[
              const SizedBox(height: 8),
              _DedicatedMessageBanner(text: _notice!),
            ],
            if (canBind) ...[
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton.icon(
                  key: const ValueKey('dsh-provider-key-bind'),
                  onPressed: _busy || _unknown ? null : _bindCredentialRef,
                  icon: const Icon(Icons.link, size: 18),
                  label: Text(L10n.t('绑定凭据引用（配置）', 'Bind credential reference (config)')),
                ),
              ),
            ],
            if (canSet) ...[
              const SizedBox(height: 10),
              TextField(
                key: const ValueKey('dsh-provider-key-input'),
                controller: _keyController,
                enabled: !_busy && !_unknown,
                obscureText: true,
                enableSuggestions: false,
                autocorrect: false,
                enableInteractiveSelection: false,
                autofillHints: const <String>[],
                keyboardType: TextInputType.visiblePassword,
                onChanged: (_) => setState(() {}),
                decoration: InputDecoration(
                  isDense: true,
                  labelText: L10n.t('新 API Key（每次为空，留空不写入）', 'New API key (empty each time; empty writes nothing)'),
                ),
              ),
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerLeft,
                child: FilledButton(
                  key: const ValueKey('dsh-provider-key-save'),
                  onPressed: _busy || _unknown || keyValue.isEmpty ? null : () => _submitKey('setKey'),
                  child: Text(L10n.t('替换 API Key', 'Replace API key')),
                ),
              ),
            ],
            if (canUnset) ...[
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton.icon(
                  key: const ValueKey('dsh-provider-key-clear'),
                  onPressed: _busy || _unknown ? null : () => _submitKey('unsetKey'),
                  icon: Icon(Icons.key_off_outlined, size: 18, color: DshColors.danger(context)),
                  label: Text(L10n.t('清除 API Key', 'Clear API key')),
                ),
              ),
            ],
          ],
        ),
      ],
    );
  }
}

class _ModelListEditSheet extends StatefulWidget {
  final DshSettingsDedicatedSource source;
  final Map<String, dynamic> target;
  final String epoch;
  final int policyVersion;
  const _ModelListEditSheet({
    required this.source,
    required this.target,
    required this.epoch,
    required this.policyVersion,
  });

  @override
  State<_ModelListEditSheet> createState() => _ModelListEditSheetState();
}

class _ModelListEditSheetState extends State<_ModelListEditSheet> {
  late Map<String, dynamic> _target;
  late String _epoch;
  late int _policyVersion;
  late final List<_ModelDraft> _drafts;
  bool _busy = false;
  bool _unknown = false;
  String? _error;
  String? _notice;

  String get _providerId => '${widget.target['providerId'] ?? ''}';

  bool get _canWriteTarget =>
      _dedicatedTargetReady(_target, 'editModels') && _epoch.isNotEmpty;

  @override
  void initState() {
    super.initState();
    _target = Map<String, dynamic>.from(widget.target);
    _epoch = widget.epoch;
    _policyVersion = widget.policyVersion;
    final raw = _target['values'] is Map
        ? (_target['values'] as Map)['models']
        : null;
    _drafts = [];
    if (raw is List) {
      for (final item in raw) {
        final model = _mapOf(item);
        if (model == null) continue;
        final id = '${model['id'] ?? ''}';
        if (id.isEmpty) continue;
        _drafts.add(
          _ModelDraft(idValue: id, nameValue: '${model['name'] ?? ''}'),
        );
      }
    }
  }

  @override
  void dispose() {
    for (final draft in _drafts) {
      draft.dispose();
    }
    super.dispose();
  }

  Future<void> _openCatalogCandidates() async {
    final existing = <String>{
      for (final draft in _drafts)
        if (draft.id.text.trim().isNotEmpty) draft.id.text.trim(),
    };
    final picked = await showModalBottomSheet<List<Map<String, String>>>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (_) => _CatalogCandidatesSheet(
        source: widget.source,
        providerId: _providerId,
        title: L10n.t('从内置目录选择模型', 'Choose models from built-in catalog'),
        existingIds: existing,
        maxSelectable: 100 - _drafts.length,
      ),
    );
    if (!mounted || picked == null || picked.isEmpty) return;
    setState(() {
      var added = 0;
      for (final item in picked) {
        if (_drafts.length >= 100) break;
        final id = '${item['id'] ?? ''}'.trim();
        if (id.isEmpty || _drafts.any((draft) => draft.id.text.trim() == id)) continue;
        _drafts.add(_ModelDraft(idValue: id, nameValue: '${item['name'] ?? ''}', isNew: true));
        added += 1;
      }
      _error = null;
      if (added > 0) {
        _notice = L10n.t('已加入草稿，尚未保存；保存仍走差异确认、强确认与版本校验。', 'Added to the local draft (not saved); saving still uses diff/strong confirmation and revision checks.');
      }
    });
  }

  List<Map<String, dynamic>> _desiredModels() {
    final out = <Map<String, dynamic>>[];
    for (final draft in _drafts) {
      final id = draft.id.text.trim();
      final name = draft.name.text.trim();
      out.add({'id': id, if (name.isNotEmpty) 'name': name});
    }
    return out;
  }

  String? _validateLocal() {
    if (_drafts.isEmpty) {
      return L10n.t('至少保留一个模型', 'Keep at least one model');
    }
    if (_drafts.length > 100) {
      return L10n.t('模型数量不能超过 100 个', 'No more than 100 models');
    }
    final idPattern = RegExp(r'^[A-Za-z0-9][A-Za-z0-9._:@+/\-]{0,119}$');
    final seen = <String>{};
    for (final draft in _drafts) {
      final id = draft.id.text.trim();
      final name = draft.name.text.trim();
      if (!idPattern.hasMatch(id)) {
        return L10n.t(
          '模型 ID 需为 1–120 位字母、数字或 . _ : @ + / -',
          'Model ID must be 1–120 letters, digits or . _ : @ + / -',
        );
      }
      if (!seen.add(id)) {
        return L10n.t('模型 ID 不能重复', 'Model IDs must be unique');
      }
      if (name.length > 120) {
        return L10n.t(
          '显示名不能超过 120 个字符',
          'Display name must be at most 120 characters',
        );
      }
      if (RegExp(r'[\u0000-\u001f\u007f]').hasMatch(name)) {
        return L10n.t('显示名包含无效字符', 'Display name contains invalid characters');
      }
    }
    return null;
  }

  Map<String, dynamic> _envelope(String requestId) => {
    'targetId': _target['targetId'],
    'epoch': _epoch,
    'policyVersion': _policyVersion,
    'expectedRevision': _target['revision'],
    'requestId': requestId,
    'action': 'editModels',
    'payload': {
      'changes': {'models': _desiredModels()},
    },
  };

  Future<void> _refreshTarget() async {
    try {
      final data = await widget.source.fetchDedicatedModels();
      if (!mounted) return;
      final raw = data['targets'];
      Map<String, dynamic>? found;
      if (raw is List) {
        for (final item in raw) {
          final model = _mapOf(item);
          if (model != null && '${model['providerId'] ?? ''}' == _providerId) {
            found = model;
            break;
          }
        }
      }
      setState(() {
        if (data['epoch'] is String) _epoch = data['epoch'] as String;
        if (data['policyVersion'] is int)
          _policyVersion = data['policyVersion'] as int;
        if (found != null) _target = found;
      });
    } catch (_) {
      // 刷新失败保持原目标；用户可关闭后重新进入。
    }
  }

  Future<void> _handleError(Object error, {required bool mutating}) async {
    if (dedicatedUnknownOutcome(error, mutating: mutating)) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _unknown = true;
        _error = null;
        _notice = L10n.t(
          '保存结果未知，请先刷新核对；不会自动重试。',
          'Save outcome is unknown; refresh to verify first. It will not retry automatically.',
        );
      });
      await _refreshTarget();
      return;
    }
    if (error is ApiException) {
      final code = error.code ?? '';
      if (code == 'revision-conflict' ||
          code == 'target-changed' ||
          code == 'epoch-changed' ||
          code == 'schema-changed') {
        final view = _mapOf(error.body?['view']);
        if (view != null && _dedicatedTargetReady(view, 'editModels')) {
          if (mounted) setState(() => _target = view);
        } else {
          await _refreshTarget();
        }
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = _dedicatedErrorText(error);
          _notice = L10n.t(
            '已载入最新版本，草稿已保留；请核对后重新点击保存并确认。',
            'Latest revision loaded; your draft is kept — review and tap save again to confirm.',
          );
        });
        return;
      }
      if (code == 'confirmation-required' || code == 'ticket-expired') {
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = _dedicatedErrorText(error);
          _notice = L10n.t('请重新点击保存并确认。', 'Tap save again to confirm.');
        });
        return;
      }
    }
    if (!mounted) return;
    setState(() {
      _busy = false;
      _error = _dedicatedErrorText(error);
    });
  }

  Future<void> _save() async {
    if (_busy || _unknown) return;
    if (!_canWriteTarget) {
      setState(() {
        _error = L10n.t(
          '当前提供商配置已变为只读，请关闭后刷新。',
          'This provider is now read-only; close and refresh.',
        );
      });
      return;
    }
    final localError = _validateLocal();
    if (localError != null) {
      setState(() {
        _error = localError;
        _notice = null;
      });
      return;
    }
    final body = _envelope(_newDshRequestId());
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.source.prepareDedicated('models', body);
    } catch (e) {
      await _handleError(e, mutating: false);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t(
          '电脑端返回了无法识别的数据',
          'The computer returned unrecognized data',
        );
      });
      return;
    }
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认保存模型列表', 'Confirm model-list changes'),
        diff: prepared['diff'],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认保存', 'Confirm save'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _error = null;
        _notice = L10n.t(
          '已取消确认，未保存任何修改。',
          'Confirmation cancelled; nothing was saved.',
        );
      });
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await widget.source.mutateDedicated('models', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        Navigator.of(context).pop(true);
        return;
      }
      setState(() {
        _busy = false;
        _unknown = true;
        _error = L10n.t(
          '保存结果未知，请先刷新核对；不会自动重试。',
          'Save outcome is unknown; refresh to verify first. It will not retry automatically.',
        );
      });
      await _refreshTarget();
    } catch (e) {
      if (e is ApiException && e.body?['result'] == 'applied') {
        if (mounted) Navigator.of(context).pop(true);
        return;
      }
      await _handleError(e, mutating: true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    final canWrite = _canWriteTarget;
    final editable = canWrite && !_busy && !_unknown;
    return Padding(
      padding: EdgeInsets.only(bottom: bottomInset),
      child: SafeArea(
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxHeight: MediaQuery.sizeOf(context).height * 0.88,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 8, 4),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        L10n.t('编辑模型列表', 'Edit model list'),
                        style: TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w600,
                          color: DshColors.ink(context),
                        ),
                      ),
                    ),
                    IconButton(
                      key: const ValueKey('dsh-model-edit-close'),
                      tooltip: L10n.t('关闭', 'Close'),
                      onPressed: _busy
                          ? null
                          : () =>
                                Navigator.of(context)
                                    .pop(_unknown ? 'refresh' : false),
                      icon: const Icon(Icons.close, size: 20),
                    ),
                  ],
                ),
              ),
              if (!canWrite && !_unknown)
                _DedicatedMessageBanner(
                  text: L10n.t(
                    '当前提供商配置已变为只读，请关闭后刷新。',
                    'This provider is now read-only; close and refresh.',
                  ),
                  error: true,
                ),
              if (_error != null)
                _DedicatedMessageBanner(text: _error!, error: true),
              if (_notice != null) _DedicatedMessageBanner(text: _notice!),
              if (_unknown)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: OutlinedButton.icon(
                      key: const ValueKey('dsh-model-edit-refresh'),
                      onPressed: () async {
                        await _refreshTarget();
                        if (context.mounted)
                          Navigator.of(context).pop('refresh');
                      },
                      icon: const Icon(Icons.refresh, size: 18),
                      label: Text(L10n.t('刷新状态', 'Refresh status')),
                    ),
                  ),
                ),
              Flexible(
                child: ListView(
                  shrinkWrap: true,
                  padding: const EdgeInsets.fromLTRB(16, 6, 16, 8),
                  children: [
                    Text(
                      L10n.t(
                        '可修改显示名、添加或删除模型；不支持调整顺序。清除显示名会恢复继承/默认显示名（若没有则留空）；API 地址、密钥与重试策略请在电脑端修改。',
                        'Edit display names, add or remove models; reordering is not supported. Clearing a display name restores the inherited/default name when present (otherwise unset). Change API addresses, keys and retry policies on the computer.',
                      ),
                      style: TextStyle(
                        fontSize: 12,
                        height: 1.45,
                        color: DshColors.ink2(context),
                      ),
                    ),
                    if (_catalogCandidatesAvailable(_target)) ...[
                      const SizedBox(height: 8),
                      OutlinedButton.icon(
                        key: const ValueKey('dsh-model-edit-catalog-candidates'),
                        onPressed: editable && _drafts.length < 100 ? _openCatalogCandidates : null,
                        icon: const Icon(Icons.travel_explore_outlined, size: 18),
                        label: Text(L10n.t('从内置目录选择模型', 'Choose models from built-in catalog')),
                      ),
                      Text(
                        L10n.t('候选仅加入本地草稿；保存仍走原有强确认与版本校验。', 'Candidates are added to the local draft only; saving still uses strong confirmation and revision checks.'),
                        style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                      ),
                    ] else if (_discoveryDesktopOnly(_target)) ...[
                      const SizedBox(height: 6),
                      Text(
                        L10n.t('自定义/声明提供商的联网获取模型需在电脑端操作；手机端只读，不发起探测。', 'Fetching models for custom/declared providers must be done on the computer; the phone is read-only and does not probe.'),
                        key: const ValueKey('dsh-model-edit-discovery-desktop'),
                        style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                      ),
                    ] else if (_modelDiscoveryOf(_target) != null) ...[
                      const SizedBox(height: 6),
                      Text(
                        L10n.t('当前无法获取内置目录候选，可手动输入或保留现有模型。', 'Built-in catalog candidates are unavailable; enter models manually or keep existing ones.'),
                        key: const ValueKey('dsh-model-edit-discovery-unavailable'),
                        style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                      ),
                    ],
                    const SizedBox(height: 8),
                    for (var i = 0; i < _drafts.length; i += 1)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: Container(
                          padding: const EdgeInsets.fromLTRB(10, 6, 6, 8),
                          decoration: BoxDecoration(
                            border: Border.all(color: DshColors.line(context)),
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: Column(
                            children: [
                              Row(
                                children: [
                                  Expanded(
                                    child: Text(
                                      _drafts[i].isNew
                                          ? L10n.t('新模型', 'New model')
                                          : L10n.t('模型', 'Model'),
                                      style: TextStyle(
                                        fontSize: 12.5,
                                        fontWeight: FontWeight.w600,
                                        color: DshColors.ink2(context),
                                      ),
                                    ),
                                  ),
                                  IconButton(
                                    key: ValueKey('dsh-model-edit-remove-$i'),
                                    tooltip: L10n.t('删除模型', 'Remove model'),
                                    onPressed: editable && _drafts.length > 1
                                        ? () {
                                            setState(() {
                                              _drafts.removeAt(i).dispose();
                                            });
                                          }
                                        : null,
                                    icon: Icon(
                                      Icons.delete_outline,
                                      size: 20,
                                      color: DshColors.danger(context),
                                    ),
                                  ),
                                ],
                              ),
                              TextField(
                                key: ValueKey('dsh-model-edit-id-$i'),
                                controller: _drafts[i].id,
                                enabled: editable && _drafts[i].isNew,
                                readOnly: !_drafts[i].isNew,
                                decoration: InputDecoration(
                                  labelText: L10n.t('模型 ID', 'Model ID'),
                                  isDense: true,
                                ),
                              ),
                              const SizedBox(height: 6),
                              TextField(
                                key: ValueKey('dsh-model-edit-name-$i'),
                                controller: _drafts[i].name,
                                enabled: editable,
                                decoration: InputDecoration(
                                  labelText: L10n.t(
                                    '显示名（可选）',
                                    'Display name (optional)',
                                  ),
                                  isDense: true,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    Align(
                      alignment: Alignment.centerLeft,
                      child: OutlinedButton.icon(
                        key: const ValueKey('dsh-model-edit-add'),
                        onPressed: editable && _drafts.length < 100
                            ? () {
                                setState(() {
                                  _drafts.add(
                                    _ModelDraft(idValue: '', isNew: true),
                                  );
                                });
                              }
                            : null,
                        icon: const Icon(Icons.add, size: 18),
                        label: Text(L10n.t('添加模型', 'Add model')),
                      ),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
                child: Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        key: const ValueKey('dsh-model-edit-cancel'),
                        onPressed: _busy
                            ? null
                            : () =>
                                  Navigator.of(context)
                                      .pop(_unknown ? 'refresh' : false),
                        child: Text(L10n.t('取消', 'Cancel')),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: FilledButton(
                        key: const ValueKey('dsh-model-edit-save'),
                        onPressed: editable ? _save : null,
                        child: _busy
                            ? const SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : Text(L10n.t('保存', 'Save')),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

// ── Agent 预设（只读 + 按证明设为默认） ──────────────────────────────────────
class _GeneralBoolEditSheet extends StatefulWidget {
  final DshSettingsDedicatedSource source;
  final Map<String, dynamic> target;
  final String epoch;
  final int policyVersion;
  final String title;
  const _GeneralBoolEditSheet({
    required this.source,
    required this.target,
    required this.epoch,
    required this.policyVersion,
    required this.title,
  });

  @override
  State<_GeneralBoolEditSheet> createState() => _GeneralBoolEditSheetState();
}

class _GeneralBoolEditSheetState extends State<_GeneralBoolEditSheet> {
  late Map<String, dynamic> _target;
  late String _epoch;
  late int _policyVersion;
  late bool _value;
  bool _busy = false;
  bool _unknown = false;
  String? _error;
  String? _notice;

  String get _fieldId => '${_target['fieldId'] ?? ''}';

  @override
  void initState() {
    super.initState();
    _target = Map<String, dynamic>.from(widget.target);
    _epoch = widget.epoch;
    _policyVersion = widget.policyVersion;
    _value = _target['value'] == true;
  }

  Future<bool> _refreshTarget() async {
    try {
      final data = await widget.source.fetchDedicatedOfficialCards();
      if (!mounted) return false;
      Map<String, dynamic>? found;
      final raw = data['targets'];
      if (raw is List) {
        for (final item in raw) {
          final map = _mapOf(item);
          if (map != null && '${map['fieldId'] ?? ''}' == _fieldId) {
            found = map;
            break;
          }
        }
      }
      setState(() {
        if (data['epoch'] is String) _epoch = data['epoch'] as String;
        if (data['policyVersion'] is int) _policyVersion = data['policyVersion'] as int;
        if (found != null) _target = found;
      });
      return found != null;
    } catch (_) {
      return false;
    }
  }

  Future<void> _handleError(Object error, {bool mutating = false}) async {
    if (!mounted) return;
    if (error is ApiException && (error.code == 'validation')) {
      setState(() {
        _busy = false;
        _error = _dedicatedValidationText(error.body?['fieldErrors']);
      });
      return;
    }
    if (error is ApiException) {
      final code = error.code ?? '';
      if (code == 'revision-conflict' || code == 'target-changed' || code == 'epoch-changed' || code == 'schema-changed') {
        final found = await _refreshTarget();
        if (!mounted) return;
        setState(() {
          _busy = false;
          _error = found
              ? L10n.t('设置已变化，已刷新最新值与版本；请核对后重新确认。', 'The setting changed; latest value and revision loaded — review and confirm again.')
              : L10n.t('目标已变化或不存在，请关闭并刷新后重试。', 'The target changed or no longer exists; close and refresh before retrying.');
        });
        return;
      }
    }
    if (mutating && dedicatedUnknownOutcome(error, mutating: true)) {
      await _freezeUnknown();
      return;
    }
    setState(() {
      _busy = false;
      _error = _dedicatedErrorText(error);
    });
  }

  Future<void> _freezeUnknown() async {
    if (!mounted) return;
    setState(() {
      _busy = false;
      _unknown = true;
      _error = L10n.t('保存结果未知，请关闭并刷新核对；不会自动重试。', 'Save outcome is unknown; close and refresh to verify. It will not retry automatically.');
    });
    await _refreshTarget();
  }

  Future<void> _save() async {
    if (_busy || _unknown || _target['canWrite'] != true) return;
    if (_value == (_target['value'] == true)) {
      setState(() => _error = L10n.t('没有需要保存的变化', 'There are no changes to save'));
      return;
    }
    final body = <String, dynamic>{
      'targetId': _target['targetId'],
      'epoch': _epoch,
      'policyVersion': _policyVersion,
      'expectedRevision': _target['revision'],
      'requestId': _newDshRequestId(),
      'action': 'setOfficialCardField',
      'payload': {'value': _value},
    };
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    Map<String, dynamic> prepared;
    try {
      prepared = await widget.source.prepareDedicated('official-cards', body);
    } catch (e) {
      await _handleError(e);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _error = L10n.t('电脑端返回了无法识别的数据', 'The computer returned unrecognized data');
      });
      return;
    }
    setState(() => _busy = false);
    final before = _target['value'] == true;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        key: const ValueKey('dsh-general-confirm-dialog'),
        title: Text(
          L10n.t('确认修改通用设置', 'Confirm general setting change'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        content: Text(
          L10n.t(
            '${
              widget.title
            }：${before ? '已开启' : '已关闭'} → ${_value ? '已开启' : '已关闭'}\n\n将按可信策略校验来源与版本并写入修改记录，需要强确认。',
            '${
              widget.title
            }: ${before ? 'Enabled' : 'Disabled'} → ${_value ? 'Enabled' : 'Disabled'}\n\nSource and revision are verified by trusted policy and the change is audited; strong confirmation is required.',
          ),
          style: const TextStyle(fontSize: 13, height: 1.45),
        ),
        actions: [
          TextButton(
            key: const ValueKey('dsh-general-confirm-cancel'),
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(L10n.t('取消', 'Cancel')),
          ),
          FilledButton(
            key: const ValueKey('dsh-general-confirm-ok'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(L10n.t('确认', 'Confirm')),
          ),
        ],
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() => _busy = false);
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await widget.source.mutateDedicated('official-cards', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        Navigator.of(context).pop(true);
        return;
      }
      await _freezeUnknown();
    } catch (e) {
      if (!mounted) return;
      if (e is ApiException && e.body?['result'] == 'applied') {
        Navigator.of(context).pop(true);
        return;
      }
      await _handleError(e, mutating: true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final canWrite = _target['canWrite'] == true;
    final reason = '${_target['reason'] ?? ''}';
    return Padding(
      padding: EdgeInsets.fromLTRB(16, 16, 16, 16 + MediaQuery.viewInsetsOf(context).bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Flexible(
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(widget.title, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                  const SizedBox(height: 8),
                  if (_error != null) _DedicatedMessageBanner(text: _error!, error: true),
                  if (_notice != null) _DedicatedMessageBanner(text: _notice!),
                  SwitchListTile(
                    key: const ValueKey('dsh-general-edit-switch'),
                    contentPadding: EdgeInsets.zero,
                    title: Text(L10n.t('启用', 'Enabled')),
                    value: _value,
                    onChanged: (_busy || _unknown || !canWrite) ? null : (value) => setState(() => _value = value),
                  ),
                  if (!canWrite && reason.isNotEmpty)
                    Text(
                      L10n.t('当前只读：$reason', 'Read-only: $reason'),
                      style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                    ),
                  const SizedBox(height: 8),
                  Text(
                    L10n.t('保存前会显示差异并强确认；结果未知时冻结开关与保存、保留当前草稿显示但不提交、不自动重试。', 'A diff and strong confirmation are shown before saving; unknown outcomes freeze the switch and save, keep the current draft visible without committing, and never retry automatically.'),
                    style: TextStyle(fontSize: 11.5, height: 1.4, color: DshColors.ink2(context)),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 8),
          Wrap(
            alignment: WrapAlignment.end,
            spacing: 8,
            runSpacing: 6,
            children: [
              TextButton(
                key: const ValueKey('dsh-general-edit-cancel'),
                onPressed: _busy ? null : () => Navigator.of(context).pop(false),
                child: Text(L10n.t('取消', 'Cancel')),
              ),
              FilledButton(
                key: const ValueKey('dsh-general-edit-save'),
                onPressed: (_busy || _unknown || !canWrite || _value == (_target['value'] == true)) ? null : _save,
                child: Text(L10n.t('保存并确认', 'Save and confirm')),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _AgentPresetsSection extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  final AppStore store;
  final GlobalKey? permissionKey;
  final VoidCallback? onPermissionCardBuilt;
  const _AgentPresetsSection({required this.source, required this.store, this.permissionKey, this.onPermissionCardBuilt});
  @override
  State<_AgentPresetsSection> createState() => _AgentPresetsSectionState();
}

class _AgentPresetsSectionState extends State<_AgentPresetsSection> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;
  String? _staleKind;
  Map<String, dynamic>? _dedicated;
  String? _dedicatedErrorKind;
  bool _busy = false;
  bool _unknown = false;
  String? _actionError;
  String? _actionNotice;
  String? _pendingChoiceId;
  String? _pendingPermissionChoiceId;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<({Map<String, dynamic>? data, String? authKind})>
  _fetchDedicated() async {
    final source = widget.source;
    if (source is! DshSettingsDedicatedSource) {
      return (data: null, authKind: null);
    }
    try {
      return (data: await source.fetchDedicatedAgentPresets(), authKind: null);
    } catch (e) {
      if (e is ApiException && (e.status == 401 || e.status == 403)) {
        return (data: null, authKind: _dshErrorKind(e));
      }
      return (data: null, authKind: null);
    }
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _staleKind = null;
    });
    final dedicatedFuture = _fetchDedicated();
    Map<String, dynamic>? rosterData;
    String? rosterKind;
    try {
      rosterData = await widget.source.fetchAgentPresets();
    } catch (e) {
      rosterKind = _dshErrorKind(e);
    }
    final dedicated = await dedicatedFuture;
    if (!mounted) return;
    setState(() {
      _dedicated = dedicated.data;
      _dedicatedErrorKind = dedicated.authKind;
      _loading = false;
      if (rosterData != null) {
        _data = rosterData;
        _errorKind = null;
        _staleKind = null;
      } else if (rosterKind != null) {
        _dedicated = dedicated.data;
        if (_data == null || _dshClearsSnapshot(rosterKind)) {
          _data = null;
          _errorKind = rosterKind;
          _staleKind = null;
        } else {
          _staleKind = rosterKind;
        }
      }
    });
  }

  Map<String, dynamic>? get _agentTarget => _mapOf(_dedicated?['agentDefault']);
  Map<String, dynamic>? get _permissionTarget =>
      _mapOf(_dedicated?['permissionDefault']);

  bool get _canSetDefault {
    if (widget.source is! DshSettingsDedicatedSource) return false;
    final epoch = _dedicated?['epoch'];
    final policy = _dedicated?['policyVersion'];
    return epoch is String &&
        epoch.isNotEmpty &&
        policy is int &&
        _dedicatedTargetReady(_agentTarget, 'setAgentDefault');
  }

  List<Map<String, dynamic>> _choices() {
    final raw = _agentTarget?['choices'];
    if (raw is! List) return const [];
    final out = <Map<String, dynamic>>[];
    for (final item in raw) {
      final map = _mapOf(item);
      if (map != null && '${map['choiceId'] ?? ''}'.isNotEmpty) out.add(map);
    }
    return out;
  }

  bool get _canSetPermission {
    if (widget.source is! DshSettingsDedicatedSource) return false;
    final epoch = _dedicated?['epoch'];
    final policy = _dedicated?['policyVersion'];
    return epoch is String &&
        epoch.isNotEmpty &&
        policy is int &&
        _dedicatedTargetReady(_permissionTarget, 'setPermissionDefault');
  }

  List<Map<String, dynamic>> _permissionChoices() {
    final raw = _permissionTarget?['choices'];
    if (raw is! List) return const [];
    final out = <Map<String, dynamic>>[];
    for (final item in raw) {
      final map = _mapOf(item);
      if (map != null && '${map['choiceId'] ?? ''}'.isNotEmpty) out.add(map);
    }
    return out;
  }

  String _effectivePermissionId() {
    final targetValues = _mapOf(_permissionTarget?['values']);
    final effective = '${targetValues?['effectiveDefaultId'] ?? ''}';
    if (effective.isNotEmpty) return effective;
    return '${targetValues?['defaultId'] ?? ''}';
  }

  String? _storedPermissionId() {
    final targetValues = _mapOf(_permissionTarget?['values']);
    final stored = targetValues?['storedDefaultId'];
    return stored is String && stored.isNotEmpty ? stored : null;
  }

  bool _permissionChoiceAvailable(String id) {
    if (!_canSetPermission || id == _effectivePermissionId()) return false;
    for (final choice in _permissionChoices()) {
      if ('${choice['choiceId'] ?? ''}' == id) return choice['disabled'] != true;
    }
    return false;
  }

  bool get _creatorAvailable {
    final creator = _mapOf(_dedicated?['creator']);
    return creator?['available'] == true &&
        '${creator?['presetId'] ?? ''}' == 'cordis';
  }

  String _effectiveDefaultId() {
    final targetValues = _mapOf(_agentTarget?['values']);
    final fromTarget = '${targetValues?['defaultId'] ?? ''}';
    if (fromTarget.isNotEmpty) return fromTarget;
    return '${_data?['defaultId'] ?? ''}';
  }

  bool _choiceAvailable(String id) {
    if (!_canSetDefault || id == _effectiveDefaultId()) return false;
    for (final choice in _choices()) {
      if ('${choice['choiceId'] ?? ''}' == id)
        return choice['disabled'] != true;
    }
    return false;
  }

  Future<void> _handleSetDefaultError(
    Object error, {
    required bool mutating,
    bool permission = false,
  }) async {
    if (dedicatedUnknownOutcome(error, mutating: mutating)) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _unknown = true;
        _pendingChoiceId = null;
        _pendingPermissionChoiceId = null;
        _actionError = L10n.t(
          '保存结果未知，请先刷新核对；不会自动重试。',
          'Save outcome is unknown; refresh to verify first. It will not retry automatically.',
        );
        _actionNotice = null;
      });
      await _load();
      return;
    }
    if (error is ApiException) {
      final code = error.code ?? '';
      if (code == 'revision-conflict' ||
          code == 'target-changed' ||
          code == 'epoch-changed' ||
          code == 'schema-changed') {
        await _load();
        if (!mounted) return;
        setState(() {
          _busy = false;
          _actionError = _dedicatedErrorText(error);
          _actionNotice = L10n.t(
            '已载入最新版本，已保留选择的预设；请核对后重新确认。',
            'Latest revision loaded; your selected preset is kept — review and confirm again.',
          );
        });
        return;
      }
      if (code == 'confirmation-required' || code == 'ticket-expired') {
        if (!mounted) return;
        setState(() {
          _busy = false;
          _actionError = _dedicatedErrorText(error);
          _actionNotice = L10n.t('请重新确认。', 'Confirm again.');
        });
        return;
      }
      if (code == 'validation' ||
          code == 'auth-required' ||
          error.status == 401 ||
          error.status == 403 ||
          error.status == 404 ||
          error.status == 405) {
        if (!mounted) return;
        setState(() {
          _busy = false;
          if (permission) {
            _pendingPermissionChoiceId = null;
          } else {
            _pendingChoiceId = null;
          }
          _actionError = code == 'validation'
              ? _dedicatedValidationText(error.body?['fieldErrors'])
              : _dedicatedErrorText(error);
          _actionNotice = null;
        });
        return;
      }
    }
    if (!mounted) return;
    setState(() {
      _busy = false;
      _actionError = _dedicatedErrorText(error);
    });
  }

  Future<void> _setDefault(String choiceId) async {
    final source = widget.source;
    if (source is! DshSettingsDedicatedSource) return;
    final target = _agentTarget;
    if (_busy || _unknown || !_canSetDefault || target == null) return;
    final epoch = '${_dedicated?['epoch'] ?? ''}';
    final policy = _dedicated?['policyVersion'];
    if (epoch.isEmpty || policy is! int) return;
    setState(() {
      _busy = true;
      _actionError = null;
      _actionNotice = null;
      _pendingChoiceId = choiceId;
    });
    final body = <String, dynamic>{
      'targetId': target['targetId'],
      'epoch': epoch,
      'policyVersion': policy,
      'expectedRevision': target['revision'],
      'requestId': _newDshRequestId(),
      'action': 'setAgentDefault',
      'payload': {'choiceId': choiceId},
    };
    Map<String, dynamic> prepared;
    try {
      prepared = await source.prepareDedicated('agent-presets', body);
    } catch (e) {
      await _handleSetDefaultError(e, mutating: false);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _actionError = L10n.t(
          '电脑端返回了无法识别的数据',
          'The computer returned unrecognized data',
        );
      });
      return;
    }
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认设为默认 Agent 预设', 'Set as default Agent preset'),
        diff: prepared['diff'],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认', 'Confirm'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _pendingChoiceId = null;
        _actionError = null;
        _actionNotice = L10n.t(
          '已取消确认，默认预设未修改。',
          'Confirmation cancelled; the default preset was not changed.',
        );
      });
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await source.mutateDedicated('agent-presets', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        setState(() {
          _busy = false;
          _pendingChoiceId = null;
          _actionError = null;
          _actionNotice = L10n.t('默认预设已更新。', 'Default preset updated.');
        });
        await _load();
        return;
      }
      setState(() {
        _busy = false;
        _unknown = true;
        _pendingChoiceId = null;
        _actionError = L10n.t(
          '保存结果未知，请先刷新核对；不会自动重试。',
          'Save outcome is unknown; refresh to verify first. It will not retry automatically.',
        );
      });
      await _load();
    } catch (e) {
      if (e is ApiException && e.body?['result'] == 'applied') {
        if (!mounted) return;
        setState(() {
          _busy = false;
          _pendingChoiceId = null;
          _actionError = null;
          _actionNotice = L10n.t(
            '默认预设已更新，但结果记录可能需要核对。',
            'The default preset was updated; verify the result if needed.',
          );
        });
        await _load();
        return;
      }
      await _handleSetDefaultError(e, mutating: true);
    }
  }

  Future<void> _setPermissionDefault(String choiceId) async {
    final source = widget.source;
    if (source is! DshSettingsDedicatedSource) return;
    final target = _permissionTarget;
    if (_busy || _unknown || !_canSetPermission || target == null) return;
    final epoch = '${_dedicated?['epoch'] ?? ''}';
    final policy = _dedicated?['policyVersion'];
    if (epoch.isEmpty || policy is! int) return;
    setState(() {
      _busy = true;
      _actionError = null;
      _actionNotice = null;
      _pendingPermissionChoiceId = choiceId;
    });
    final body = <String, dynamic>{
      'targetId': target['targetId'],
      'epoch': epoch,
      'policyVersion': policy,
      'expectedRevision': target['revision'],
      'requestId': _newDshRequestId(),
      'action': 'setPermissionDefault',
      'payload': {'choiceId': choiceId},
    };
    Map<String, dynamic> prepared;
    try {
      prepared = await source.prepareDedicated('agent-presets', body);
    } catch (e) {
      await _handleSetDefaultError(e, mutating: false, permission: true);
      return;
    }
    if (!mounted) return;
    final ticket = '${prepared['ticket'] ?? ''}';
    if (ticket.isEmpty) {
      setState(() {
        _busy = false;
        _actionError = L10n.t(
          '电脑端返回了无法识别的数据',
          'The computer returned unrecognized data',
        );
      });
      return;
    }
    setState(() => _busy = false);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => _DedicatedConfirmDialog(
        title: L10n.t('确认设为默认权限预设', 'Set as default permission preset'),
        diff: prepared['diff'],
        riskReasons: prepared['riskReasons'],
        confirmLabel: L10n.t('确认', 'Confirm'),
      ),
    );
    if (!mounted) return;
    if (confirmed != true) {
      setState(() {
        _busy = false;
        _pendingPermissionChoiceId = null;
        _actionError = null;
        _actionNotice = L10n.t(
          '已取消确认，默认权限预设未修改。',
          'Confirmation cancelled; the default permission preset was not changed.',
        );
      });
      return;
    }
    setState(() => _busy = true);
    try {
      final done = await source.mutateDedicated('agent-presets', {
        ...body,
        'ticket': ticket,
        'confirmation': 'strong',
      });
      if (!mounted) return;
      if (done['result'] == 'applied') {
        setState(() {
          _busy = false;
          _pendingPermissionChoiceId = null;
          _actionError = null;
          _actionNotice = L10n.t(
            '默认权限预设已更新。',
            'Default permission preset updated.',
          );
        });
        await _load();
        return;
      }
      setState(() {
        _busy = false;
        _unknown = true;
        _pendingPermissionChoiceId = null;
        _actionError = L10n.t(
          '保存结果未知，请先刷新核对；不会自动重试。',
          'Save outcome is unknown; refresh to verify first. It will not retry automatically.',
        );
      });
      await _load();
    } catch (e) {
      if (e is ApiException && e.body?['result'] == 'applied') {
        if (!mounted) return;
        setState(() {
          _busy = false;
          _pendingPermissionChoiceId = null;
          _actionError = null;
          _actionNotice = L10n.t(
            '默认权限预设已更新，但结果记录可能需要核对。',
            'The default permission preset was updated; verify the result if needed.',
          );
        });
        await _load();
        return;
      }
      await _handleSetDefaultError(e, mutating: true, permission: true);
    }
  }

  Future<void> _openCreatorDraft() async {
    if (!_creatorAvailable || _busy) return;
    // 打开草稿前复核 cordis 能力；若已不可用则刷新只读状态，不打开草稿。
    final refreshed = await _fetchDedicated();
    if (!mounted) return;
    setState(() {
      _dedicated = refreshed.data;
      _dedicatedErrorKind = refreshed.authKind;
    });
    if (!_creatorAvailable) {
      setState(() {
        _actionError = L10n.t(
          'Creator 当前不可用（cordis 预设或新建会话能力未通过复核），请刷新后再试。',
          'Creator is currently unavailable (cordis preset or new-session capability not re-proven); refresh and try again.',
        );
      });
      return;
    }
    await showNewSessionSheet(
      context,
      widget.store,
      (id) async {
        widget.store.refreshSessions();
        if (!mounted) return;
        await openChat(context, widget.store, id);
      },
      initialPreset: 'cordis',
      beforeCreate: () async {
        final refreshed = await _fetchDedicated();
        if (mounted) {
          setState(() {
            _dedicated = refreshed.data;
            _dedicatedErrorKind = refreshed.authKind;
          });
        }
        return mounted && _creatorAvailable;
      },
    );
  }

  Future<void> _refreshUnknown() async {
    if (_busy) return;
    setState(() {
      _unknown = false;
      _pendingChoiceId = null;
      _pendingPermissionChoiceId = null;
      _actionError = null;
      _actionNotice = null;
    });
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    final permissionTarget = _permissionTarget;
    final permissionVisible = _dedicated != null &&
        permissionTarget != null &&
        '${permissionTarget['reason'] ?? ''}' != 'read-only-this-version';
    final dedicatedAuthError = _dedicatedErrorKind;
    if (_loading && _data == null && !permissionVisible) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_errorKind != null && _data == null && !permissionVisible && dedicatedAuthError == null) {
      return _CenterError(
        key: const ValueKey('dsh-agent-error'),
        title: _dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑的 DSH 版本不支持 Agent 预设', 'This DSH version does not support Agent presets')),
        hint: _dshErrorHint(_errorKind!),
        onRetry: _dshRetryable(_errorKind!) ? _load : null,
      );
    }
    final data = _data ?? const <String, dynamic>{};
    final available = data['available'] == true;
    final canRead = data['canRead'] == true;
    final rawRows = data['presets'];
    final rows = rawRows is List ? rawRows.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : const <Map<String, dynamic>>[];
    final builtin = rows.where((p) => p['builtin'] == true).toList();
    final custom = rows.where((p) => p['builtin'] != true).toList();
    final canSetDefault = _canSetDefault;
    final pending = _pendingChoiceId;
    final canRetryPending = pending != null && _choiceAvailable(pending);
    final canSetPermission = _canSetPermission;
    final pendingPermission = _pendingPermissionChoiceId;
    final canRetryPermission =
        pendingPermission != null && _permissionChoiceAvailable(pendingPermission);
    final creatorAvailable = _creatorAvailable;
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        key: const PageStorageKey<String>('dsh-settings-agent-presets'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          _PageHeading(
            title: L10n.t('Agent 预设', 'Agent presets'),
            description: L10n.t('选择新会话的默认 Agent 模式。', 'Choose the default agent mode for new sessions.'),
          ),
          if (_staleKind != null) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-agent-stale'),
              text: _dshStaleText(_staleKind!),
              icon: Icons.cloud_off_outlined,
            ),
          ],
          if (dedicatedAuthError != null) ...[
            const SizedBox(height: 8),
            _DedicatedMessageBanner(
              key: const ValueKey('dsh-agent-dedicated-auth'),
              error: true,
              text: dedicatedAuthError == 'auth'
                  ? L10n.t(
                      '专用写入口鉴权失败（401），请重新扫码连接后再试；当前不显示写入控件。',
                      'Dedicated write endpoint authentication failed (401); reconnect from the QR code. Write controls are hidden.',
                    )
                  : L10n.t(
                      '专用写入口无权限（403），请检查当前连接权限；当前不显示写入控件。',
                      'This connection is not allowed to use the dedicated write endpoint (403); write controls are hidden.',
                    ),
            ),
          ],
          if (_data == null && _errorKind != null) ...[
            const SizedBox(height: 8),
            _DedicatedMessageBanner(
              key: const ValueKey('dsh-agent-roster-error'),
              error: true,
              text: '${_dshErrorTitle(_errorKind!, unsupported: L10n.t('当前电脑的 DSH 版本不支持 Agent 预设', 'This DSH version does not support Agent presets'))}：${_dshErrorHint(_errorKind!)}',
            ),
          ],
          if (data['truncated'] == true) ...[
            const SizedBox(height: 8),
            _CenterBanner(
              key: const ValueKey('dsh-agent-presets-truncated'),
              text: L10n.t('部分预设未显示，请到电脑端查看完整列表。', 'Some presets are hidden; view the full list on the computer.'),
              icon: Icons.info_outline,
            ),
          ],
          const SizedBox(height: 10),
          _CenterBanner(
            text: canSetDefault || canSetPermission || creatorAvailable
                ? L10n.t('可在手机上按证明设置默认 Agent 预设或默认权限预设；Creator 仅新建会话草稿，不自动发送、不改默认；组合配置请在电脑端操作。', 'Set the default agent preset or default permission preset on this phone when proven; Creator only opens a new-session draft and never sends automatically or changes defaults; edit compositions on the computer.')
                : L10n.t('当前版本暂不支持在手机上修改默认预设；请在电脑端选择。', 'Changing the default preset on the phone is not supported in this version; select it on the computer.'),
            icon: canSetDefault || canSetPermission
                ? Icons.radio_button_checked_outlined
                : Icons.desktop_windows_outlined,
          ),
          if (creatorAvailable)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton.icon(
                  key: const ValueKey('dsh-agent-creator-draft'),
                  onPressed: _busy || _unknown ? null : _openCreatorDraft,
                  icon: const Icon(Icons.auto_awesome_outlined, size: 18),
                  label: Text(
                    L10n.t(
                      '用 Creator 新建会话草稿',
                      'New Creator session draft',
                    ),
                  ),
                ),
              ),
            ),
          if (_actionError != null) _DedicatedMessageBanner(text: _actionError!, error: true),
          if (_actionNotice != null) _DedicatedMessageBanner(text: _actionNotice!),
          if (_unknown)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton.icon(
                  key: const ValueKey('dsh-agent-refresh-status'),
                  onPressed: _busy ? null : _refreshUnknown,
                  icon: const Icon(Icons.refresh, size: 18),
                  label: Text(L10n.t('刷新状态', 'Refresh status')),
                ),
              ),
            ),
          if (canRetryPending)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton.icon(
                  key: const ValueKey('dsh-agent-retry-default'),
                  onPressed: _busy || _unknown ? null : () => _setDefault(pending),
                  icon: const Icon(Icons.replay, size: 18),
                  label: Text(L10n.t('重新确认设为默认', 'Confirm default again')),
                ),
              ),
            ),
          if (canRetryPermission)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton.icon(
                  key: const ValueKey('dsh-permission-retry-default'),
                  onPressed: _busy || _unknown
                      ? null
                      : () => _setPermissionDefault(pendingPermission),
                  icon: const Icon(Icons.replay, size: 18),
                  label: Text(
                    L10n.t(
                      '重新确认默认权限预设',
                      'Confirm permission default again',
                    ),
                  ),
                ),
              ),
            ),
          const SizedBox(height: 6),
          if (!canSetDefault &&
              _agentTarget != null &&
              '${_agentTarget?['reason'] ?? ''}'.isNotEmpty &&
              '${_agentTarget?['reason'] ?? ''}' != 'read-only-this-version')
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 2, 16, 4),
              child: Text(
                _readOnlyAgentReason(_agentTarget),
                key: const ValueKey('dsh-agent-default-readonly'),
                style: TextStyle(
                  fontSize: 11.5,
                  height: 1.4,
                  color: DshColors.ink2(context),
                ),
              ),
            ),
          if (permissionVisible) ...[
            if (widget.onPermissionCardBuilt != null)
              Builder(builder: (innerContext) {
                WidgetsBinding.instance.addPostFrameCallback((_) => widget.onPermissionCardBuilt?.call());
                return _buildPermissionCard(innerContext, permissionTarget);
              })
            else
              _buildPermissionCard(context, permissionTarget),
          ],
          if (_data == null && _errorKind != null)
            const SizedBox.shrink()
          else if (!available) ...[
            const SizedBox(height: 24),
            _CenterEmpty(
              key: const ValueKey('dsh-agent-unavailable'),
              icon: Icons.smart_toy_outlined,
              title: L10n.t('当前电脑不支持查看 Agent 预设', 'This computer does not support viewing Agent presets'),
              hint: L10n.t(
                '电脑端可能未提供预设清单；请在电脑端 DSH 插件页更新 dsh-mobile-remote 或升级 DSH。',
                'The desktop may not expose a preset roster; update dsh-mobile-remote on the desktop DSH Plugins page or upgrade DSH.',
              ),
            ),
          ] else if (rows.isEmpty) ...[
            const SizedBox(height: 24),
            _CenterEmpty(
              key: const ValueKey('dsh-agent-empty'),
              icon: Icons.smart_toy_outlined,
              title: L10n.t('电脑端没有可用的 Agent 预设', 'No Agent presets are available on the computer'),
              hint: L10n.t('请在电脑端检查预设配置。', 'Check the preset configuration on the computer.'),
            ),
          ] else ...[
            if (builtin.isNotEmpty) ...[
              _GroupTitle(L10n.t('内置', 'Built-in')),
              for (final preset in builtin) _buildPresetCard(context, preset, canRead),
            ],
            if (custom.isNotEmpty) ...[
              _GroupTitle(L10n.t('自定义', 'Custom')),
              for (final preset in custom) _buildPresetCard(context, preset, canRead),
            ],
          ],
          const SizedBox(height: 14),
          Text(
            canSetDefault || canSetPermission || creatorAvailable
                ? L10n.t('默认预设仅影响之后新建的会话；Creator 草稿不会自动发送或改默认；组合配置修改请在电脑端操作。', 'Defaults affect newly created sessions only; a Creator draft never sends automatically or changes defaults; edit compositions on the computer.')
                : L10n.t('只读：设为默认与组合配置修改请在电脑端完成；手机端仅查看。', 'Read-only: set the default and edit compositions on the computer; this phone only views them.'),
            style: TextStyle(fontSize: 11.5, height: 1.45, color: DshColors.ink2(context)),
          ),
        ],
      ),
    );
  }

  Widget _buildPermissionCard(
    BuildContext context,
    Map<String, dynamic> permissionTarget,
  ) {
    final canSetPermission = _canSetPermission;
    final effective = _effectivePermissionId();
    final stored = _storedPermissionId();
    final storedNote = stored != null
        ? L10n.t(
            '已存：$stored（生效：$effective）',
            'Stored: $stored (effective: $effective)',
          )
        : '';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _GroupTitle(L10n.t('默认权限预设', 'Default permission preset')),
        KeyedSubtree(
          key: widget.permissionKey,
          child: _CenterCard(
          key: const ValueKey('dsh-permission-default-card'),
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 6),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    L10n.t(
                      '当前生效：${effective.isEmpty ? '未知' : effective}',
                      'Current effective: ${effective.isEmpty ? 'unknown' : effective}',
                    ),
                    style: const TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  if (storedNote.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(
                      storedNote,
                      key: const ValueKey('dsh-permission-stored-vs-effective'),
                      style: TextStyle(
                        fontSize: 11.5,
                        color: DshColors.ink2(context),
                      ),
                    ),
                  ],
                  const SizedBox(height: 2),
                  Text(
                    L10n.t(
                      '权限默认预设与 Agent 默认预设分开确认、校验版本并记录修改；仅影响之后新建的会话。',
                      'The permission default is confirmed, revision-checked, and audited separately from the agent default; it affects new sessions only.',
                    ),
                    style: TextStyle(
                      fontSize: 11.5,
                      height: 1.4,
                      color: DshColors.ink2(context),
                    ),
                  ),
                  if (!canSetPermission) ...[
                    const SizedBox(height: 4),
                    Text(
                      _readOnlyPermissionReason(permissionTarget),
                      key: const ValueKey('dsh-permission-default-readonly'),
                      style: TextStyle(
                        fontSize: 11.5,
                        color: DshColors.ink2(context),
                      ),
                    ),
                  ],
                ],
              ),
            ),
            if (canSetPermission)
              for (final choice in _permissionChoices())
                Padding(
                  padding: const EdgeInsets.fromLTRB(12, 2, 12, 6),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '${choice['label'] ?? choice['choiceId']}',
                        style: const TextStyle(fontSize: 13),
                      ),
                      const SizedBox(height: 1),
                      Text(
                        '${L10n.t('沙箱', 'Sandbox')}${_permissionColon()}${_permissionSandboxLabel('${choice['sandbox'] ?? ''}')} · ${L10n.t('审批', 'Approval')}${_permissionColon()}${_permissionApprovalLabel('${choice['approval'] ?? ''}')}',
                        style: TextStyle(
                          fontSize: 11.5,
                          color: DshColors.ink2(context),
                        ),
                      ),
                      if ('${choice['description'] ?? ''}'.isNotEmpty)
                        Text(
                          '${choice['description']}',
                          style: TextStyle(
                            fontSize: 11,
                            height: 1.35,
                            color: DshColors.ink3(context),
                          ),
                        ),
                      const SizedBox(height: 4),
                      OutlinedButton(
                        key: ValueKey(
                          'dsh-permission-set-${choice['choiceId']}',
                        ),
                        onPressed: _busy ||
                                _unknown ||
                                !_permissionChoiceAvailable(
                                  '${choice['choiceId'] ?? ''}',
                                )
                            ? null
                            : () => _setPermissionDefault(
                                '${choice['choiceId'] ?? ''}',
                              ),
                        child: Text(
                          '${choice['choiceId']}' == effective
                              ? L10n.t('当前默认', 'Current default')
                              : L10n.t('设为默认', 'Set default'),
                        ),
                      ),
                    ],
                  ),
                ),
          ],
        ),
        ),
        const SizedBox(height: 8),
      ],
    );
  }

  Widget _buildPresetCard(
    BuildContext context,
    Map<String, dynamic> preset,
    bool canRead,
  ) {
    final id = '${preset['id'] ?? ''}';
    final name = '${preset['name'] ?? id}';
    final description = '${preset['description'] ?? ''}';
    final isDefault =
        preset['isDefault'] == true ||
        (_dedicated != null && _effectiveDefaultId() == id);
    final broken = preset['broken'] == true;
    final canSet = _choiceAvailable(id);
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: _CenterCard(
        key: ValueKey('dsh-agent-card-$id'),
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                name,
                style: TextStyle(
                  fontSize: 14,
                  fontWeight: FontWeight.w600,
                  color: DshColors.ink(context),
                ),
              ),
              if (isDefault) _Pill(L10n.t('默认', 'Default'), strong: true),
              if (broken)
                _Pill(L10n.t('异常', 'Broken'), color: DshColors.danger(context)),
            ],
          ),
          if (description.isNotEmpty) ...[
            const SizedBox(height: 4),
            Text(
              description,
              style: TextStyle(
                fontSize: 12,
                height: 1.4,
                color: DshColors.ink2(context),
              ),
            ),
          ],
          const SizedBox(height: 4),
          Wrap(
            spacing: 4,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              if (canRead)
                TextButton(
                  key: ValueKey('dsh-agent-view-$id'),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => DshAgentPresetCompositionScreen(
                        source: widget.source,
                        presetId: id,
                        presetName: name,
                      ),
                    ),
                  ),
                  child: Text(L10n.t('查看配置', 'View composition')),
                )
              else
                Text(
                  L10n.t(
                    '此电脑不支持查看组合配置',
                    'Composition viewer is not available on this computer',
                  ),
                  style: TextStyle(
                    fontSize: 11.5,
                    color: DshColors.ink2(context),
                  ),
                ),
              if (canSet)
                TextButton(
                  key: ValueKey('dsh-agent-set-default-$id'),
                  onPressed: _busy || _unknown ? null : () => _setDefault(id),
                  child: Text(L10n.t('设为默认', 'Set as default')),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class DshAgentPresetCompositionScreen extends StatefulWidget {
  final DshSettingsCenterDataSource source;
  final String presetId;
  final String presetName;
  const DshAgentPresetCompositionScreen({
    super.key,
    required this.source,
    required this.presetId,
    required this.presetName,
  });
  @override
  State<DshAgentPresetCompositionScreen> createState() => _DshAgentPresetCompositionScreenState();
}

class _DshAgentPresetCompositionScreenState extends State<DshAgentPresetCompositionScreen> {
  Map<String, dynamic>? _data;
  String? _errorKind;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() {
      _loading = _data == null;
      _errorKind = null;
    });
    try {
      final data = await widget.source.fetchAgentPresetComposition(widget.presetId);
      if (!mounted) return;
      setState(() {
        _data = data;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        final kind = _dshErrorKind(e);
        _loading = false;
        _data = null;
        _errorKind = kind;
      });
    }
  }

  Future<void> _copy() async {
    final content = '${_data?['content'] ?? ''}';
    if (content.isEmpty || _data?['truncated'] == true || _data?['copyAllowed'] == false || _data?['broken'] == true) return;
    await Clipboard.setData(ClipboardData(text: content));
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(L10n.t('已复制组合配置', 'Composition copied'))),
    );
  }

  @override
  Widget build(BuildContext context) {
    final data = _data ?? const <String, dynamic>{};
    final content = '${data['content'] ?? ''}';
    final compositionAvailable = data['compositionAvailable'] == true;
    // copyAllowed==false / truncated（含 broken 状态）时不得使用 SelectableText，避免系统选择菜单绕过复制禁用。
    final compositionSelectable = data['truncated'] != true && data['copyAllowed'] != false && data['broken'] != true;
    final title = '${data['name'] ?? widget.presetName}'.trim().isEmpty ? widget.presetName : '${data['name'] ?? widget.presetName}';
    return Scaffold(
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      appBar: AppBar(
        leading: IconButton(
          key: const ValueKey('dsh-agent-composition-back'),
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(
          L10n.t('组合配置 · $title', 'Composition · $title'),
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        actions: [
          IconButton(
            key: const ValueKey('dsh-agent-composition-copy'),
            tooltip: L10n.t('复制配置', 'Copy composition'),
            icon: const Icon(Icons.copy_outlined, size: 20),
            onPressed: compositionAvailable && content.isNotEmpty && data['truncated'] != true && data['copyAllowed'] != false && data['broken'] != true ? _copy : null,
          ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
          : _errorKind != null
              ? _CenterError(
                  key: const ValueKey('dsh-agent-composition-error'),
                  title: _errorKind == 'unsupported'
                      ? L10n.t('此电脑不支持查看预设组合配置', 'The preset composition viewer is not available on this computer')
                      : _errorKind == 'server'
                          ? L10n.t('读取预设配置失败', 'Failed to load the preset composition')
                          : _errorKind == 'preset-not-found'
                              ? L10n.t('预设不存在或已删除', 'Preset not found or deleted')
                              : _dshErrorTitle(_errorKind!),
                  hint: _dshErrorHint(_errorKind!),
                  onRetry: _dshRetryable(_errorKind!) ? _load : null,
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
                  children: [
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        _Pill(L10n.t('只读', 'Read-only')),
                        if (data['truncated'] == true) _Pill(L10n.t('已截断显示', 'Truncated')),
                      ],
                    ),
                    const SizedBox(height: 10),
                    if (data['description'] != null && '${data['description']}'.trim().isNotEmpty) ...[
                      Text('${data['description']}', style: TextStyle(fontSize: 12.5, height: 1.45, color: DshColors.ink2(context))),
                      const SizedBox(height: 8),
                    ],
                    _CenterBanner(
                      text: L10n.t('只读：组合配置由电脑端管理；长行可横向滚动查看。', 'Read-only: compositions are managed on the computer; long lines scroll horizontally.'),
                      icon: Icons.lock_outline,
                    ),
                    const SizedBox(height: 10),
                    if (data['broken'] == true || data['reason'] == 'composition-broken')
                      _CenterEmpty(
                        key: const ValueKey('dsh-agent-composition-broken'),
                        icon: Icons.warning_amber_outlined,
                        title: L10n.t('该预设当前不可用（异常）', 'This preset is currently unavailable (broken)'),
                        hint: L10n.t('组合摘要无法生成；请在电脑端检查该预设。', 'The composition summary cannot be generated; check this preset on the computer.'),
                      )
                    else if (!compositionAvailable)
                      _CenterEmpty(
                        key: const ValueKey('dsh-agent-composition-unavailable'),
                        icon: Icons.code_off_outlined,
                        title: L10n.t('此电脑不支持查看组合配置', 'This computer does not support the composition viewer'),
                        hint: L10n.t('请在电脑端 DSH 设置中查看该预设。', 'View this preset in DSH settings on the computer.'),
                      )
                    else if (data['truncated'] == true) ...[
                      _CenterBanner(
                        key: const ValueKey('dsh-agent-composition-truncated'),
                        text: L10n.t('内容已按 UTF-8 字节截断，复制已禁用；完整组合请在电脑端查看。', 'The content was truncated by UTF-8 bytes and copying is disabled; view the full composition on the computer.'),
                        icon: Icons.info_outline,
                      ),
                      if (data['redactedRows'] is num && (data['redactedRows'] as num) > 0) ...[
                        const SizedBox(height: 8),
                        _CenterBanner(
                          key: const ValueKey('dsh-agent-composition-redacted'),
                          text: L10n.t('部分模块/条目名称无法证明安全，已隐藏。', 'Some module/entry names could not be verified as safe and are hidden.'),
                          icon: Icons.security_outlined,
                        ),
                      ],
                      const SizedBox(height: 8),
                      _buildSummary(context, content, selectable: compositionSelectable),
                    ] else ...[
                      if (data['redactedRows'] is num && (data['redactedRows'] as num) > 0) ...[
                        _CenterBanner(
                          key: const ValueKey('dsh-agent-composition-redacted'),
                          text: L10n.t('部分模块/条目名称无法证明安全，已隐藏。', 'Some module/entry names could not be verified as safe and are hidden.'),
                          icon: Icons.security_outlined,
                        ),
                        const SizedBox(height: 8),
                      ],
                      _buildSummary(context, content, selectable: compositionSelectable),
                    ],
                  ],
                ),
    );
  }

  Widget _buildSummary(BuildContext context, String content, {required bool selectable}) {
    final style = TextStyle(fontSize: 12, height: 1.5, fontFamily: 'monospace', color: DshColors.ink(context));
    final text = content.isEmpty ? L10n.t('（空配置）', '(empty composition)') : content;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: selectable
            ? SelectableText(text, key: const ValueKey('dsh-agent-composition-content'), style: style)
            : Text(text, key: const ValueKey('dsh-agent-composition-content'), softWrap: false, style: style),
      ),
    );
  }
}
