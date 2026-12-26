// #231 / #245 / #246 / #247：宿主设置 v2 发现 + 标量/结构化写入的 App 侧模型。
//
// 安全契约：
//   - 只解析版本化白名单形状；未知 kind / role / owner 形状按 fail-closed 降级；
//   - secret / credential-ref 只保留 configured（true/false/null），永远不保留值、
//     默认值、继承值或来源；
//   - hidden / 业务对象 / 不可读字段丢弃 value/default/inherited/children；
//   - 搜索只匹配标题 / 命名空间 / 字段路径，绝不搜索值、密钥或凭据状态；
//   - 写入仅支持宿主标量叶字段（writable/allowedOps 由宿主权威给出）；prepare/mutate
//     响应严格解析，错误体只保留稳定 code/fieldErrors/latestRevision/view，不猜值。
import 'l10n.dart';

enum HostSettingV2Source { user, inherited, schemaDefault, unknown }

String? hostSettingV2SafePluginId(Object? raw) {
  if (raw is! String) return null;
  final text = raw.trim();
  if (text.isEmpty || text.length > 200) return null;
  // npm 包名白名单：可选 @scope/，仅允许小写字母/数字/._-，最多一个斜杠，禁止 ..、:、//、路径分隔符。
  if (text.contains('..') || text.contains(':') || text.contains('\\')) return null;
  final match = RegExp(r'^(?:@[a-z0-9][a-z0-9._-]{0,63}/)?[a-z0-9][a-z0-9._-]{0,127}$').firstMatch(text);
  return match == null ? null : text;
}

String hostSettingV2AppliesLabel(String applies) => switch (applies) {
  'reportedLive' || 'live' => L10n.t('保存后立即生效（以电脑端为准）', 'Takes effect immediately after saving (computer authoritative)'),
  'reloadPlugin' => L10n.t('保存后需重新加载插件后生效；手机端暂不提供修改，请在电脑端操作', 'Takes effect after reloading the plugin; editing is read-only here, change it on the computer'),
  'restartHost' => L10n.t('保存后需重启电脑端后生效；手机端暂不提供修改，请在电脑端操作', 'Takes effect after restarting the computer host; editing is read-only here, change it on the computer'),
  'reconnect' => L10n.t('保存后需重新连接电脑端后生效；手机端暂不提供修改，请在电脑端操作', 'Takes effect after reconnecting to the computer; editing is read-only here, change it on the computer'),
  _ => L10n.t('生效方式未知；手机端暂不提供修改，请在电脑端操作', 'Effect timing unknown; editing is read-only here, change it on the computer'),
};

bool hostSettingV2AppliesLive(String applies) => applies == 'reportedLive' || applies == 'live';

String hostSettingV2RiskReasonLabel(String code) => switch (code) {
  'thirdPartyUnclassified' => L10n.t('未知第三方设置，按敏感处理', 'Unclassified third-party setting; treated as sensitive'),
  'packageUnverified' => L10n.t('插件来源/包未验证，按敏感处理', 'Plugin package could not be verified; treated as sensitive'),
  'writeIdentityUnproven' => L10n.t('写入身份/归属未能验证，按敏感处理', 'Write identity/ownership could not be verified; treated as sensitive'),
  'secret' => L10n.t('密钥/凭据字段只写不回显，请确认目标字段', 'Secret/credential field is write-only; confirm the target field'),
  'credentialRef' => L10n.t('凭据引用仅按受管映射写入', 'Credential reference writes only through the managed mapping'),
  'unsetOverride' => L10n.t('恢复继承/移除覆盖可能回落到继承或其他来源', 'Restoring inherited/removing the override may fall back to another source'),
  'insecureTransport' => L10n.t('当前为局域网明文传输，可能被窃听', 'Plaintext LAN transport may be eavesdropped'),
  'businessObject' => L10n.t('业务对象设置，按敏感处理', 'Business-object setting; treated as sensitive'),
  'dynamicDictUnclassified' => L10n.t('动态字典未分类，按敏感处理', 'Unclassified dynamic dictionary; treated as sensitive'),
  'hidden' => L10n.t('隐藏设置项，按敏感处理', 'Hidden setting; treated as sensitive'),
  _ => L10n.t('存在未列明的敏感风险，已按敏感处理', 'Unlisted sensitive risk; treated as sensitive'),
};

String hostSettingV2RiskReasonLabels(List<String> reasons) {
  final seen = <String>{};
  final labels = <String>[];
  for (final reason in reasons) {
    final label = hostSettingV2RiskReasonLabel(reason);
    if (seen.add(label)) labels.add(label);
  }
  return labels.join(' · ');
}

String hostSettingV2SourceLabel(HostSettingV2Source source) => switch (source) {
  HostSettingV2Source.user => L10n.t('用户覆盖', 'Overridden'),
  HostSettingV2Source.inherited => L10n.t('组合默认', 'Composed'),
  HostSettingV2Source.schemaDefault => L10n.t('默认值', 'Default'),
  HostSettingV2Source.unknown => L10n.t('未知', 'Unknown'),
};

enum HostSettingV2Filter { all, overridden, delta }

String hostSettingV2FilterLabel(HostSettingV2Filter filter) => switch (filter) {
  HostSettingV2Filter.all => L10n.t('全部', 'All'),
  HostSettingV2Filter.overridden => L10n.t('已覆盖', 'Overridden'),
  HostSettingV2Filter.delta => L10n.t('有覆盖/继承', 'Overridden/inherited'),
};

enum HostSettingV2FieldKind {
  string,
  integer,
  number,
  boolean,
  enumValue,
  object,
  dict,
  array,
  union,
  unsupported,
}

HostSettingV2FieldKind _kindOf(Object? raw) => switch (raw) {
  'string' => HostSettingV2FieldKind.string,
  'integer' => HostSettingV2FieldKind.integer,
  'number' => HostSettingV2FieldKind.number,
  'boolean' => HostSettingV2FieldKind.boolean,
  'enum' => HostSettingV2FieldKind.enumValue,
  'object' => HostSettingV2FieldKind.object,
  'dict' => HostSettingV2FieldKind.dict,
  'array' => HostSettingV2FieldKind.array,
  'union' => HostSettingV2FieldKind.union,
  _ => HostSettingV2FieldKind.unsupported,
};

