// #231 / #245 / #246：宿主设置 v2 发现与字段投影契约（动态 schema / 能力握手 / 脱敏投影）。
//
// 本模块负责读取发现（capabilities / namespaces / describe）与字段级读写策略；
// 标量写入 prepare/mutate 与审计由 host-settings-write.js / host-settings-audit.js 实现。
// 宿主 `settings.describe({redactSecrets:true})` 是唯一数据源；
// 不通过 `get()`、原始 Config 或 profile patch 补齐值。
//
// 安全边界（对应 #231 note 4959）：
//   - 所有可 describe 的 volatile 命名空间都可发现（含 autoGenerate:false）；不猜页面；
//   - 字段描述是白名单化的版本化形状，不输出 Cordis 原树、函数、动态正则/表达式；
//   - secret / credential-ref 只给 configured（true/false/null），永不下发值或默认值；
//   - hidden / 业务对象 / 未知形状只给安全占位与稳定只读原因；
//   - 字符串/路径/URL/凭据值逐字段擦除；任何不确定都 fail-closed（无值）。
import crypto from "node:crypto";
import { parseSchemaEnvelope, scrubScalar, SCRUB_REASON } from "./host-settings.js";
import { HOST_SETTINGS_WHITELIST } from "./host-settings-whitelist.js";

export const HOST_SETTINGS_V2_CONTRACT_VERSION = 2;
export const HOST_SETTINGS_V2_POLICY_VERSION = 6;
/** 能力握手声明的限额（写入切片再按此执行；本切片 maxOps 仅声明）。 */
export const HOST_SETTINGS_V2_LIMITS = Object.freeze({
	maxOps: 64,
	maxBodyBytes: 65536,
	maxDepth: 12,
});
export const HOST_SETTINGS_V2_DEFAULT_LIMIT = 50;
export const HOST_SETTINGS_V2_MAX_LIMIT = 100;
export const isKnownBuiltinNamespace = (ns) => KNOWN_BUILTIN_NAMESPACES.has(ns);
export const isKnownDesktopUiNamespace = (ns) => KNOWN_DESKTOP_UI_NAMESPACES.has(ns);

export const HOST_SETTINGS_V2_MAX_FIELDS = 200;
/** 内部字段元数据（仅宿主进程内通过 reader→writer 传递；symbol 不序列化/不下发 App）。 */
export const HOST_SETTINGS_V2_INTERNAL_FIELD_META = Symbol("host-settings-v2-field-meta");
const MAX_FIELDS_PER_NAMESPACE = HOST_SETTINGS_V2_MAX_FIELDS;
const MAX_COLLECTION_ITEMS = 50;
const MAX_TEXT_TITLE = 120;
const MAX_TEXT_DESCRIPTION = 500;
const MAX_TEXT_VALUE = 512;

const isPlainRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const collapseName = (segment) => String(segment).toLowerCase().replace(/[_\-\s.]/g, "");

/**
 * 显式版本化读取/写入策略表（policyVersion=6）。
 *
 * 根因修正：旧版按 camelCase 分词后只做“敏感 token/复合词”黑名单，低小写
 * 无分隔符拼接（apikey/accesstoken/refreshtoken/apitoken/apikeyenv…）分词后是
 * 单个词而绕过。现改为：
 * 1) 先把键名归一化为纯小写字母数字（去大小写/下划线/连字符/点/空格等），
 *    再对照完整显式敏感键集合 + 敏感词干/子串（覆盖旧 host-settings.js
 *    DENY_KEY_NAMES 全部、单复数与常见拼接；仅 maxTokens 是已知数值例外）；
 * 2) closed-world：只有显式安全键 allowlist 内的静态 schema 键才可读；
 *    无法证明安全的键与所有自由 dict/动态键默认拒绝（键匿名、不展开值）；
 * 3) risk 元数据不是读授权；hidden/业务对象/策略拒绝先于 secret 分支。
 */
export const HOST_SETTINGS_V2_POLICY = Object.freeze({
	version: HOST_SETTINGS_V2_POLICY_VERSION,
	features: Object.freeze({
		dynamicRead: true,
		scalarWrite: true,
		structuredWrite: true,
		secretWrite: true,
		credentialWrite: true,
		auditRead: false,
	}),
	sensitiveCanonicalKeys: Object.freeze([
		"key", "apikey", "secret", "token", "accesstoken", "refreshtoken",
		"sessiontoken", "bearertoken", "password", "passwd", "passphrase",
		"authorization", "cookie", "cookies", "credential", "credentials",
		"privatekey", "apikeyenv", "headers", "requestheaders", "accountrequestheaders",
		"apikeys", "secrets", "tokens", "apitoken", "apitokens",
		"clientsecret", "clientsecrets", "httpheaders", "httponlyheaders",
		"trustedhosts", "trustedorigins", "allowedorigins", "allowedhosts",
		"memberaccountids", "accountids", "accountid",
		"autoreviewdisclosureacknowledged", "disclosureacknowledged",
		"acknowledged", "disclosure", "accesskey", "secretkey", "sessionkey",
		"authkey", "passcode",
	]),
	sensitiveSubstrings: Object.freeze([
		"secret", "password", "passwd", "passphrase", "credential", "authorization",
		"auth", "cookie", "privatekey", "apikey", "key", "token", "header",
		"host", "port", "url", "uri", "path", "cwd", "file", "endpoint", "origin",
		"proxy", "address", "socket", "pipe", "memberaccount", "accountid",
		"acknowledged", "disclosure",
	]),
	safeCanonicalKeys: Object.freeze([
		"provider", "model", "reasoningeffort", "displayname", "defaultcontextwindow",
		"maxuses", "maxtokens", "defaultpreset", "selecteddefault", "maxdepth",
		"maxactivesubagents", "maxparalleltoolcalls", "websearch", "maxcontentchars",
		"maxaccounts", "regions", "region", "pool", "nested", "modelname", "providername",
		"name", "title", "label", "enabled", "disabled", "active", "mode", "level",
		"count", "number", "value", "text", "flag", "size", "width", "height",
		"length", "limit", "max", "min", "maximum", "minimum", "timeout", "timeoutms",
		"retries", "retrycount", "retrydelay", "interval", "intervalms", "delay",
		"tags", "entries", "items", "language", "locale", "theme", "format", "style",
		"order", "priority", "version", "option", "options", "choice", "choices", "empty",
		"normal", "note", "other", "temperature", "seed", "stream", "debug",
		"verbosity", "loglevel", "concurrency", "maxconcurrency", "batchsize",
		"buffer", "buffersize", "cache", "cachesize", "search", "engine", "explorerexclude",
	]),
	unclassifiedKeyDefault: "deny",
	businessKeys: Object.freeze([
		"accounts", "teams", "selections", "consent", "consents",
		"oauth", "oauthaccounts", "grants",
	]),
	dynamicDictDefault: "deny",
	allowedDynamicDictPaths: Object.freeze([]),
});

const SENSITIVE_CANONICAL_KEYS = new Set(HOST_SETTINGS_V2_POLICY.sensitiveCanonicalKeys);
const SENSITIVE_SUBSTRINGS = HOST_SETTINGS_V2_POLICY.sensitiveSubstrings;
const SAFE_CANONICAL_KEYS = new Set(HOST_SETTINGS_V2_POLICY.safeCanonicalKeys);
// 只对 ASCII 键做归一化；非 ASCII 不剥除成别名（否则 titleπ/ｔｉｔｌｅ 会与 title 碰撞）。
const canonicalKey = (segment) => {
	const raw = String(segment);
	if (!/^[\x00-\x7f]*$/.test(raw)) return "";
	return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
};

/** 业务对象子树：只读占位，不展开、不下发内部数据。 */
const BUSINESS_KEYS = new Set(HOST_SETTINGS_V2_POLICY.businessKeys);

