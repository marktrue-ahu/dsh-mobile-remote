// #231 / #246 / #247（T8/T9）：宿主设置 v2 标量 + 结构化字段写入（prepare/mutate）、策略、CAS 与审计接入。
//
// T9 范围：在 T8 标量叶 set/unset 上增加安全子树 object/array（及受策略允许的 dict）
// 整体结构化 set；强制 expectedRevision 与完整子树安全证明；不实现 secret/credential 写（T10）、
// 审计查询（T11）。安全与降级约束见 #231 note 4959 §1/§3/§5。
import crypto from "node:crypto";
import {
	HOST_SETTINGS_V2_CONTRACT_VERSION,
	HOST_SETTINGS_V2_LIMITS,
	HOST_SETTINGS_V2_MAX_FIELDS,
	HOST_SETTINGS_V2_POLICY_VERSION,
	checkScalarContent,
	isKnownBuiltinNamespace,
	isKnownDesktopUiNamespace,
} from "./host-settings-v2.js";
import { sanitizeAuditFields } from "./host-settings-audit.js";

export const HOST_SETTINGS_V2_WRITE_POLICY = Object.freeze({
	version: 4,
	scalarKinds: Object.freeze(["string", "integer", "number", "boolean", "enum"]),
	containerKinds: Object.freeze(["object", "array", "dict"]),
	ticketTtlMs: 60_000,
	maxTickets: 256,
	requestMemoryMs: 10 * 60_000,
	maxRequestEntries: 512,
});

const isPlainRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const SAFE_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_FIELD_ID = /^[A-Za-z0-9_-]{1,120}$/;
const UUID_STRICT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validNamespaceName = (ns) =>
	typeof ns === "string" && ns.length > 0 && ns.length <= 200 && !/[\u0000-\u001f\u007f]/.test(ns);

const nowMs = (now) => {
	try {
		const value = typeof now === "function" ? now() : Date.now();
		if (value instanceof Date) return value.getTime();
		if (typeof value === "number" && Number.isFinite(value)) return value;
		if (typeof value === "string") {
			const parsed = Date.parse(value);
			if (Number.isFinite(parsed)) return parsed;
		}
	} catch { /* ignore */ }
	return Date.now();
};

const isoOf = (ms) => new Date(ms).toISOString();
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const hmacHex = (key, text) => crypto.createHmac("sha256", key).update(text).digest("hex");

const wordsOf = (text) => String(text ?? "")
	.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
	.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
	.replace(/[^A-Za-z0-9]+/g, " ")
	.toLowerCase()
	.split(/\s+/)
	.filter(Boolean);

const CATEGORY_TOKENS = Object.freeze({
	permissionSecurity: new Set([
		"permission", "permissions", "security", "sandbox", "approval", "approvals", "auth",
		"authorization", "access", "policy", "consent", "consents", "grant", "grants", "trusted",
		"trust", "disclosure", "acknowledged", "allowlist", "blocklist", "allow", "deny", "guard",
		"isolation", "privilege", "privileges", "role", "roles", "admin", "acl", "rbac",
	]),
	networkProxy: new Set([
		"proxy", "proxies", "network", "host", "hosts", "hostname", "port", "url", "urls", "uri",
		"uris", "endpoint", "endpoints", "origin", "origins", "socket", "ip", "dns", "tls", "ssl",
		"cert", "certificate", "gateway", "bind", "interface", "listen", "websearch", "search",
	]),
	updateSource: new Set([
		"update", "updates", "registry", "registries", "source", "sources", "mirror", "mirrors",
		"channel", "channels", "release", "releases", "upgrade", "upgrades", "manifest",
	]),
	pathUrl: new Set([
		"path", "paths", "dir", "dirs", "directory", "directories", "cwd", "file", "files",
		"filename", "filepath", "folder", "root", "location", "download", "downloads", "upload",
		"uploads", "baseurl",
	]),
	headersCredentials: new Set([
		"header", "headers", "cookie", "cookies", "token", "tokens", "secret", "secrets",
		"password", "passwd", "passphrase", "credential", "credentials", "key", "keys", "apikey",
		"bearer", "ref", "refs",
	]),
	scriptsTools: new Set([
		"script", "scripts", "command", "commands", "shell", "exec", "execute", "tool", "tools",
		"plugin", "plugins", "hook", "hooks", "mcp", "skill", "skills", "browser", "terminal",
		"workspace", "process", "spawn", "code",
	]),
	destructiveOverride: new Set([
		"delete", "deletes", "remove", "removes", "reset", "resets", "restore", "restores",
		"overwrite", "purge", "destroy", "destructive", "force", "override", "overrides", "unset",
	]),
});

const writeCategoriesOf = (ns, path) => {
	const words = new Set([
		...wordsOf(ns),
		...path.flatMap((segment) => wordsOf(segment)),
	]);
	const reasons = [];
	for (const [reason, tokens] of Object.entries(CATEGORY_TOKENS)) {
		let hit = false;
		for (const token of tokens) {
			if (words.has(token)) { hit = true; break; }
		}
		if (hit) reasons.push(reason);
	}
	return reasons;
};

const safeFieldId = (value) => typeof value === "string" && SAFE_FIELD_ID.test(value);
const safeRequestId = (value) => typeof value === "string" && SAFE_REQUEST_ID.test(value);

const scalarKind = (kind) => HOST_SETTINGS_V2_WRITE_POLICY.scalarKinds.includes(kind);

const CORDIS_ORIGINAL = Symbol.for("cordis.original");

/** 解包 Cordis 可追踪代理（service/ctx.get 返回的 Proxy）；不读取代理方法的 toString。 */
export const unwrapCordisOriginal = (value) => {
	let current = value;
	let depth = 0;
	while (current && (typeof current === "object" || typeof current === "function") && depth < 8) {
		let original;
		try { original = current[CORDIS_ORIGINAL]; } catch { return current; }
		if (original === undefined || original === current) break;
		current = original;
		depth += 1;
	}
	return current;
};

/**
 * 已知已核实 DSH `SettingsForms` 实现的完整运行时指纹（#246 二轮 B1）。
 * 只接受与真实打包产物逐字节一致的 mutate/write 函数源码哈希（仅归一 CRLF）；
 * 打包格式/压缩/版本变化即不再匹配 → fail-closed 只读，需更新指纹表或由宿主注入
 * 显式可信 attestation。测试夹具见 test/fixtures/dsh-settings-forms-runtime.json。
 */
const settingsFingerprintHash = (source) =>
	crypto.createHash("sha256").update(String(source).replace(/\r\n/g, "\n")).digest("hex");

export const KNOWN_DSH_SETTINGS_FORMS_FINGERPRINTS = Object.freeze([
	Object.freeze({
		package: "@deepseek-ai/dsh-settings@0.3.0-rc.4",
		constructorName: "SettingsForms",
		mutateLength: 3,
		writeLength: 3,
		mutateSha256: "8f024a874c8137f252e682c240ab49152510654ce4129e5a9d97700bf19ae5e8",
		writeSha256: "2ab35c2d6d89770f97dfe0ce08eb90876191727ade33c08c8e0d536368089bc1",
	}),
]);

export const verifySettingsCasMethodShape = ({
	constructorName,
	mutateSource,
	writeSource,
	mutateLength,
	writeLength,
}) => {
	if (constructorName !== "SettingsForms") return false;
	if (typeof mutateSource !== "string" || typeof writeSource !== "string") return false;
	if (mutateSource.includes("[native code]") || writeSource.includes("[native code]")) return false;
	const mutateSha256 = settingsFingerprintHash(mutateSource);
	const writeSha256 = settingsFingerprintHash(writeSource);
	return KNOWN_DSH_SETTINGS_FORMS_FINGERPRINTS.some((shape) =>
		shape.constructorName === constructorName &&
		shape.mutateLength === mutateLength &&
		shape.writeLength === writeLength &&
		shape.mutateSha256 === mutateSha256 &&
		shape.writeSha256 === writeSha256);
};

export const verifySettingsCasContract = (settings) => {
	if (!settings || typeof settings !== "object") return false;
	let writable = false;
	try { writable = settings.writable === true; } catch { return false; }
	if (!writable) return false;
	const raw = unwrapCordisOriginal(settings);
	if (!raw || typeof raw !== "object") return false;
	const constructorName = raw.constructor?.name;
	if (typeof raw.mutate !== "function" || typeof raw.write !== "function") return false;
	let mutateSource;
	let writeSource;
	try {
		mutateSource = Function.prototype.toString.call(raw.mutate);
		writeSource = Function.prototype.toString.call(raw.write);
	} catch { return false; }
	return verifySettingsCasMethodShape({
		constructorName,
		mutateSource,
		writeSource,
		mutateLength: raw.mutate.length,
		writeLength: raw.write.length,
	});
};