String hostSettingV2ScalarText(Object? value, {bool emptyAsDash = false}) {
  if (value == null) return 'null';
  if (value is String) {
    if (value.isEmpty) {
      return emptyAsDash ? '—' : L10n.t('（空）', '(empty)');
    }
    return value;
  }
  return '$value';
}

class HostSettingV2Option {
  final Object? value;
  final String label;
  const HostSettingV2Option({required this.value, required this.label});

  static HostSettingV2Option? fromJson(Object? json) {
    if (json is! Map) return null;
    final raw = json['value'];
    if (raw is! String && raw is! num && raw is! bool && raw != null) return null;
    final label = (json['label'] as String?)?.trim() ?? '';
    return HostSettingV2Option(
      value: raw,
      label: label.isNotEmpty ? label : hostSettingV2ScalarText(raw),
    );
  }
}

class HostSettingV2Field {
  final String fieldId;
  final List<String> path;
  final String title;
  final String description;
  final HostSettingV2FieldKind kind;

  /// `plain` / `secret` / `credential-ref` / `unknown`（未知角色按不可读处理）。
  final String role;
  final bool hidden;
  final bool businessObject;
  final bool readable;
  final bool writable;
  final List<String> allowedOps;
  final Map<String, Object?> constraints;
  final Object? value;
  final bool hasValue;
  final Object? defaultValue;
  final bool hasDefaultValue;
  final Object? inheritedValue;
  final bool hasInheritedValue;
  final HostSettingV2Source source;
  final bool? hasUserOverride;
  /// 数组/字典有效值层长度；成员 `present` 表示该展示成员是否存在于有效值。
  final int? length;
  final bool present;
  final String applies;
  final String risk;
  final List<String> riskReasons;
  final String requiresConfirmation;
  final String readOnlyReason;
  final bool? configured;
  final List<HostSettingV2Field> children;
  final HostSettingV2Field? item;
  final List<HostSettingV2Option> options;

  const HostSettingV2Field({
    required this.fieldId,
    required this.path,
    required this.title,
    this.description = '',
    this.kind = HostSettingV2FieldKind.unsupported,
    this.role = 'plain',
    this.hidden = false,
    this.businessObject = false,
    this.readable = false,
    this.writable = false,
    this.allowedOps = const [],
    this.constraints = const {},
    this.value,
    this.hasValue = false,
    this.defaultValue,
    this.hasDefaultValue = false,
    this.inheritedValue,
    this.hasInheritedValue = false,
    this.source = HostSettingV2Source.unknown,
    this.hasUserOverride,
    this.length,
    this.present = true,
    this.applies = 'unknown',
    this.risk = 'sensitive',
    this.riskReasons = const [],
    this.requiresConfirmation = 'strong',
    this.readOnlyReason = 'write-unavailable',
    this.configured,
    this.children = const [],
    this.item,
    this.options = const [],
  });

  /// 只有可读且未被 hidden/业务对象/策略拒绝的 secret 才进入状态分支。
  bool get isSecret =>
      role == 'secret' && readable && !hidden && !businessObject;
  bool get isCredentialRef =>
      role == 'credential-ref' && readable && !hidden && !businessObject;
  bool get isContainer =>
      children.isNotEmpty ||
      item != null ||
      kind == HostSettingV2FieldKind.object ||
      kind == HostSettingV2FieldKind.dict ||
      kind == HostSettingV2FieldKind.array ||
      kind == HostSettingV2FieldKind.union;

  bool get isScalarKind =>
      kind == HostSettingV2FieldKind.string ||
      kind == HostSettingV2FieldKind.integer ||
      kind == HostSettingV2FieldKind.number ||
      kind == HostSettingV2FieldKind.boolean ||
      kind == HostSettingV2FieldKind.enumValue;

  /// 只有宿主标量可写字段才显示编辑控件；复杂字段/密钥/只读占位保持只读。
  bool get isEditableScalar =>
      writable &&
      readable &&
      !hidden &&
      !businessObject &&
      role == 'plain' &&
      isScalarKind &&
      allowedOps.contains('set');

  bool get canSet => isEditableScalar && allowedOps.contains('set');
  bool get canUnset => isEditableScalar && allowedOps.contains('unset');

  /// T9：可写的结构化集合（array/dict）由宿主给出完整安全子树授权；只允许整体 set。
  bool get isEditableCollection =>
      writable &&
      readable &&
      !hidden &&
      !businessObject &&
      role == 'plain' &&
      (kind == HostSettingV2FieldKind.array || kind == HostSettingV2FieldKind.dict) &&
      allowedOps.contains('set');

  /// union 分支选择（宿主以 enum 投影 const 分支；若结构化 union 提供 options 也可选择）。
  bool get isEditableUnion =>
      writable &&
      readable &&
      !hidden &&
      !businessObject &&
      role == 'plain' &&
      kind == HostSettingV2FieldKind.union &&
      options.isNotEmpty &&
      allowedOps.contains('set');

  String get displayTitle {
    if (title.isNotEmpty) return title;
    if (path.isNotEmpty) return path.last;
    return L10n.t('设置项', 'Setting');
  }

  String get pathLabel => path.join('.');

  String get sourceLabel => hostSettingV2SourceLabel(source);

  String get configuredLabel {
    if (configured == true) {
      return isCredentialRef
          ? L10n.t('已配置', 'Configured')
          : L10n.t('已设置', 'Set');
    }
    if (configured == false) {
      return isCredentialRef
          ? L10n.t('未配置', 'Not configured')
          : L10n.t('未设置', 'Not set');
    }
    return L10n.t('未知', 'Unknown');
  }

  String get readOnlyLabel => switch (readOnlyReason) {
    'hidden' => L10n.t('仅电脑端可改', 'Desktop only'),
    'business-object' => L10n.t('业务对象 · 电脑端专用', 'Business object · desktop only'),
    'policy-denied' => L10n.t('敏感策略 · 不可读', 'Restricted by policy'),
    'desktop-page' => L10n.t('电脑端页面 · 不可写', 'Desktop page · read-only'),
    'special-entry' => L10n.t('专用入口 · 不可写', 'Special entry · read-only'),
    'projection-incomplete' => L10n.t('投影不完整 · 不可写', 'Incomplete projection · read-only'),
    'unsupported-shape' => L10n.t('暂不支持在手机上修改', 'Not supported on phone yet'),
    'dedicated-page' => L10n.t('由专用页面管理', 'Managed by a dedicated page'),
    _ => L10n.t('只读', 'Read-only'),
  };