/** 已知内置命名空间（其余按未知第三方处理：默认敏感）。 */
const KNOWN_TITLES = new Map();
const KNOWN_FIELD_TITLES = new Map();
for (const entry of HOST_SETTINGS_WHITELIST) {
	if (typeof entry?.ns === "string" && entry.ns !== "") {
		if (!KNOWN_TITLES.has(entry.ns) && typeof entry.namespaceTitle === "string") {
			KNOWN_TITLES.set(entry.ns, entry.namespaceTitle);
		}
		if (Array.isArray(entry.path) && typeof entry.title === "string") {
			KNOWN_FIELD_TITLES.set(`${entry.ns}\u0000${entry.path.join(".")}`, entry.title);
		}
	}
}
const EXTRA_TITLES = Object.freeze({
	"llm-deepseek": "DeepSeek",
	"llm-pi-ai": "Pi AI",
	"llm-openai-codex": "OpenAI Codex",
	"opencode-go": "OpenCode Go",
	"plugin-market": "插件市场",
});
for (const [ns, title] of Object.entries(EXTRA_TITLES)) {
	if (!KNOWN_TITLES.has(ns)) KNOWN_TITLES.set(ns, title);
}
const KNOWN_BUILTIN_NAMESPACES = new Set([
	...KNOWN_TITLES.keys(),
	"agent-presets",
	"plugin-market",
	"opencode-go",
	"llm-deepseek",
	"llm-pi-ai",
	"llm-openai-codex",
]);

/** 已知存在专用手机页面的命名空间（静态保留 + 运行时 llm 目录动态补全）。 */
const DEDICATED_MOBILE_NAMESPACES = new Set([
	"llm-deepseek",
	"llm-pi-ai",
	"permission",
	"agent-preset-registry",
	"agent-presets",
	"plugin-market",
]);

/** 明确已知的桌面自定义设置页命名空间（不按 autoGenerate:false 推断）。 */
const KNOWN_DESKTOP_UI_NAMESPACES = new Set([
	"agent-default-model",
	"web-search-deepseek",
	"subagent",
	"agent-loop",
	"llm-deepseek",
	"llm-pi-ai",
	"llm-openai-codex",
	"plugin-market",
]);

const normalizeApplies = (value) => {
	if (value === "live" || value === "reportedLive") return "reportedLive";
	if (value === "reload-plugin" || value === "reloadPlugin") return "reloadPlugin";
	if (value === "restart-host" || value === "restartHost") return "restartHost";
	if (value === "reconnect") return "reconnect";
	return "unknown";
};

const stripText = (value, max) => String(value)
	.replace(/[\u0000-\u001f\u007f]/g, " ")
	.replace(/<[^>]*>/g, " ")
	.replace(/\s+/g, " ")
	.trim()
	.slice(0, max);

const safeText = (value, max) => (typeof value === "string" ? stripText(value, max) : "");

/** 归一化键名后的显式敏感键判定（大小写/分隔符/下划线/连字符全部折叠）。 */
const isSensitivePolicyKey = (segment, node = null) => {
	if (typeof segment !== "string" || segment === "" || segment === "*") return false;
	const canonical = canonicalKey(segment);
	if (!canonical) return false;
	if (SENSITIVE_CANONICAL_KEYS.has(canonical)) return true;
	for (const part of SENSITIVE_SUBSTRINGS) {
		if (!canonical.includes(part)) continue;
		// 唯一已知安全例外仅限 number/integer 节点的 maxTokens（数值上限），
		// 字符串/布尔等其它节点同名的 maxTokens 仍按敏感键拒绝。
		if (part === "token" && canonical === "maxtokens" && isPlainRecord(node) && node.type === "number") continue;
		return true;
	}
	return false;
};

/** closed-world：只有显式 allowlist 的静态键可读；无法证明安全默认拒绝。 */
const isUnclassifiedPolicyKey = (segment) => {
	const canonical = canonicalKey(segment);
	return canonical === "" || !SAFE_CANONICAL_KEYS.has(canonical);
};

/** 动态 dict 默认拒绝；只有显式登记的可信路径模板才可展开（当前为空）。 */
const dynamicDictAllowed = (rawPath) => {
	for (const pattern of HOST_SETTINGS_V2_POLICY.allowedDynamicDictPaths) {
		if (!Array.isArray(pattern) || pattern.length !== rawPath.length) continue;
		if (pattern.every((part, index) => part === "*" || part === String(rawPath[index]))) return true;
	}
	return false;
};

const META_UNSAFE_PATTERNS = [
	/[a-z][a-z0-9+.-]*:\/\//i,
	/(?:^|\s)(?:\.\.?[\\/]|\/|~\/|[A-Za-z]:[\\/]|\\\\)[^\s]*/,
	/[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+/,
	/\b(?:sk|sk_|ghp_|gho_|ghs_|github_pat_|xoxb-|xoxp_|akia|asia)[A-Za-z0-9_-]+/i,
	/\b(?:bearer|basic)\s+[A-Za-z0-9._~+\/-]+=*/i,
	/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/,
	/\b[A-Za-z0-9_-]{24,}\b/,
	/(?:^|\s)[A-Za-z0-9.-]+:\d{2,5}(?:\s|$)/,
];

/** 标题/描述/枚举标签/根标题统一清洗：去标签/控制字符、防秘密与引用名旁路。 */
const sanitizeMetaText = (value, max) => {
	if (typeof value !== "string") return "";
	const text = stripText(value, max);
	if (text === "") return "";
	if (META_UNSAFE_PATTERNS.some((pattern) => pattern.test(text))) return "";
	if (!scrubScalar(text).ok) return "";
	return text;
};

const sameJson = (a, b) => {
	if (a === b) return true;
	if (typeof a !== typeof b) return false;
	if (a === null || b === null) return false;
	if (typeof a !== "object") return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
	const ak = Object.keys(a);
	const bk = Object.keys(b);
	return ak.length === bk.length && ak.every((k) => Object.hasOwn(b, k) && sameJson(a[k], b[k]));
};

const isUnsafeScalarString = (text) => {
	if (/[\\/]/.test(text)) return true;
	if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(text)) return true;
	if (/^(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:]+\]):[0-9]{1,5}$/.test(text)) return true;
	return false;
};

/**
 * 读/写共用的标量内容安全判定（#246 评审 P1：写入必须与读侧 scrubScalar /
 * isUnsafeScalarString 完全同源，trim 后按 UTF-16 长度校验；不通过即 422）。
 */
export const checkScalarContent = (value) => {
	if (value === null) return { ok: true, value: null };
	if (typeof value === "boolean") return { ok: true, value };
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return { ok: false, code: "invalid-type" };
		const scrubbed = scrubScalar(value);
		return scrubbed.ok ? { ok: true, value } : { ok: false, code: "invalid-value" };
	}
	if (typeof value === "string") {
		if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, code: "invalid-value" };
		const scrubbed = scrubScalar(value);
		if (!scrubbed.ok) {
			return { ok: false, code: scrubbed.reason === SCRUB_REASON.LENGTH ? "too-long" : "invalid-value" };
		}
		if (scrubbed.text.length > MAX_TEXT_VALUE) return { ok: false, code: "too-long" };
		if (isUnsafeScalarString(scrubbed.text)) return { ok: false, code: "invalid-value" };
		return { ok: true, value: scrubbed.text };
	}
	return { ok: false, code: "invalid-type" };
};

const safeScalar = (value) => {
	const checked = checkScalarContent(value);
	return checked.ok ? { ok: true, value: checked.value } : { ok: false };
};

const getRawAt = (root, segments) => {
	if (!Array.isArray(segments) || segments.length === 0) {
		return root === undefined ? { exists: false, value: undefined } : { exists: true, value: root };
	}
	let current = root;
	for (const segment of segments) {
		if (current === null || typeof current !== "object") return { exists: false, value: undefined };
		const key = String(segment);
		if (Array.isArray(current)) {
			if (!/^(0|[1-9][0-9]*)$/.test(key)) return { exists: false, value: undefined };
			const index = Number(key);
			if (index >= current.length) return { exists: false, value: undefined };
			current = current[index];
		} else {
			if (!Object.hasOwn(current, key)) return { exists: false, value: undefined };
			current = current[key];
		}
		if (current === undefined) return { exists: false, value: undefined };
	}
	return { exists: true, value: current };
};