/**
 * 显式可信写入映射（来源 bundle + 具体包 + entry + 路径模板 + 动作）。
 * 未命中任何规则时默认 sensitive/strong；恢复继承/unset 一律 sensitive（不走映射）。
 */
export const HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY = Object.freeze({
	version: 1,
	entries: Object.freeze([
		Object.freeze({
			id: "dsh-base/web-search-deepseek",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-web-search-deepseek",
			entryId: "web-search-deepseek",
			paths: Object.freeze(["model", "maxTokens"]),
			actions: Object.freeze(["set"]),
		}),
		Object.freeze({
			id: "dsh-base/subagent",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-subagent",
			entryId: "subagent",
			paths: Object.freeze(["maxDepth", "maxActiveSubagents"]),
			actions: Object.freeze(["set"]),
		}),
		Object.freeze({
			id: "dsh-base/agent-loop",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-agent-loop",
			entryId: "agent-loop",
			paths: Object.freeze(["maxParallelToolCalls"]),
			actions: Object.freeze(["set"]),
		}),
		Object.freeze({
			id: "dsh-web-app/action-cards",
			source: "@deepseek-ai/dsh-web-app",
			packageName: "@deepseek-ai/dsh-action-cards",
			entryId: "action-cards",
			paths: Object.freeze(["enabled"]),
			actions: Object.freeze(["set"]),
		}),
	]),
});

/**
 * 证明 entry 由指定可信 bundle 的某个真实 patch `insert` 顶层行提供（#246 三轮 B2）：
 * 必须有 PatchIndex 归属（`index.entry(entryId)` 指向 embedded/insert 的补丁下标），
 * 该下标按 bundle 层 patch 展平顺序确定所属层且层 packageName === source，
 * 并且该 patch 的 `insert` 数组确有同 id/同包名行。缺 index/空归属/仅 metadata 或
 * 非语义 insert/同名覆盖/归属层不符一律 false，不回退递归扫描。
 */
export const entryProvidedByBundle = (loaded, { source, entryId, packageName }) => {
	const layers = loaded?.profile?.layers;
	if (!Array.isArray(layers)) return false;
	if (typeof loaded?.index?.entry !== "function") return false;
	const owner = loaded.index.entry(entryId);
	if (!owner || typeof owner !== "object") return false;
	if (owner.type !== "embedded" || owner.key !== "insert" || !Number.isInteger(owner.index) || owner.index < 0) return false;
	let offset = 0;
	for (const layer of layers) {
		const patches = Array.isArray(layer?.patches) ? layer.patches : [];
		if (owner.index >= offset && owner.index < offset + patches.length) {
			if (layer.packageName !== source) return false;
			const patch = patches[owner.index - offset];
			if (!patch || typeof patch !== "object" || Array.isArray(patch)) return false;
			if (!Array.isArray(patch.insert)) return false;
			return patch.insert.some((row) =>
				row !== null &&
				typeof row === "object" &&
				!Array.isArray(row) &&
				row.id === entryId &&
				row.name === packageName);
		}
		offset += patches.length;
	}
	return false;
};

export const matchTrustedWritePolicy = ({ ns, path, action, entries, startedBundles, loaded }) => {
	if (action !== "set") return null;
	if (!Array.isArray(entries) || !Array.isArray(startedBundles)) return null;
	const matches = entries.filter((entry) => entry?.options?.id === ns);
	if (matches.length !== 1) return null;
	const packageName = typeof matches[0]?.options?.name === "string" ? matches[0].options.name.trim() : "";
	if (packageName === "") return null;
	const pathTemplate = Array.isArray(path) ? path.join(".") : "";
	if (pathTemplate === "") return null;
	for (const rule of HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY.entries) {
		if (rule.entryId !== ns || rule.packageName !== packageName) continue;
		if (!startedBundles.includes(rule.source)) continue;
		if (!entryProvidedByBundle(loaded, { source: rule.source, entryId: rule.entryId, packageName: rule.packageName })) continue;
		if (!rule.actions.includes(action)) continue;
		if (!rule.paths.includes(pathTemplate)) continue;
		return { rule, source: rule.source, packageName, entryId: rule.entryId, pathTemplate, action };
	}
	return null;
};

const fieldErrorsOf = (errors) => (Array.isArray(errors) && errors.length > 0
	? errors.slice(0, 64).map((item) => ({
		fieldId: typeof item?.fieldId === "string" ? item.fieldId.slice(0, 120) : "unknown",
		code: typeof item?.code === "string" && /^[a-z][a-z0-9-]{0,47}$/.test(item.code) ? item.code : "invalid",
	}))
	: undefined);

const errorBody = (error, extra = {}) => {
	const body = { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, error };
	if (extra.requestId && safeRequestId(extra.requestId)) body.requestId = extra.requestId;
	if (extra.fieldErrors) body.fieldErrors = fieldErrorsOf(extra.fieldErrors);
	if (Number.isInteger(extra.latestRevision) && extra.latestRevision >= 0) body.latestRevision = extra.latestRevision;
	if (extra.view) body.view = extra.view;
	if (extra.result) body.result = extra.result;
	if (extra.refreshRequired === true) body.refreshRequired = true;
	return body;
};

const okBody = (extra) => ({ ok: true, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, ...extra });

const validateScalarValue = (field, value) => {
	const kind = field.kind;
	const constraints = isPlainRecord(field.constraints) ? field.constraints : {};
	if (kind === "string") {
		if (typeof value !== "string") return { error: "invalid-type" };
		// 与读投影完全同源：trim + scrubScalar + UTF-16 长度 + isUnsafeScalarString；
		// 通过后写入规范化（trim）值，确保写后 describe 仍完整可读。
		const shared = checkScalarContent(value);
		if (!shared.ok) return { error: shared.code === "too-long" ? "too-long" : "invalid-value" };
		const normalized = shared.value;
		const chars = normalized.length;
		if (Number.isInteger(constraints.minLength) && chars < constraints.minLength) return { error: "too-short" };
		if (Number.isInteger(constraints.maxLength) && chars > constraints.maxLength) return { error: "too-long" };
		return { error: null, value: normalized };
	}
	if (kind === "integer") {
		if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return { error: "invalid-type" };
		if (typeof constraints.min === "number" && value < constraints.min) return { error: "out-of-range" };
		if (typeof constraints.max === "number" && value > constraints.max) return { error: "out-of-range" };
		if (typeof constraints.step === "number" && constraints.step > 0) {
			const base = typeof constraints.min === "number" ? constraints.min : 0;
			if (!Number.isInteger((value - base) / constraints.step)) return { error: "invalid-step" };
		}
		return { error: null, value };
	}
	if (kind === "number") {
		if (typeof value !== "number" || !Number.isFinite(value)) return { error: "invalid-type" };
		if (typeof constraints.min === "number" && value < constraints.min) return { error: "out-of-range" };
		if (typeof constraints.max === "number" && value > constraints.max) return { error: "out-of-range" };
		if (typeof constraints.step === "number" && constraints.step > 0) {
			const base = typeof constraints.min === "number" ? constraints.min : 0;
			const ratio = (value - base) / constraints.step;
			if (Math.abs(ratio - Math.round(ratio)) > 1e-9) return { error: "invalid-step" };
		}
		return { error: null, value };
	}
	if (kind === "boolean") {
		if (typeof value !== "boolean") return { error: "invalid-type" };
		return { error: null, value };
	}
	if (kind === "enum") {
		const options = Array.isArray(field.options) ? field.options : [];
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return { error: "invalid-type" };
		const match = options.some((option) => option?.value === value);
		if (!match) return { error: "not-in-enum" };
		return { error: null, value };
	}
	return { error: "not-writable" };
};

const isContainerKind = (kind) => kind === "object" || kind === "array" || kind === "dict";

const SAFE_STRUCTURED_KEY = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/;
const UNSAFE_KEY_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const MAX_STRUCTURED_DEPTH = HOST_SETTINGS_V2_LIMITS.maxDepth;
const MAX_STRUCTURED_COLLECTION = 50;
const MAX_STRUCTURED_NODES = 1000;