  /// 只读展示值；无值时返回 `—`（不把缺失渲染成关闭/空/false）。
  String get displayValue {
    if (!hasValue) return '—';
    return hostSettingV2ScalarText(value, emptyAsDash: true);
  }

  String? get displayDefaultValue {
    if (!hasDefaultValue) return null;
    return hostSettingV2ScalarText(defaultValue);
  }

  String? get displayInheritedValue {
    if (!hasInheritedValue) return null;
    return hostSettingV2ScalarText(inheritedValue);
  }

  /// 搜索只匹配标题 / 命名空间 / 字段路径；值、默认、密钥状态不参与。
  bool matchesQuery(String query, {required String ns, String namespaceTitle = ''}) {
    if (query.isEmpty) return true;
    final needle = query.toLowerCase();
    if (displayTitle.toLowerCase().contains(needle) ||
        title.toLowerCase().contains(needle) ||
        pathLabel.toLowerCase().contains(needle) ||
        ns.toLowerCase().contains(needle) ||
        namespaceTitle.toLowerCase().contains(needle)) {
      return true;
    }
    for (final child in children) {
      if (child.matchesQuery(query, ns: ns, namespaceTitle: namespaceTitle)) {
        return true;
      }
    }
    return false;
  }

  bool get _selfMatchesFilterOverridden =>
      hasUserOverride == true || source == HostSettingV2Source.user;
  bool get _selfMatchesFilterDelta =>
      hasUserOverride == true ||
      source == HostSettingV2Source.user ||
      source == HostSettingV2Source.inherited;

  bool matchesFilter(HostSettingV2Filter filter) {
    if (filter == HostSettingV2Filter.all) return true;
    final self = filter == HostSettingV2Filter.overridden
        ? _selfMatchesFilterOverridden
        : _selfMatchesFilterDelta;
    if (self) return true;
    for (final child in children) {
      if (child.matchesFilter(filter)) return true;
    }
    return false;
  }

  /// 解析一条字段；形状不合法返回 null（调用方丢弃，不猜）。
  static HostSettingV2Field? fromJson(Object? json) {
    final budget = [600];
    return _fromJson(json, 0, budget);
  }

  static Object? _safeScalar(Object? raw) {
    if (raw == null || raw is bool || raw is num || raw is String) return raw;
    return null;
  }

  static bool _isScalar(Object? raw) =>
      raw == null || raw is bool || raw is num || raw is String;

  static HostSettingV2Field? _fromJson(Object? json, int depth, List<int> budget) {
    if (json is! Map || depth > 24 || budget[0] <= 0) return null;
    budget[0] -= 1;
    final fieldId = (json['fieldId'] as String?)?.trim() ?? '';
    if (fieldId.isEmpty) return null;
    final rawPath = json['path'];
    if (rawPath is! List || rawPath.isEmpty || rawPath.length > 32) return null;
    final path = <String>[];
    for (final seg in rawPath) {
      if (seg is! String || seg.isEmpty || seg.length > 200) return null;
      path.add(seg);
    }
    final rawRole = (json['role'] as String?)?.trim() ?? 'plain';
    final role = switch (rawRole) {
      '' || 'plain' => 'plain',
      'secret' => 'secret',
      'credential-ref' => 'credential-ref',
      _ => 'unknown',
    };
    final kind = _kindOf(json['kind']);
    final hidden = json['hidden'] == true;
    final businessObject = json['businessObject'] == true;
    final readable = json['readable'] == true && role != 'unknown';
    final writable = json['writable'] == true;
    final allowedOps = <String>[
      for (final op in json['allowedOps'] as List? ?? const [])
        if (op is String) op,
    ];
    final rawConstraints = json['constraints'];
    final constraints = <String, Object?>{};
    if (rawConstraints is Map) {
      for (final entry in rawConstraints.entries) {
        final key = entry.key;
        final val = entry.value;
        if (key is String && (val is num || val is bool || val is String)) {
          constraints[key] = val;
        }
      }
    }
    final rawOptions = json['options'];
    final options = <HostSettingV2Option>[];
    if ((kind == HostSettingV2FieldKind.enumValue || kind == HostSettingV2FieldKind.union) && rawOptions is List) {
      for (final raw in rawOptions) {
        final option = HostSettingV2Option.fromJson(raw);
        if (option != null) options.add(option);
      }
    }
    final title = (json['title'] as String?)?.trim() ?? '';
    final description = (json['description'] as String?)?.trim() ?? '';
    final applies = (json['applies'] as String?)?.trim() ?? 'unknown';
    final riskRaw = (json['risk'] as String?)?.trim() ?? '';
    final risk = const {'normal', 'sensitive', 'blocked'}.contains(riskRaw)
        ? riskRaw
        : 'sensitive';
    final riskReasons = <String>[
      for (final reason in json['riskReasons'] as List? ?? const [])
        if (reason is String) reason,
    ];
    final requiresConfirmationRaw =
        (json['requiresConfirmation'] as String?)?.trim() ?? '';
    final requiresConfirmation =
        requiresConfirmationRaw == 'normal' && risk == 'normal'
            ? 'normal'
            : 'strong';
    final readOnlyReason = (json['readOnlyReason'] as String?)?.trim() ?? '';

    // 先判 hidden / 业务对象 / 不可读 / 未知角色 / 不支持形状，再进入
    // secret/credential-ref 状态分支；不可用节点清空 description/configured/值，
    // 保留 hidden/businessObject/readable 标志，防止宿主元数据借状态分支泄漏。
    final unavailable = hidden ||
        businessObject ||
        !readable ||
        role == 'unknown' ||
        kind == HostSettingV2FieldKind.unsupported;

    // 可用的 secret / credential-ref：只给配置状态，不保留任何值/默认/继承/描述。
    if ((role == 'secret' || role == 'credential-ref') && !unavailable) {
      return HostSettingV2Field(
        fieldId: fieldId,
        path: path,
        title: title,
        description: '',
        kind: kind == HostSettingV2FieldKind.unsupported
            ? HostSettingV2FieldKind.string
            : kind,
        role: role,
        hidden: false,
        businessObject: false,
        readable: true,
        writable: writable,
        allowedOps: allowedOps,
        applies: applies,
        risk: 'sensitive',
        riskReasons: riskReasons,
        requiresConfirmation: 'strong',
        readOnlyReason: readOnlyReason.isEmpty ? 'write-unavailable' : readOnlyReason,
        configured: json['configured'] is bool ? json['configured'] as bool : null,
      );
    }

    final mustClear = unavailable || role != 'plain';
    final isLeaf = kind == HostSettingV2FieldKind.string ||
        kind == HostSettingV2FieldKind.integer ||
        kind == HostSettingV2FieldKind.number ||
        kind == HostSettingV2FieldKind.boolean ||
        kind == HostSettingV2FieldKind.enumValue;

    Object? value;
    var hasValue = false;
    Object? defaultValue;
    var hasDefaultValue = false;
    Object? inheritedValue;
    var hasInheritedValue = false;
    if (!mustClear && isLeaf) {
      if (json.containsKey('value') && _isScalar(json['value'])) {
        value = _safeScalar(json['value']);
        hasValue = true;
      }
      if (json.containsKey('defaultValue') && _isScalar(json['defaultValue'])) {
        defaultValue = _safeScalar(json['defaultValue']);
        hasDefaultValue = true;
      }
      if (json.containsKey('inheritedValue') && _isScalar(json['inheritedValue'])) {
        inheritedValue = _safeScalar(json['inheritedValue']);
        hasInheritedValue = true;
      }
    }
    final source = mustClear
        ? HostSettingV2Source.unknown
        : switch (json['source']) {
            'user' => HostSettingV2Source.user,
            'inherited' => HostSettingV2Source.inherited,
            'default' => HostSettingV2Source.schemaDefault,
            _ => HostSettingV2Source.unknown,
          };
    final hasUserOverride =
        !mustClear && json['hasUserOverride'] is bool
            ? json['hasUserOverride'] as bool
            : null;
    final length = !mustClear && json['length'] is int && (json['length'] as int) >= 0
        ? json['length'] as int
        : null;
    final present = json['present'] is bool ? json['present'] as bool : true;

    var children = const <HostSettingV2Field>[];
    if (!mustClear && json['children'] is List) {
      final parsed = <HostSettingV2Field>[];
      for (final raw in json['children'] as List) {
        final child = _fromJson(raw, depth + 1, budget);
        if (child != null) parsed.add(child);
      }
      children = parsed;
    }
    HostSettingV2Field? item;
    if (!mustClear && isLeaf == false && json['item'] is Map) {
      item = _fromJson(json['item'], depth + 1, budget);
    }

    return HostSettingV2Field(
      fieldId: fieldId,
      path: path,
      title: title,
      description: mustClear ? '' : description,
      kind: kind,
      role: role,
      hidden: hidden,
      businessObject: businessObject,
      readable: mustClear ? false : readable,
      writable: mustClear ? false : writable,
      allowedOps: allowedOps,
      constraints: constraints,
      value: value,
      hasValue: hasValue,
      defaultValue: defaultValue,
      hasDefaultValue: hasDefaultValue,
      inheritedValue: inheritedValue,
      hasInheritedValue: hasInheritedValue,
      source: source,
      hasUserOverride: hasUserOverride,
      length: length,
      present: present,
      applies: applies,
      risk: risk,
      riskReasons: riskReasons,
      requiresConfirmation: requiresConfirmation,
      readOnlyReason: readOnlyReason.isEmpty ? 'write-unavailable' : readOnlyReason,
      children: children,
      item: item,
      options: mustClear ? const [] : options,
    );
  }
}