const secretConfigured = (row, rawPath) => {
	if (!Array.isArray(row?.secrets)) return null;
	const wanted = rawPath.map(String);
	for (const item of row.secrets) {
		if (!isPlainRecord(item) || !Array.isArray(item.path)) continue;
		const candidate = item.path.map(String);
		if (candidate.length !== wanted.length) continue;
		if (!candidate.every((seg, i) => seg === wanted[i])) continue;
		return item.set === true ? true : item.set === false ? false : null;
	}
	return null;
};

const displayKey = (key, dynamic) => {
	if (dynamic) return "*";
	const text = String(key);
	const basic = /^[A-Za-z0-9._:@+-]{1,128}$/.test(text) && !/[\u0000-\u001f\u007f]/.test(text);
	if (!basic) return "*";
	return text;
};

const baseKind = (node) => {
	const meta = isPlainRecord(node?.meta) ? node.meta : {};
	switch (node?.type) {
		case "string":
		case "const":
			return node.type === "const" ? "enum" : "string";
		case "number":
			return meta.step === 1 ? "integer" : "number";
		case "boolean":
			return "boolean";
		case "object":
			return "object";
		case "dict":
			return "dict";
		case "array":
			return "array";
		default:
			return "unsupported";
	}
};

const scalarConstraints = (node, kind) => {
	const meta = isPlainRecord(node?.meta) ? node.meta : {};
	const out = {};
	if (kind === "integer" || kind === "number") {
		for (const key of ["min", "max", "step"]) {
			if (typeof meta[key] === "number" && Number.isFinite(meta[key])) out[key] = meta[key];
		}
	}
	if (kind === "string") {
		for (const [from, to] of [["min", "minLength"], ["max", "maxLength"]]) {
			if (typeof meta[from] === "number" && Number.isFinite(meta[from]) && meta[from] >= 0) out[to] = meta[from];
		}
	}
	if (kind === "array" || kind === "dict") {
		for (const [from, to] of [["min", "minItems"], ["max", "maxItems"]]) {
			if (typeof meta[from] === "number" && Number.isFinite(meta[from]) && meta[from] >= 0) out[to] = meta[from];
		}
	}
	if (meta.required === true) out.required = true;
	return out;
};

const enumOptions = (node, resolveNode) => {
	const branches = [];
	if (node?.type === "const") branches.push(node);
	else if (node?.type === "union" && Array.isArray(node.list)) {
		for (const ref of node.list) branches.push(resolveNode(ref));
	} else return { ok: false, reason: "unsupported" };
	if (branches.length === 0) return { ok: false, reason: "unsupported" };
	const options = [];
	for (const branch of branches) {
		if (!isPlainRecord(branch) || branch.type !== "const") return { ok: false, reason: "unsupported" };
		const meta = isPlainRecord(branch.meta) ? branch.meta : {};
		const rawRole = typeof meta.role === "string" ? meta.role : "";
		// 任一分支 hidden/secret/credential-ref/未知 role 都使整个枚举不可读。
		if (meta.hidden === true) return { ok: false, reason: "hidden" };
		if (rawRole !== "" && rawRole !== "plain") return { ok: false, reason: "restricted" };
		const raw = branch.value;
		const checked = safeScalar(raw);
		if (!checked.ok || checked.value === null) return { ok: false, reason: "policy" };
		const label = sanitizeMetaText(meta.title, MAX_TEXT_TITLE)
			|| sanitizeMetaText(meta.description, MAX_TEXT_TITLE)
			|| sanitizeMetaText(String(checked.value), MAX_TEXT_TITLE);
		if (!label) return { ok: false, reason: "policy" };
		options.push({ value: checked.value, label });
	}
	return { ok: true, options };
};

class NamespaceProjectionError extends Error {
	constructor(reason) {
		super(reason);
		this.reason = reason;
	}
}

const encodeCursor = (secret, epoch, afterNs) => {
	const payload = Buffer.from(JSON.stringify({ v: 1, e: epoch, a: afterNs }), "utf8").toString("base64url");
	const mac = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
	return `${payload}.${mac}`;
};

const decodeCursor = (secret, epoch, cursor) => {
	if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 2048) return null;
	const dot = cursor.indexOf(".");
	if (dot <= 0 || dot >= cursor.length - 1 || cursor.indexOf(".", dot + 1) !== -1) return null;
	const payload = cursor.slice(0, dot);
	const mac = cursor.slice(dot + 1);
	const expected = crypto.createHmac("sha256", secret).update(payload).digest();
	let supplied;
	try { supplied = Buffer.from(mac, "base64url"); } catch { return null; }
	if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
	let data;
	try { data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return null; }
	if (!isPlainRecord(data) || data.v !== 1 || data.e !== epoch || typeof data.a !== "string") return null;
	return data.a;
};

const readRows = (settings) => {
	if (!settings) return { ok: false, reason: "settings-service-missing" };
	if (typeof settings.describe !== "function") return { ok: false, reason: "settings-describe-unavailable" };
	let rows;
	try {
		rows = settings.describe({ redactSecrets: true });
	} catch {
		return { ok: false, reason: "settings-describe-threw" };
	}
	if (!Array.isArray(rows)) return { ok: false, reason: "settings-describe-shape-invalid" };
	return { ok: true, rows };
};

const validNamespaceName = (ns) =>
	typeof ns === "string" && ns.length > 0 && ns.length <= 200 && !/[\u0000-\u001f\u007f]/.test(ns);

/**
 * 创建 v2 只读发现读取器。epoch 与签名密钥属于本服务实例，重启即失效。
 */