/**
 * 完整子树安全证明（T9）：plain/可读/非 hidden/非业务对象/非 blocked；
 * object 必须具备全部静态可标识子字段；array/dict 必须具备可校验的 item 模板
 * （递归数组/对象模板），不支持/策略拒绝/隐藏/密钥/未知角色任一出现即 false。
 */
const safeStructuredNode = (field, seen = new Set(), depth = 0) => {
	if (!field || typeof field !== "object" || depth > MAX_STRUCTURED_DEPTH) return false;
	if (seen.has(field)) return false;
	if (field.role !== "plain" || field.hidden === true || field.businessObject === true) return false;
	if (field.readable !== true || field.risk === "blocked") return false;
	const kind = field.kind;
	if (kind === "object") {
		if (!Array.isArray(field.children)) return false;
		const nextSeen = new Set(seen);
		nextSeen.add(field);
		const keys = new Set();
		for (const child of field.children) {
			if (!safeStructuredNode(child, nextSeen, depth + 1)) return false;
			const childPath = Array.isArray(child.path) ? child.path : [];
			const key = childPath[childPath.length - 1];
			if (typeof key !== "string" || key === "" || key === "*" || UNSAFE_KEY_NAMES.has(key) || keys.has(key)) return false;
			keys.add(key);
		}
		return true;
	}
	if (kind === "array" || kind === "dict") {
		const nextSeen = new Set(seen);
		nextSeen.add(field);
		if (!field.item || !safeStructuredNode(field.item, nextSeen, depth + 1)) return false;
		// B1：父容器授权还必须逐个核验实际投影成员（脱敏字符串/非法枚举/不可读嵌套对象等单成员
		// 不安全时整容器只读）；不能仅凭 item 模板安全放行。
		const actualChildren = Array.isArray(field.children) ? field.children : [];
		for (const child of actualChildren) {
			if (!safeStructuredNode(child, nextSeen, depth + 1)) return false;
		}
		return true;
	}
	if (kind === "enum") return Array.isArray(field.options) && field.options.length > 0;
	return kind === "string" || kind === "integer" || kind === "number" || kind === "boolean";
};

/** 汇总结构化子树风险与原因（用于整树确认强度；trusted 时剔除“未证明身份”噪声）。 */
const structuredSubtreeRisk = (field, trusted, reasonsOut, seen = new Set(), depth = 0) => {
	if (!field || typeof field !== "object" || seen.has(field) || depth > MAX_STRUCTURED_DEPTH) return "blocked";
	const nextSeen = new Set(seen);
	nextSeen.add(field);
	const reasons = new Set(Array.isArray(field.riskReasons) ? field.riskReasons : []);
	if (trusted) {
		reasons.delete("thirdPartyUnclassified");
		reasons.delete("packageUnverified");
		reasons.delete("writeIdentityUnproven");
	}
	let risk = field.risk === "blocked" ? "blocked" : field.risk === "sensitive" ? "sensitive" : "normal";
	if (risk === "sensitive" && reasons.size === 0) risk = "normal";
	for (const reason of reasons) if (typeof reason === "string" && reason !== "") reasonsOut.add(reason);
	const children = Array.isArray(field.children) ? field.children : [];
	for (const child of children) {
		const childRisk = structuredSubtreeRisk(child, trusted, reasonsOut, nextSeen, depth + 1);
		if (childRisk === "blocked") return "blocked";
		if (childRisk === "sensitive") risk = "sensitive";
	}
	if (field.item) {
		const itemRisk = structuredSubtreeRisk(field.item, trusted, reasonsOut, nextSeen, depth + 1);
		if (itemRisk === "blocked") return "blocked";
		if (itemRisk === "sensitive") risk = "sensitive";
	}
	return risk;
};

/** 结构化值校验：与 schema 投影同源递归校验 object/array/dict/标量叶子与集合约束。 */
const validateStructuredNode = (field, value, depth, state) => {
	if (!field || typeof field !== "object" || depth > MAX_STRUCTURED_DEPTH) return { error: "invalid-value" };
	if (state.nodes > MAX_STRUCTURED_NODES) return { error: "invalid-value" };
	state.nodes += 1;
	if (field.role !== "plain" || field.hidden === true || field.businessObject === true || field.readable !== true || field.risk === "blocked") {
		return { error: "not-writable" };
	}
	const kind = field.kind;
	if (kind === "object") {
		if (!isPlainRecord(value)) return { error: "invalid-type" };
		if (!Array.isArray(field.children) || !safeStructuredNode(field)) return { error: "not-writable" };
		const expected = new Map();
		for (const child of field.children) {
			const childPath = Array.isArray(child.path) ? child.path : [];
			const key = childPath[childPath.length - 1];
			if (typeof key !== "string" || key === "" || key === "*" || UNSAFE_KEY_NAMES.has(key) || expected.has(key)) return { error: "not-writable" };
			expected.set(key, child);
		}
		const keys = Object.keys(value);
		if (keys.length !== expected.size) return { error: "invalid-value" };
		const out = {};
		for (const [key, child] of expected.entries()) {
			if (!Object.hasOwn(value, key)) return { error: "invalid-value" };
			const checked = validateStructuredNode(child, value[key], depth + 1, state);
			if (checked.error) return checked;
			out[key] = checked.value;
		}
		return { error: null, value: out };
	}
	if (kind === "array") {
		if (!Array.isArray(value)) return { error: "invalid-type" };
		const constraints = isPlainRecord(field.constraints) ? field.constraints : {};
		if (Number.isInteger(constraints.minItems) && value.length < constraints.minItems) return { error: "too-short" };
		if (Number.isInteger(constraints.maxItems) && value.length > constraints.maxItems) return { error: "too-long" };
		if (value.length > MAX_STRUCTURED_COLLECTION) return { error: "too-long" };
		if (!field.item || !safeStructuredNode(field.item)) return { error: "not-writable" };
		const out = [];
		for (const item of value) {
			const checked = validateStructuredNode(field.item, item, depth + 1, state);
			if (checked.error) return checked;
			out.push(checked.value);
		}
		return { error: null, value: out };
	}
	if (kind === "dict") {
		if (!isPlainRecord(value)) return { error: "invalid-type" };
		const constraints = isPlainRecord(field.constraints) ? field.constraints : {};
		const keys = Object.keys(value);
		if (Number.isInteger(constraints.minItems) && keys.length < constraints.minItems) return { error: "too-short" };
		if (Number.isInteger(constraints.maxItems) && keys.length > constraints.maxItems) return { error: "too-long" };
		if (keys.length > MAX_STRUCTURED_COLLECTION) return { error: "too-long" };
		if (!field.item || !safeStructuredNode(field.item)) return { error: "not-writable" };
		const out = {};
		for (const key of keys.sort()) {
			if (typeof key !== "string" || !SAFE_STRUCTURED_KEY.test(key) || UNSAFE_KEY_NAMES.has(key)) return { error: "invalid-value" };
			const checked = validateStructuredNode(field.item, value[key], depth + 1, state);
			if (checked.error) return checked;
			out[key] = checked.value;
		}
		return { error: null, value: out };
	}
	if (!safeStructuredNode(field)) return { error: "not-writable" };
	return validateScalarValue(field, value);
};

const validateStructuredValue = (field, value) => {
	if (!isContainerKind(field.kind)) return { error: "not-writable" };
	if (!safeStructuredNode(field)) return { error: "not-writable" };
	return validateStructuredNode(field, value, 0, { nodes: 0 });
};

const countProjectedNodes = (fields) => {
	let count = 0;
	const stack = Array.isArray(fields) ? [...fields] : [];
	while (stack.length > 0) {
		const field = stack.pop();
		count += 1;
		if (count > HOST_SETTINGS_V2_MAX_FIELDS * 8) return count;
		if (Array.isArray(field?.children)) stack.push(...field.children);
	}
	return count;
};