class HostSettingV2Capabilities {
  final bool valid;
  final int contractVersion;
  final String epoch;
  final int policyVersion;
  final bool dynamicRead;
  final bool scalarWrite;
  final bool structuredWrite;
  final bool secretWrite;
  final bool credentialWrite;
  final bool secretWriteOptedIn;
  final bool secretWriteSecureTransport;
  final String secretWriteTransport;
  final bool credentialWriteOptedIn;
  final bool credentialWriteSecureTransport;
  final String credentialWriteTransport;
  final bool auditRead;
  final Map<String, String> reasons;
  final int maxOps;
  final int maxBodyBytes;
  final int maxDepth;
  final String dshVersion;
  final String pluginVersion;

  const HostSettingV2Capabilities({
    this.valid = false,
    this.contractVersion = 0,
    this.epoch = '',
    this.policyVersion = 0,
    this.dynamicRead = false,
    this.scalarWrite = false,
    this.structuredWrite = false,
    this.secretWrite = false,
    this.credentialWrite = false,
    this.secretWriteOptedIn = false,
    this.secretWriteSecureTransport = false,
    this.secretWriteTransport = '',
    this.credentialWriteOptedIn = false,
    this.credentialWriteSecureTransport = false,
    this.credentialWriteTransport = '',
    this.auditRead = false,
    this.reasons = const {},
    this.maxOps = 64,
    this.maxBodyBytes = 65536,
    this.maxDepth = 12,
    this.dshVersion = '',
    this.pluginVersion = '',
  });

  bool get anyWrite =>
      scalarWrite || structuredWrite || secretWrite || credentialWrite;

  String get dynamicReadReason => reasons['dynamicRead'] ?? '';
  String get scalarWriteReason => reasons['scalarWrite'] ?? '';
  String get structuredWriteReason => reasons['structuredWrite'] ?? scalarWriteReason;
  String get secretWriteReason => reasons['secretWrite'] ?? '';
  String get credentialWriteReason => reasons['credentialWrite'] ?? '';
  bool get insecureSecretOptIn =>
      (secretWrite || credentialWrite) &&
      (secretWriteOptedIn || credentialWriteOptedIn) &&
      !(secretWriteSecureTransport && credentialWriteSecureTransport);