export const createHostSettingsV2Reader = ({
	now = () => new Date().toISOString(),
	secret = crypto.randomBytes(32),
	epoch = crypto.randomBytes(12).toString("hex"),
	hostVersion = () => "",
	pluginVersion = () => "",
	// #246 T8：写入接入点。默认全部关闭（T7 纯读取契约不变）。
	trustedNamespace = (ns) => KNOWN_BUILTIN_NAMESPACES.has(ns),
	writeCapability = () => ({ available: false, reasons: {} }),
	writeAuthorizer = null,
	secretCapability = null,
	credentialCapability = null,
	auditReadCapability = null,
} = {}) => {
	const cursorSecret = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret), "utf8");
	const fieldSecret = crypto.createHmac("sha256", cursorSecret).update("host-settings-v2-field-id").digest();

	const makeFieldId = (ns, revision, schemaHash, rawPath, template) => {
		const mac = crypto.createHmac("sha256", fieldSecret)
			.update(JSON.stringify({
				v: 1,
				epoch,
				policyVersion: HOST_SETTINGS_V2_POLICY_VERSION,
				ns,
				revision,
				schemaHash,
				path: rawPath.map(String),
				template: template === true,
			}))
			.digest("hex")
			.slice(0, 24);
		return `f_${mac}`;
	};

	const normalizePluginId = (value) => {
		if (typeof value !== "string") return "";
		const text = value.trim();
		if (text.length === 0 || text.length > 200) return "";
		// npm 包名白名单：可选 @scope/，仅允许小写字母/数字/._-，最多一个斜杠，禁止 ..、:、路径分隔符。
		if (text.includes("..") || text.includes(":") || text.includes("\\")) return "";
		return /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/.test(text) ? text : "";
	};
	const pluginIdFromSnapshot = (ns, snapshot) => {
		const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
		const matches = entries.filter((entry) => entry?.options?.id === ns);
		if (matches.length !== 1) return "";
		return normalizePluginId(matches[0]?.options?.name);
	};
	const hasWritableField = (field) => {
		if (!field || typeof field !== "object") return false;
		if (field.writable === true) return true;
		return Array.isArray(field.children) && field.children.some(hasWritableField);
	};

	const buildNamespace = (row, ns, dedicatedNamespaces, writeInfo = {}) => {
		const revision = Number.isInteger(row.revision) && row.revision >= 0 ? row.revision : null;
		const autoGenerate = row.autoGenerate === true;
		const applies = normalizeApplies(row.applies);
		const dedicated = dedicatedNamespaces.has(ns);
		const directoryBlocked = !dedicated && writeInfo?.dedicatedDirectoryUnavailable === true;
		const desktopUi = KNOWN_DESKTOP_UI_NAMESPACES.has(ns) ? "known" : "unknown";
		const editor = dedicated ? "dedicated" : desktopUi === "known" ? "desktop" : "dynamic";
		const trustedNs = trustedNamespace(ns) === true;
		const knownNs = KNOWN_BUILTIN_NAMESPACES.has(ns);
		const pluginId = pluginIdFromSnapshot(ns, writeInfo?.writeSnapshot);
		const builtin = knownNs || dedicated || desktopUi === "known" || /^@deepseek-ai\//.test(pluginId);
		const baseMeta = {
			epoch,
			policyVersion: HOST_SETTINGS_V2_POLICY_VERSION,
			ns,
			title: safeText(KNOWN_TITLES.get(ns), MAX_TEXT_TITLE) || safeText(ns, MAX_TEXT_TITLE) || ns,
			revision,
			autoGenerate,
			applies,
			editor,
			desktopUi,
			builtin,
			...(pluginId ? { pluginId } : {}),
		};
		if (revision === null) {
			return { ...baseMeta, complete: false, readOnlyReason: "descriptor-revision-invalid", fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
		}
		const parsed = parseSchemaEnvelope(row.schema);
		if (!parsed) {
			return { ...baseMeta, complete: false, readOnlyReason: "schema-unparsable", fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
		}
		let schemaHash;
		try {
			schemaHash = crypto.createHash("sha256").update(JSON.stringify(row.schema)).digest("hex");
		} catch {
			return { ...baseMeta, complete: false, readOnlyReason: "schema-unparsable", fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
		}
		const root = parsed.resolveNode(parsed.root);
		if (!isPlainRecord(root) || root.type !== "object") {
			return { ...baseMeta, complete: false, readOnlyReason: "schema-root-unsupported", fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
		}
		if (isPlainRecord(root.meta) && root.meta.hidden === true) {
			return { ...baseMeta, complete: false, readOnlyReason: "hidden-root", fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
		}
		const rootTitle = sanitizeMetaText(root.meta?.title, MAX_TEXT_TITLE);
		if (rootTitle) baseMeta.title = rootTitle;
		const value = isPlainRecord(row.value) ? row.value : null;
		if (!value) {
			return { ...baseMeta, complete: false, readOnlyReason: "settings-value-invalid", fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
		}
		const layerState = (key) => {
			if (!Object.hasOwn(row, key)) return { state: "absent", value: null };
			const raw = row[key];
			if (!isPlainRecord(raw)) return { state: "invalid", value: null };
			return { state: "valid", value: raw };
		};
		const baseLayer = layerState("base");
		const userLayer = layerState("user");
		const base = baseLayer.value;
		const user = userLayer.value;
		const secrets = Array.isArray(row.secrets) ? row.secrets : [];
		const resolveNode = (ref) => parsed.resolveNode(ref);
		const ctx = {
			ns,
			row,
			revision,
			schemaHash,
			applies,
			dedicated,
			value,
			base,
			user,
			baseState: baseLayer.state,
			userState: userLayer.state,
			secrets,
			resolveNode,
			fieldCounter: 0,
			// 缺少 base/user 层或层形状非法都属于证据不完整：不得声明 complete:true。
			incomplete: baseLayer.state !== "valid" || userLayer.state !== "valid",
			makeFieldId: (rawPath, template) => makeFieldId(ns, revision, schemaHash, rawPath, template),
		};

		const policyOf = (rawPath, node, meta, role, kind) => {
			const riskReasons = [];
			let risk = trustedNs ? "normal" : "sensitive";
			if (risk === "sensitive") riskReasons.push(knownNs ? "packageUnverified" : "thirdPartyUnclassified");
			if (role === "secret") {
				risk = "sensitive";
				riskReasons.push("secret");
			} else if (role === "credential-ref") {
				risk = "sensitive";
				riskReasons.push("credentialRef");
			} else if (kind === "unsupported") {
				risk = "blocked";
				riskReasons.push("unsupportedShape");
			}
			const uniqueReasons = [...new Set(riskReasons)];
			const requiresConfirmation = risk === "normal" ? "normal" : "strong";
			const readOnlyReason = kind === "unsupported"
				? "unsupported-shape"
				: dedicated
					? "dedicated-page"
					: "write-unavailable";
			return { risk, riskReasons: uniqueReasons, requiresConfirmation, readOnlyReason };
		};

		const makeTitle = (node, patternPath, displayPath, fallback = "") => {
			const meta = isPlainRecord(node?.meta) ? node.meta : {};
			const schemaTitle = sanitizeMetaText(meta.title, MAX_TEXT_TITLE);
			const known = sanitizeMetaText(KNOWN_FIELD_TITLES.get(`${ns}\u0000${patternPath.join(".")}`) || "", MAX_TEXT_TITLE);
			const last = displayPath.length > 0 ? displayPath[displayPath.length - 1] : "";
			const patternLast = patternPath.length > 0 ? displayKey(patternPath[patternPath.length - 1], false) : "";
			const fallbackKey = last && last !== "*" ? last : (patternLast && patternLast !== "*" ? patternLast : "");
			return schemaTitle || known || sanitizeMetaText(fallback, MAX_TEXT_TITLE) || fallbackKey || safeText(ns, MAX_TEXT_TITLE) || "设置项";
		};
		const makeDescription = (node) => {
			const meta = isPlainRecord(node?.meta) ? node.meta : {};
			return sanitizeMetaText(meta.description, MAX_TEXT_DESCRIPTION) || sanitizeMetaText(meta.comment, MAX_TEXT_DESCRIPTION);
		};

		/** 容器聚合来源/覆盖状态：供 App 的“已覆盖/有覆盖继承”筛选与容器展示使用。 */
		const aggregateContainer = (rawPath, children) => {
			const userValid = ctx.userState === "valid";
			const ownUser = userValid && getRawAt(ctx.user, rawPath).exists;
			const anyUser = userValid &&
				(ownUser || children.some((child) => child?.hasUserOverride === true || child?.source === "user"));
			const ownBase = ctx.baseState === "valid" && getRawAt(ctx.base, rawPath).exists;
			const hasUserOverride = userValid ? anyUser : null;
			let source = "unknown";
			if (anyUser) source = "user";
			else if (userValid && (ownBase || children.some((child) => child?.source === "inherited"))) source = "inherited";
			else if (userValid && children.length > 0 && children.every((child) => child?.source === "default")) source = "default";
			return { hasUserOverride, source };
		};

		const buildField = (nodeRef, rawPath, patternPath, displayPath, depth, stack, template, fallbackTitle = "", applyKeyPolicy = true) => {
			if (!template) {
				ctx.fieldCounter += 1;
				if (ctx.fieldCounter > MAX_FIELDS_PER_NAMESPACE) throw new NamespaceProjectionError("too-many-fields");
			}
			const node = resolveNode(nodeRef);
			if (!isPlainRecord(node)) {
				ctx.incomplete = true;
				const field = {
					fieldId: ctx.makeFieldId(rawPath, template),
					path: displayPath,
					kind: "unsupported",
					role: "plain",
					title: fallbackTitle || makeTitle(null, patternPath, displayPath) || "设置项",
					description: "",
					hidden: false,
					businessObject: false,
					readable: false,
					writable: false,
					allowedOps: [],
					applies,
					risk: "blocked",
					riskReasons: ["unsupportedShape"],
					requiresConfirmation: "strong",
					readOnlyReason: "unsupported-shape",
				};
				return field;
			}
			const meta = isPlainRecord(node.meta) ? node.meta : {};
			const rawRole = typeof meta.role === "string" ? meta.role : "";
			const role = rawRole === "secret" ? "secret" : rawRole === "credential-ref" ? "credential-ref" : rawRole === "" || rawRole === "plain" ? "plain" : "unknown";
			const lastRaw = rawPath.length > 0 ? rawPath[rawPath.length - 1] : "";
			const title = makeTitle(node, patternPath, displayPath, fallbackTitle);
			const description = makeDescription(node);
			const base = {
				fieldId: ctx.makeFieldId(rawPath, template),
				path: displayPath,
				title,
				description,
				applies,
			};

			const nodeType = typeof node.type === "string" ? node.type : "";
			const baseKindValue = baseKind(node);
			const hiddenMeta = meta.hidden === true;
			const businessObject = rawPath.some((segment) => BUSINESS_KEYS.has(collapseName(segment)));
			const dynamicDictDenied = nodeType === "dict" && !dynamicDictAllowed(rawPath);
			const deniedKeyReason = role === "plain" && applyKeyPolicy && lastRaw !== "" && lastRaw !== "*"
				? (isSensitivePolicyKey(lastRaw, node)
					? "sensitivePolicy"
					: (isUnclassifiedPolicyKey(lastRaw) ? "unclassifiedKey" : ""))
				: "";
			const deniedField = ({ kind = baseKindValue, hidden = false, business = false, reason, riskReasons }) => {
				ctx.incomplete = true;
				return {
					...base,
					description: "",
					kind,
					role: "plain",
					hidden,
					businessObject: business,
					readable: false,
					writable: false,
					allowedOps: [],
					risk: "blocked",
					riskReasons,
					requiresConfirmation: "strong",
					readOnlyReason: reason,
				};
			};

			// 拒绝/隐藏节点必须先于 secret 分支判断：hidden 的 secret/credential-ref
			// 不得借状态分支返回 hidden:false/readable:true 或原始描述。
			if (hiddenMeta) {
				return deniedField({ kind: baseKindValue, hidden: true, reason: "hidden", riskReasons: ["hidden"] });
			}
			if (businessObject) {
				return deniedField({ kind: baseKindValue, business: true, reason: "business-object", riskReasons: ["businessObject"] });
			}
			if (dynamicDictDenied) {
				return deniedField({ kind: "dict", reason: "policy-denied", riskReasons: ["dynamicDictUnclassified"] });
			}
			if (role === "unknown") {
				return deniedField({ kind: "unsupported", reason: "unsupported-shape", riskReasons: ["unsupportedRole"] });
			}
			if (role === "secret" || role === "credential-ref") {
				const policy = policyOf(rawPath, node, meta, role, "string");
				// B1：有效 ref 只能来自有效 value 层，缺失/非法不向 base/user 回退猜测。
				const effectiveRef = (() => {
					if (template) return null;
					const found = getRawAt(ctx.value, rawPath);
					if (!found.exists || typeof found.value !== "string" || found.value === "") return null;
					return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(found.value) ? found.value : null;
				})();
				const secretConfiguredValue = template
					? null
					: (role === "secret" ? secretConfigured(ctx.row, rawPath) : null);
				const field = {
					...base,
					description: "",
					kind: "string",
					role,
					hidden: false,
					businessObject: false,
					readable: true,
					writable: false,
					allowedOps: [],
					risk: policy.risk,
					riskReasons: policy.riskReasons,
					requiresConfirmation: policy.requiresConfirmation,
					readOnlyReason: policy.readOnlyReason,
					configured: secretConfiguredValue,
				};
				Object.defineProperty(field, HOST_SETTINGS_V2_INTERNAL_FIELD_META, {
					value: {
						rawPath: rawPath.map(String),
						role,
						...(role === "credential-ref" && !template ? { ref: effectiveRef } : {}),
					},
					enumerable: false,
					configurable: false,
					writable: false,
				});
				return field;
			}
			if (deniedKeyReason !== "") {
				return deniedField({ kind: baseKindValue, reason: "policy-denied", riskReasons: [deniedKeyReason] });
			}

			if (depth > HOST_SETTINGS_V2_LIMITS.maxDepth) {
				return deniedField({ kind: "unsupported", reason: "limit-exceeded", riskReasons: ["depthExceeded"] });
			}
			if (stack.has(node)) {
				return deniedField({ kind: "unsupported", reason: "unsupported-shape", riskReasons: ["schemaCycle"] });
			}

			let kind = baseKind(node);
			let options;
			if (nodeType === "union" || nodeType === "const") {
				const opts = enumOptions(node, resolveNode);
				if (!opts.ok) {
					if (opts.reason === "hidden" || opts.reason === "restricted" || opts.reason === "policy") {
						return deniedField({ kind: "union", reason: "policy-denied", riskReasons: ["unionBranchPolicy"] });
					}
					return deniedField({ kind: "unsupported", reason: "unsupported-shape", riskReasons: ["unsupportedShape"] });
				} else {
					kind = "enum";
					options = opts.options;
				}
			}
			if (kind === "unsupported") {
				return deniedField({ kind: "unsupported", reason: "unsupported-shape", riskReasons: ["unsupportedShape"] });
			}
			const policy = policyOf(rawPath, node, meta, role, kind);

			const nextStack = new Set(stack);
			nextStack.add(node);

			if (kind === "object") {
				const schemaKeys = new Set(Object.keys(isPlainRecord(node.dict) ? node.dict : {}));
				let extraKeys = false;
				for (const layer of [ctx.value, ctx.base, ctx.user]) {
					const found = getRawAt(layer, rawPath);
					if (!found.exists) continue;
					if (!isPlainRecord(found.value)) {
						ctx.incomplete = true;
						return {
							...base, kind, role: "plain", hidden: false, businessObject: false,
							readable: false, writable: false, allowedOps: [], risk: "blocked",
							riskReasons: ["shapeMismatch"], requiresConfirmation: "strong", readOnlyReason: "shape-mismatch",
						};
					}
					if (Object.keys(found.value).some((key) => !schemaKeys.has(key))) extraKeys = true;
				}
				if (extraKeys) {
					ctx.incomplete = true;
					return {
						...base, kind, role: "plain", hidden: false, businessObject: false,
						readable: false, writable: false, allowedOps: [], risk: "blocked",
						riskReasons: ["extraKeys"], requiresConfirmation: "strong", readOnlyReason: "extra-keys",
					};
				}
				const children = [];
				const childrenMap = isPlainRecord(node.dict) ? node.dict : {};
				const keys = Object.keys(childrenMap);
				if (keys.length > MAX_COLLECTION_ITEMS) {
					ctx.incomplete = true;
					return {
						...base, kind, role: "plain", hidden: false, businessObject: false,
						readable: false, writable: false, allowedOps: [], risk: "blocked",
						riskReasons: ["limitExceeded"], requiresConfirmation: "strong", readOnlyReason: "limit-exceeded",
					};
				}
				for (const key of keys) {
					const seg = displayKey(key, false);
					children.push(buildField(childrenMap[key], [...rawPath, key], [...patternPath, key], [...displayPath, seg], depth + 1, nextStack, template));
				}
				if (template) {
					return {
						...base,
						kind,
						role: "plain",
						hidden: false,
						businessObject: false,
						readable: true,
						writable: false,
						allowedOps: [],
						risk: policy.risk,
						riskReasons: policy.riskReasons,
						requiresConfirmation: policy.requiresConfirmation,
						readOnlyReason: policy.readOnlyReason,
						children,
					};
				}
				const aggregate = aggregateContainer(rawPath, children);
				return {
					...base,
					kind,
					role: "plain",
					hidden: false,
					businessObject: false,
					readable: true,
					writable: false,
					allowedOps: [],
					risk: policy.risk,
					riskReasons: policy.riskReasons,
					requiresConfirmation: policy.requiresConfirmation,
					readOnlyReason: policy.readOnlyReason,
					children,
					hasUserOverride: aggregate.hasUserOverride,
					source: aggregate.source,
				};
			}

			if (kind === "dict" || kind === "array") {
				const innerRef = node.inner;
				const inner = resolveNode(innerRef);
				if (!isPlainRecord(inner)) {
					ctx.incomplete = true;
					return {
						...base, kind: "unsupported", role: "plain", hidden: false, businessObject: false,
						readable: false, writable: false, allowedOps: [], risk: "blocked",
						riskReasons: ["unsupportedShape"], requiresConfirmation: "strong", readOnlyReason: "unsupported-shape",
					};
				}
				const item = buildField(innerRef, [...patternPath, "*"], [...patternPath, "*"], [...displayPath, "*"], depth + 1, nextStack, true, "", false);
				if (template) {
					// 模板只在集合 item 中出现，不再递归展开 value/children；仍携带嵌套 item 模板供结构化写校验。
					return {
						...base,
						kind,
						role: "plain",
						hidden: false,
						businessObject: false,
						readable: true,
						writable: false,
						allowedOps: [],
						risk: policy.risk,
						riskReasons: policy.riskReasons,
						requiresConfirmation: policy.requiresConfirmation,
						readOnlyReason: policy.readOnlyReason,
						children: [],
						...(item && item.kind !== "unsupported" ? { item } : {}),
						...(Object.keys(scalarConstraints(node, kind)).length > 0 ? { constraints: scalarConstraints(node, kind) } : {}),
					};
				}
				const children = [];
				let effectiveLength = 0;
				if (kind === "dict") {
					const keys = new Set();
					for (const layer of [ctx.value, ctx.base, ctx.user]) {
						const found = getRawAt(layer, rawPath);
						if (!found.exists) continue;
						if (!isPlainRecord(found.value)) {
							ctx.incomplete = true;
							return {
								...base, kind, role: "plain", hidden: false, businessObject: false,
								readable: false, writable: false, allowedOps: [], risk: "blocked",
								riskReasons: ["shapeMismatch"], requiresConfirmation: "strong", readOnlyReason: "shape-mismatch",
							};
						}
						for (const key of Object.keys(found.value)) keys.add(key);
					}
					for (const secret of ctx.secrets) {
						if (!isPlainRecord(secret) || !Array.isArray(secret.path)) continue;
						if (secret.path.length <= rawPath.length) continue;
						if (!rawPath.every((seg, i) => String(seg) === String(secret.path[i]))) continue;
						keys.add(String(secret.path[rawPath.length]));
					}
					const sorted = [...keys].sort();
					if (sorted.length > MAX_COLLECTION_ITEMS) {
						ctx.incomplete = true;
						return {
							...base, kind, role: "plain", hidden: false, businessObject: false,
							readable: false, writable: false, allowedOps: [], risk: "blocked",
							riskReasons: ["limitExceeded"], requiresConfirmation: "strong", readOnlyReason: "limit-exceeded",
						};
					}
					for (const key of sorted) {
						const seg = displayKey(key, true);
						children.push(buildField(innerRef, [...rawPath, key], [...patternPath, "*"], [...displayPath, seg], depth + 1, nextStack, false, "", false));
					}
				} else {
					let effectiveLen = 0;
					for (const layer of [ctx.value, ctx.base, ctx.user]) {
						const found = getRawAt(layer, rawPath);
						if (!found.exists) continue;
						if (!Array.isArray(found.value)) {
							ctx.incomplete = true;
							return {
								...base, kind, role: "plain", hidden: false, businessObject: false,
								readable: false, writable: false, allowedOps: [], risk: "blocked",
								riskReasons: ["shapeMismatch"], requiresConfirmation: "strong", readOnlyReason: "shape-mismatch",
							};
						}
					}
					const effectiveFound = getRawAt(ctx.value, rawPath);
					if (effectiveFound.exists && Array.isArray(effectiveFound.value)) effectiveLen = effectiveFound.value.length;
					if (effectiveLen > MAX_COLLECTION_ITEMS) {
						ctx.incomplete = true;
						return {
							...base, kind, role: "plain", hidden: false, businessObject: false,
							readable: false, writable: false, allowedOps: [], risk: "blocked",
							riskReasons: ["limitExceeded"], requiresConfirmation: "strong", readOnlyReason: "limit-exceeded",
						};
					}
					for (let index = 0; index < effectiveLen; index += 1) {
						const child = buildField(innerRef, [...rawPath, String(index)], [...patternPath, "*"], [...displayPath, String(index)], depth + 1, nextStack, false, "", false);
						child.present = true;
						children.push(child);
					}
					effectiveLength = effectiveLen;
				}
				const aggregate = aggregateContainer(rawPath, children);
				return {
					...base,
					kind,
					role: "plain",
					hidden: false,
					businessObject: false,
					readable: true,
					writable: false,
					allowedOps: [],
					risk: policy.risk,
					riskReasons: policy.riskReasons,
					requiresConfirmation: policy.requiresConfirmation,
					readOnlyReason: policy.readOnlyReason,
					children,
					item,
					...(kind === "array" ? { length: effectiveLength } : {}),
					hasUserOverride: aggregate.hasUserOverride,
					source: aggregate.source,
					...(Object.keys(scalarConstraints(node, kind)).length > 0 ? { constraints: scalarConstraints(node, kind) } : {}),
				};
			}

			// 标量 / enum 叶子
			const constraints = scalarConstraints(node, kind);
			const schemaDefaultRaw = Object.hasOwn(meta, "default") ? meta.default : undefined;
			const schemaDefault = Object.hasOwn(meta, "default") ? { known: true, value: meta.default } : { known: false };
			const field = {
				...base,
				kind,
				role: "plain",
				hidden: false,
				businessObject: false,
				readable: true,
				writable: false,
				allowedOps: [],
				risk: policy.risk,
				riskReasons: policy.riskReasons,
				requiresConfirmation: policy.requiresConfirmation,
				readOnlyReason: policy.readOnlyReason,
				...(Object.keys(constraints).length > 0 ? { constraints } : {}),
				...(options ? { options } : {}),
			};
			if (template) {
				if (schemaDefault.known && schemaDefault.value !== undefined) {
					const checkedDefault = safeScalar(schemaDefault.value);
					if (checkedDefault.ok) field.defaultValue = checkedDefault.value;
				}
				return field;
			}

			const resolved = getRawAt(ctx.value, rawPath);
			if (resolved.exists) {
				const checked = safeScalar(resolved.value);
				if (!checked.ok) {
					ctx.incomplete = true;
					return {
						...field,
						readable: false,
						risk: "sensitive",
						riskReasons: [...new Set([...field.riskReasons, "valueRedacted"])],
						readOnlyReason: "value-redacted",
					};
				}
				if (kind === "enum" && Array.isArray(options)) {
					const matches = options.some((option) => sameJson(option.value, checked.value));
					if (!matches) {
						ctx.incomplete = true;
						return {
							...field,
							readable: false,
							risk: "sensitive",
							riskReasons: [...new Set([...field.riskReasons, "valueNotInEnum"])],
							readOnlyReason: "value-not-in-enum",
						};
					}
				}
				field.value = checked.value;
			}

			const userResolved = ctx.userState === "valid" ? getRawAt(ctx.user, rawPath) : { exists: false };
			const baseResolved = ctx.baseState === "valid" ? getRawAt(ctx.base, rawPath) : { exists: false };
			const hasUserOverride = ctx.userState === "valid" ? userResolved.exists : null;
			let source;
			if (ctx.userState === "valid" && userResolved.exists) {
				source = "user";
			} else if (ctx.userState === "valid" && ctx.baseState === "valid" && baseResolved.exists && baseResolved.value !== undefined) {
				// base 层拥有该路径即证明来自组合默认；即使数值恰好等于 schema 默认，
				// 也不靠“值相等”推断 default（无法区分 base 已含默认）。
				source = "inherited";
			} else if (ctx.userState === "valid" && ctx.baseState === "valid" && schemaDefault.known) {
				source = "default";
			} else {
				source = "unknown";
			}
			field.source = source;
			field.hasUserOverride = hasUserOverride;
			if (schemaDefault.known && schemaDefault.value !== undefined) {
				const checkedDefault = safeScalar(schemaDefault.value);
				if (checkedDefault.ok) field.defaultValue = checkedDefault.value;
				else ctx.incomplete = true;
			}
			if (ctx.baseState === "valid" && ctx.userState === "valid" && baseResolved.exists && baseResolved.value !== undefined) {
				const checkedInherited = safeScalar(baseResolved.value);
				if (checkedInherited.ok) field.inheritedValue = checkedInherited.value;
				else ctx.incomplete = true;
			}
			return field;
		};

		let fields;
		try {
			const rootChildren = [];
			const rootDict = isPlainRecord(root.dict) ? root.dict : {};
			const rootKeys = Object.keys(rootDict);
			if (rootKeys.length > MAX_FIELDS_PER_NAMESPACE) throw new NamespaceProjectionError("too-many-fields");
			for (const key of rootKeys) {
				const seg = displayKey(key, false);
				rootChildren.push(buildField(rootDict[key], [key], [key], [seg], 0, new Set(), false));
			}
			fields = rootChildren;
		} catch (error) {
			if (error instanceof NamespaceProjectionError) {
				return { ...baseMeta, complete: false, readOnlyReason: error.reason, fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
			}
			return { ...baseMeta, complete: false, readOnlyReason: "projection-failed", fields: [], fieldCount: 0, overrideCount: 0, deltaCount: 0 };
		}

		let fieldCount = 0;
		let overrideCount = 0;
		let deltaCount = 0;
		const countField = (field) => {
			if (Array.isArray(field.children) && field.children.length > 0) {
				for (const child of field.children) countField(child);
				return;
			}
			fieldCount += 1;
			if (field.hasUserOverride === true) overrideCount += 1;
			if (field.source === "user" || field.source === "inherited") deltaCount += 1;
		};
		for (const field of fields) countField(field);
		if (typeof writeAuthorizer === "function") {
			const decorate = (field, ancestors) => {
				let decision = null;
				try {
					decision = writeAuthorizer({
						settings: writeInfo.settings,
						ns,
						editor,
						desktopUi,
						dedicated,
						field,
						ancestors,
						writeAvailable: writeInfo.canWrite === true,
						secretWriteAvailable: writeInfo.secretWriteAvailable === true,
						credentialWriteAvailable: writeInfo.credentialWriteAvailable === true,
						trustedNamespace: trustedNs,
						writeSnapshot: writeInfo.writeSnapshot,
					});
				} catch {
					decision = null;
				}
				decision = isPlainRecord(decision) ? decision : {};
				if (["normal", "sensitive", "blocked"].includes(decision.risk)) field.risk = decision.risk;
				if (Array.isArray(decision.riskReasons)) {
					field.riskReasons = [...new Set(decision.riskReasons.filter((reason) => typeof reason === "string" && reason !== ""))];
				}
				if (decision.requiresConfirmation === "normal" || decision.requiresConfirmation === "strong") {
					field.requiresConfirmation = decision.requiresConfirmation;
				}
				const writable = writeInfo.canWrite === true && decision.writable === true;
				field.writable = writable;
				field.allowedOps = writable && Array.isArray(decision.allowedOps)
					? decision.allowedOps.filter((op) => op === "set" || op === "unset")
					: [];
				if (writable) delete field.readOnlyReason;
				else if (typeof decision.readOnlyReason === "string" && decision.readOnlyReason !== "") {
					field.readOnlyReason = decision.readOnlyReason;
				}
				if (Array.isArray(field.children)) {
					for (const child of field.children) decorate(child, [...ancestors, field]);
				}
			};
			for (const field of fields) decorate(field, []);
		}
		const view = {
			...baseMeta,
			// 完整性仅是投影诊断，不是写授权：本切片无写端点；未来写必须由独立
			// capability + 字段级 policy/prepare 门禁校验，不得只凭 complete:true 放行。
			complete: !ctx.incomplete,
			...(dedicated
				? { readOnlyReason: "dedicated-page" }
				: directoryBlocked
					? { readOnlyReason: "dedicated-directory-unavailable" }
					: (!ctx.incomplete ? {} : { readOnlyReason: "projection-incomplete" })),
			fields,
			fieldCount,
			overrideCount,
			deltaCount,
		};
		return view;
	};

	const namespaceMap = (rows) => {
		const map = new Map();
		for (const row of rows) {
			if (!isPlainRecord(row) || !validNamespaceName(row.ns)) continue;
			if (!map.has(row.ns)) map.set(row.ns, []);
			map.get(row.ns).push(row);
		}
		return map;
	};

	const normalizeWriteGate = (hook, settings, context, fallbackReason) => {
		if (typeof hook !== "function") {
			return { available: false, reason: "", optedIn: false, secure: false, transport: "unknown" };
		}
		let value;
		try { value = hook(settings, context); } catch { value = null; }
		value = isPlainRecord(value) ? value : {};
		const available = value.available === true;
		const transport = value.transport === "https" || value.transport === "loopback" || value.transport === "insecure-opt-in" || value.transport === "insecure"
			? value.transport
			: "unknown";
		return {
			available,
			reason: typeof value.reason === "string" && value.reason !== "" ? value.reason : (available ? "" : fallbackReason),
			optedIn: value.optedIn === true,
			secure: value.secure === true,
			transport,
		};
	};

	const capabilities = (settings, context = {}) => {
		const read = readRows(settings);
		const write = read.ok
			? (writeCapability(settings) || { available: false, reasons: {} })
			: { available: false, reasons: {} };
		const directoryUnavailable = context?.dedicatedDirectoryUnavailable === true;
		const scalarWrite = read.ok && write.available === true && !directoryUnavailable;
		const secretGate = read.ok
			? normalizeWriteGate(secretCapability, settings, context, "secret-write-unavailable")
			: { available: false, reason: "dynamicRead-unavailable", optedIn: false, secure: false, transport: "unknown" };
		const credentialGate = read.ok
			? normalizeWriteGate(credentialCapability, settings, context, "credential-write-unavailable")
			: { available: false, reason: "dynamicRead-unavailable", optedIn: false, secure: false, transport: "unknown" };
		const secretWrite = read.ok && !directoryUnavailable && secretGate.available === true;
		const credentialWrite = read.ok && !directoryUnavailable && credentialGate.available === true;
		// T11：审计可读独立于设置可写/安全传输；仅取决于审计存储当前可用。
		let auditRead = false;
		if (typeof auditReadCapability === "function") {
			try { auditRead = auditReadCapability(settings, context) === true; } catch { auditRead = false; }
		}
		const features = {
			dynamicRead: read.ok,
			scalarWrite,
			structuredWrite: scalarWrite,
			secretWrite,
			credentialWrite,
			auditRead,
		};
		const reasons = read.ok ? {} : { dynamicRead: read.reason };
		if (read.ok && !scalarWrite) {
			if (directoryUnavailable) {
				reasons.scalarWrite = "dedicated-directory-unavailable";
				reasons.structuredWrite = "dedicated-directory-unavailable";
			} else if (typeof write.reasons?.scalarWrite === "string" && write.reasons.scalarWrite !== "") {
				reasons.scalarWrite = write.reasons.scalarWrite;
				reasons.structuredWrite = write.reasons.scalarWrite;
			}
		}
		if (read.ok && !secretWrite) {
			if (directoryUnavailable) reasons.secretWrite = "dedicated-directory-unavailable";
			else if (secretGate.reason) reasons.secretWrite = secretGate.reason;
		}
		if (read.ok && !credentialWrite) {
			if (directoryUnavailable) reasons.credentialWrite = "dedicated-directory-unavailable";
			else if (credentialGate.reason) reasons.credentialWrite = credentialGate.reason;
		}
		return {
			ok: true,
			contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION,
			epoch,
			policyVersion: HOST_SETTINGS_V2_POLICY_VERSION,
			features,
			reasons,
			secretWrite: {
				enabled: secretWrite,
				optedIn: secretGate.optedIn,
				secureTransport: secretGate.secure,
				transport: secretGate.transport,
			},
			credentialWrite: {
				enabled: credentialWrite,
				optedIn: credentialGate.optedIn,
				secureTransport: credentialGate.secure,
				transport: credentialGate.transport,
			},
			limits: { ...HOST_SETTINGS_V2_LIMITS },
			host: {
				dshVersion: safeText(typeof hostVersion === "function" ? hostVersion() : "", 80),
				pluginVersion: safeText(typeof pluginVersion === "function" ? pluginVersion() : "", 80),
			},
		};
	};

	const namespaces = (settings, { limit, cursor, dedicatedNamespaces, writeSnapshot, dedicatedDirectoryUnavailable = false, context = {} } = {}) => {
		const read = readRows(settings);
		if (!read.ok) {
			return {
				status: 503,
				body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "capability-unavailable", reason: read.reason },
			};
		}
		let parsedLimit = HOST_SETTINGS_V2_DEFAULT_LIMIT;
		if (limit !== undefined && limit !== null && limit !== "") {
			if (typeof limit === "number") parsedLimit = limit;
			else if (typeof limit === "string" && /^[1-9][0-9]*$/.test(limit)) parsedLimit = Number(limit);
			else return { status: 400, body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "invalid-limit" } };
			if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > HOST_SETTINGS_V2_MAX_LIMIT) {
				return { status: 400, body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "invalid-limit" } };
			}
		}
		let afterNs = null;
		if (cursor !== undefined && cursor !== null && cursor !== "") {
			afterNs = decodeCursor(cursorSecret, epoch, cursor);
			if (afterNs === null) {
				return { status: 400, body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "invalid-cursor" } };
			}
		}
		const dedicated = new Set(DEDICATED_MOBILE_NAMESPACES);
		for (const ns of Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []) {
			if (validNamespaceName(ns)) dedicated.add(ns);
		}
		const map = namespaceMap(read.rows);
		const writeState = writeCapability(settings) || { available: false, reasons: {} };
		const secretGate = normalizeWriteGate(secretCapability, settings, context, "secret-write-unavailable");
		const credentialGate = normalizeWriteGate(credentialCapability, settings, context, "credential-write-unavailable");
		const writeInfo = {
			settings,
			canWrite: writeState.available === true && dedicatedDirectoryUnavailable !== true,
			writeSnapshot,
			dedicatedDirectoryUnavailable: dedicatedDirectoryUnavailable === true,
			secretWriteAvailable: secretGate.available === true,
			credentialWriteAvailable: credentialGate.available === true,
		};
		const allNs = [...map.keys()].sort();
		const filtered = afterNs === null ? allNs : allNs.filter((ns) => ns > afterNs);
		const pageNs = filtered.slice(0, parsedLimit);
		const items = [];
		for (const ns of pageNs) {
			const rows = map.get(ns);
			let view;
			if (rows.length !== 1) {
				const first = rows[0] ?? {};
				const autoGenerate = first.autoGenerate === true;
				const applies = normalizeApplies(first.applies);
				const dedicatedNs = dedicated.has(ns);
				const duplicatePlugin = pluginIdFromSnapshot(ns, writeInfo?.writeSnapshot);
				view = {
					ns,
					title: safeText(KNOWN_TITLES.get(ns), MAX_TEXT_TITLE) || safeText(ns, MAX_TEXT_TITLE) || ns,
					revision: Number.isInteger(first.revision) ? first.revision : null,
					autoGenerate,
					applies,
					editor: dedicatedNs ? "dedicated" : KNOWN_DESKTOP_UI_NAMESPACES.has(ns) ? "desktop" : "dynamic",
					desktopUi: KNOWN_DESKTOP_UI_NAMESPACES.has(ns) ? "known" : "unknown",
					builtin: KNOWN_BUILTIN_NAMESPACES.has(ns) || dedicatedNs || KNOWN_DESKTOP_UI_NAMESPACES.has(ns) || /^@deepseek-ai\//.test(duplicatePlugin),
					...(duplicatePlugin ? { pluginId: duplicatePlugin } : {}),
					complete: false,
					readOnlyReason: "descriptor-duplicate",
					fields: [],
					fieldCount: 0,
					overrideCount: 0,
					deltaCount: 0,
				};
			} else {
				view = buildNamespace(rows[0], ns, dedicated, writeInfo);
			}
			items.push({
				ns: view.ns,
				title: view.title,
				revision: view.revision,
				autoGenerate: view.autoGenerate,
				applies: view.applies,
				editor: view.editor,
				desktopUi: view.desktopUi,
				builtin: view.builtin === true,
				...(view.pluginId ? { pluginId: view.pluginId } : {}),
				writable: Array.isArray(view.fields) && view.fields.some(hasWritableField),
				...(view.readOnlyReason ? { readOnlyReason: view.readOnlyReason } : {}),
				fieldCount: view.fieldCount ?? 0,
				overrideCount: view.overrideCount ?? 0,
				deltaCount: view.deltaCount ?? 0,
			});
		}
		const nextCursor = filtered.length > pageNs.length && pageNs.length > 0
			? encodeCursor(cursorSecret, epoch, pageNs[pageNs.length - 1])
			: null;
		return {
			status: 200,
			body: {
				ok: true,
				contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION,
				epoch,
				generatedAt: typeof now === "function" ? now() : new Date().toISOString(),
				items,
				nextCursor,
			},
		};
	};

	const describe = (settings, { ns, dedicatedNamespaces, writeSnapshot, dedicatedDirectoryUnavailable = false, context = {} } = {}) => {
		if (!validNamespaceName(ns)) {
			return { status: 400, body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "bad-request" } };
		}
		const read = readRows(settings);
		if (!read.ok) {
			return {
				status: 503,
				body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "capability-unavailable", reason: read.reason },
			};
		}
		const map = namespaceMap(read.rows);
		const rows = map.get(ns);
		if (!rows || rows.length === 0) {
			return { status: 404, body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "namespace-gone" } };
		}
		if (rows.length > 1) {
			return { status: 409, body: { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error: "namespace-ambiguous" } };
		}
		const dedicated = new Set(DEDICATED_MOBILE_NAMESPACES);
		for (const extra of Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []) {
			if (validNamespaceName(extra)) dedicated.add(extra);
		}
		const writeState = writeCapability(settings) || { available: false, reasons: {} };
		const secretGate = normalizeWriteGate(secretCapability, settings, context, "secret-write-unavailable");
		const credentialGate = normalizeWriteGate(credentialCapability, settings, context, "credential-write-unavailable");
		const view = buildNamespace(rows[0], ns, dedicated, {
			settings,
			canWrite: writeState.available === true && dedicatedDirectoryUnavailable !== true,
			writeSnapshot,
			dedicatedDirectoryUnavailable: dedicatedDirectoryUnavailable === true,
			secretWriteAvailable: secretGate.available === true,
			credentialWriteAvailable: credentialGate.available === true,
		});
		return {
			status: 200,
			body: {
				ok: true,
				contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION,
				view: {
					epoch: view.epoch,
					policyVersion: view.policyVersion,
					ns: view.ns,
					title: view.title,
					revision: view.revision,
					autoGenerate: view.autoGenerate,
					applies: view.applies,
					editor: view.editor,
					desktopUi: view.desktopUi,
					builtin: view.builtin === true,
					...(view.pluginId ? { pluginId: view.pluginId } : {}),
					complete: view.complete,
					...(view.readOnlyReason ? { readOnlyReason: view.readOnlyReason } : {}),
					fields: view.fields,
				},
			},
		};
	};

	return {
		epoch,
		contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION,
		policyVersion: HOST_SETTINGS_V2_POLICY_VERSION,
		capabilities,
		namespaces,
		describe,
	};
};