const countCandidateNodes = (field, value, state) => {
	if (state.count > HOST_SETTINGS_V2_MAX_FIELDS) return;
	state.count += 1;
	if (!field || typeof field !== "object") return;
	if (field.kind === "object") {
		const children = Array.isArray(field.children) ? field.children : [];
		const map = isPlainRecord(value) ? value : {};
		for (const child of children) {
			const childPath = Array.isArray(child.path) ? child.path : [];
			const key = childPath[childPath.length - 1];
			countCandidateNodes(child, map[key], state);
			if (state.count > HOST_SETTINGS_V2_MAX_FIELDS) return;
		}
		return;
	}
	if (field.kind === "array") {
		const items = Array.isArray(value) ? value : [];
		if (field.item) {
			for (const item of items) {
				countCandidateNodes(field.item, item, state);
				if (state.count > HOST_SETTINGS_V2_MAX_FIELDS) return;
			}
		}
		return;
	}
	if (field.kind === "dict") {
		const map = isPlainRecord(value) ? value : {};
		if (field.item) {
			for (const key of Object.keys(map)) {
				countCandidateNodes(field.item, map[key], state);
				if (state.count > HOST_SETTINGS_V2_MAX_FIELDS) return;
			}
		}
	}
};

export function createHostSettingsV2Writer({
	ctx,
	runtime = {},
	audit,
	getReader,
	getSettings = () => ctx?.get?.("settings"),
	getDedicatedNamespaces = null,
	getTrustedSources = () => {
		try {
			const pc = ctx?.get?.("profileContext");
			return Array.isArray(pc?.startedBundles) ? pc.startedBundles.filter((item) => typeof item === "string") : [];
		} catch { return []; }
	},
	now = () => Date.now(),
	pluginRoot = "",
} = {}) {
	const processSecret = crypto.randomBytes(32);
	const tickets = new Map();
	const requests = new Map();
	const nsLocks = new Map();
	const writePolicy = HOST_SETTINGS_V2_WRITE_POLICY;

	const readConfigEditor = () => {
		try {
			const editor = ctx?.get?.("configEditor");
			return editor && typeof editor === "object" ? editor : null;
		} catch { return null; }
	};

	const readEntries = (editor) => {
		try {
			if (!editor || typeof editor.entries !== "function") return [];
			const entries = editor.entries();
			return Array.isArray(entries) ? entries : [];
		} catch { return []; }
	};

	const readLoadedProfile = (editor) => {
		try {
			if (!editor || typeof editor.load !== "function") return null;
			return editor.load();
		} catch { return null; }
	};

	const readStartedBundles = () => {
		try {
			const list = getTrustedSources();
			return Array.isArray(list) ? list.filter((item) => typeof item === "string") : [];
		} catch { return []; }
	};

	const createWriteSnapshot = () => {
		const editor = readConfigEditor();
		return {
			entries: readEntries(editor),
			loaded: readLoadedProfile(editor),
			startedBundles: readStartedBundles(),
		};
	};

	const resolveWriteIdentity = (ns, path, action, snapshot) => {
		const state = snapshot ?? createWriteSnapshot();
		const { entries, loaded, startedBundles } = state;
		const entryMatches = entries.filter((entry) => entry?.options?.id === ns);
		const packageName = entryMatches.length === 1 && typeof entryMatches[0]?.options?.name === "string"
			? entryMatches[0].options.name.trim()
			: "";
		const match = matchTrustedWritePolicy({ ns, path, action, entries, startedBundles, loaded });
		return {
			ruleId: match?.rule?.id ?? "",
			source: match?.source ?? "",
			packageName,
			pathTemplate: Array.isArray(path) ? path.join(".") : "",
			action,
			trusted: match !== null,
		};
	};

	// 显式运行时 attestation 只用于宿主/集成测试已验证包契约的注入；否则必须严格源码证明。
	const trustedNamespace = () => false;

	const verifyCasMutate = (settings) => {
		const raw = unwrapCordisOriginal(settings);
		if (!raw || typeof raw !== "object") return false;
		const attestation = runtime.settingsWriteAttestation;
		let attested = false;
		if (attestation === "dsh-settings-cas-v1") {
			const bound = runtime.settingsWriteAttestedService;
			// 兼容旧宿主固定字符串注入（需宿主保证注入可信且生命周期稳定）；
			// 推荐宿主同时给出 settingsWriteAttestedService 绑定具体实例，热替换后重新核验失败。
			attested = bound === undefined || bound === null
				? true
				: unwrapCordisOriginal(bound) === raw;
		} else if (attestation && typeof attestation === "object" && attestation.contract === "dsh-settings-cas-v1") {
			attested = attestation.service !== undefined &&
				attestation.service !== null &&
				unwrapCordisOriginal(attestation.service) === raw;
		}
		if (attested) return typeof raw.mutate === "function" && raw.mutate.length >= 3;
		return verifySettingsCasContract(settings);
	};

	const writeCapability = (settings) => {
		if (!settings) return { available: false, reasons: { scalarWrite: "settings-service-missing" } };
		if (typeof settings.describe !== "function") return { available: false, reasons: { scalarWrite: "settings-describe-unavailable" } };
		let writable = false;
		try { writable = settings.writable === true; } catch { writable = false; }
		if (!writable) return { available: false, reasons: { scalarWrite: "settings-not-writable" } };
		if (!audit || !audit.status().available) return { available: false, reasons: { scalarWrite: "audit-unavailable" } };
		if (!verifyCasMutate(settings)) return { available: false, reasons: { scalarWrite: "mutate-cas-unverified" } };
		return { available: true, reasons: {} };
	};

	const authorizeField = ({
		ns,
		editor,
		desktopUi,
		dedicated,
		field,
		ancestors = [],
		writeAvailable = false,
		writeSnapshot = null,
	}) => {
		const baseRiskReasons = Array.isArray(field.riskReasons) ? [...field.riskReasons] : [];
		let risk = ["normal", "sensitive", "blocked"].includes(field.risk) ? field.risk : "sensitive";
		const reasons = new Set(baseRiskReasons);
		const categories = writeCategoriesOf(ns, field.path);
		if (categories.length > 0) {
			for (const category of categories) reasons.add(category);
			if (risk !== "blocked") risk = "sensitive";
		}
		const excludedReason = dedicated
			? "dedicated-page"
			: (desktopUi === "known" || editor === "desktop" || isKnownDesktopUiNamespace(ns))
				? "desktop-page"
				: (editor !== "dynamic" || ns.startsWith("llm-"))
					? "special-entry"
					: "";
		if (excludedReason !== "") {
			reasons.add(excludedReason);
			risk = "blocked";
		}
		const container = isContainerKind(field.kind);
		const kindOk = scalarKind(field.kind) || container;
		const safePath = Array.isArray(field.path) &&
			field.path.length > 0 &&
			field.path.every((segment) =>
				typeof segment === "string" &&
				segment !== "" &&
				segment !== "*" &&
				!/^(?:__proto__|prototype|constructor)$/i.test(segment));
		const shapeOk = safePath &&
			field.readable === true &&
			field.hidden !== true &&
			field.businessObject !== true &&
			field.role === "plain" &&
			kindOk &&
			field.risk !== "blocked";
		const fieldOk = shapeOk && (!container || safeStructuredNode(field));
		const ancestorsOk = ancestors.every((ancestor) =>
			ancestor?.kind === "object" &&
			ancestor.readable === true &&
			ancestor.hidden !== true &&
			ancestor.businessObject !== true &&
			ancestor.role === "plain" &&
			ancestor.risk !== "blocked");
		// 仅对可能可写（write 可用、投影完整、未排除、形状/标量/祖先合法）的字段解析可信身份；
		// blocked/明显不可写字段直接跳过 configEditor 快照读取。
		const eligibleForIdentity = writeAvailable === true &&
			excludedReason === "" &&
			fieldOk &&
			ancestorsOk &&
			risk !== "blocked";
		const identity = eligibleForIdentity
			? resolveWriteIdentity(ns, field.path, "set", writeSnapshot)
			: null;
		if (!identity || !identity.trusted) {
			reasons.add(isKnownBuiltinNamespace(ns) ? "packageUnverified" : "thirdPartyUnclassified");
			reasons.add("writeIdentityUnproven");
			if (risk !== "blocked") risk = "sensitive";
		} else {
			reasons.delete("thirdPartyUnclassified");
			reasons.delete("packageUnverified");
			reasons.delete("writeIdentityUnproven");
			if (risk !== "blocked" && reasons.size === 0) risk = "normal";
		}
		if (container && fieldOk) {
			const subtreeReasons = new Set();
			const subtreeRisk = structuredSubtreeRisk(field, Boolean(identity?.trusted), subtreeReasons);
			for (const reason of subtreeReasons) {
				if (typeof reason === "string" && reason !== "" && reasons.size < 32) reasons.add(reason);
			}
			if (subtreeRisk === "sensitive" && risk !== "blocked") risk = "sensitive";
			if (subtreeRisk === "blocked") risk = "blocked";
		}
		let writable = writeAvailable && excludedReason === "" && fieldOk && ancestorsOk && risk !== "blocked";
		if (!Array.isArray(field.allowedOps)) field.allowedOps = [];
		if (!fieldOk && field.readOnlyReason === undefined) field.readOnlyReason = "write-unavailable";
		const allowedOps = writable ? (container ? ["set"] : ["set", "unset"]) : [];
		let readOnlyReason;
		if (!writable) {
			if (field.readOnlyReason && field.readOnlyReason !== "write-unavailable") readOnlyReason = field.readOnlyReason;
			else if (excludedReason !== "") readOnlyReason = excludedReason;
			else if (!writeAvailable) readOnlyReason = "write-unavailable";
			else if (field.readOnlyReason) readOnlyReason = field.readOnlyReason;
			else readOnlyReason = "write-unavailable";
		}
		return {
			writable,
			allowedOps,
			risk,
			riskReasons: [...reasons],
			requiresConfirmation: risk === "normal" ? "normal" : "strong",
			...(readOnlyReason ? { readOnlyReason } : {}),
		};
	};

	const withNsLock = async (ns, fn) => {
		const previous = nsLocks.get(ns) ?? Promise.resolve();
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const tail = previous.then(() => gate, () => gate);
		nsLocks.set(ns, tail);
		try {
			await previous.catch(() => {});
			return await fn();
		} finally {
			release();
			if (nsLocks.get(ns) === tail) nsLocks.delete(ns);
		}
	};

	const pruneTickets = (atMs) => {
		for (const [key, ticket] of tickets) {
			if (ticket.expiresAtMs <= atMs || ticket.consumed === true) tickets.delete(key);
		}
		if (tickets.size > writePolicy.maxTickets) {
			const ordered = [...tickets.entries()].sort((a, b) => a[1].expiresAtMs - b[1].expiresAtMs);
			for (const [key] of ordered.slice(0, tickets.size - writePolicy.maxTickets)) tickets.delete(key);
		}
	};

	const pruneRequests = (atMs) => {
		for (const [key, entry] of requests) {
			if (entry.status === "in-progress") continue;
			if (atMs - entry.atMs > writePolicy.requestMemoryMs) requests.delete(key);
		}
		if (requests.size > writePolicy.maxRequestEntries) {
			const ordered = [...requests.entries()]
				.filter(([, entry]) => entry.status !== "in-progress")
				.sort((a, b) => a[1].atMs - b[1].atMs);
			for (const [key] of ordered.slice(0, Math.max(0, requests.size - writePolicy.maxRequestEntries))) requests.delete(key);
		}
	};

	const sanitizeAuditInput = (fields, fallbackActions) => {
		const source = Array.isArray(fields) && fields.length > 0 ? fields : (fallbackActions ?? []);
		const sanitized = sanitizeAuditFields(source);
		return sanitized.length > 0 ? sanitized : [];
	};
	const auditFieldsFromMapped = (mapped) => (Array.isArray(mapped) ? mapped : []).map((item) => ({
		pathTemplate: Array.isArray(item?.field?.path) ? item.field.path : "unknown",
		action: item?.op?.op,
	}));

	const collectFields = (view) => {
		const map = new Map();
		const duplicates = new Set();
		const visit = (field, ancestors) => {
			if (!field || typeof field.fieldId !== "string") return;
			if (map.has(field.fieldId)) duplicates.add(field.fieldId);
			map.set(field.fieldId, { field, ancestors });
			if (Array.isArray(field.children)) {
				for (const child of field.children) visit(child, [...ancestors, field]);
			}
		};
		for (const field of Array.isArray(view?.fields) ? view.fields : []) visit(field, []);
		return { map, duplicates };
	};

	const readFreshView = (settings, ns, dedicatedSet, writeSnapshot = null) => {
		const reader = getReader?.();
		if (!reader || typeof reader.describe !== "function") return { error: { status: 503, body: errorBody("capability-unavailable") } };
		const described = reader.describe(settings, {
			ns,
			dedicatedNamespaces: [...dedicatedSet],
			writeSnapshot,
		});
		if (described.status !== 200) {
			if (described.status === 404) return { error: { status: 404, body: errorBody("namespace-gone") } };
			if (described.status === 400) return { error: { status: 400, body: errorBody("malformed") } };
			if (described.status === 409) return { error: { status: 409, body: errorBody("schema-changed") } };
			return { error: { status: 503, body: errorBody("capability-unavailable") } };
		}
		return { view: described.body.view };
	};

	const parseEnvelope = (body, mutate) => {
		if (!isPlainRecord(body)) return { malformed: "malformed" };
		const allowed = new Set(["epoch", "policyVersion", "requestId", "ns", "expectedRevision", "channel", "ops"]);
		if (mutate) { allowed.add("ticket"); allowed.add("confirmation"); }
		if (Object.keys(body).some((key) => !allowed.has(key))) return { malformed: "malformed", requestId: body.requestId };
		if (typeof body.epoch !== "string" || body.epoch === "" || body.epoch.length > 128) return { malformed: "malformed", requestId: body.requestId };
		if (!Number.isInteger(body.policyVersion) || body.policyVersion < 0) return { malformed: "malformed", requestId: body.requestId };
		if (!safeRequestId(body.requestId)) return { malformed: "malformed", requestId: body.requestId };
		if (!validNamespaceName(body.ns)) return { malformed: "malformed", requestId: body.requestId };
		if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) return { malformed: "malformed", requestId: body.requestId };
		if (body.channel !== "mutate") return { malformed: "malformed", requestId: body.requestId };
		if (!Array.isArray(body.ops) || body.ops.length === 0) return { malformed: "malformed", requestId: body.requestId };
		if (body.ops.length > HOST_SETTINGS_V2_LIMITS.maxOps) return { tooLarge: true, requestId: body.requestId };
		const ops = [];
		for (const raw of body.ops) {
			if (!isPlainRecord(raw)) return { malformed: "malformed", requestId: body.requestId };
			const keys = Object.keys(raw);
			const op = raw.op;
			if (op !== "set" && op !== "unset") return { malformed: "malformed", requestId: body.requestId };
			if (!safeFieldId(raw.fieldId)) return { malformed: "malformed", requestId: body.requestId };
			const allowedOpKeys = mutate && op === "set" ? new Set(["op", "fieldId", "value"]) : new Set(["op", "fieldId"]);
			if (keys.some((key) => !allowedOpKeys.has(key))) return { malformed: "malformed", requestId: body.requestId };
			if (mutate && op === "set" && !Object.hasOwn(raw, "value")) return { malformed: "malformed", requestId: body.requestId };
			ops.push({
				op,
				fieldId: raw.fieldId,
				...(mutate && op === "set" ? { value: raw.value } : {}),
			});
		}
		const seen = new Set();
		for (const op of ops) {
			if (seen.has(op.fieldId)) return { malformed: "malformed", requestId: body.requestId };
			seen.add(op.fieldId);
		}
		if (mutate) {
			if (typeof body.ticket !== "string" || body.ticket === "" || body.ticket.length > 256) return { malformed: "malformed", requestId: body.requestId };
			if (body.confirmation !== "review" && body.confirmation !== "strong") return { malformed: "malformed", requestId: body.requestId };
		}
		return {
			envelope: {
				epoch: body.epoch,
				policyVersion: body.policyVersion,
				requestId: body.requestId,
				ns: body.ns,
				expectedRevision: body.expectedRevision,
				channel: "mutate",
				ops,
				...(mutate ? { ticket: body.ticket, confirmation: body.confirmation } : {}),
			},
		};
	};

	const ticketOpsDigest = (ops) => sha256(JSON.stringify(ops.map((op) => [op.op, op.fieldId])));
	const ticketDigest = ({ authContext, epoch, policyVersion, ns, expectedRevision, channel, requestId, ops, identities }) =>
		hmacHex(processSecret, JSON.stringify({
			authContext,
			epoch,
			policyVersion,
			ns,
			expectedRevision,
			channel,
			requestId,
			ops: ops.map((op) => [op.op, op.fieldId]),
			identities: (identities ?? []).map((identity) => ({
				ruleId: identity.ruleId,
				source: identity.source,
				packageName: identity.packageName,
				pathTemplate: identity.pathTemplate,
				action: identity.action,
				trusted: identity.trusted,
			})),
			writePolicyVersion: HOST_SETTINGS_V2_WRITE_POLICY.version,
		}));

	const opRisk = (ns, item, identity) => {
		const field = item.field;
		const reasons = new Set(Array.isArray(field.riskReasons) ? field.riskReasons : []);
		let risk = ["normal", "sensitive", "blocked"].includes(field.risk) ? field.risk : "sensitive";
		if (!identity.trusted) {
			reasons.add(isKnownBuiltinNamespace(ns) ? "packageUnverified" : "thirdPartyUnclassified");
			reasons.add("writeIdentityUnproven");
			if (risk !== "blocked") risk = "sensitive";
		} else {
			reasons.delete("packageUnverified");
			reasons.delete("thirdPartyUnclassified");
			reasons.delete("writeIdentityUnproven");
			if (risk !== "blocked" && reasons.size === 0) risk = "normal";
		}
		if (item.op.op === "unset") {
			reasons.add("unsetOverride");
			if (risk !== "blocked") risk = "sensitive";
		}
		return { risk, riskReasons: [...reasons], requiredConfirmation: risk === "normal" ? "review" : "strong" };
	};

	const recordRefusal = async ({ requestId, ns, fields, result, reasonCode, revisionBefore, revisionAfter }) => {
		try {
			if (!audit?.status?.().available) return;
			audit.record({
				ns: ns ?? "unknown",
				fields: sanitizeAuditInput(fields ?? [], []),
				result,
				reasonCode,
				requestId: requestId ?? "invalid",
				source: "mobile",
				...(Number.isInteger(revisionBefore) && revisionBefore >= 0 ? { revisionBefore } : {}),
				...(Number.isInteger(revisionAfter) && revisionAfter >= 0 ? { revisionAfter } : {}),
			});
		} catch { /* audit store closes itself; the refusal response still stands */ }
	};

	const validateEnvelopeAgainstView = ({ envelope, view, dedicatedSet, applyPolicy = true }) => {
		const ns = envelope.ns;
		if (view.ns !== ns) return { error: { status: 404, body: errorBody("namespace-gone", { requestId: envelope.requestId }) } };
		const latest = {
			latestRevision: Number.isInteger(view.revision) ? view.revision : undefined,
			view,
		};
		if (envelope.epoch !== view.epoch) {
			return { error: { status: 409, body: errorBody("epoch-changed", { requestId: envelope.requestId, ...latest }) }, result: "conflict", reasonCode: "epoch-changed" };
		}
		if (envelope.policyVersion !== view.policyVersion) {
			return { error: { status: 409, body: errorBody("schema-changed", { requestId: envelope.requestId, ...latest }) }, result: "conflict", reasonCode: "schema-changed" };
		}
		if (!Number.isInteger(view.revision)) {
			return { error: { status: 503, body: errorBody("capability-unavailable", { requestId: envelope.requestId }) }, result: "rejected", reasonCode: "capability-unavailable" };
		}
		if (view.revision !== envelope.expectedRevision) {
			return {
				error: { status: 409, body: errorBody("revision-conflict", { requestId: envelope.requestId, latestRevision: view.revision, view }) },
				result: "conflict",
				reasonCode: "revision-conflict",
			};
		}
		const { map, duplicates } = collectFields(view);
		if (duplicates.size > 0) {
			return { error: { status: 409, body: errorBody("schema-changed", { requestId: envelope.requestId, ...latest }) }, result: "conflict", reasonCode: "schema-changed" };
		}
		const excludedReason = view.editor !== "dynamic" || view.desktopUi === "known" || ns.startsWith("llm-")
			? (view.editor === "dedicated" ? "dedicated-page" : view.desktopUi === "known" || view.editor === "desktop" ? "desktop-page" : "special-entry")
			: "";
		const mapped = [];
		const fieldErrors = [];
		for (const op of envelope.ops) {
			const hit = map.get(op.fieldId);
			if (!hit) {
				mapped.push({ op, field: null, ancestors: [] });
				fieldErrors.push({ fieldId: op.fieldId, code: "unknown-field" });
				continue;
			}
			mapped.push({ op, field: hit.field, ancestors: hit.ancestors });
		}
		if (fieldErrors.length > 0) {
			return {
				error: { status: 422, body: errorBody("validation", { requestId: envelope.requestId, fieldErrors }) },
				result: "validation-failed",
				reasonCode: "validation",
				mapped,
			};
		}
		// 路径结构：拒绝根覆盖、原型键、祖孙重叠与模板/动态键；仅 static object 链下的标量叶可写。
		const seenPaths = [];
		for (const item of mapped) {
			const field = item.field;
			const path = Array.isArray(field.path) ? field.path : [];
			if (path.length === 0) return { error: { status: 400, body: errorBody("malformed", { requestId: envelope.requestId }) }, result: "rejected", reasonCode: "malformed" };
			if (path.some((segment) => typeof segment !== "string" || /^(?:__proto__|prototype|constructor)$/i.test(segment) || segment === "*" || segment === "")) {
				return { error: { status: 400, body: errorBody("malformed", { requestId: envelope.requestId }) }, result: "rejected", reasonCode: "malformed" };
			}
			for (const previous of seenPaths) {
				const prefix = previous.length <= path.length && previous.every((segment, index) => segment === path[index]);
				const reverse = path.length <= previous.length && path.every((segment, index) => segment === previous[index]);
				if (prefix || reverse) {
					return { error: { status: 400, body: errorBody("malformed", { requestId: envelope.requestId }) }, result: "rejected", reasonCode: "malformed" };
				}
			}
			seenPaths.push(path);
		}
		if (applyPolicy) {
			const denied = [];
			for (const item of mapped) {
				const field = item.field;
				const allowed = field.writable === true && Array.isArray(field.allowedOps) && field.allowedOps.includes(item.op.op);
				const actionBlocked = excludedReason !== "" || field.writable !== true;
				if (!allowed || actionBlocked) denied.push({ fieldId: item.op.fieldId, code: "not-writable" });
			}
			if (denied.length > 0) {
				return {
					error: { status: 403, body: errorBody("policy-denied", { requestId: envelope.requestId, fieldErrors: denied }) },
					result: "rejected",
					reasonCode: "policy-denied",
					mapped,
				};
			}
		}
		return { mapped, map, excludedReason };
	};

	const requireGate = (settings) => {
		const gate = writeCapability(settings);
		if (gate.available === true) return { ok: true };
		const reason = gate.reasons?.scalarWrite;
		const error = reason === "audit-unavailable" ? "audit-unavailable" : "capability-unavailable";
		return { ok: false, status: 503, error, reason: reason ?? "capability-unavailable" };
	};

	const createTicket = ({ authContext, envelope, requiredConfirmation, riskReasons, identities }) => {
		const atMs = nowMs(now);
		pruneTickets(atMs);
		const token = crypto.randomBytes(32).toString("base64url");
		const expiresAtMs = atMs + writePolicy.ticketTtlMs;
		const ops = envelope.ops.map((op) => ({ op: op.op, fieldId: op.fieldId }));
		tickets.set(token, {
			token,
			expiresAtMs,
			authContext,
			epoch: envelope.epoch,
			policyVersion: envelope.policyVersion,
			ns: envelope.ns,
			expectedRevision: envelope.expectedRevision,
			channel: envelope.channel,
			requestId: envelope.requestId,
			opsDigest: ticketOpsDigest(ops),
			ops,
			digest: ticketDigest({ ...envelope, ops, identities }),
			requiredConfirmation,
			riskReasons,
			consumed: false,
		});
		pruneTickets(atMs);
		return { ticket: token, expiresAt: isoOf(expiresAtMs), expiresAtMs };
	};

	const normalizeDedicatedResult = (value) => {
		if (Array.isArray(value)) {
			return { ok: true, list: value.filter((item) => typeof item === "string" && item.length > 0) };
		}
		if (value && typeof value === "object" && value.ok === true && Array.isArray(value.list)) {
			return { ok: true, list: value.list.filter((item) => typeof item === "string" && item.length > 0) };
		}
		return { ok: false, list: [] };
	};

	const prepare = async ({
		settings: settingsArg,
		dedicatedNamespaces,
		dedicatedDirectoryUnavailable = false,
		authContext,
		body,
	}) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseEnvelope(body, false);
		if (parsed.malformed || parsed.tooLarge) {
			const error = parsed.tooLarge ? "too-large" : "malformed";
			return { status: parsed.tooLarge ? 413 : 400, body: errorBody(error, { requestId: body?.requestId }) };
		}
		const envelope = parsed.envelope;
		if (dedicatedDirectoryUnavailable === true) {
			return { status: 503, body: errorBody("capability-unavailable", { requestId: envelope.requestId }) };
		}
		const gate = requireGate(settings);
		if (!gate.ok) {
			return { status: gate.status, body: errorBody(gate.error, { requestId: envelope.requestId }) };
		}
		const writeSnapshot = createWriteSnapshot();
		const dedicatedSet = new Set(Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []);
		const fresh = readFreshView(settings, envelope.ns, dedicatedSet, writeSnapshot);
		if (fresh.error) {
			return fresh.error;
		}
		const check = validateEnvelopeAgainstView({ envelope, view: fresh.view, dedicatedSet });
		if (check.error) {
			return check.error;
		}
		const mapped = check.mapped;
		const identities = mapped.map((item) => resolveWriteIdentity(envelope.ns, item.field.path, item.op.op, writeSnapshot));
		let requiredConfirmation = "review";
		const riskReasons = new Set();
		for (let index = 0; index < mapped.length; index += 1) {
			const computed = opRisk(envelope.ns, mapped[index], identities[index]);
			for (const reason of computed.riskReasons) if (reason !== "") riskReasons.add(reason);
			if (computed.requiredConfirmation === "strong") requiredConfirmation = "strong";
		}
		const created = createTicket({
			authContext,
			envelope,
			requiredConfirmation,
			riskReasons: [...riskReasons],
			identities,
		});
		return {
			status: 200,
			body: okBody({
				ticket: created.ticket,
				expiresAt: created.expiresAt,
				requiredConfirmation,
				riskReasons: [...riskReasons],
				revision: fresh.view.revision,
			}),
		};
	};

	const replaySummary = (summary, requestId) => {
		const body = { ok: false, contractVersion: HOST_SETTINGS_V2_CONTRACT_VERSION, ...summary.body };
		if (summary.status >= 200 && summary.status < 300) {
			return {
				status: summary.status,
				body: okBody({
					requestId,
					result: summary.body.result ?? "applied",
					...(summary.body.revision !== undefined ? { revision: summary.body.revision } : {}),
					refreshRequired: true,
				}),
			};
		}
		if (!body.requestId) body.requestId = requestId;
		body.refreshRequired = true;
		return { status: summary.status, body };
	};

	const mutate = async ({
		settings: settingsArg,
		dedicatedNamespaces,
		dedicatedDirectoryUnavailable = false,
		authContext,
		body,
	}) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseEnvelope(body, true);
		if (parsed.malformed || parsed.tooLarge) {
			const error = parsed.tooLarge ? "too-large" : "malformed";
			await recordRefusal({ requestId: body?.requestId, ns: "unknown", fields: [], result: "rejected", reasonCode: error });
			return { status: parsed.tooLarge ? 413 : 400, body: errorBody(error, { requestId: body?.requestId }) };
		}
		const envelope = parsed.envelope;
		const atMs = nowMs(now);
		pruneRequests(atMs);
		const dedupeKey = `${sha256(String(authContext ?? ""))}:${envelope.epoch}:${envelope.requestId}`;
		const intentHash = hmacHex(processSecret, JSON.stringify({
			ns: envelope.ns,
			expectedRevision: envelope.expectedRevision,
			channel: envelope.channel,
			ops: envelope.ops,
		}));
		const existing = requests.get(dedupeKey);
		if (existing) {
			if (existing.intentHash !== intentHash) {
				return { status: 409, body: errorBody("request-reused", { requestId: envelope.requestId }) };
			}
			if (existing.status === "in-progress") {
				return { status: 409, body: errorBody("in-progress", { requestId: envelope.requestId }) };
			}
			return replaySummary(existing.summary, envelope.requestId);
		}
		const recordEntry = { intentHash, status: "in-progress", atMs };
		requests.set(dedupeKey, recordEntry);
		const finishRequest = (status, body, { keep = true } = {}) => {
			if (keep) {
				recordEntry.status = "done";
				recordEntry.atMs = nowMs(now);
				recordEntry.summary = {
					status,
					body: status >= 200 && status < 300
						? {
							result: body.result ?? "applied",
							...(Number.isInteger(body.revision) ? { revision: body.revision } : {}),
						}
						: {
							error: body.error,
							...(body.result ? { result: body.result } : {}),
							...(Number.isInteger(body.latestRevision) ? { latestRevision: body.latestRevision } : {}),
							...(body.fieldErrors ? { fieldErrors: body.fieldErrors } : {}),
						},
				};
			} else {
				// 仅在宿主写调用之前的拒绝/校验/冲突预检释放 requestId：未执行任何写入，
				// 允许修正确认/票据/值后同 requestId 重试；一旦进入宿主持久化/未知结果路径则保留去重。
				requests.delete(dedupeKey);
			}
			return { status, body };
		};
		const fail = (status, error, extra = {}, keep = true) =>
			finishRequest(status, errorBody(error, { requestId: envelope.requestId, ...extra }), { keep });
		let pendingAuditId = null;
		try {
			if (dedicatedDirectoryUnavailable === true) {
				await recordRefusal({
					requestId: envelope.requestId,
					ns: "unknown",
					fields: envelope.ops.map((op) => ({ pathTemplate: "unknown", action: op.op })),
					result: "rejected",
					reasonCode: "capability-unavailable",
				});
				return fail(503, "capability-unavailable", {}, false);
			}
			const gate = requireGate(settings);
			if (!gate.ok) {
				await recordRefusal({ requestId: envelope.requestId, ns: "unknown", fields: envelope.ops.map((op) => ({ pathTemplate: "unknown", action: op.op })), result: "rejected", reasonCode: gate.error });
				return fail(gate.status, gate.error, {}, false);
			}
			const dedicatedSet = new Set(Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []);
			return await withNsLock(envelope.ns, async () => {
				let lockDedicatedSet = dedicatedSet;
				if (typeof getDedicatedNamespaces === "function") {
					let resolved;
					try {
						resolved = await getDedicatedNamespaces();
					} catch {
						resolved = { ok: false, list: [] };
					}
					const normalizedDedicated = normalizeDedicatedResult(resolved);
					if (!normalizedDedicated.ok) {
						await recordRefusal({
							requestId: envelope.requestId,
							ns: "unknown",
							fields: envelope.ops.map((op) => ({ pathTemplate: "unknown", action: op.op })),
							result: "rejected",
							reasonCode: "capability-unavailable",
						});
						return fail(503, "capability-unavailable", {}, false);
					}
					lockDedicatedSet = new Set(normalizedDedicated.list);
				}
				const writeSnapshot = createWriteSnapshot();
				const fresh = readFreshView(settings, envelope.ns, lockDedicatedSet, writeSnapshot);
				if (fresh.error) {
					await recordRefusal({ requestId: envelope.requestId, ns: "unknown", fields: envelope.ops.map((op) => ({ pathTemplate: "unknown", action: op.op })), result: "rejected", reasonCode: fresh.error.body.error });
					return fail(fresh.error.status, fresh.error.body.error, {}, false);
				}
				const view = fresh.view;
				const precheck = validateEnvelopeAgainstView({ envelope, view, dedicatedSet: lockDedicatedSet, applyPolicy: false });
				if (precheck.error) {
					const fields = precheck.mapped ? auditFieldsFromMapped(precheck.mapped) : envelope.ops.map((op) => ({ pathTemplate: "unknown", action: op.op }));
					await recordRefusal({
						requestId: envelope.requestId,
						ns: envelope.ns,
						fields,
						result: precheck.result ?? "rejected",
						reasonCode: precheck.reasonCode ?? precheck.error.body.error,
						revisionBefore: envelope.expectedRevision,
						revisionAfter: precheck.error.body.latestRevision,
					});
					return fail(precheck.error.status, precheck.error.body.error, {
						...(precheck.error.body.latestRevision !== undefined ? { latestRevision: precheck.error.body.latestRevision } : {}),
						...(precheck.error.body.view ? { view: precheck.error.body.view } : {}),
					}, false);
				}
				const mapped = precheck.mapped;
				const auditFields = mapped.map((item) => ({ pathTemplate: item.field.path, action: item.op.op }));
				// 票据绑定：认证上下文/epoch/policy/ns/revision/requestId/channel/有序字段与动作。
				const ticket = tickets.get(envelope.ticket);
				const consumeAtMs = nowMs(now);
				const identities = mapped.map((item) => resolveWriteIdentity(envelope.ns, item.field.path, item.op.op, writeSnapshot));
				const ticketMismatch = !ticket ||
					ticket.consumed === true ||
					ticket.expiresAtMs <= consumeAtMs ||
					ticket.authContext !== authContext ||
					ticket.epoch !== envelope.epoch ||
					ticket.policyVersion !== envelope.policyVersion ||
					ticket.ns !== envelope.ns ||
					ticket.expectedRevision !== envelope.expectedRevision ||
					ticket.channel !== envelope.channel ||
					ticket.requestId !== envelope.requestId ||
					ticket.opsDigest !== ticketOpsDigest(envelope.ops) ||
					ticket.digest !== ticketDigest({ ...envelope, ops: envelope.ops, identities });
				if (ticketMismatch) {
					if (ticket && ticket.expiresAtMs <= consumeAtMs) tickets.delete(envelope.ticket);
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: auditFields, result: "rejected", reasonCode: "confirmation-required" });
					return fail(403, "confirmation-required", {}, false);
				}
				let requiredConfirmation = "review";
				const riskReasons = new Set();
				for (let index = 0; index < mapped.length; index += 1) {
					const computed = opRisk(envelope.ns, mapped[index], identities[index]);
					for (const reason of computed.riskReasons) if (reason !== "") riskReasons.add(reason);
					if (computed.requiredConfirmation === "strong") requiredConfirmation = "strong";
				}
				if (requiredConfirmation === "strong" ? envelope.confirmation !== "strong" : !["review", "strong"].includes(envelope.confirmation)) {
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: auditFields, result: "rejected", reasonCode: "confirmation-required" });
					return fail(403, "confirmation-required", {}, false);
				}
				// 通过票/确认检查后消费一次性票据（之后任何失败都需重新 prepare）。
				ticket.consumed = true;
				tickets.delete(envelope.ticket);
				const policyCheck = validateEnvelopeAgainstView({ envelope, view, dedicatedSet: lockDedicatedSet, applyPolicy: true });
				if (policyCheck.error) {
					await recordRefusal({
						requestId: envelope.requestId,
						ns: envelope.ns,
						fields: auditFields,
						result: policyCheck.result ?? "rejected",
						reasonCode: policyCheck.reasonCode ?? policyCheck.error.body.error,
						revisionBefore: envelope.expectedRevision,
						revisionAfter: policyCheck.error.body.latestRevision,
					});
					return fail(policyCheck.error.status, policyCheck.error.body.error, {
						...(policyCheck.error.body.fieldErrors ? { fieldErrors: policyCheck.error.body.fieldErrors } : {}),
						...(policyCheck.error.body.latestRevision !== undefined ? { latestRevision: policyCheck.error.body.latestRevision } : {}),
						...(policyCheck.error.body.view ? { view: policyCheck.error.body.view } : {}),
					}, false);
				}
				const fieldErrors = [];
				for (const item of mapped) {
					if (item.op.op !== "set") continue;
					const checked = isContainerKind(item.field.kind)
						? validateStructuredValue(item.field, item.op.value)
						: validateScalarValue(item.field, item.op.value);
					if (checked.error) fieldErrors.push({ fieldId: item.op.fieldId, code: checked.error });
					else item.normalizedValue = checked.value;
				}
				if (fieldErrors.length > 0) {
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: auditFields, result: "validation-failed", reasonCode: "validation", revisionBefore: envelope.expectedRevision });
					return fail(422, "validation", { fieldErrors }, false);
				}
				// 整批最终态预检投影预算：先汇总所有替换的节点增减量后再判断（与操作顺序无关）。
				let projectedNodes = countProjectedNodes(view.fields);
				const containerOps = [];
				for (const item of mapped) {
					if (item.op.op !== "set" || !isContainerKind(item.field.kind)) continue;
					const before = countProjectedNodes([item.field]);
					const candidate = { count: 0 };
					countCandidateNodes(item.field, item.normalizedValue, candidate);
					projectedNodes += candidate.count - before;
					containerOps.push(item.op.fieldId);
				}
				const projectedErrors = projectedNodes > HOST_SETTINGS_V2_MAX_FIELDS
					? containerOps.map((fieldId) => ({ fieldId, code: "too-many-fields" }))
					: [];
				if (projectedErrors.length > 0) {
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: auditFields, result: "validation-failed", reasonCode: "validation", revisionBefore: envelope.expectedRevision });
					return fail(422, "validation", { fieldErrors: projectedErrors }, false);
				}
				// 写前先持久化 pending 审计；失败则不调用宿主写。
				let auditId;
				try {
					const pending = audit.begin({
						ns: envelope.ns,
						fields: auditFields,
						revisionBefore: envelope.expectedRevision,
						requestId: envelope.requestId,
						source: "mobile",
					});
					auditId = pending.id;
					pendingAuditId = auditId;
				} catch {
					return fail(503, "audit-unavailable", {}, false);
				}
				const hostOps = mapped.map((item) => (item.op.op === "set"
					? { op: "set", path: [...item.field.path], value: item.normalizedValue }
					: { op: "unset", path: [...item.field.path] }));
				let applied = false;
				try {
					await settings.mutate(envelope.ns, hostOps, envelope.expectedRevision);
					applied = true;
				} catch (error) {
					const conflict = error?.code === "SETTINGS_CONFLICT" || error?.name === "SettingsConflictError";
					if (conflict) {
						let latestView;
						try {
							const latest = readFreshView(settings, envelope.ns, lockDedicatedSet, writeSnapshot);
							if (!latest.error) latestView = latest.view;
						} catch { /* ignore readback failure on conflict */ }
						const latestRevision = Number.isInteger(latestView?.revision)
							? latestView.revision
							: (Number.isInteger(error?.actual) ? error.actual : undefined);
						try {
							audit.finish(auditId, {
								result: "conflict",
								reasonCode: "revision-conflict",
								...(Number.isInteger(latestRevision) ? { revisionAfter: latestRevision } : {}),
							});
						} catch { /* audit failure closes later writes; this refusal is still a conflict */ }
						pendingAuditId = null;
						return fail(409, "revision-conflict", {
							...(Number.isInteger(latestRevision) ? { latestRevision } : {}),
							...(latestView ? { view: latestView } : {}),
						});
					}
					// 宿主抛出非 CAS 错误：无法判断是否已生效，按 unknown 保留审计 pending/unknown，不自动重试。
					try {
						audit.finish(auditId, { result: "unknown", reasonCode: "host-error" });
					} catch { /* pending remains; audit closes */ }
					pendingAuditId = null;
					return fail(503, "outcome-unknown", { result: "unknown" });
				}
				if (!applied) return fail(503, "outcome-unknown", { result: "unknown" });
				let latestView = null;
				try {
					const back = readFreshView(settings, envelope.ns, lockDedicatedSet, writeSnapshot);
					if (!back.error) latestView = back.view;
				} catch { latestView = null; }
				const revisionAfter = Number.isInteger(latestView?.revision) ? latestView.revision : undefined;
				try {
					audit.finish(auditId, {
						result: "applied",
						...(Number.isInteger(revisionAfter) ? { revisionAfter } : {}),
					});
				} catch {
					// 已生效但审计终态落盘失败：保留 pending、关闭后续写；绝不能伪报未执行。
					pendingAuditId = null;
					return fail(503, "audit-unavailable", { result: "applied", refreshRequired: true });
				}
				pendingAuditId = null;
				if (latestView) {
					const body = okBody({
						requestId: envelope.requestId,
						result: "applied",
						...(Number.isInteger(revisionAfter) ? { revision: revisionAfter } : {}),
						view: latestView,
					});
					return finishRequest(200, body);
				}
				const body = okBody({
					requestId: envelope.requestId,
					result: "applied",
					refreshRequired: true,
				});
				return finishRequest(200, body);
			});
		} catch {
			if (pendingAuditId) {
				try { audit.finish(pendingAuditId, { result: "unknown", reasonCode: "internal-error" }); } catch { /* keep pending */ }
			}
			return fail(503, "outcome-unknown", { result: "unknown" });
		}
	};

	return {
		writePolicy,
		writeCapability,
		createWriteSnapshot,
		authorizeField,
		trustedNamespace,
		prepare,
		mutate,
		recordRefusal,
	};
}