  factory HostSettingV2Capabilities.fromJson(Object? json) {
    if (json is! Map) return const HostSettingV2Capabilities();
    final contractVersion = (json['contractVersion'] as num?)?.toInt() ?? 0;
    if (json['ok'] != true || contractVersion != 2) {
      return HostSettingV2Capabilities(contractVersion: contractVersion);
    }
    final epoch = (json['epoch'] as String?)?.trim() ?? '';
    if (epoch.isEmpty) return HostSettingV2Capabilities(contractVersion: contractVersion);
    final features = json['features'];
    if (features is! Map) return HostSettingV2Capabilities(contractVersion: contractVersion);
    bool feature(String key) => features[key] == true;
    final rawReasons = json['reasons'];
    final reasons = <String, String>{};
    if (rawReasons is Map) {
      for (final entry in rawReasons.entries) {
        if (entry.key is String && entry.value is String) {
          reasons[entry.key as String] = entry.value as String;
        }
      }
    }
    final limits = json['limits'];
    final host = json['host'];
    Map<Object?, Object?> mapOf(Object? value) =>
        value is Map ? value : const <Object?, Object?>{};
    final secretMeta = mapOf(json['secretWrite']);
    final credentialMeta = mapOf(json['credentialWrite']);
    bool metaFlag(Map<Object?, Object?> map, String key, bool fallback) {
      final value = map[key];
      return value is bool ? value : fallback;
    }
    String metaText(Map<Object?, Object?> map, String key) {
      final value = map[key];
      return value is String ? value : '';
    }
    int limitOf(String key, int fallback) {
      if (limits is! Map) return fallback;
      final value = limits[key];
      return value is num && value >= 0 ? value.toInt() : fallback;
    }
    return HostSettingV2Capabilities(
      valid: true,
      contractVersion: contractVersion,
      epoch: epoch,
      policyVersion: (json['policyVersion'] as num?)?.toInt() ?? 0,
      dynamicRead: feature('dynamicRead'),
      scalarWrite: feature('scalarWrite'),
      structuredWrite: feature('structuredWrite'),
      secretWrite: feature('secretWrite'),
      credentialWrite: feature('credentialWrite'),
      secretWriteOptedIn: metaFlag(secretMeta, 'optedIn', false),
      secretWriteSecureTransport: metaFlag(secretMeta, 'secureTransport', false),
      secretWriteTransport: metaText(secretMeta, 'transport'),
      credentialWriteOptedIn: metaFlag(credentialMeta, 'optedIn', false),
      credentialWriteSecureTransport: metaFlag(credentialMeta, 'secureTransport', false),
      credentialWriteTransport: metaText(credentialMeta, 'transport'),
      auditRead: feature('auditRead'),
      reasons: reasons,
      maxOps: limitOf('maxOps', 64),
      maxBodyBytes: limitOf('maxBodyBytes', 65536),
      maxDepth: limitOf('maxDepth', 12),
      dshVersion: host is Map ? (host['dshVersion'] as String?)?.trim() ?? '' : '',
      pluginVersion: host is Map ? (host['pluginVersion'] as String?)?.trim() ?? '' : '',
    );
  }
}

class HostSettingV2Namespace {
  final String ns;
  final String title;
  final int? revision;
  final bool autoGenerate;
  final String applies;
  final String editor;
  final String desktopUi;
  final bool builtin;
  final String pluginId;
  final bool? writable;
  final String readOnlyReason;
  final int fieldCount;
  final int overrideCount;
  final int deltaCount;

  const HostSettingV2Namespace({
    required this.ns,
    required this.title,
    this.revision,
    this.autoGenerate = false,
    this.applies = 'unknown',
    this.editor = 'dynamic',
    this.desktopUi = 'unknown',
    this.builtin = false,
    this.pluginId = '',
    this.writable,
    this.readOnlyReason = '',
    this.fieldCount = 0,
    this.overrideCount = 0,
    this.deltaCount = 0,
  });

  bool get isDedicated => editor == 'dedicated';
  bool get isDesktopKnown => desktopUi == 'known';
  bool get hasError =>
      readOnlyReason.isNotEmpty && readOnlyReason != 'dedicated-page';
  String get displayTitle => title.isNotEmpty ? title : ns;

  static HostSettingV2Namespace? fromJson(Object? json) {
    if (json is! Map) return null;
    final ns = (json['ns'] as String?)?.trim() ?? '';
    if (ns.isEmpty) return null;
    final rawEditor = (json['editor'] as String?)?.trim() ?? '';
    final editor = const {'dynamic', 'dedicated', 'desktop'}.contains(rawEditor)
        ? rawEditor
        : 'dynamic';
    final rawDesktopUi = (json['desktopUi'] as String?)?.trim() ?? '';
    final desktopUi = rawDesktopUi == 'known' ? 'known' : 'unknown';
    final rawRevision = json['revision'];
    return HostSettingV2Namespace(
      ns: ns,
      title: (json['title'] as String?)?.trim() ?? '',
      revision: rawRevision is num && rawRevision >= 0 ? rawRevision.toInt() : null,
      autoGenerate: json['autoGenerate'] == true,
      applies: (json['applies'] as String?)?.trim() ?? 'unknown',
      editor: editor,
      desktopUi: desktopUi,
      builtin: json['builtin'] == true,
      pluginId: hostSettingV2SafePluginId(json['pluginId'] ?? json['plugin']) ?? '',
      writable: json['writable'] is bool ? json['writable'] as bool : null,
      readOnlyReason: (json['readOnlyReason'] as String?)?.trim() ?? '',
      fieldCount: (json['fieldCount'] as num?)?.toInt() ?? 0,
      overrideCount: (json['overrideCount'] as num?)?.toInt() ?? 0,
      deltaCount: (json['deltaCount'] as num?)?.toInt() ?? 0,
    );
  }

  bool matchesQuery(String query) {
    if (query.isEmpty) return true;
    final needle = query.toLowerCase();
    return displayTitle.toLowerCase().contains(needle) ||
        ns.toLowerCase().contains(needle);
  }

  bool matchesFilter(HostSettingV2Filter filter) => switch (filter) {
    HostSettingV2Filter.all => true,
    HostSettingV2Filter.overridden => overrideCount > 0,
    HostSettingV2Filter.delta => deltaCount > 0,
  };
}

class HostSettingV2Page {
  final String epoch;
  final String generatedAt;
  final List<HostSettingV2Namespace> items;
  final String? nextCursor;
  const HostSettingV2Page({
    required this.epoch,
    this.generatedAt = '',
    this.items = const [],
    this.nextCursor,
  });

  factory HostSettingV2Page.fromJson(Object? json) {
    if (json is! Map || json['ok'] != true) {
      throw const FormatException('invalid-namespaces-response');
    }
    if ((json['contractVersion'] as num?)?.toInt() != 2) {
      throw const FormatException('unsupported-contract-version');
    }
    final epoch = (json['epoch'] as String?)?.trim() ?? '';
    if (epoch.isEmpty) throw const FormatException('invalid-namespaces-response');
    final rawItems = json['items'];
    if (rawItems is! List) throw const FormatException('invalid-namespaces-response');
    final items = <HostSettingV2Namespace>[];
    for (final raw in rawItems) {
      final ns = HostSettingV2Namespace.fromJson(raw);
      if (ns != null) items.add(ns);
    }
    final cursor = json['nextCursor'];
    return HostSettingV2Page(
      epoch: epoch,
      generatedAt: (json['generatedAt'] as String?)?.trim() ?? '',
      items: items,
      nextCursor: cursor is String && cursor.isNotEmpty ? cursor : null,
    );
  }
}

class HostSettingV2View {
  final String epoch;
  final int policyVersion;
  final String ns;
  final String title;
  final int? revision;
  final bool autoGenerate;
  final String applies;
  final String editor;
  final String desktopUi;
  final bool builtin;
  final String pluginId;
  /// 投影完整性诊断，不是写授权；本切片不消费它开启任何写入口。
  final bool complete;
  final String readOnlyReason;
  final List<HostSettingV2Field> fields;

  const HostSettingV2View({
    required this.epoch,
    required this.policyVersion,
    required this.ns,
    required this.title,
    this.revision,
    this.autoGenerate = false,
    this.applies = 'unknown',
    this.editor = 'dynamic',
    this.desktopUi = 'unknown',
    this.builtin = false,
    this.pluginId = '',
    this.complete = false,
    this.readOnlyReason = '',
    this.fields = const [],
  });

  bool get isDedicated => editor == 'dedicated';
  bool get isDesktopKnown => desktopUi == 'known';
  String get displayTitle => title.isNotEmpty ? title : ns;

  factory HostSettingV2View.fromJson(Object? json) {
    if (json is! Map || json['ok'] != true) {
      throw const FormatException('invalid-describe-response');
    }
    if ((json['contractVersion'] as num?)?.toInt() != 2) {
      throw const FormatException('unsupported-contract-version');
    }
    final view = json['view'];
    if (view is! Map) throw const FormatException('invalid-describe-response');
    final ns = (view['ns'] as String?)?.trim() ?? '';
    final epoch = (view['epoch'] as String?)?.trim() ?? '';
    if (ns.isEmpty || epoch.isEmpty) {
      throw const FormatException('invalid-describe-response');
    }
    final fields = <HostSettingV2Field>[];
    if (view['fields'] is List) {
      for (final raw in view['fields'] as List) {
        final field = HostSettingV2Field.fromJson(raw);
        if (field != null) fields.add(field);
      }
    }
    final rawRevision = view['revision'];
    return HostSettingV2View(
      epoch: epoch,
      policyVersion: (view['policyVersion'] as num?)?.toInt() ?? 0,
      ns: ns,
      title: (view['title'] as String?)?.trim() ?? '',
      revision: rawRevision is num && rawRevision >= 0 ? rawRevision.toInt() : null,
      autoGenerate: view['autoGenerate'] == true,
      applies: (view['applies'] as String?)?.trim() ?? 'unknown',
      editor: (view['editor'] as String?)?.trim() == 'dedicated'
          ? 'dedicated'
          : (view['editor'] as String?)?.trim() == 'desktop'
              ? 'desktop'
              : 'dynamic',
      desktopUi: (view['desktopUi'] as String?)?.trim() == 'known' ? 'known' : 'unknown',
      builtin: view['builtin'] == true,
      pluginId: hostSettingV2SafePluginId(view['pluginId'] ?? view['plugin']) ?? '',
      complete: view['complete'] == true,
      readOnlyReason: (view['readOnlyReason'] as String?)?.trim() ?? '',
      fields: fields,
    );
  }
}

/// 可注入的数据源（生产由 Api 适配；Widget 测试用 fake）。
abstract class HostSettingV2DataSource {
  Future<HostSettingV2Capabilities> fetchCapabilities();
  Future<HostSettingV2Page> fetchNamespaces({int limit = 50, String? cursor});
  Future<HostSettingV2View> fetchDescribe(String ns);

  /// #246 T8：预检（仅范围/风险/票据，不写配置）。
  Future<Map<String, dynamic>> prepare(Map<String, dynamic> body) async {
    throw UnimplementedError('prepare');
  }

  /// #246 T8：提交（带票据与确认；单 namespace 原子标量写）。
  Future<Map<String, dynamic>> mutate(Map<String, dynamic> body) async {
    throw UnimplementedError('mutate');
  }

}

class HostSettingV2SecretResult {
  final String requestId;
  final String result;
  final int? revision;
  final String fieldId;
  final bool? configured;
  final String effect;
  final bool refreshRequired;
  final bool mappingChanged;
  final bool overriddenAmbient;
  final bool fallbackRemaining;
  const HostSettingV2SecretResult({
    required this.requestId,
    required this.result,
    this.revision,
    required this.fieldId,
    this.configured,
    required this.effect,
    this.refreshRequired = false,
    this.mappingChanged = false,
    this.overriddenAmbient = false,
    this.fallbackRemaining = false,
  });

  factory HostSettingV2SecretResult.fromJson(Object? json) {
    if (json is! Map || json['ok'] != true) {
      throw const FormatException('invalid-secret-response');
    }
    if ((json['contractVersion'] as num?)?.toInt() != 2) {
      throw const FormatException('unsupported-contract-version');
    }
    final requestId = (json['requestId'] as String?)?.trim() ?? '';
    final result = (json['result'] as String?)?.trim() ?? '';
    final fieldId = (json['fieldId'] as String?)?.trim() ?? '';
    final effect = (json['effect'] as String?)?.trim() ?? '';
    if (requestId.isEmpty || result != 'applied' || fieldId.isEmpty) {
      throw const FormatException('invalid-secret-response');
    }
    if (effect != 'replaced' &&
        effect != 'overrideRemoved' &&
        effect != 'managedRemoved') {
      throw const FormatException('invalid-secret-response');
    }
    final rawRevision = json['revision'];
    final revision = rawRevision is num && rawRevision >= 0 ? rawRevision.toInt() : null;
    final rawConfigured = json['configured'];
    final configured = rawConfigured is bool ? rawConfigured : null;
    return HostSettingV2SecretResult(
      requestId: requestId,
      result: result,
      revision: revision,
      fieldId: fieldId,
      configured: configured,
      effect: effect,
      refreshRequired: json['refreshRequired'] == true,
      mappingChanged: json['mappingChanged'] == true,
      overriddenAmbient: json['overriddenAmbient'] == true,
      fallbackRemaining: json['fallbackRemaining'] == true,
    );
  }
}

class HostSettingV2Prepared {
  final String ticket;
  final String expiresAt;
  final String requiredConfirmation;
  final List<String> riskReasons;
  final int revision;
  const HostSettingV2Prepared({
    required this.ticket,
    required this.expiresAt,
    required this.requiredConfirmation,
    required this.riskReasons,
    required this.revision,
  });

  bool get requiresStrong => requiredConfirmation == 'strong';

  factory HostSettingV2Prepared.fromJson(Object? json) {
    if (json is! Map || json['ok'] != true) throw const FormatException('invalid-prepare-response');
    if ((json['contractVersion'] as num?)?.toInt() != 2) throw const FormatException('unsupported-contract-version');
    final ticket = (json['ticket'] as String?)?.trim() ?? '';
    final expiresAt = (json['expiresAt'] as String?)?.trim() ?? '';
    final confirmation = (json['requiredConfirmation'] as String?)?.trim() ?? '';
    final revision = (json['revision'] as num?)?.toInt();
    if (ticket.isEmpty || expiresAt.isEmpty || revision == null || revision < 0) {
      throw const FormatException('invalid-prepare-response');
    }
    if (confirmation != 'review' && confirmation != 'strong') {
      throw const FormatException('invalid-prepare-response');
    }
    final riskReasons = <String>[
      for (final raw in json['riskReasons'] as List? ?? const [])
        if (raw is String && raw.isNotEmpty) raw,
    ];
    return HostSettingV2Prepared(
      ticket: ticket,
      expiresAt: expiresAt,
      requiredConfirmation: confirmation,
      riskReasons: riskReasons,
      revision: revision,
    );
  }
}

class HostSettingV2WriteResult {
  final String requestId;
  final String result;
  final int? revision;
  final HostSettingV2View? view;
  final bool refreshRequired;
  const HostSettingV2WriteResult({
    required this.requestId,
    required this.result,
    this.revision,
    this.view,
    this.refreshRequired = false,
  });

  factory HostSettingV2WriteResult.fromJson(Object? json) {
    if (json is! Map || json['ok'] != true) throw const FormatException('invalid-mutate-response');
    if ((json['contractVersion'] as num?)?.toInt() != 2) throw const FormatException('unsupported-contract-version');
    final requestId = (json['requestId'] as String?)?.trim() ?? '';
    final result = (json['result'] as String?)?.trim() ?? '';
    if (requestId.isEmpty || result != 'applied') throw const FormatException('invalid-mutate-response');
    final rawRevision = json['revision'];
    final revision = rawRevision is num && rawRevision >= 0 ? rawRevision.toInt() : null;
    HostSettingV2View? view;
    if (json['view'] is Map) {
      try {
        view = HostSettingV2View.fromJson({
          'ok': true,
          'contractVersion': 2,
          'view': json['view'],
        });
      } catch (_) {
        view = null;
      }
    }
    return HostSettingV2WriteResult(
      requestId: requestId,
      result: result,
      revision: revision,
      view: view,
      refreshRequired: json['refreshRequired'] == true,
    );
  }
}

class HostSettingV2FieldError {
  final String fieldId;
  final String code;
  const HostSettingV2FieldError({required this.fieldId, required this.code});
}

/// mutate/prepare 的稳定错误体（不携带值/原文；仅用于 UI 分类与冲突弹层）。
class HostSettingV2WriteError {
  final int? status;
  final String code;
  final String requestId;
  final List<HostSettingV2FieldError> fieldErrors;
  final int? latestRevision;
  final HostSettingV2View? latestView;
  final String result;
  final bool refreshRequired;
  const HostSettingV2WriteError({
    this.status,
    required this.code,
    this.requestId = '',
    this.fieldErrors = const [],
    this.latestRevision,
    this.latestView,
    this.result = '',
    this.refreshRequired = false,
  });

  bool get isConflict =>
      code == 'revision-conflict' || code == 'epoch-changed' || code == 'schema-changed';

  bool get isUnknown =>
      code == 'outcome-unknown' || code == 'network-unknown' || code == 'invalid-response';

  bool get isAppliedButAuditFailed => code == 'audit-unavailable' && result == 'applied';

  factory HostSettingV2WriteError.fromBody({
    int? status,
    Object? body,
    String? fallbackCode,
    String fallback = 'unknown-error',
  }) {
    final map = body is Map ? body : null;
    final rawCode = map?['error'];
    final code = rawCode is String && rawCode.trim().isNotEmpty
        ? rawCode.trim()
        : (fallbackCode?.trim().isNotEmpty == true ? fallbackCode!.trim() : fallback);
    final fieldErrors = <HostSettingV2FieldError>[];
    if (map?['fieldErrors'] is List) {
      for (final raw in map!['fieldErrors'] as List) {
        if (raw is! Map) continue;
        final fieldId = (raw['fieldId'] as String?)?.trim() ?? '';
        final errorCode = (raw['code'] as String?)?.trim() ?? '';
        if (fieldId.isNotEmpty && errorCode.isNotEmpty) {
          fieldErrors.add(HostSettingV2FieldError(fieldId: fieldId, code: errorCode));
        }
      }
    }
    final rawLatest = map?['latestRevision'];
    final latestRevision = rawLatest is num && rawLatest >= 0 ? rawLatest.toInt() : null;
    HostSettingV2View? latestView;
    if (map?['view'] is Map) {
      try {
        latestView = HostSettingV2View.fromJson({
          'ok': true,
          'contractVersion': 2,
          'view': map!['view'],
        });
      } catch (_) {
        latestView = null;
      }
    }
    return HostSettingV2WriteError(
      status: status,
      code: code,
      requestId: (map?['requestId'] as String?)?.trim() ?? '',
      fieldErrors: fieldErrors,
      latestRevision: latestRevision,
      latestView: latestView,
      result: (map?['result'] as String?)?.trim() ?? '',
      refreshRequired: map?['refreshRequired'] == true,
    );
  }
}

// ── #249 T11：宿主修改记录审计（只读分页；DTO 白名单；绝不展示值/密钥/ref/摘要） ──

abstract class HostSettingV2AuditSource {
  Future<HostSettingV2AuditPage> fetchAudit({
    int limit = 50,
    String? cursor,
    String? ns,
    String? requestId,
  });
}

class HostSettingV2AuditField {
  final String pathTemplate;
  final String action;
  const HostSettingV2AuditField({required this.pathTemplate, required this.action});

  static HostSettingV2AuditField? fromJson(Object? json) {
    if (json is! Map) return null;
    final path = json['pathTemplate'];
    final action = json['action'];
    if (path is! String || path.isEmpty || path.length > 512) return null;
    if (action != 'set' && action != 'unset') return null;
    return HostSettingV2AuditField(pathTemplate: path, action: action as String);
  }
}

String hostSettingV2AuditResultLabel(String result) => switch (result) {
  'pending' => L10n.t('待确认（处理中）', 'Pending (unconfirmed)'),
  'unknown' => L10n.t('结果未知，请刷新核对', 'Outcome unknown; refresh to verify'),
  'applied' => L10n.t('已应用', 'Applied'),
  'conflict' => L10n.t('未覆盖（版本冲突）', 'Not applied (conflict)'),
  'validation-failed' => L10n.t('校验未通过', 'Validation failed'),
  'rejected' => L10n.t('已拒绝', 'Rejected'),
  'failed' => L10n.t('执行失败（旧记录）', 'Failed (legacy record)'),
  _ => L10n.t('未知', 'Unknown'),
};

String hostSettingV2AuditActionLabel(String action) => switch (action) {
  'set' => L10n.t('修改', 'Set'),
  'unset' => L10n.t('移除覆盖', 'Unset'),
  _ => L10n.t('未知动作', 'Unknown'),
};

String hostSettingV2AuditSourceLabel(String source) => switch (source) {
  'mobile' => L10n.t('手机端', 'Phone'),
  'mobileDedicated' => L10n.t('手机端专用页', 'Phone dedicated page'),
  _ => L10n.t('未知来源', 'Unknown source'),
};

class HostSettingV2AuditEntry {
  final String id;
  final String at;
  final String source;
  final String ns;
  final List<HostSettingV2AuditField> fields;
  final String result;
  final String requestId;
  final int? revisionBefore;
  final int? revisionAfter;
  final String deviceAlias;
  final String reasonCode;

  const HostSettingV2AuditEntry({
    required this.id,
    required this.at,
    required this.source,
    required this.ns,
    required this.fields,
    required this.result,
    required this.requestId,
    this.revisionBefore,
    this.revisionAfter,
    this.deviceAlias = '',
    this.reasonCode = '',
  });

  DateTime? get atLocal => DateTime.tryParse(at)?.toLocal();

  static HostSettingV2AuditEntry? fromJson(Object? json) {
    if (json is! Map) return null;
    final id = json['id'];
    final at = json['at'];
    final source = json['source'];
    final ns = json['ns'];
    final rawFields = json['fields'];
    final result = json['result'];
    final requestId = json['requestId'];
    if (id is! String || id.isEmpty || id.length > 128) return null;
    if (at is! String || DateTime.tryParse(at) == null) return null;
    if (source != 'mobile' && source != 'mobileDedicated') return null;
    if (ns is! String || ns.isEmpty || ns.length > 200) return null;
    if (rawFields is! List) return null;
    final fields = <HostSettingV2AuditField>[];
    for (final raw in rawFields) {
      final field = HostSettingV2AuditField.fromJson(raw);
      if (field == null) return null;
      fields.add(field);
    }
    // 未知结果枚举保守显示“未知”，不整页 fail-closed；缺失/非字符串才拒绝条目。
    if (result is! String || result.isEmpty || result.length > 64) return null;
    if (requestId is! String || requestId.isEmpty || requestId.length > 64) return null;
    int? revisionOf(String key) {
      final raw = json[key];
      if (raw == null) return null;
      if (raw is! num || raw < 0 || raw != raw.truncate()) return null;
      return raw.toInt();
    }
    final before = revisionOf('revisionBefore');
    final after = revisionOf('revisionAfter');
    final rawReason = json['reasonCode'];
    final reason = rawReason is String && RegExp(r'^[a-z][a-z0-9-]{0,47}$').hasMatch(rawReason) ? rawReason : '';
    final rawAlias = json['deviceAlias'];
    final alias = rawAlias is String && RegExp(r'^[A-Za-z0-9_.-]{1,64}$').hasMatch(rawAlias) ? rawAlias : '';
    return HostSettingV2AuditEntry(
      id: id,
      at: at,
      source: source as String,
      ns: ns,
      fields: fields,
      result: result,
      requestId: requestId,
      revisionBefore: before,
      revisionAfter: after,
      deviceAlias: alias,
      reasonCode: reason,
    );
  }
}

class HostSettingV2AuditPage {
  final List<HostSettingV2AuditEntry> items;
  final String? nextCursor;
  final int maxRecords;
  final int maxDays;
  const HostSettingV2AuditPage({
    required this.items,
    this.nextCursor,
    this.maxRecords = 500,
    this.maxDays = 90,
  });

  factory HostSettingV2AuditPage.fromJson(Object? json) {
    if (json is! Map || json['ok'] != true) throw const FormatException('invalid-audit-response');
    if ((json['contractVersion'] as num?)?.toInt() != 2) {
      throw const FormatException('unsupported-contract-version');
    }
    final rawItems = json['items'];
    if (rawItems is! List) throw const FormatException('invalid-audit-response');
    final retention = json['retention'];
    if (retention is! Map) throw const FormatException('invalid-audit-response');
    final maxRecords = retention['maxRecords'];
    final maxDays = retention['maxDays'];
    if (maxRecords is! num || maxRecords <= 0 || maxDays is! num || maxDays <= 0) {
      throw const FormatException('invalid-audit-response');
    }
    final items = <HostSettingV2AuditEntry>[];
    for (final raw in rawItems) {
      final entry = HostSettingV2AuditEntry.fromJson(raw);
      if (entry == null) throw const FormatException('invalid-audit-response');
      items.add(entry);
    }
    final cursor = json['nextCursor'];
    if (cursor != null && cursor is! String) throw const FormatException('invalid-audit-response');
    return HostSettingV2AuditPage(
      items: items,
      nextCursor: cursor is String && cursor.isNotEmpty ? cursor : null,
      maxRecords: maxRecords.toInt(),
      maxDays: maxDays.toInt(),
    );
  }
}
