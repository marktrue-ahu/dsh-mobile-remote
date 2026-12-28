// #231 / #246 / #247（T8/T9）：宿主设置 v2 标量 + 结构化字段写入（prepare/mutate）、策略、CAS 与审计接入。
//
// T9 范围：在 T8 标量叶 set/unset 上增加安全子树 object/array（及受策略允许的 dict）
// 整体结构化 set；强制 expectedRevision 与完整子树安全证明；不实现 secret/credential 写（T10）、
// 审计查询（T11）。安全与降级约束见 #231 note 4959 §1/§3/§5。
import crypto from "node:crypto";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import {
	HOST_SETTINGS_V2_CONTRACT_VERSION,
	HOST_SETTINGS_V2_INTERNAL_FIELD_META,
	HOST_SETTINGS_V2_LIMITS,
	HOST_SETTINGS_V2_MAX_FIELDS,
	HOST_SETTINGS_V2_POLICY_VERSION,
	checkScalarContent,
	isKnownBuiltinNamespace,
	isKnownDesktopUiNamespace,
} from "./host-settings-v2.js";
import { sanitizeAuditFields } from "./host-settings-audit.js";
import { parseSchemaEnvelope } from "./host-settings.js";
import {
	DEDICATED_SETTINGS_LIMITS,
	DEDICATED_SETTINGS_POLICY_VERSION,
	DEDICATED_SETTINGS_PROTOCOL_VERSION,
	DEDICATED_AGENT_DEFAULT_POLICY,
	DEDICATED_PERMISSION_DEFAULT_POLICY,
	DEDICATED_OFFICIAL_CARD_FIELDS,
	DEDICATED_MODEL_PROVIDER_POLICY,
	DEDICATED_MODEL_RETRY_FIELDS,
	DEDICATED_CUSTOM_PROVIDER_POLICY,
	deriveCustomCredentialRef,
	isCustomProviderId,
	isCustomCredentialRef,
	DEDICATED_SHARED_CREDENTIAL_CONSUMERS,
	buildModelEditPlan,
	dedicatedSafeText,
	extractCurrentModels,
	findOfficialCardField,
	matchDedicatedModelProvider,
	modelViewsOf,
	modelsAtPath,
	profileAtPath,
	parseDedicatedEnvelope,
	parseModelCredentialEnvelope,
	isDedicatedPermissionError,
	safeChoiceId,
	safeProviderId,
	safeModelId,
	safeShapeDigest,
	validateModelBaseURL,
	validateOfficialCardValue,
} from "./host-settings-dedicated.js";

export const HOST_SETTINGS_V2_WRITE_POLICY = Object.freeze({
	version: 4,
	scalarKinds: Object.freeze(["string", "integer", "number", "boolean", "enum"]),
	containerKinds: Object.freeze(["object", "array", "dict"]),
	ticketTtlMs: 60_000,
	maxTickets: 256,
	requestMemoryMs: 10 * 60_000,
	maxRequestEntries: 512,
});

/**
 * T10 credential-ref 显式可信写映射（namespace + 规范字段路径 → 当前有效 ref）。
 * 只有此表批准的槽位才允许走 /host-settings/v2/credential；ref 永远从宿主当前有效配置内部读取，
 * App 不能传 ref、不能查询任意 ref；未登记 namespace/字段保持只读。
 */
export const HOST_SETTINGS_V2_CREDENTIAL_WRITE_POLICY = Object.freeze({
	version: 1,
	entries: Object.freeze([
		Object.freeze({
			id: "web-deepseek-api/searchApiKeyEnv",
			ns: "web-deepseek-api",
			path: Object.freeze(["searchApiKeyEnv"]),
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-web-deepseek-api",
			entryId: "web-deepseek-api",
			allowedRefs: Object.freeze(["DEEPSEEK_SEARCH_API_KEY", "DEEPSEEK_API_KEY"]),
		}),
		Object.freeze({
			id: "web-deepseek-api/fetchApiKeyEnv",
			ns: "web-deepseek-api",
			path: Object.freeze(["fetchApiKeyEnv"]),
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-web-deepseek-api",
			entryId: "web-deepseek-api",
			allowedRefs: Object.freeze(["DEEPSEEK_FETCH_API_KEY", "DEEPSEEK_API_KEY"]),
		}),
	]),
});

const credentialPathMatches = (pattern, rawPath) => {
	if (!Array.isArray(pattern) || !Array.isArray(rawPath) || pattern.length !== rawPath.length) return false;
	return pattern.every((part, index) => part === "*" || part === String(rawPath[index]));
};

export const matchCredentialWritePolicy = (ns, rawPath, policy = HOST_SETTINGS_V2_CREDENTIAL_WRITE_POLICY) => {
	const entries = Array.isArray(policy?.entries) ? policy.entries : [];
	for (const entry of entries) {
		if (!entry || entry.ns !== ns) continue;
		if (credentialPathMatches(entry.path, rawPath)) return entry;
	}
	return null;
};

export const credentialRefAllowedByPolicy = (entry, ref) =>
	Boolean(entry && typeof ref === "string" && Array.isArray(entry.allowedRefs) && entry.allowedRefs.includes(ref));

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
 * C3：官方卡片/通用设置专用可信写入策略（仅由 dedicated official-cards 使用）。
 * 不并入全局 HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY，避免通用 /host-settings/v2 旁路新开这些字段。
 */
export const DEDICATED_OFFICIAL_CARD_TRUSTED_WRITE_POLICY = Object.freeze({
	version: 1,
	entries: Object.freeze([
		...HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY.entries,
		Object.freeze({
			id: "dsh-base/bash-sandbox",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-bash-sandbox",
			entryId: "bash-sandbox",
			paths: Object.freeze(["timeoutMs", "maxOutputBytes"]),
			actions: Object.freeze(["set"]),
		}),
		Object.freeze({
			id: "dsh-base/pwsh-sandbox",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-pwsh-sandbox",
			entryId: "pwsh-sandbox",
			paths: Object.freeze(["timeoutMs", "maxOutputBytes"]),
			actions: Object.freeze(["set"]),
		}),
		Object.freeze({
			id: "dsh-base/session-log-deepseek",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-session-log-deepseek",
			entryId: "session-log-deepseek",
			paths: Object.freeze(["enabled"]),
			actions: Object.freeze(["set"]),
		}),
		Object.freeze({
			id: "dsh-web-app/ui-settings",
			source: "@deepseek-ai/dsh-web-app",
			packageName: "@deepseek-ai/dsh-client-ui-settings",
			entryId: "ui-settings",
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

export const matchTrustedWritePolicy = ({ ns, path, action, entries, startedBundles, loaded, policy = HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY }) => {
	if (action !== "set") return null;
	if (!Array.isArray(entries) || !Array.isArray(startedBundles)) return null;
	const matches = entries.filter((entry) => entry?.options?.id === ns);
	if (matches.length !== 1) return null;
	const packageName = typeof matches[0]?.options?.name === "string" ? matches[0].options.name.trim() : "";
	if (packageName === "") return null;
	const pathTemplate = Array.isArray(path) ? path.join(".") : "";
	if (pathTemplate === "") return null;
	const rules = Array.isArray(policy?.entries) ? policy.entries : [];
	for (const rule of rules) {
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
	getDedicatedModelDirectory = null,
	getDefaultModelProvider = null,
	onDedicatedWriteApplied = null,
	getAgentPresets = () => {
		try { return ctx?.get?.("agentPresets"); } catch { return null; }
	},
	getTrustedSources = () => {
		try {
			const pc = ctx?.get?.("profileContext");
			return Array.isArray(pc?.startedBundles) ? pc.startedBundles.filter((item) => typeof item === "string") : [];
		} catch { return []; }
	},
	now = () => Date.now(),
	pluginRoot = "",
	allowInsecureSecretWrites = false,
	credentialPolicy = HOST_SETTINGS_V2_CREDENTIAL_WRITE_POLICY,
} = {}) {
	const processSecret = crypto.randomBytes(32);
	const tickets = new Map();
	const requests = new Map();
	const secretRequests = new Map();
	const nsLocks = new Map();
	const credentialLocks = new Map();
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

	/**
	 * B1 credential-ref 可信身份/归属证明：要求 configEditor 唯一 entry（id+包名）、
	 * 可信来源 bundle 已启动、PatchIndex 证明该 entry 由 bundle patch insert 提供。
	 * 任一缺失/漂移/仅元数据归属均 fail-closed，不凭 namespace 同名放行。
	 */
	const credentialIdentityOk = (ns, entry, snapshot) => {
		if (!entry || typeof entry.ns !== "string" || entry.ns !== ns) return false;
		if (typeof entry.packageName !== "string" || entry.packageName === "") return false;
		if (typeof entry.entryId !== "string" || entry.entryId !== ns) return false;
		if (typeof entry.source !== "string" || entry.source === "") return false;
		if (!snapshot || !isPlainRecord(snapshot)) return false;
		const { entries, loaded, startedBundles } = snapshot;
		if (!Array.isArray(entries) || !Array.isArray(startedBundles)) return false;
		const matches = entries.filter((item) => item?.options?.id === ns);
		if (matches.length !== 1) return false;
		const packageName = typeof matches[0]?.options?.name === "string" ? matches[0].options.name.trim() : "";
		if (packageName !== entry.packageName) return false;
		if (!startedBundles.includes(entry.source)) return false;
		return entryProvidedByBundle(loaded, {
			source: entry.source,
			entryId: entry.entryId,
			packageName: entry.packageName,
		});
	};
	/**
	 * 用户层覆盖 witness（P1）：真实 ConfigEditor.entries() 返回的 Loader Entry 不含 row；
	 * 用户层来自 configEditor.configuration() 的 `{entry, inherited, override, inserted}`。
	 * 按唯一 entry 身份关联 override，仅遍历 own-property 路径存在性，不复制/缓存/序列化/输出秘密值。
	 * 返回 true=存在用户层覆盖；false=无覆盖（继承/默认 only）；null=configuration 缺失/异常/不唯一（不可证明）。
	 */
	const readEditorConfiguration = () => {
		const editor = readConfigEditor();
		if (!editor || typeof editor.configuration !== "function") return null;
		try {
			const list = editor.configuration();
			return Array.isArray(list) ? list : null;
		} catch {
			return null;
		}
	};

	const userOwnPropertyWitness = (ns, rawPath) => {
		const configuration = readEditorConfiguration();
		if (!configuration) return null;
		const matches = configuration.filter((item) => item
			&& typeof item === "object"
			&& item.entry
			&& typeof item.entry === "object"
			&& item.entry.options
			&& item.entry.options.id === ns);
		if (matches.length !== 1) return null;
		const item = matches[0];
		if (!Object.hasOwn(item, "override")) return null;
		const override = item.override;
		if (override === null || typeof override !== "object") return null;
		if (!Array.isArray(rawPath) || rawPath.length === 0) return false;
		let current = override;
		for (let index = 0; index < rawPath.length; index += 1) {
			const segment = String(rawPath[index]);
			const last = index === rawPath.length - 1;
			if (Array.isArray(current)) {
				const arrayIndex = /^(0|[1-9][0-9]*)$/.test(segment) ? Number(segment) : -1;
				if (arrayIndex < 0 || !Object.hasOwn(current, arrayIndex)) return false;
				if (last) return true;
				current = current[arrayIndex];
				continue;
			}
			if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return false;
			if (last) return true;
			current = current[segment];
		}
		return false;
	};

	/**
	 * 有效 credential ref：只能来自 reader 从脱敏 describe 的 value 有效层解析的内部元数据
	 * （真实 DSH 仅剥离 role=secret，credential-ref 保留在 value；绝不回退 base/user）。
	 */
	const resolveCredentialRef = (ns, rawPath, internal, snapshot) => {
		void ns;
		void rawPath;
		void snapshot;
		const ref = internal?.ref;
		return typeof ref === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(ref) ? ref : null;
	};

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

	const normalizeRequestTransport = (transport) => {
		const source = isPlainRecord(transport) ? transport : {};
		const loopback = source.loopback === true;
		const https = source.https === true || source.encrypted === true;
		const secure = source.secure === true || loopback || https;
		const label = typeof source.transport === "string" && source.transport !== ""
			? source.transport
			: https ? "https" : loopback ? "loopback" : "insecure";
		return { loopback, https, secure, label };
	};

	const secretTransportState = (transport) => {
		const normalized = normalizeRequestTransport(transport);
		const optedIn = allowInsecureSecretWrites === true;
		const allowed = normalized.secure || optedIn;
		return {
			allowed,
			optedIn,
			secure: normalized.secure,
			transport: normalized.secure ? normalized.label : optedIn ? "insecure-opt-in" : "insecure",
		};
	};

	const secretWriteCapability = (settings, context = {}) => {
		const transport = secretTransportState(context?.transport);
		const base = writeCapability(settings);
		if (!base.available) {
			return {
				available: false,
				reason: typeof base.reasons?.scalarWrite === "string" && base.reasons.scalarWrite !== "" ? base.reasons.scalarWrite : "write-unavailable",
				optedIn: transport.optedIn,
				secure: transport.secure,
				transport: transport.transport,
			};
		}
		if (!transport.allowed) {
			return {
				available: false,
				reason: "insecure-transport",
				optedIn: transport.optedIn,
				secure: transport.secure,
				transport: transport.transport,
			};
		}
		return { available: true, reason: "", optedIn: transport.optedIn, secure: transport.secure, transport: transport.transport };
	};

	const credentialService = () => {
		try {
			const service = ctx?.get?.("credentials");
			if (!service || typeof service.describe !== "function" || typeof service.set !== "function" || typeof service.unset !== "function") return null;
			return service;
		} catch { return null; }
	};
	/** C4a 添加证明只要求 describe/listRecords；写 key 仍另经 credentialService() 的 set/unset 能力。 */
	const customCredentialService = () => {
		try {
			const service = ctx?.get?.("credentials");
			if (!service || typeof service.describe !== "function" || typeof service.listRecords !== "function") return null;
			return service;
		} catch { return null; }
	};

	const credentialWriteCapability = (settings, context = {}) => {
		const transport = secretTransportState(context?.transport);
		const base = writeCapability(settings);
		if (!base.available) {
			return {
				available: false,
				reason: typeof base.reasons?.scalarWrite === "string" && base.reasons.scalarWrite !== "" ? base.reasons.scalarWrite : "write-unavailable",
				optedIn: transport.optedIn,
				secure: transport.secure,
				transport: transport.transport,
			};
		}
		if (!transport.allowed) {
			return {
				available: false,
				reason: "insecure-transport",
				optedIn: transport.optedIn,
				secure: transport.secure,
				transport: transport.transport,
			};
		}
		if (!credentialService()) {
			return {
				available: false,
				reason: "credentials-unavailable",
				optedIn: transport.optedIn,
				secure: transport.secure,
				transport: transport.transport,
			};
		}
		return { available: true, reason: "", optedIn: transport.optedIn, secure: transport.secure, transport: transport.transport };
	};

	const authorizeField = ({
		ns,
		editor,
		desktopUi,
		dedicated,
		field,
		ancestors = [],
		writeAvailable = false,
		secretWriteAvailable = false,
		credentialWriteAvailable = false,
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
		const secretField = field.role === "secret";
		const credentialField = field.role === "credential-ref";
		const specialRole = secretField || credentialField;
		const container = !specialRole && isContainerKind(field.kind);
		const kindOk = specialRole ? field.kind === "string" : (scalarKind(field.kind) || container);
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
			(field.role === "plain" || specialRole) &&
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
		let writable;
		let roleReadOnlyReason = "";
		let secretWitness = null;
		let secretInternal = null;
		let secretRawPath = null;
		if (secretField) {
			if (risk !== "blocked") risk = "sensitive";
			reasons.add("secret");
			secretInternal = field[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
			secretRawPath = Array.isArray(secretInternal?.rawPath) ? secretInternal.rawPath : null;
			secretWitness = secretRawPath ? userOwnPropertyWitness(ns, secretRawPath) : null;
			writable = writeAvailable && excludedReason === "" && fieldOk && ancestorsOk && risk !== "blocked" && secretWriteAvailable === true;
			if (!writable && fieldOk && ancestorsOk && excludedReason === "" && writeAvailable && secretWriteAvailable !== true) {
				roleReadOnlyReason = "secret-write-disabled";
			}
		} else if (credentialField) {
			if (risk !== "blocked") risk = "sensitive";
			reasons.add("credentialRef");
			const internal = field[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
			const rawPath = Array.isArray(internal?.rawPath) ? internal.rawPath : null;
			const mapping = rawPath ? matchCredentialWritePolicy(ns, rawPath, credentialPolicy) : null;
			const ref = rawPath ? resolveCredentialRef(ns, rawPath, internal, writeSnapshot) : null;
			const refFormatOk = typeof ref === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(ref);
			const refAllowed = Boolean(mapping && refFormatOk && credentialRefAllowedByPolicy(mapping, ref));
			const identityOk = mapping ? credentialIdentityOk(ns, mapping, writeSnapshot) : false;
			const policyOk = Boolean(mapping && refFormatOk && refAllowed && identityOk);
			writable = writeAvailable && excludedReason === "" && fieldOk && ancestorsOk && policyOk && risk !== "blocked" && credentialWriteAvailable === true;
			if (!writable && fieldOk && ancestorsOk && excludedReason === "" && writeAvailable) {
				if (!mapping) roleReadOnlyReason = "credential-policy-denied";
				else if (!refFormatOk) roleReadOnlyReason = "credential-ref-unresolved";
				else if (!refAllowed) roleReadOnlyReason = "credential-ref-out-of-scope";
				else if (!identityOk) roleReadOnlyReason = "credential-identity-unproven";
				else if (credentialWriteAvailable !== true) roleReadOnlyReason = "credential-write-disabled";
			}
		} else {
			writable = writeAvailable && excludedReason === "" && fieldOk && ancestorsOk && risk !== "blocked";
		}
		if (!Array.isArray(field.allowedOps)) field.allowedOps = [];
		if (!fieldOk && field.readOnlyReason === undefined) field.readOnlyReason = "write-unavailable";
		const allowedOps = writable
			? (secretField
				? (secretWitness === true ? ["set", "unset"] : ["set"])
				: (container ? ["set"] : ["set", "unset"]))
			: [];
		let readOnlyReason;
		if (!writable) {
			if (field.readOnlyReason && field.readOnlyReason !== "write-unavailable") readOnlyReason = field.readOnlyReason;
			else if (excludedReason !== "") readOnlyReason = excludedReason;
			else if (roleReadOnlyReason !== "") readOnlyReason = roleReadOnlyReason;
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

	const readFreshView = (settings, ns, dedicatedSet, writeSnapshot = null, context = null) => {
		const reader = getReader?.();
		if (!reader || typeof reader.describe !== "function") return { error: { status: 503, body: errorBody("capability-unavailable") } };
		const described = reader.describe(settings, {
			ns,
			dedicatedNamespaces: [...dedicatedSet],
			writeSnapshot,
			...(context ? { context } : {}),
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

	const recordRefusal = async ({ requestId, ns, fields, result, reasonCode, revisionBefore, revisionAfter, source = "mobile" }) => {
		try {
			if (!audit?.status?.().available) return;
			audit.record({
				ns: ns ?? "unknown",
				fields: sanitizeAuditInput(fields ?? [], []),
				result,
				reasonCode,
				requestId: requestId ?? "invalid",
				source: source === "mobileDedicated" ? "mobileDedicated" : "mobile",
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
				const roleOk = field.role === "plain";
				const allowed = roleOk && field.writable === true && Array.isArray(field.allowedOps) && field.allowedOps.includes(item.op.op);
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

	const normalizeDedicatedList = (list) => {
		if (!Array.isArray(list)) return null;
		const out = [];
		for (const item of list) {
			// 目录数组任一项畸形不得静默过滤成较小集合继续放行；fail-closed 视为目录无效。
			if (typeof item !== "string" || !validNamespaceName(item)) return null;
			out.push(item);
		}
		return out;
	};
	const normalizeDedicatedResult = (value) => {
		if (Array.isArray(value)) {
			const list = normalizeDedicatedList(value);
			return list ? { ok: true, list } : { ok: false, list: [] };
		}
		if (value && typeof value === "object" && value.ok === true && Array.isArray(value.list)) {
			const list = normalizeDedicatedList(value.list);
			return list ? { ok: true, list } : { ok: false, list: [] };
		}
		return { ok: false, list: [] };
	};
	const resolveLockedDedicatedSet = async (fallbackSet) => {
		if (typeof getDedicatedNamespaces !== "function") return { ok: true, set: fallbackSet };
		let resolved;
		try {
			resolved = await getDedicatedNamespaces();
		} catch {
			resolved = { ok: false, list: [] };
		}
		const normalized = normalizeDedicatedResult(resolved);
		if (!normalized.ok) return { ok: false, set: fallbackSet };
		return { ok: true, set: new Set(normalized.list) };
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

	const replayDedicatedSummary = (summary, requestId) => {
		if (summary.status >= 200 && summary.status < 300) {
			return {
				status: summary.status,
				body: {
					ok: true,
					protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
					requestId,
					result: summary.body.result ?? "applied",
					...(Number.isInteger(summary.body.revision) ? { revision: summary.body.revision } : {}),
					...(Object.hasOwn(summary.body, "configured") ? { configured: summary.body.configured } : {}),
					...(typeof summary.body.effect === "string" ? { effect: summary.body.effect } : {}),
					...(summary.body.overriddenAmbient === true ? { overriddenAmbient: true } : {}),
					...(summary.body.fallbackRemaining === true ? { fallbackRemaining: true } : {}),
					refreshRequired: true,
				},
			};
		}
		const body = {
			ok: false,
			protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
			error: summary.body.error,
			requestId,
			refreshRequired: true,
		};
		if (summary.body.result !== undefined) body.result = summary.body.result;
		if (Number.isInteger(summary.body.latestRevision)) body.latestRevision = summary.body.latestRevision;
		if (Array.isArray(summary.body.fieldErrors)) body.fieldErrors = summary.body.fieldErrors;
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


	// ── #264 A2：专用页面最小安全写入（模型列表编辑 + Agent 默认预设） ──
	// 复用上面的同一 ns 锁、票据表、请求防重表、writeCapability/CAS 与审计存储；
	// 不新增第二套锁，不开放旧无 CAS 路由或通用 prepare/mutate 对专页的写入。
	const dedicatedEpoch = crypto.randomBytes(12).toString("hex");
	const dedicatedErrorBody = (error, extra = {}) => ({ ok: false, protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION, error, ...extra });
	// 目标句柄：随机不透明 token → 服务端内存绑定；不把 ns/path/包名编码进客户端可见内容。
	const dedicatedTargets = new Map();
	const DEDICATED_TARGET_TTL_MS = 10 * 60_000;
	const DEDICATED_TARGET_MAX = 2048;
	const pruneDedicatedTargets = (atMs) => {
		for (const [token, entry] of dedicatedTargets) {
			if (entry.expiresAtMs <= atMs) dedicatedTargets.delete(token);
		}
		if (dedicatedTargets.size > DEDICATED_TARGET_MAX) {
			const ordered = [...dedicatedTargets.entries()].sort((a, b) => a[1].atMs - b[1].atMs);
			for (const [token] of ordered.slice(0, dedicatedTargets.size - DEDICATED_TARGET_MAX)) dedicatedTargets.delete(token);
		}
	};
	const issueDedicatedTarget = (claims) => {
		const atMs = nowMs(now);
		pruneDedicatedTargets(atMs);
		const token = crypto.randomBytes(24).toString("base64url");
		const bindingDigest = sha256(JSON.stringify(claims));
		dedicatedTargets.set(token, { claims, bindingDigest, atMs, expiresAtMs: atMs + DEDICATED_TARGET_TTL_MS });
		pruneDedicatedTargets(atMs);
		return { token, bindingDigest };
	};
	const readDedicatedTarget = (token) => {
		if (typeof token !== "string" || token.length < 16 || token.length > 128) return null;
		const atMs = nowMs(now);
		pruneDedicatedTargets(atMs);
		const entry = dedicatedTargets.get(token);
		if (!entry) return null;
		if (entry.expiresAtMs <= atMs) {
			dedicatedTargets.delete(token);
			return null;
		}
		return entry;
	};
	const dedicatedProfileKey = () => {
		try {
			const dir = ctx?.get?.("profileContext")?.dir;
			return typeof dir === "string" && dir.trim() !== "" ? sha256(dir.trim()) : "";
		} catch { return ""; }
	};
	const readDedicatedRows = (settings) => {
		if (!settings || typeof settings.describe !== "function") return null;
		try {
			const rows = settings.describe({ redactSecrets: true });
			return Array.isArray(rows) ? rows : null;
		} catch { return null; }
	};
	const uniqueDedicatedRow = (rows, ns) => {
		if (!Array.isArray(rows)) return null;
		const matches = rows.filter((row) => row && typeof row === "object" && row.ns === ns);
		return matches.length === 1 ? matches[0] : null;
	};
	const readDedicatedPath = (root, path) => {
		let current = root;
		for (const segment of Array.isArray(path) ? path : []) {
			if (current === null || typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, segment)) return undefined;
			current = current[segment];
		}
		return current;
	};
	const schemaPathInfo = (row, path) => {
		try {
			const parsed = parseSchemaEnvelope(row?.schema);
			if (!parsed) return { ok: false };
			let node = parsed.root;
			if (!node || typeof node !== "object") return { ok: false };
			const businessKeys = new Set(["accounts", "teams", "selections", "consent", "consents", "oauth", "oauthaccounts", "grants"]);
			const nodeBlocked = (candidate) => {
				const meta = isPlainRecord(candidate?.meta) ? candidate.meta : {};
				if (meta.hidden === true) return true;
				const role = meta.role;
				return role !== undefined && role !== "" && role !== "plain";
			};
			const segmentBlocked = (segment) => {
				if (typeof segment !== "string" || segment === "*") return false;
				return businessKeys.has(segment.toLowerCase().replace(/[^a-z0-9]/g, ""));
			};
			if (nodeBlocked(node) || path.some(segmentBlocked)) return { ok: false };
			let volatile = node?.meta?.volatile === true;
			for (const segment of path) {
				if (!node || typeof node !== "object") return { ok: false };
				let child;
				if (node.type === "object" && node.dict && Object.hasOwn(node.dict, segment)) child = node.dict[segment];
				else if (node.type === "dict") child = node.inner;
				else if (node.type === "array" && (segment === "*" || /^(0|[1-9][0-9]*)$/.test(segment))) child = node.inner;
				else return { ok: false };
				node = parsed.resolveNode(child);
				if (!node || typeof node !== "object" || nodeBlocked(node)) return { ok: false };
				if (node?.meta?.volatile === true) volatile = true;
			}
			return { ok: true, type: node.type, node, volatile };
		} catch { return { ok: false }; }
	};
	/**
	 * 模型列表完整安全子路径证明：models 为 array，元素为 object，
	 * 元素 id/name 均为普通非隐藏/非密钥/非凭据引用的 string（允许定点写入）。
	 */
	const schemaModelsProof = (row, modelPath) => {
		const list = schemaPathInfo(row, modelPath);
		if (!list.ok || list.type !== "array") return false;
		const element = schemaPathInfo(row, [...modelPath, "*"]);
		if (!element.ok || element.type !== "object" || !isPlainRecord(element.node?.dict)) return false;
		const id = schemaPathInfo(row, [...modelPath, "*", "id"]);
		if (!id.ok || id.type !== "string") return false;
		const name = schemaPathInfo(row, [...modelPath, "*", "name"]);
		if (!name.ok || name.type !== "string") return false;
		return true;
	};
	const dedicatedEntryProof = (ns, rule, snapshot) => {
		if (!snapshot) return false;
		const matches = snapshot.entries.filter((entry) => entry?.options?.id === ns);
		if (matches.length !== 1) return false;
		const packageName = typeof matches[0]?.options?.name === "string" ? matches[0].options.name.trim() : "";
		if (packageName !== rule.packageName) return false;
		if (!snapshot.startedBundles.includes(rule.source)) return false;
		return entryProvidedByBundle(snapshot.loaded, { source: rule.source, entryId: rule.entryId, packageName: rule.packageName });
	};
	const dedicatedWriteGate = (settings) => {
		const capability = writeCapability(settings);
		if (capability.available === true) return { available: true, reason: "" };
		const raw = capability.reasons?.scalarWrite;
		const reason = raw === "audit-unavailable" ? "audit-unavailable" : typeof raw === "string" && raw !== "" ? raw : "capability-unavailable";
		return { available: false, reason };
	};
	const readDedicatedModelDirectory = async () => {
		let raw;
		try {
			if (typeof getDedicatedModelDirectory === "function") raw = await getDedicatedModelDirectory();
			else {
				const llm = ctx?.get?.("llm");
				if (!llm || typeof llm.listConfigurableProviders !== "function") return { ok: false, list: [] };
				raw = await llm.listConfigurableProviders();
			}
		} catch { return { ok: false, list: [] }; }
		let providerList = raw;
		if (raw && typeof raw === "object" && raw.ok === true && Array.isArray(raw.list)) providerList = raw.list;
		else if (raw && typeof raw === "object" && raw.ok === false) return { ok: false, list: [] };
		if (!Array.isArray(providerList)) return { ok: false, list: [] };
		const list = [];
		const seenProviders = new Set();
		if (providerList.length > 200) return { ok: false, list: [] };
		for (const provider of providerList) {
			if (!isPlainRecord(provider)) return { ok: false, list: [] };
			if (typeof provider.provider !== "string" || provider.provider.trim() === "" || provider.provider.length > 200) return { ok: false, list: [] };
			if (seenProviders.has(provider.provider)) return { ok: false, list: [] };
			seenProviders.add(provider.provider);
			if (typeof provider.settingsNs !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._@:-]{0,199}$/.test(provider.settingsNs)) return { ok: false, list: [] };
			if (provider.displayName !== undefined && typeof provider.displayName !== "string") return { ok: false, list: [] };
			if (provider.settingsPath !== undefined && (!Array.isArray(provider.settingsPath) || !provider.settingsPath.every((segment) => typeof segment === "string" && segment !== "" && segment.length <= 128))) return { ok: false, list: [] };
			if (provider.declared !== undefined && typeof provider.declared !== "boolean") return { ok: false, list: [] };
			if (provider.defaultBaseURL !== undefined && (typeof provider.defaultBaseURL !== "string" || provider.defaultBaseURL.length > DEDICATED_SETTINGS_LIMITS.modelBaseUrlMaxLength)) return { ok: false, list: [] };
			const declared = provider.declared === true;
			const defaultBaseURL = typeof provider.defaultBaseURL === "string" ? provider.defaultBaseURL : "";
			const nativeAuth = isPlainRecord(provider.nativeAuth) ? provider.nativeAuth : null;
			const nativeAuthMayApply = Boolean(nativeAuth && ((Array.isArray(nativeAuth.env) && nativeAuth.env.length > 0) || nativeAuth.oauth === true));
			list.push({
				provider: provider.provider,
				...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
				settingsNs: provider.settingsNs,
				settingsPath: Array.isArray(provider.settingsPath) ? provider.settingsPath : [],
				declared,
				defaultBaseURL,
				nativeAuthMayApply,
			});
		}
		return { ok: true, list };
	};
	const modelRuleForNs = (ns) => DEDICATED_MODEL_PROVIDER_POLICY.entries.find((entry) => entry.ns === ns) ?? null;
	const schemaNodeBlockedForModel = (candidate) => {
		const meta = isPlainRecord(candidate?.meta) ? candidate.meta : {};
		if (meta.hidden === true) return true;
		const role = meta.role;
		return role !== undefined && role !== "" && role !== "plain";
	};
	/**
	 * 模型 provider 配置字段的 schema 证明：支持普通 object/dict/array 路径与 schemastery union
	 * （要求所有 union 分支都能解析同一路径且得到同一基础类型，任一分支失败则 fail-closed）。
	 */
	const resolveSchemaNodesFrom = (parsed, startNode, segments) => {
		const walk = (rawNode, index) => {
			const node = parsed.resolveNode(rawNode);
			if (!node || typeof node !== "object" || schemaNodeBlockedForModel(node)) return null;
			if (Array.isArray(node.list)) {
				if (node.list.length === 0) return null;
				const out = [];
				for (const branch of node.list) {
					const resolved = walk(branch, index);
					if (!resolved) return null;
					out.push(...resolved);
				}
				return out;
			}
			if (index >= segments.length) return [node];
			const segment = segments[index];
			let child;
			if (node.type === "object" && isPlainRecord(node.dict) && Object.hasOwn(node.dict, segment)) child = node.dict[segment];
			else if (node.type === "dict") child = node.inner;
			else if (node.type === "array" && (segment === "*" || /^(0|[1-9][0-9]*)$/.test(segment))) child = node.inner;
			else return null;
			return walk(child, index + 1);
		};
		return walk(startNode, 0);
	};
	const resolveSchemaNodes = (row, path) => {
		try {
			const parsed = parseSchemaEnvelope(row?.schema);
			if (!parsed || !Array.isArray(path)) return null;
			return resolveSchemaNodesFrom(parsed, parsed.root, path);
		} catch { return null; }
	};
	/**
	 * 模型 provider 配置字段的 schema 证明：支持普通 object/dict/array 与 schemastery 真实
	 * union/const 形态（0.3.0-rc.4 toJSON：union.list、const.value）。要求 union 全部分支
	 * 都能解析同一路径且得到同一基础类型，任一分支失败/隐藏/非普通角色即 fail-closed。
	 */
	const schemaPathUnionInfo = (row, path) => {
		const nodes = resolveSchemaNodes(row, path);
		if (!nodes || nodes.length === 0) return { ok: false };
		const types = new Set(nodes.map((node) => node.type));
		if (types.size !== 1) return { ok: false };
		return { ok: true, type: [...types][0], nodes };
	};
	/** schemastery const 枚举（真实 union.const 形态）：仅当全部解析节点均为普通 string const 才成立。 */
	const schemaConstStringValues = (row, path) => {
		const nodes = resolveSchemaNodes(row, path);
		if (!nodes || nodes.length === 0) return { ok: false, values: [] };
		const values = [];
		for (const node of nodes) {
			if (node.type !== "const" || typeof node.value !== "string") return { ok: false, values: [] };
			if (!values.includes(node.value)) values.push(node.value);
		}
		return { ok: true, values };
	};
	/**
	 * 解析 retryPolicy union 的 const mode 分支：真实 schema 为 union([normal(mode=normal,maxRetries,...),
	 * always(mode=always,...)])。返回每个 mode 对应的分支对象；mode 仅用于证明/投影，不开放切换。
	 */
	const schemaRetryModeBranches = (row, basePath) => {
		try {
			const parsed = parseSchemaEnvelope(row?.schema);
			if (!parsed) return null;
			const nodes = resolveSchemaNodesFrom(parsed, parsed.root, [...basePath, "retryPolicy"]);
			if (!nodes || nodes.length === 0) return null;
			const branches = new Map();
			for (const node of nodes) {
				if (!node || node.type !== "object" || !isPlainRecord(node.dict) || !Object.hasOwn(node.dict, "mode")) return null;
				const modeNode = parsed.resolveNode(node.dict.mode);
				if (!modeNode || typeof modeNode !== "object" || schemaNodeBlockedForModel(modeNode)) return null;
				if (modeNode.type !== "const" || typeof modeNode.value !== "string") return null;
				if (modeNode.value !== "normal" && modeNode.value !== "always") return null;
				if (branches.has(modeNode.value)) return null;
				branches.set(modeNode.value, { parsed, node });
			}
			return branches.size > 0 ? branches : null;
		} catch { return null; }
	};
	const schemaRetryBranchField = (branch, fieldSegments) => {
		if (!branch) return { ok: false };
		const nodes = resolveSchemaNodesFrom(branch.parsed, branch.node, fieldSegments);
		if (!nodes || nodes.length === 0) return { ok: false };
		const types = new Set(nodes.map((node) => node.type));
		if (types.size !== 1) return { ok: false };
		return { ok: true, type: [...types][0] };
	};
	const isProviderConfigValueValid = (def, value) => {
		if (def.kind === "enum") return typeof value === "string" && def.values.includes(value);
		if (def.kind === "int") return typeof value === "number" && Number.isSafeInteger(value) && value >= def.min && value <= def.max;
		return typeof value === "number" && Number.isFinite(value) && value >= def.min && value <= def.max;
	};
	/** 构造 provider 配置投影与内部证明；只有身份/schema 已证明且当前值可安全读取时才投影。 */
	const buildModelProviderConfig = ({ row, rule, profilePath }) => {
		const basePath = [...profilePath];
		const baseURLPath = [...basePath, "baseURL"];
		const baseProof = row ? schemaPathUnionInfo(row, baseURLPath) : { ok: false };
		const currentBaseRaw = row ? readDedicatedPath(row.value, baseURLPath) : undefined;
		const currentBase = typeof currentBaseRaw === "string" ? validateModelBaseURL(currentBaseRaw) : { ok: false };
		const baseEditable = Boolean(row) && baseProof.ok && baseProof.type === "string" && currentBase.ok === true;
		const baseReason = !baseProof.ok || baseProof.type !== "string" ? "schema-unverified" : !currentBase.ok ? "base-url-unproven" : "";
		// reasoning：仅接受真实 schemastery const 枚举（union.const）且值域属于该 provider 可信规则；
		// 旧伪造的普通 string schema 不再当作可证明枚举。
		const reasoningPath = [...basePath, rule.reasoningKey];
		const reasoningConsts = row ? schemaConstStringValues(row, reasoningPath) : { ok: false, values: [] };
		const reasoningChoices = reasoningConsts.ok
			? reasoningConsts.values.filter((value) => rule.reasoningChoices.includes(value))
			: [];
		const currentReasoningRaw = row ? readDedicatedPath(row.value, reasoningPath) : undefined;
		const reasoningSchemaOk = reasoningConsts.ok && reasoningChoices.length > 0 && reasoningChoices.length === reasoningConsts.values.length;
		// 当前值存在但非法（对象/异常字符串/不在 const 枚举）时整个 reasoning 保持只读，不能把旧非法值带入 diff。
		const reasoningCurrentOk = currentReasoningRaw === undefined
			|| (typeof currentReasoningRaw === "string" && reasoningChoices.includes(currentReasoningRaw));
		const reasoningEditable = Boolean(row) && reasoningSchemaOk && reasoningCurrentOk;
		const reasoningReason = !reasoningSchemaOk ? "reasoning-unproven" : !reasoningCurrentOk ? "reasoning-current-invalid" : "";
		const currentReasoning = reasoningEditable && typeof currentReasoningRaw === "string" && reasoningChoices.includes(currentReasoningRaw) ? currentReasoningRaw : null;
		// retry：真实 schema 为 union([normal(mode=normal,maxRetries,...), always(mode=always,...)]).
		// 只投影 const mode 值域；不开放 mode 切换；maxRetries 仅当前 normal 分支可写；backoff 要求所有分支同路径同类型。
		const retryBasePath = [...basePath, "retryPolicy"];
		const currentRetry = row ? readDedicatedPath(row.value, retryBasePath) : undefined;
		const retryObject = isPlainRecord(currentRetry) ? currentRetry : null;
		const retryBranches = row ? schemaRetryModeBranches(row, basePath) : null;
		const retryModeChoices = retryBranches ? [...retryBranches.keys()] : [];
		const currentRetryMode = retryObject && typeof retryObject.mode === "string" && retryModeChoices.includes(retryObject.mode) ? retryObject.mode : null;
		const retryFields = {};
		const retryValues = {};
		const retryEditable = [];
		const retryInvalidKeys = [];
		const retrySchemaMissKeys = [];
		const retrySchemaOk = Boolean(row && retryBranches && retryModeChoices.length > 0);
		const retryStructureOk = Boolean(retrySchemaOk && retryObject && currentRetryMode !== null);
		if (retryStructureOk) {
			retryValues.mode = currentRetryMode;
			for (const key of ["maxRetries", "initialDelayMs", "maxDelayMs", "jitterRatio"]) {
				const def = DEDICATED_MODEL_RETRY_FIELDS[key];
				const path = [...basePath, ...def.path];
				let proof = { ok: false };
				if (key === "maxRetries") {
					// 仅当前 normal 分支可写；always 分支无 maxRetries（真实 schema 中不存在该字段）。
					if (currentRetryMode !== "normal") {
						retrySchemaMissKeys.push(key);
						continue;
					}
					const normalBranch = retryBranches.get("normal");
					const branchProof = schemaRetryBranchField(normalBranch, ["maxRetries"]);
					if (branchProof.ok && branchProof.type === "number") proof = { ok: true, type: "number" };
				} else {
					proof = schemaPathUnionInfo(row, path);
				}
				const expectedType = "number";
				if (!proof.ok || proof.type !== expectedType) {
					retrySchemaMissKeys.push(key);
					continue;
				}
				const current = readDedicatedPath(row.value, path);
				// 只有当前值已是合法标量（有限数值/整数/范围）才允许进入可编辑与 diff；
				// 对象/数组/字符串/NaN/Infinity/超范围等当前非法值一律只读并拒绝写入。
				if (!isProviderConfigValueValid(def, current)) {
					retryInvalidKeys.push(key);
					continue;
				}
				retryEditable.push(key);
				retryFields[key] = { path, def, current };
				retryValues[key] = current;
			}
		}
		const retryProjectable = retryStructureOk;
		const retryReason = !row || !retrySchemaOk || currentRetry === undefined ? "retry-unproven"
			: !retryStructureOk ? "retry-current-invalid"
				: retryInvalidKeys.length > 0 && retryEditable.length === 0 ? "retry-current-invalid"
					: retryEditable.length === 0 ? "retry-unproven" : "";
		const hasAny = baseEditable || reasoningEditable || retryEditable.length > 0;
		const publicConfig = {
			sameOriginOnly: true,
			apiBaseOrigin: baseEditable ? currentBase.origin : null,
			apiBaseEditable: baseEditable,
			...(baseEditable ? {} : { apiBaseReason: baseReason || "base-url-unproven" }),
			...(reasoningEditable ? { reasoning: { value: currentReasoning, choices: [...reasoningChoices] } } : { reasoningReason }),
			...(retryProjectable ? {
				retry: {
					values: retryValues,
					editable: retryEditable,
					...(retryInvalidKeys.length > 0 ? { invalid: retryInvalidKeys } : {}),
					mode: { value: currentRetryMode, choices: retryModeChoices },
				},
			} : {}),
			...(retryReason ? { retryReason } : {}),
		};
		const configDigest = safeShapeDigest({
			baseURL: typeof currentBaseRaw === "string" ? currentBaseRaw : null,
			reasoning: typeof currentReasoningRaw === "string" ? currentReasoningRaw : null,
			retry: retryObject,
		});
		return {
			publicConfig,
			internal: {
				hasAny,
				baseURL: { path: baseURLPath, editable: baseEditable, currentRaw: typeof currentBaseRaw === "string" ? currentBaseRaw : null, currentOrigin: currentBase.ok ? currentBase.origin : null, reason: baseReason },
				reasoning: { path: reasoningPath, editable: reasoningEditable, current: currentReasoning, choices: [...reasoningChoices], reason: reasoningReason },
				retry: { fields: retryFields, editable: retryEditable, invalidKeys: retryInvalidKeys, schemaMissKeys: retrySchemaMissKeys, currentObject: retryObject, mode: currentRetryMode, modeChoices: retryModeChoices, reason: retryReason },
				configDigest,
			},
		};
	};
	/** 目录条目 + 已配置的 pi-ai 自定义 provider（仅由 settings row safe dict keys 合成，不改写来源）。 */
	const listModelProviderEntries = (directory, rows) => {
		const out = (Array.isArray(directory?.list) ? directory.list : []).map((entry) => ({ ...entry, builtin: entry.declared !== true, fromDirectory: true }));
		const piRule = DEDICATED_MODEL_PROVIDER_POLICY.entries.find((entry) => entry.allowCustom === true);
		if (!piRule) return out;
		const row = uniqueDedicatedRow(rows, piRule.ns);
		const providers = row && isPlainRecord(row.value) && isPlainRecord(row.value.providers) ? row.value.providers : null;
		if (!providers) return out;
		const existing = new Set(out.map((entry) => entry.provider));
		for (const key of Object.keys(providers)) {
			if (!safeProviderId(key) || existing.has(key)) continue;
			existing.add(key);
			out.push({
				provider: key,
				settingsNs: piRule.ns,
				settingsPath: ["providers", key],
				builtin: false,
				fromDirectory: false,
			});
		}
		return out;
	};
	const modelProviderConfigured = (row, rule, profilePath) => {
		if (!row || !isPlainRecord(row.value)) return false;
		if (rule.profilePath.length === 0) return Object.keys(row.value).length > 0;
		return profileAtPath(row.value, profilePath) !== undefined;
	};
	const providerReferencedInRowsUnsafe = (rows, provider, ownNs, ownProfilePath) => {
		// fail-closed：行集合/深度/键数量/节点预算任一不可证明都按“可能被引用”拒绝删除。
		if (!Array.isArray(rows) || !safeProviderId(provider)) return true;
		let scanned = 0;
		const scan = (value, rowNs, path, depth) => {
			scanned += 1;
			if (depth > 8 || scanned > 4000) return true;
			if (typeof value === "string") return value === provider;
			if (value === null || typeof value !== "object") return false;
			if (ownNs === rowNs && ownProfilePath.length > 0) {
				const inOwn = ownProfilePath.every((segment, index) => path[index] === segment) && path.length >= ownProfilePath.length;
				if (inOwn) return false;
			}
			if (Array.isArray(value)) {
				if (value.length > 200) return true;
				for (let i = 0; i < value.length; i += 1) if (scan(value[i], rowNs, [...path, String(i)], depth + 1)) return true;
				return false;
			}
			const keys = Object.keys(value);
			if (keys.length > 200) return true;
			for (const key of keys) {
				// provider 作为其它配置对象的键同样视为被引用（保守拒绝删除）。
				if (key === provider) return true;
				if (scan(value[key], rowNs, [...path, key], depth + 1)) return true;
			}
			return false;
		};
		for (const row of rows) {
			if (!row || typeof row !== "object" || typeof row.ns !== "string") continue;
			if (row.ns === ownNs) {
				// 跳过自身 profile 子树，仅检查同 row 其它字段是否引用 provider。
				if (ownProfilePath.length > 0) {
					const cloned = structuredClone(row.value);
					let cursor = cloned;
					for (const segment of ownProfilePath) {
						if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, segment)) { cursor = null; break; }
						cursor = cursor[segment];
					}
					if (cursor !== null) {
						const parentPath = ownProfilePath.slice(0, -1);
						let parent = cloned;
						for (const segment of parentPath) parent = parent?.[segment];
						if (isPlainRecord(parent)) delete parent[ownProfilePath[ownProfilePath.length - 1]];
					}
					if (scan(cloned, row.ns, [], 0)) return true;
				} else if (scan(row.value, row.ns, [], 0)) return true;
			} else if (scan(row.value, row.ns, [], 0)) return true;
		}
		return false;
	};
	const providerReferencedInRows = (...args) => {
		try { return providerReferencedInRowsUnsafe(...args); } catch { return true; }
	};
	const readModelDefaultProvider = async () => {
		if (typeof getDefaultModelProvider !== "function") return { known: false, provider: null };
		try {
			const value = await getDefaultModelProvider();
			// 仅显式 {known:true, provider:null|id} 可信；undefined/null/旧字符串/畸形/异常均视为不可证明。
			if (value && typeof value === "object" && !Array.isArray(value) && value.known === true) {
				if (value.provider === null) return { known: true, provider: null };
				if (typeof value.provider === "string" && value.provider.trim() !== "") {
					return { known: true, provider: value.provider.trim() };
				}
			}
			return { known: false, provider: null };
		} catch { return { known: false, provider: null }; }
	};
	const modelLimits = Object.freeze({
		maxModels: DEDICATED_SETTINGS_LIMITS.maxModels,
		modelIdMaxLength: DEDICATED_SETTINGS_LIMITS.modelIdMaxLength,
		modelNameMaxLength: DEDICATED_SETTINGS_LIMITS.modelNameMaxLength,
	});
	const modelKeyView = (reason = "credential-write-not-enabled") => ({ state: "unknown", canSet: false, canUnset: false, reason });
	const deriveModelCredentialRef = (provider) => `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
	const SAFE_MODEL_CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
	const schemaCredentialRefProof = (row, path) => {
		// credential-ref 叶子本身带 role=credential-ref，与普通字段 resolver 的“非普通角色只读”不同；
		// 此处只允许最终目标字段带该角色，祖先路径必须为普通 object/dict/union，且 hidden/secret 仍拒绝。
		try {
			const parsed = parseSchemaEnvelope(row?.schema);
			if (!parsed || !Array.isArray(path) || path.length === 0) return false;
			let current = [parsed.root];
			for (const segment of path) {
				const next = [];
				for (const raw of current) {
					const node = parsed.resolveNode(raw);
					if (!node || typeof node !== "object") return false;
					const meta = isPlainRecord(node.meta) ? node.meta : {};
					if (meta.hidden === true) return false;
					const branches = Array.isArray(node.list) ? node.list : [node];
					for (const branchRaw of branches) {
						const branch = parsed.resolveNode(branchRaw);
						if (!branch || typeof branch !== "object") return false;
						const branchMeta = isPlainRecord(branch.meta) ? branch.meta : {};
						if (branchMeta.hidden === true) return false;
						let child;
						if (branch.type === "object" && isPlainRecord(branch.dict) && Object.hasOwn(branch.dict, segment)) child = branch.dict[segment];
						else if (branch.type === "dict" && branch.inner !== undefined) child = branch.inner;
						else if (branch.type === "array" && (segment === "*" || /^(0|[1-9][0-9]*)$/.test(segment))) child = branch.inner;
						else continue;
						next.push(child);
					}
				}
				if (next.length === 0) return false;
				current = next;
			}
			return current.every((raw) => {
				const node = parsed.resolveNode(raw);
				return Boolean(node && node.type === "string" && node.meta?.role === "credential-ref" && node.meta?.hidden !== true);
			});
		} catch { return false; }
	};
	/** 扫描所有 settings 行的 credential-ref 占用（schema 路径；重复 ns/隐藏引用/未知容器/非法值 fail-closed）。 */
	const scanCredentialRefsInRows = (rows) => {
		if (!Array.isArray(rows)) return null;
		const out = [];
		const nsSet = new Set();
		for (const row of rows) {
			if (!isPlainRecord(row) || typeof row.ns !== "string" || row.ns === "") return null;
			if (nsSet.has(row.ns)) return null;
			nsSet.add(row.ns);
			const parsed = parseSchemaEnvelope(row.schema);
			if (!parsed) return null;
			let budget = 4000;
			const walk = (node, pattern, value, depth, hiddenAncestor) => {
				budget -= 1;
				if (budget < 0 || depth > 32) return null;
				const resolved = typeof node === "number" ? parsed.resolveNode(node) : node;
				if (!resolved || typeof resolved !== "object") return null;
				const meta = isPlainRecord(resolved.meta) ? resolved.meta : {};
				const hiddenHere = hiddenAncestor || meta.hidden === true;
				const role = meta.role;
				if (role === "credential-ref") {
					if (value === undefined) return [];
					if (typeof value !== "string" || !SAFE_MODEL_CREDENTIAL_REF.test(value)) return null;
					out.push({ ns: row.ns, path: [...pattern], ref: value, hidden: hiddenHere });
					return [];
				}
				if (resolved.type === "union" && Array.isArray(resolved.list)) {
					if (value === undefined) return [];
					let merged = [];
					for (const branch of resolved.list) {
						const branchResolved = typeof branch === "number" ? parsed.resolveNode(branch) : branch;
						const branchMeta = isPlainRecord(branchResolved?.meta) ? branchResolved.meta : {};
						if (branchMeta.role === "credential-ref" && typeof value !== "string") return null;
						const walked = walk(branch, pattern, value, depth + 1, hiddenHere);
						if (walked === null) return null;
						merged = merged.concat(walked);
					}
					return merged;
				}
				if (resolved.type === "object" || resolved.type === "dict") {
					if (value === undefined) return [];
					if (!isPlainRecord(value)) return null;
					let merged = [];
					const keys = resolved.type === "dict" ? Object.keys(value) : Object.keys(isPlainRecord(resolved.dict) ? resolved.dict : {});
					for (const key of keys) {
						let child;
						let childValue;
						if (resolved.type === "dict") {
							child = resolved.inner;
							childValue = value[key];
						} else {
							child = resolved.dict[key];
							childValue = Object.hasOwn(value, key) ? value[key] : undefined;
						}
						if (child === undefined || childValue === undefined) continue;
						const walked = walk(child, [...pattern, key], childValue, depth + 1, hiddenHere);
						if (walked === null) return null;
						merged = merged.concat(walked);
					}
					return merged;
				}
				if (resolved.type === "array") {
					if (value === undefined) return [];
					if (!Array.isArray(value)) return null;
					if (resolved.inner === undefined) return [];
					let merged = [];
					for (let index = 0; index < value.length; index += 1) {
						const walked = walk(resolved.inner, [...pattern, String(index)], value[index], depth + 1, hiddenHere);
						if (walked === null) return null;
						merged = merged.concat(walked);
					}
					return merged;
				}
				// 未知容器（带 dict/inner/list/tuple 等结构却非已知类型）不能证明不含 credential-ref：fail-closed。
				if (resolved.dict !== undefined || resolved.inner !== undefined || resolved.list !== undefined || resolved.tuple !== undefined) return null;
				return [];
			};
			const walked = walk(parsed.root, [], row.value, 0, false);
			if (walked === null) return null;
		}
		const deduped = new Map();
		for (const usage of out) deduped.set(JSON.stringify([usage.ns, usage.path]), usage);
		return [...deduped.values()];
	};
	const credentialUsagePathKey = (ns, path) => `${ns}\u0000${path.join("\u0001")}`;
	/**
	 * 从 T10 reader 提取 credential-ref 使用（带 rawPath）：仅对 reader 完整投影的命名空间做交叉校验；
	 * 不完整/失败/专用页命名空间降级跳过（由已加固的 schema 全量扫描负责证明，绝不单独 fatal）。
	 */
	const collectReaderCredentialUsages = (settings, rows, dedicatedSet, snapshot, context) => {
		const reader = typeof getReader === "function" ? getReader() : null;
		if (!reader || typeof reader.describe !== "function") return { available: false, usages: [], incompleteNamespaces: [] };
		const usages = [];
		const incompleteNamespaces = [];
		for (const row of rows) {
			if (dedicatedSet.has(row.ns)) continue; // 专用页命名空间 reader 按设计不投影（dedicated-page），由 schema 全量扫描覆盖。
			const res = readFreshView(settings, row.ns, dedicatedSet, snapshot, context);
			if (res.error || !res.view || res.view.complete !== true) {
				incompleteNamespaces.push(row.ns);
				continue;
			}
			let namespaceOk = true;
			const visit = (field) => {
				if (!field || typeof field !== "object") return true;
				if (field.role === "credential-ref") {
					const internal = field[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
					const rawPath = Array.isArray(internal?.rawPath) ? internal.rawPath.map(String) : null;
					const ref = typeof internal?.ref === "string" ? internal.ref : null;
					if (!rawPath || rawPath.length === 0 || !ref || !SAFE_MODEL_CREDENTIAL_REF.test(ref)) return false;
					usages.push({ ns: row.ns, path: rawPath, ref });
				}
				if (Array.isArray(field.children)) {
					for (const child of field.children) if (!visit(child)) return false;
				}
				return true;
			};
			for (const field of Array.isArray(res.view.fields) ? res.view.fields : []) {
				if (!visit(field)) { namespaceOk = false; break; }
			}
			if (!namespaceOk) {
				// 丢弃该不完整命名空间的 reader 结果，仅用 schema 扫描（schema 已先行验证全部行）。
				for (let index = usages.length - 1; index >= 0; index -= 1) {
					if (usages[index].ns === row.ns) usages.splice(index, 1);
				}
				incompleteNamespaces.push(row.ns);
			}
		}
		const deduped = new Map();
		for (const usage of usages) deduped.set(credentialUsagePathKey(usage.ns, usage.path), usage);
		return { available: true, usages: [...deduped.values()], incompleteNamespaces };
	};
	/**
	 * 全量共享引用发现 = schema 扫描 ∪ T10 reader 投影（不能用 reader 完整结果跳过 schema 发现）。
	 * 返回 {ok:false}（不可证明/重复 ns/隐藏引用/reader 不完整/读者与 schema 不一致）或
	 * {ok:true, consumers:[{ns,path,ref,trusted,category,rule}], unverified, builtinKinds, builtinCount}。
	 * 目标自身槽位不计入 consumers；只有与目标相同的 ref 才算占用。
	 */
	const discoverModelCredentialConsumers = ({ settings, rows, rule, provider, profilePath, credential, snapshot, context, dedicatedSet }) => {
		void provider;
		const fieldPath = Array.isArray(credential.fieldPath) ? credential.fieldPath : [...profilePath, credential.field];
		const ref = credential.ref;
		if (!Array.isArray(rows) || typeof ref !== "string" || ref === "") return { ok: false };
		const schemaUsages = scanCredentialRefsInRows(rows);
		if (!Array.isArray(schemaUsages)) return { ok: false };
		// 隐藏引用无论是否与目标相同都拒绝（不能证明其消费者身份/值）。
		if (schemaUsages.some((usage) => usage.hidden === true)) return { ok: false };
		const reader = collectReaderCredentialUsages(settings, rows, dedicatedSet, snapshot, context);
		// reader 仅对完整投影命名空间做交叉校验；不完整命名空间降级用 schema 扫描，不单独 fatal。
		const schemaByKey = new Map();
		for (const usage of schemaUsages) schemaByKey.set(credentialUsagePathKey(usage.ns, usage.path), usage);
		const readerByKey = new Map();
		for (const usage of reader.usages) readerByKey.set(credentialUsagePathKey(usage.ns, usage.path), usage);
		// 一致性：同路径 ref 冲突、reader 发现但 schema 未发现（目标 ref）→ fail-closed。
		for (const [key, rUsage] of readerByKey) {
			const sUsage = schemaByKey.get(key);
			if (sUsage && sUsage.ref !== rUsage.ref) return { ok: false };
			if (!sUsage && rUsage.ref === ref) return { ok: false };
		}
		const keys = new Set([...schemaByKey.keys(), ...readerByKey.keys()]);
		const consumers = [];
		const builtinKinds = new Set();
		let unverified = false;
		for (const key of keys) {
			const usage = schemaByKey.get(key) ?? readerByKey.get(key);
			if (!usage || usage.ref !== ref) continue;
			if (usage.ns === rule.ns && usage.path.length === fieldPath.length && usage.path.every((seg, index) => seg === fieldPath[index])) continue;
			const consumerRule = DEDICATED_SHARED_CREDENTIAL_CONSUMERS.find((candidate) =>
				candidate.ns === usage.ns
				&& candidate.allowedRefs.includes(usage.ref)
				&& candidate.path.length === usage.path.length
				&& candidate.path.every((seg, index) => seg === usage.path[index]));
			const trusted = Boolean(consumerRule && dedicatedEntryProof(consumerRule.ns, consumerRule, snapshot));
			if (trusted) builtinKinds.add(consumerRule.category);
			else unverified = true;
			consumers.push({ ns: usage.ns, path: usage.path, ref: usage.ref, trusted, category: consumerRule?.category ?? "" });
		}
		return {
			ok: true,
			consumers,
			unverified,
			builtinKinds: [...builtinKinds],
			builtinCount: consumers.filter((c) => c.trusted).length,
		};
	};
	/** bindCredentialRef 专用：绑定前在 prepare 与锁内 mutate 先做共享/占用扫描；未知占用零配置写。 */
	const assessBindCredentialOccupancy = async ({ settings, internal, snapshot, context }) => {
		if (!internal || internal.kind !== "provider" || !internal.credential || internal.credential.needsBinding !== true) {
			return { ok: false, error: "target-changed" };
		}
		const dedicated = await resolveLockedDedicatedSet(new Set());
		if (!dedicated.ok) return { ok: false, error: "credential-shared-unconfirmed" };
		const usage = discoverModelCredentialConsumers({
			settings,
			rows: readDedicatedRows(settings),
			rule: internal.rule,
			provider: internal.provider,
			profilePath: internal.profilePath,
			credential: { ref: internal.credential.ref, fieldPath: internal.credential.fieldPath },
			snapshot,
			context,
			dedicatedSet: dedicated.set,
		});
		if (!usage.ok) return { ok: false, error: "credential-shared-unconfirmed" };
		if (usage.unverified) return { ok: false, error: "credential-shared-ref" };
		return {
			ok: true,
			sharedBuiltinConsumers: usage.builtinCount,
			sharedBuiltinKinds: [...usage.builtinKinds],
		};
	};
	/**
	 * 凭据映射结构证明（同步）：官方 DeepSeek 默认 ref、pi-ai 目录 provider 的派生/既有唯一 ref，
	 * 或真实目录/row 合成且 exact 派生 ref 的 custom-<32hex>；非 custom 的 declared:true/自定义 ref、
	 * 未证明 schema/身份/占用一律只读。不在此处读写密钥。
	 */
	const modelCredentialPolicy = ({ dirEntry, rule, row, profilePath, snapshot, proofOk, gate, revision }) => {
		const base = { eligible: false, canBind: false, ref: "", fieldPath: null, needsBinding: false, reason: "credential-write-not-enabled" };
		const credential = rule?.credential;
		if (!credential || typeof credential.field !== "string") return base;
		const customProvider = isCustomProviderId(dirEntry?.provider);
		// 真实 pi-ai 目录会把已配置自定义 route 列为 declared:true/fromDirectory:true；
		// custom 仍必须由 row 的精确派生 apiKeyEnv/schema/身份/占用证明，非 custom 的 declared:true 继续拒绝。
		if (!dirEntry || (!customProvider && (dirEntry.declared === true || dirEntry.fromDirectory !== true))) {
			return { ...base, reason: "credential-provider-unverified" };
		}
		if (!proofOk || !row || revision === null) return { ...base, reason: !proofOk ? "credential-identity-unproven" : "settings-unavailable" };
		const fieldPath = [...profilePath, credential.field];
		if (!schemaCredentialRefProof(row, fieldPath)) return { ...base, reason: "credential-ref-unproven" };
		const derived = customProvider
			? deriveCustomCredentialRef(dirEntry.provider)
			: credential.mode === "fixed" ? credential.ref : deriveModelCredentialRef(dirEntry.provider);
		if (typeof derived !== "string" || !SAFE_MODEL_CREDENTIAL_REF.test(derived)) return { ...base, reason: customProvider ? "credential-ref-custom" : "credential-ref-unproven" };
		const raw = readDedicatedPath(row.value, fieldPath);
		if (raw !== undefined && typeof raw !== "string") return { ...base, reason: "credential-ref-unproven" };
		if (raw !== undefined && raw !== derived) return { ...base, reason: "credential-ref-custom" };
		if (raw === undefined && customProvider) return { ...base, reason: "credential-ref-custom" };
		const needsBinding = !customProvider && raw === undefined && credential.mode === "derived";
		const canBind = needsBinding && Boolean(gate?.available);
		return {
			eligible: true,
			ref: derived,
			fieldPath,
			needsBinding,
			canBind,
			reason: needsBinding ? "credential-ref-missing" : "",
		};
	};
	const knownCredentialSources = new Set(["file", "env", "project-env", "user-env"]);
	/** 严格凭据 describe 结果：configured 必须布尔；source 只有已知枚举或空；否则 unknown/不可写。 */
	const parseCredentialDescribe = (info) => {
		if (!isPlainRecord(info) || typeof info.configured !== "boolean") return { ok: false, reason: "credential-state-unknown" };
		if (info.source !== undefined && typeof info.source !== "string") return { ok: false, reason: "credential-source-unknown" };
		const source = typeof info.source === "string" ? info.source : "";
		if ((info.configured || source !== "") && !knownCredentialSources.has(source)) return { ok: false, reason: "credential-source-unknown", configured: info.configured, source };
		return { ok: true, configured: info.configured, writable: info.writable === true, source };
	};
	/**
	 * 读取密钥可写状态（只读 describe + 全量共享引用 + T10 安全传输/能力）；不返回 ref/值/长度/掩码。
	 * 受控共享：所有消费者均为可证明内置官方组件时允许写，并返回 sharedBuiltinConsumers/Kinds 供 UI 警告。
	 */
	const readModelKeyView = async ({ settings, rows, rule, provider, profilePath, credential, snapshot, transport, dedicatedSet, context }) => {
		if (!credential.eligible) {
			return { state: "unknown", canSet: false, canUnset: false, ...(credential.canBind ? { canBind: true } : {}), reason: credential.reason || "credential-write-not-enabled" };
		}
		if (credential.needsBinding) {
			return { state: "unknown", canSet: false, canUnset: false, canBind: true, reason: "credential-ref-missing" };
		}
		const capability = credentialWriteCapability(settings, { transport });
		if (!capability.available) {
			return { state: "unknown", canSet: false, canUnset: false, ...(credential.canBind ? { canBind: true } : {}), reason: capability.reason || "capability-unavailable" };
		}
		const credentials = credentialService();
		if (!credentials) return { state: "unknown", canSet: false, canUnset: false, reason: "credentials-unavailable" };
		const usage = discoverModelCredentialConsumers({ settings, rows, rule, provider, profilePath, credential, snapshot, context, dedicatedSet });
		if (!usage.ok) return { state: "unknown", canSet: false, canUnset: false, reason: "credential-shared-unconfirmed" };
		if (usage.unverified) return { state: "unknown", canSet: false, canUnset: false, reason: "credential-shared-ref" };
		const sharedFields = usage.builtinCount > 0
			? { sharedBuiltinConsumers: usage.builtinCount, sharedBuiltinKinds: [...usage.builtinKinds] }
			: {};
		let info;
		try { info = await credentials.describe(credentialRef(credential.ref)); } catch {
			return { state: "unknown", canSet: false, canUnset: false, ...sharedFields, reason: "credentials-unavailable" };
		}
		const parsed = parseCredentialDescribe(info);
		if (!parsed.ok) {
			return { state: "unknown", canSet: false, canUnset: false, ...sharedFields, reason: parsed.reason };
		}
		const configured = parsed.configured;
		const writable = parsed.writable;
		const source = parsed.source;
		if (isCustomProviderId(provider) && source !== "file" && ((configured || source !== "") || source !== "")) {
			return {
				state: configured ? "configured" : "missing",
				canSet: false,
				canUnset: false,
				...sharedFields,
				reason: "credential-ambient-present",
			};
		}
		let reason = "";
		if (!writable) reason = "credential-not-writable";
		else if ((configured || source !== "") && !knownCredentialSources.has(source)) reason = "credential-source-unknown";
		const canSet = reason === "";
		const canUnset = reason === "" && configured && source === "file";
		const unsetReason = reason !== "" ? reason : (canUnset ? "" : "credential-not-managed");
		return {
			state: configured ? "configured" : "missing",
			canSet,
			canUnset,
			...sharedFields,
			...(reason ? { reason } : {}),
			...(unsetReason ? { unsetReason } : {}),
		};
	};
	const modelConfigLimits = Object.freeze({
		...modelLimits,
		providerIdMaxLength: 64,
		baseUrlMaxLength: DEDICATED_SETTINGS_LIMITS.modelBaseUrlMaxLength,
		retry: Object.freeze({
			mode: ["normal", "always"],
			maxRetries: { min: 0, max: 10 },
			initialDelayMs: { min: 1, max: 60_000 },
			maxDelayMs: { min: 1, max: 60_000 },
			jitterRatio: { min: 0, max: 1 },
		}),
	});
	/** C4a：真实 pi-ai schema 证明（0.4 起 api 为 union const；0.3 缺 api → 只读 custom-api-unproven）。 */
	const customProviderSchemaProof = (row) => {
		const rule = DEDICATED_MODEL_PROVIDER_POLICY.entries.find((entry) => entry.allowCustom === true);
		if (!rule || !row) return { ok: false, reason: "custom-schema-unproven", protocols: [] };
		const profilePath = ["providers", "*"];
		try {
			const providers = schemaPathInfo(row, ["providers"]);
			const profile = schemaPathInfo(row, profilePath);
			const displayName = schemaPathInfo(row, [...profilePath, "displayName"]);
			const baseURL = schemaPathInfo(row, [...profilePath, "baseURL"]);
			const apiKeyEnv = schemaCredentialRefProof(row, [...profilePath, "apiKeyEnv"]);
			const models = schemaModelsProof(row, [...profilePath, "models"]);
			const apiConsts = schemaConstStringValues(row, [...profilePath, "api"]);
			if (!apiConsts.ok || apiConsts.values.length === 0
				|| apiConsts.values.some((value) => !DEDICATED_CUSTOM_PROVIDER_POLICY.protocols.includes(value))) {
				return { ok: false, reason: "custom-api-unproven", protocols: [] };
			}
			const protocols = DEDICATED_CUSTOM_PROVIDER_POLICY.protocols.filter((value) => apiConsts.values.includes(value));
			if (protocols.length === 0) return { ok: false, reason: "custom-api-unproven", protocols: [] };
			if (!providers.ok || (providers.type !== "dict" && providers.type !== "object")) return { ok: false, reason: "custom-schema-unproven", protocols: [] };
			if (!profile.ok || profile.type !== "object") return { ok: false, reason: "custom-schema-unproven", protocols: [] };
			if (!displayName.ok || displayName.type !== "string") return { ok: false, reason: "custom-schema-unproven", protocols: [] };
			if (!baseURL.ok || baseURL.type !== "string") return { ok: false, reason: "custom-schema-unproven", protocols: [] };
			if (!apiKeyEnv || !models) return { ok: false, reason: "custom-schema-unproven", protocols: [] };
			return { ok: true, reason: "", protocols };
		} catch {
			return { ok: false, reason: "custom-schema-unproven", protocols: [] };
		}
	};
	const customPiRule = () => DEDICATED_MODEL_PROVIDER_POLICY.entries.find((entry) => entry.allowCustom === true) ?? null;
	const customCredentialRecordKey = (id) => `llm-pi-ai/${id}`;
	const customCredentialRecordOccupied = async (credentials, id) => {
		let records;
		try { records = await credentials.listRecords(); } catch { return { ok: false, reason: "credential-service-unavailable" }; }
		if (!Array.isArray(records)) return { ok: false, reason: "credential-service-unavailable" };
		const wanted = customCredentialRecordKey(id);
		for (const record of records) {
			let key = "";
			if (typeof record === "string") key = record;
			else if (isPlainRecord(record) && typeof record.key === "string") key = record.key;
			else return { ok: false, reason: "credential-service-unavailable" };
			if (key === wanted) return { ok: true, occupied: true, reason: "credential-shared-ref" };
		}
		return { ok: true, occupied: false };
	};
	/**
	 * C4a 候选 id/ref 占用证明（prepare 与锁内 mutate 共用）：
	 * 目录/已配置 providers 键、settings schema/reader 全量占用、凭据 describe+records 均干净才可写。
	 */
	const assessCustomCandidate = async ({ settings, rows, directory, snapshot, dedicatedSet, context, id, ref }) => {
		const rule = customPiRule();
		if (!rule || !isCustomProviderId(id) || !isCustomCredentialRef(ref) || deriveCustomCredentialRef(id) !== ref) {
			return { ok: false, reason: "target-changed", fatal: true };
		}
		if (!Array.isArray(rows) || !Array.isArray(directory?.list)) return { ok: false, reason: "credential-shared-unconfirmed", fatal: true };
		const entries = listModelProviderEntries(directory, rows);
		if (entries.some((entry) => entry.provider === id)) return { ok: false, occupied: true, reason: "custom-id-occupied" };
		const rowUsage = discoverModelCredentialConsumers({
			settings, rows, rule, provider: id, profilePath: ["providers", id],
			credential: { ref, fieldPath: ["providers", id, "apiKeyEnv"] }, snapshot, context, dedicatedSet,
		});
		if (!rowUsage.ok) return { ok: false, reason: "credential-shared-unconfirmed" };
		if (rowUsage.consumers.length > 0 || rowUsage.unverified) return { ok: false, occupied: true, reason: "credential-shared-ref" };
		const credentials = customCredentialService();
		if (!credentials) return { ok: false, reason: "credential-service-unavailable", fatal: true };
		let info;
		try { info = await credentials.describe(credentialRef(ref)); } catch { return { ok: false, reason: "credential-service-unavailable", fatal: true }; }
		const parsed = parseCredentialDescribe(info);
		if (!parsed.ok) return { ok: false, reason: "credential-service-unavailable", fatal: true };
		if (parsed.configured || parsed.source !== "") {
			return { ok: false, occupied: true, reason: parsed.configured && parsed.source !== "file" ? "credential-ambient-present" : "credential-shared-ref" };
		}
		const records = await customCredentialRecordOccupied(credentials, id);
		if (!records.ok) return { ok: false, reason: records.reason || "credential-service-unavailable", fatal: true };
		if (records.occupied) return { ok: false, occupied: true, reason: "credential-shared-ref" };
		return { ok: true, reason: "" };
	};
	const generateCustomCandidate = async ({ settings, rows, directory, snapshot, dedicatedSet, context }) => {
		let lastReason = "capability-unavailable";
		for (let attempt = 0; attempt < DEDICATED_CUSTOM_PROVIDER_POLICY.maxGenerationAttempts; attempt += 1) {
			const id = `${DEDICATED_CUSTOM_PROVIDER_POLICY.idPrefix}${crypto.randomBytes(DEDICATED_CUSTOM_PROVIDER_POLICY.routeIdBytes).toString("hex")}`;
			const ref = deriveCustomCredentialRef(id);
			if (!ref) continue;
			const checked = await assessCustomCandidate({ settings, rows, directory, snapshot, dedicatedSet, context, id, ref });
			if (checked.ok) return { ok: true, id, ref };
			if (checked.fatal) return { ok: false, error: checked.reason || "capability-unavailable", fatal: true };
			lastReason = checked.reason || "capability-unavailable";
		}
		return { ok: false, error: "capability-unavailable", lastReason };
	};
	const hostDiscoveryAvailable = () => {
		try {
			const llm = ctx?.get?.("llm");
			return Boolean(llm && typeof llm.discoverModels === "function");
		} catch { return false; }
	};
	/** 仅 pi-ai 可信目录 provider 的离线候选可用；custom/declared 与其它 catalog 一律只读/不可用。 */
	const discoveryMetaFor = ({ kind, rule }) => {
		if (kind === "custom") return { mode: "desktop-only", reason: "network-discovery-unproven" };
		if (rule?.ns === "llm-pi-ai" && rule?.allowCustom === true && hostDiscoveryAvailable()) return { mode: "catalog-inventory" };
		return { mode: "unavailable", reason: "catalog-discovery-unsupported" };
	};
	const issueModelTarget = ({ kind = "provider", provider, rule, modelPath, profilePath, revision, authContext, stateDigest, extraClaims = {} }) => issueDedicatedTarget({
		domain: "models",
		kind,
		provider,
		ns: rule.ns,
		profilePath,
		modelPath,
		ruleId: rule.id,
		entryId: rule.entryId,
		packageName: rule.packageName,
		source: rule.source,
		revision,
		stateDigest,
		authContext,
		epoch: dedicatedEpoch,
		policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
		profileKey: dedicatedProfileKey(),
		...extraClaims,
	});
	const buildDedicatedModelTarget = ({ dirEntry, rows, snapshot, gate, authContext }) => {
		const provider = dirEntry.provider;
		const customProvider = isCustomProviderId(provider);
		let displayName = dedicatedSafeText(dirEntry.displayName, 120) || dedicatedSafeText(provider, 120) || provider;
		const matched = matchDedicatedModelProvider(dirEntry);
		if (!matched) {
			const unmatchedCustomKind = isCustomProviderId(provider) || dirEntry.declared === true;
			return {
				publicTarget: {
					providerId: provider, name: displayName, kind: unmatchedCustomKind ? "custom" : "catalog",
					discovery: unmatchedCustomKind ? { mode: "desktop-only", reason: "network-discovery-unproven" } : { mode: "unavailable", reason: "provider-not-supported" },
					canWrite: false, actions: [], reason: "provider-not-supported", values: { models: [] }, limits: { ...modelLimits }, key: modelKeyView(),
				},
				internal: null,
			};
		}
		const { rule, profilePath, modelPath, auditModelPath } = matched;
		const row = uniqueDedicatedRow(rows, rule.ns);
		const revision = row && Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : null;
		const profileValue = row ? profileAtPath(row.value, profilePath) : undefined;
		if (customProvider && isPlainRecord(profileValue) && typeof profileValue.displayName === "string") {
			displayName = dedicatedSafeText(profileValue.displayName, 120) || displayName;
		}
		const rawModels = row ? modelsAtPath(row.value, modelPath) : undefined;
		const schemaModelsOk = row ? schemaModelsProof(row, modelPath) : false;
		const currentModels = schemaModelsOk ? extractCurrentModels(rawModels) : null;
		const proofOk = dedicatedEntryProof(rule.ns, rule, snapshot);
		const inherited = Boolean(row && rule.inheritsCatalogWhenEmpty && profileValue !== undefined && (rawModels === undefined || (Array.isArray(rawModels) && rawModels.length === 0)));
		let modelsReason = "";
		if (!proofOk) modelsReason = "write-identity-unproven";
		else if (!row || revision === null) modelsReason = "settings-unavailable";
		else if (!schemaModelsOk) modelsReason = "schema-unverified";
		else if (inherited) modelsReason = "models-inherited";
		else if (!currentModels || currentModels.length === 0) modelsReason = "models-unavailable";
		else if (!gate.available) modelsReason = gate.reason || "capability-unavailable";
		const modelsAction = modelsReason === "";
		const config = proofOk && row && revision !== null ? buildModelProviderConfig({ row, rule, profilePath }) : null;
		const credentialPolicy = modelCredentialPolicy({ dirEntry, rule, row, profilePath, snapshot, proofOk, gate, revision });
		const editProviderAction = Boolean(proofOk && row && revision !== null && gate.available && config?.internal.hasAny);
		// pi-ai 目录 provider 的 apiKeyEnv 缺失时，先走既有配置 CAS 目标独立绑定派生引用；绑定成功前不开放密钥写入。
		const bindCredentialAction = Boolean(proofOk && row && revision !== null && gate.available && credentialPolicy.canBind);
		const keyEligible = Boolean(proofOk && row && revision !== null && gate.available && credentialPolicy.eligible && !credentialPolicy.needsBinding);
		const builtin = dirEntry.builtin === true || rule.builtin === true;
		const nativeAuthMayApply = dirEntry.nativeAuthMayApply === true;
		const deleteBlockedReason = !proofOk || !row || revision === null
			? ""
			: builtin
				? "provider-builtin"
				: providerReferencedInRows(rows, provider, rule.ns, profilePath) ? "provider-in-use" : "";
		const deleteAction = Boolean(proofOk && row && revision !== null && gate.available && deleteBlockedReason === "");
		const actions = [];
		if (modelsAction) actions.push("editModels");
		if (editProviderAction) actions.push("editProvider");
		if (deleteAction) actions.push("deleteProvider");
		if (bindCredentialAction) actions.push("bindCredentialRef");
		const canWrite = actions.length > 0 || keyEligible;
		let reason = "";
		if (!canWrite) {
			if (!proofOk) reason = "write-identity-unproven";
			else if (!row || revision === null) reason = "settings-unavailable";
			else if (!gate.available) reason = gate.reason || "capability-unavailable";
			else reason = modelsReason || "capability-unavailable";
		}
		const projectedModels = schemaModelsOk && currentModels !== null ? modelViewsOf(rawModels) : [];
		const declaredProvider = dirEntry.declared === true;
		const kind = customProvider || declaredProvider ? "custom" : "catalog";
		const publicTarget = {
			providerId: provider,
			name: displayName,
			kind,
			discovery: discoveryMetaFor({ kind, rule }),
			...(canWrite ? { revision, actions } : { actions: [] }),
			canWrite,
			...(canWrite ? {} : { reason: reason || "capability-unavailable" }),
			values: { models: projectedModels, ...(config ? { config: { ...config.publicConfig, nativeAuthMayApply } } : {}) },
			limits: { ...modelConfigLimits },
			...(proofOk && row && revision !== null ? { ...(modelsReason ? { modelsReason } : {}) } : {}),
			...(proofOk && row && revision !== null && deleteBlockedReason ? { deleteReason: deleteBlockedReason } : {}),
			key: credentialPolicy.eligible
				? {
					state: "unknown",
					canSet: false,
					canUnset: false,
					...(credentialPolicy.canBind ? { canBind: true } : {}),
					reason: credentialPolicy.reason || "credential-state-unavailable",
				}
				: modelKeyView(credentialPolicy.reason || "credential-write-not-enabled"),
		};
		let bindingDigest = "";
		if (canWrite) {
			const issued = issueModelTarget({
				kind: "provider",
				provider,
				rule,
				modelPath,
				profilePath,
				revision,
				authContext,
				stateDigest: safeShapeDigest({
					models: schemaModelsOk ? currentModels : null,
					configDigest: config?.internal.configDigest ?? "",
					profileDigest: safeShapeDigest(profileValue ?? null),
					nativeAuthMayApply,
					credential: safeShapeDigest({
						eligible: credentialPolicy.eligible,
						ref: credentialPolicy.ref,
						needsBinding: credentialPolicy.needsBinding,
					}),
				}),
			});
			publicTarget.targetId = issued.token;
			bindingDigest = issued.bindingDigest;
		}
		const internal = canWrite ? {
			domain: "models",
			kind: "provider",
			rule,
			provider,
			builtin,
			profilePath,
			modelPath,
			auditModelPath,
			auditProfilePath: rule.profilePath.map((segment) => segment === "*" ? "*" : segment),
			ns: rule.ns,
			revision,
			currentModels,
			modelsAction,
			row,
			config,
			deleteReason: deleteBlockedReason,
			credential: credentialPolicy,
			bindingDigest,
		} : null;
		return { publicTarget, internal };
	};
	/** 添加 provider 模板目标：C4a 自定义模板需真实 schema（api union const）、凭据服务与写门禁证明；目录模板仅允许目录默认端点。 */
	const buildDedicatedAddModelTargets = ({ rows, snapshot, gate, authContext, directory }) => {
		const out = [];
		{
			const rule = customPiRule();
			const row = rule ? uniqueDedicatedRow(rows, rule.ns) : null;
			const revision = row && Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : null;
			const proofOk = Boolean(rule) && dedicatedEntryProof(rule.ns, rule, snapshot);
			const schema = rule && row ? customProviderSchemaProof(row) : { ok: false, reason: "custom-schema-unproven", protocols: [] };
			const credentialRecordApi = customCredentialService();
			let reason = "";
			if (!rule || !proofOk) reason = "write-identity-unproven";
			else if (!row || revision === null) reason = "settings-unavailable";
			else if (!schema.ok) reason = schema.reason;
			else if (!credentialRecordApi) reason = "credential-service-unavailable";
			else if (!gate.available) reason = gate.reason || "capability-unavailable";
			const canWrite = reason === "";
			const publicTarget = {
				kind: "custom",
				discovery: { mode: "desktop-only", reason: "network-discovery-unproven" },
				providerId: "",
				name: "自定义提供商",
				...(canWrite ? { revision, actions: ["addCustomProvider"] } : { actions: [] }),
				canWrite,
				...(canWrite ? {} : { reason: reason || "capability-unavailable" }),
				values: {
					config: {
						sameOriginOnly: true,
						custom: true,
						protocols: schema.ok ? [...schema.protocols] : [],
						staticDestinationOnly: true,
						keyWrittenSeparately: true,
					},
				},
				limits: { ...modelConfigLimits, displayNameMaxLength: DEDICATED_CUSTOM_PROVIDER_POLICY.displayNameMaxLength, baseUrlMaxLength: DEDICATED_CUSTOM_PROVIDER_POLICY.baseUrlMaxLength, maxModels: DEDICATED_CUSTOM_PROVIDER_POLICY.maxModels },
			};
			let bindingDigest = "";
			if (canWrite && rule && row && revision !== null) {
				const issued = issueModelTarget({
					kind: "add-custom",
					provider: "",
					rule,
					modelPath: ["providers", "*", "models"],
					profilePath: ["providers", "*"],
					revision,
					authContext,
					stateDigest: safeShapeDigest({
						kind: "add-custom",
						ns: rule.ns,
						protocols: schema.protocols,
						providersDigest: safeShapeDigest(row.value?.providers ?? null),
						rowDigest: safeShapeDigest(row.value ?? null),
					}),
				});
				publicTarget.targetId = issued.token;
				bindingDigest = issued.bindingDigest;
			}
			out.push({
				publicTarget,
				internal: canWrite && rule && row && revision !== null ? {
					domain: "models",
					kind: "add-custom",
					rule,
					provider: "",
					ns: rule.ns,
					revision,
					profilePath: ["providers", "*"],
					modelPath: ["providers", "*", "models"],
					auditModelPath: ["providers", "*", "models"],
					auditProfilePath: ["providers", "*"],
					row,
					protocols: [...schema.protocols],
					bindingDigest,
				} : null,
			});
		}
		for (const dirEntry of Array.isArray(directory?.list) ? directory.list : []) {
			const matched = matchDedicatedModelProvider(dirEntry);
			if (!matched) continue;
			const { rule, profilePath, modelPath, auditModelPath } = matched;
			const row = uniqueDedicatedRow(rows, rule.ns);
			const revision = row && Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : null;
			const configured = modelProviderConfigured(row, rule, profilePath);
			if (configured) continue;
			const proofOk = dedicatedEntryProof(rule.ns, rule, snapshot);
			const profileBase = rule.profilePath.length === 0 ? [] : profilePath;
			const baseProof = row ? schemaPathUnionInfo(row, [...profileBase, "baseURL"]) : { ok: false };
			const modelsProof = row ? schemaModelsProof(row, modelPath) : false;
			// P1-1/P1-2：只使用目录声明的 defaultBaseURL（精确地址）或受信任静态规则内官方默认端点；
			// 不接受任意显式 baseURL；没有受信默认端点的目录模板保持只读。
			const directoryDefault = typeof dirEntry.defaultBaseURL === "string" ? dirEntry.defaultBaseURL : "";
			const ruleDefault = rule.builtin === true && typeof rule.defaultBaseURL === "string" ? rule.defaultBaseURL : "";
			const defaultRaw = directoryDefault !== "" ? directoryDefault : ruleDefault;
			const defaultChecked = defaultRaw !== "" ? validateModelBaseURL(defaultRaw) : { ok: false };
			let reason = "";
			if (!proofOk) reason = "write-identity-unproven";
			else if (!row || revision === null) reason = "settings-unavailable";
			else if (!defaultChecked.ok) reason = "default-endpoint-unavailable";
			else if (!baseProof.ok || baseProof.type !== "string" || !modelsProof) reason = "schema-unverified";
			else if (!gate.available) reason = gate.reason || "capability-unavailable";
			const canWrite = reason === "";
			const displayName = dedicatedSafeText(dirEntry.displayName, 120) || dedicatedSafeText(dirEntry.provider, 120) || dirEntry.provider;
			// 目录声明了 nativeAuth 时提示；内置受信规则（如 DeepSeek 官方）即使目录未显式声明 defaultBaseURL/nativeAuth，
			// 也保守提示其原生环境认证可能在该官方默认端点适用。
			const nativeAuthMayApply = dirEntry.nativeAuthMayApply === true || (rule.builtin === true && ruleDefault !== "");
			const publicTarget = {
				kind: "catalog",
				discovery: discoveryMetaFor({ kind: "catalog", rule }),
				providerId: dirEntry.provider,
				name: displayName,
				...(canWrite ? { revision, actions: ["addCatalogProvider"] } : { actions: [] }),
				canWrite,
				...(canWrite ? {} : { reason: reason || "capability-unavailable" }),
				values: {
					config: {
						sameOriginOnly: true,
						defaultApiOrigin: defaultChecked.ok ? defaultChecked.origin : null,
						nativeAuthMayApply,
					},
				},
				limits: { ...modelConfigLimits },
			};
			let bindingDigest = "";
			if (canWrite) {
				const issued = issueModelTarget({
					kind: "add-catalog",
					provider: dirEntry.provider,
					rule,
					modelPath,
					profilePath,
					revision,
					authContext,
					stateDigest: safeShapeDigest({ provider: dirEntry.provider, ns: rule.ns, configured: false, rowDigest: safeShapeDigest(row.value ?? null), defaultBaseURL: defaultChecked.value, nativeAuthMayApply }),
				});
				publicTarget.targetId = issued.token;
				bindingDigest = issued.bindingDigest;
			}
			out.push({
				publicTarget,
				internal: canWrite ? {
					domain: "models",
					kind: "add-catalog",
					rule,
					provider: dirEntry.provider,
					displayName,
					ns: rule.ns,
					revision,
					profilePath,
					modelPath,
					auditModelPath,
					auditProfilePath: rule.profilePath.map((segment) => segment === "*" ? "*" : segment),
					row,
					defaultBaseURL: defaultChecked.value,
					nativeAuthMayApply,
					bindingDigest,
				} : null,
			});
		}
		return out;
	};
	const readAgentPresetState = async (presets) => {
		if (!presets || typeof presets.remoteExportList !== "function") {
			return { ok: false, reason: "agent-presets-unavailable" };
		}
		try {
			const serviceDefault = presets.defaultId;
			if (typeof serviceDefault !== "string" || !safeChoiceId(serviceDefault)) return { ok: false, reason: "agent-presets-unavailable" };
			const exported = await presets.remoteExportList();
			const rawRows = exported?.presets;
			if (!Array.isArray(rawRows) || rawRows.length === 0 || rawRows.length > 200) return { ok: false, reason: "agent-presets-unavailable" };
			const seen = new Set();
			const rows = [];
			for (const raw of rawRows) {
				if (!isPlainRecord(raw) || !safeChoiceId(raw.id) || seen.has(raw.id)) return { ok: false, reason: "agent-presets-unavailable" };
				seen.add(raw.id);
				const broken = (typeof raw.broken === "string" && raw.broken !== "") || raw.broken === true;
				const label = dedicatedSafeText(typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name : raw.id, 120) || raw.id;
				rows.push({ choiceId: raw.id, label, disabled: broken, isDefault: raw.isDefault === true });
			}
			const defaults = rows.filter((row) => row.isDefault === true);
			if (defaults.length !== 1 || defaults[0].choiceId !== serviceDefault) return { ok: false, reason: "agent-presets-unavailable" };
			return { ok: true, rows, effective: serviceDefault };
		} catch (error) {
			if (isDedicatedPermissionError(error)) return { ok: false, reason: "agent-presets-forbidden", forbidden: true };
			return { ok: false, reason: "agent-presets-unavailable" };
		}
	};
	const buildDedicatedAgentDefault = ({ rows, snapshot, gate, authContext, presetState }) => {
		const rule = DEDICATED_AGENT_DEFAULT_POLICY.entry;
		const state = presetState ?? { ok: false, reason: "agent-presets-unavailable" };
		const row = uniqueDedicatedRow(rows, rule.ns);
		const revision = row && Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : null;
		const schema = row ? schemaPathInfo(row, rule.path) : { ok: false };
		const schemaOk = schema.ok === true && schema.type === "string";
		// describe 只投影 volatile 字段：selectedDefault 可能存在，default 不进入 row.value。
		// selectedDefault 存在时必须为字符串且等于服务有效默认；未设置时以服务 defaultId（含 default 回退）为准。
		const valueRecord = row && isPlainRecord(row.value) ? row.value : null;
		const stored = valueRecord ? valueRecord.selectedDefault : undefined;
		const storedOk = stored === undefined || typeof stored === "string";
		const effectiveOk = state.ok && (stored === undefined || (typeof stored === "string" && stored === state.effective));
		const dualEntry = Array.isArray(snapshot?.entries) && snapshot.entries.some((entry) => entry?.options?.id === "agent-presets");
		const dualRow = Array.isArray(rows) && rows.some((rowItem) => rowItem && typeof rowItem === "object" && rowItem.ns === "agent-presets");
		const generationOk = !dualEntry && !dualRow;
		const proofOk = dedicatedEntryProof(rule.ns, rule, snapshot);
		let reason = "";
		if (state.forbidden) reason = "agent-presets-forbidden";
		else if (!generationOk) reason = "agent-preset-generation-ambiguous";
		else if (!proofOk) reason = "write-identity-unproven";
		else if (!row || revision === null) reason = "settings-unavailable";
		else if (!schemaOk || !storedOk) reason = "schema-unverified";
		else if (!gate.available) reason = gate.reason || "capability-unavailable";
		else if (!state.ok) reason = state.reason || "agent-presets-unavailable";
		else if (!effectiveOk) reason = "default-effective-unproven";
		else {
			const current = state.rows.find((item) => item.choiceId === state.effective);
			if (!current || current.disabled) reason = "default-preset-unavailable";
		}
		const canWrite = reason === "";
		const choices = state.ok ? state.rows.map((rowItem) => ({ choiceId: rowItem.choiceId, label: rowItem.label, disabled: rowItem.disabled })) : [];
		const effectiveId = state.ok ? state.effective : null;
		// storedDefaultId 是配置原始值，只有在身份/代际/普通 schema（含非 hidden/secret/ref）/
		// 服务可用/允许 ID 形状/与生效默认一致且可写路径全部证明后才投影；任一不满足返回 null，
		// 不能只靠 describe 的 redactSecrets 或类型检查。
		const storedShapeOk = typeof stored === "string" && safeChoiceId(stored);
		const storedId = canWrite && storedShapeOk && stored === effectiveId ? stored : null;
		const publicTarget = {
			...(canWrite ? { revision, actions: [rule.action] } : { actions: [] }),
			canWrite,
			...(canWrite ? {} : { reason: reason || "capability-unavailable" }),
			values: { defaultId: effectiveId, effectiveDefaultId: effectiveId, storedDefaultId: storedId },
			choices,
			limits: {},
		};
		let bindingDigest = "";
		if (canWrite) {
			const issued = issueDedicatedTarget({
				domain: "agent-presets",
				kind: "agent-default",
				ns: rule.ns,
				path: [...rule.path],
				ruleId: rule.id,
				entryId: rule.entryId,
				packageName: rule.packageName,
				source: rule.source,
				revision,
				stateDigest: safeShapeDigest({ effective: state.effective, choices: state.rows.map((rowItem) => ({ id: rowItem.choiceId, label: rowItem.label, disabled: rowItem.disabled })) }),
				authContext,
				epoch: dedicatedEpoch,
				policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
				profileKey: dedicatedProfileKey(),
			});
			publicTarget.targetId = issued.token;
			bindingDigest = issued.bindingDigest;
		}
		const internal = canWrite ? { domain: "agent-presets", kind: "agent-default", rule, ns: rule.ns, revision, effective: state.effective, rows: state.rows, bindingDigest } : null;
		return { ok: true, publicTarget, internal };
	};
	const SAFE_PERMISSION_KNOB = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
	/**
	 * 权限预设只使用公开 API：`defaultPreset` getter、`catalog()`、`resolve(name)`。
	 * 不再依赖 TS-private `defaultSettings()`；getter 与 catalog().defaultPreset 交叉证明。
	 * 每个候选解析出 sandbox/approval 语义并纳入 choices/stateDigest，防同名变权。
	 */
	const readPermissionPresetState = async (permissionPresets) => {
		if (!permissionPresets || typeof permissionPresets !== "object"
			|| typeof permissionPresets.catalog !== "function" || typeof permissionPresets.resolve !== "function") {
			return { ok: false, reason: "permission-presets-unavailable" };
		}
		try {
			const serviceDefault = permissionPresets.defaultPreset;
			if (typeof serviceDefault !== "string" || !safeChoiceId(serviceDefault) || serviceDefault === "auto" || serviceDefault === "custom") {
				return { ok: false, reason: "permission-presets-unavailable" };
			}
			const catalog = await permissionPresets.catalog();
			if (!isPlainRecord(catalog)) return { ok: false, reason: "permission-presets-unavailable" };
			const effective = catalog.defaultPreset;
			if (typeof effective !== "string" || !safeChoiceId(effective) || effective === "auto" || effective === "custom") {
				return { ok: false, reason: "permission-presets-unavailable" };
			}
			if (effective !== serviceDefault) return { ok: false, reason: "permission-presets-unavailable" };
			const options = catalog.defaultOptions;
			if (!Array.isArray(options) || options.length === 0 || options.length > 50) return { ok: false, reason: "permission-presets-unavailable" };
			const seen = new Set();
			const rows = [];
			for (const raw of options) {
				if (!isPlainRecord(raw)) return { ok: false, reason: "permission-presets-unavailable" };
				const id = raw.value;
				if (typeof id !== "string" || !safeChoiceId(id) || id === "auto" || id === "custom" || seen.has(id)) {
					return { ok: false, reason: "permission-presets-unavailable" };
				}
				seen.add(id);
				const spec = permissionPresets.resolve(id);
				if (!isPlainRecord(spec) || typeof spec.sandbox !== "string" || !SAFE_PERMISSION_KNOB.test(spec.sandbox)
					|| typeof spec.approval !== "string" || !SAFE_PERMISSION_KNOB.test(spec.approval)) {
					return { ok: false, reason: "permission-presets-unavailable" };
				}
				const label = dedicatedSafeText(typeof spec.name === "string" && spec.name.trim() !== ""
					? spec.name
					: (typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name : id), 120) || id;
				const description = dedicatedSafeText(typeof spec.description === "string" ? spec.description : "", 160);
				rows.push({ choiceId: id, label, ...(description ? { description } : {}), sandbox: spec.sandbox, approval: spec.approval, disabled: false });
			}
			if (!seen.has(effective)) return { ok: false, reason: "permission-presets-unavailable" };
			return { ok: true, rows, effective };
		} catch (error) {
			if (isDedicatedPermissionError(error)) return { ok: false, reason: "permission-presets-forbidden" };
			return { ok: false, reason: "permission-presets-unavailable" };
		}
	};
	const buildDedicatedPermissionDefault = ({ rows, snapshot, gate, authContext, permissionState }) => {
		const rule = DEDICATED_PERMISSION_DEFAULT_POLICY.entry;
		const state = permissionState ?? { ok: false, reason: "permission-presets-unavailable" };
		const row = uniqueDedicatedRow(rows, rule.ns);
		const revision = row && Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : null;
		const schema = row ? schemaPathInfo(row, rule.path) : { ok: false };
		const schemaOk = schema.ok === true && schema.type === "string";
		// describe 只投影 volatile 字段：defaultPreset 存在时必须等于服务有效默认；未设置时以服务实际默认（含 default 回退）为准。
		const valueRecord = row && isPlainRecord(row.value) ? row.value : null;
		const stored = valueRecord ? valueRecord.defaultPreset : undefined;
		const storedOk = stored === undefined || typeof stored === "string";
		const effectiveOk = state.ok && (stored === undefined || (typeof stored === "string" && stored === state.effective));
		const proofOk = dedicatedEntryProof(rule.ns, rule, snapshot);
		let reason = "";
		if (state.forbidden) reason = "permission-presets-forbidden";
		else if (!state.ok) reason = state.reason || "permission-presets-unavailable";
		else if (!proofOk) reason = "write-identity-unproven";
		else if (!row || revision === null) reason = "settings-unavailable";
		else if (!schemaOk || !storedOk) reason = "schema-unverified";
		else if (!gate.available) reason = gate.reason || "capability-unavailable";
		else if (!effectiveOk) reason = "default-effective-unproven";
		else {
			const current = state.rows.find((item) => item.choiceId === state.effective);
			if (!current || current.disabled) reason = "default-preset-unavailable";
		}
		const canWrite = reason === "";
		const choices = state.ok ? state.rows.map((rowItem) => ({
			choiceId: rowItem.choiceId,
			label: rowItem.label,
			...(rowItem.description ? { description: rowItem.description } : {}),
			sandbox: rowItem.sandbox,
			approval: rowItem.approval,
			disabled: rowItem.disabled,
		})) : [];
		const effectiveId = state.ok ? state.effective : null;
		// 同 Agent：stored defaultPreset 仅在身份/普通 schema/服务非 forbidden/允许 ID/
		// 与生效默认一致且可写的全部证明后投影；否则 null，不靠 redactSecrets。
		const storedShapeOk = typeof stored === "string" && safeChoiceId(stored) && stored !== "auto" && stored !== "custom";
		const storedId = canWrite && storedShapeOk && stored === effectiveId ? stored : null;
		const publicTarget = {
			...(canWrite ? { revision, actions: [rule.action] } : { actions: [] }),
			canWrite,
			...(canWrite ? {} : { reason: reason || "capability-unavailable" }),
			values: { defaultId: effectiveId, effectiveDefaultId: effectiveId, storedDefaultId: storedId },
			choices,
			limits: {},
		};
		let bindingDigest = "";
		if (canWrite) {
			const issued = issueDedicatedTarget({
				domain: "agent-presets",
				kind: "permission-default",
				ns: rule.ns,
				path: [...rule.path],
				ruleId: rule.id,
				entryId: rule.entryId,
				packageName: rule.packageName,
				source: rule.source,
				revision,
				stateDigest: safeShapeDigest({ effective: state.effective, choices: state.rows.map((rowItem) => ({ id: rowItem.choiceId, label: rowItem.label, sandbox: rowItem.sandbox, approval: rowItem.approval, disabled: rowItem.disabled })) }),
				authContext,
				epoch: dedicatedEpoch,
				policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
				profileKey: dedicatedProfileKey(),
			});
			publicTarget.targetId = issued.token;
			bindingDigest = issued.bindingDigest;
		}
		const internal = canWrite ? { domain: "agent-presets", kind: "permission-default", rule, ns: rule.ns, revision, effective: state.effective, rows: state.rows, bindingDigest } : null;
		return { ok: true, publicTarget, internal };
	};
	const buildDedicatedCreatorInfo = ({ presetState, presets }) => {
		if (!presetState?.ok) return { available: false, reason: presetState?.reason || "agent-presets-unavailable" };
		const cordis = presetState.rows.find((row) => row.choiceId === "cordis");
		if (!cordis || cordis.disabled) return { available: false, reason: "cordis-unavailable" };
		let agents = null;
		try { agents = ctx?.get?.("agents") ?? null; } catch { agents = null; }
		if (!presets || typeof presets.resolve !== "function" || typeof presets.mount !== "function"
			|| !agents || typeof agents.create !== "function") {
			return { available: false, reason: "new-session-unavailable" };
		}
		return { available: true, presetId: "cordis" };
	};
	const buildDedicatedOfficialCardTarget = ({ fieldDef, rows, snapshot, gate, authContext }) => {
		const ruleMatch = snapshot
			? matchTrustedWritePolicy({
				ns: fieldDef.ns,
				path: [...fieldDef.path],
				action: "set",
				entries: snapshot.entries,
				startedBundles: snapshot.startedBundles,
				loaded: snapshot.loaded,
				policy: DEDICATED_OFFICIAL_CARD_TRUSTED_WRITE_POLICY,
			})
			: null;
		const row = uniqueDedicatedRow(rows, fieldDef.ns);
		const revision = row && Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : null;
		const schema = row ? schemaPathInfo(row, [...fieldDef.path]) : { ok: false };
		const expectedType = fieldDef.kind === "number" ? "number" : fieldDef.kind === "boolean" ? "boolean" : "string";
		const schemaOk = schema.ok === true && schema.type === expectedType;
		const rawCurrent = row ? readDedicatedPath(row.value, fieldDef.path) : undefined;
		const checked = validateOfficialCardValue(fieldDef, rawCurrent);
		const currentOk = checked.ok === true;
		// 只在可信策略、普通 schema 与当前值均通过后投影当前值；身份/包名/schema 不通过时
		// 不返回当前值（即使该路径上的值形状合法），避免只读目标泄露敏感配置。
		const projectable = Boolean(ruleMatch) && schemaOk && currentOk;
		let reason = "";
		if (!ruleMatch) reason = "write-identity-unproven";
		else if (!row || revision === null) reason = "settings-unavailable";
		else if (!schemaOk) reason = "schema-unverified";
		else if (!currentOk) reason = "field-unavailable";
		else if (!gate.available) reason = gate.reason || "capability-unavailable";
		const canWrite = reason === "";
		const publicTarget = {
			cardId: fieldDef.cardId,
			fieldId: `${fieldDef.cardId}:${fieldDef.key}`,
			key: fieldDef.key,
			label: fieldDef.label,
			labelEn: fieldDef.labelEn,
			kind: fieldDef.kind,
			value: projectable ? checked.value : null,
			...(canWrite ? { revision, actions: ["setOfficialCardField"] } : { actions: [] }),
			canWrite,
			...(canWrite ? {} : { reason: reason || "capability-unavailable" }),
			limits: fieldDef.kind === "number" ? { min: fieldDef.min, max: fieldDef.max, allowFloat: fieldDef.allowFloat === true } : {},
		};
		let bindingDigest = "";
		if (canWrite) {
			const issued = issueDedicatedTarget({
				domain: "official-cards",
				kind: "official-card",
				cardId: fieldDef.cardId,
				fieldKey: fieldDef.key,
				ns: fieldDef.ns,
				path: [...fieldDef.path],
				ruleId: ruleMatch.rule.id,
				entryId: ruleMatch.entryId,
				packageName: ruleMatch.packageName,
				source: ruleMatch.source,
				revision,
				stateDigest: safeShapeDigest({ value: checked.value }),
				authContext,
				epoch: dedicatedEpoch,
				policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
				profileKey: dedicatedProfileKey(),
			});
			publicTarget.targetId = issued.token;
			bindingDigest = issued.bindingDigest;
		}
		const internal = canWrite
			? { domain: "official-cards", kind: "official-card", rule: ruleMatch.rule, ns: fieldDef.ns, path: [...fieldDef.path], cardId: fieldDef.cardId, fieldKey: fieldDef.key, fieldDef, revision, currentValue: checked.value, bindingDigest }
			: null;
		return { publicTarget, internal };
	};
	const verifyDedicatedClaims = (claims, { domain, authContext }) => isPlainRecord(claims)
		&& claims.domain === domain
		&& claims.authContext === authContext
		&& claims.epoch === dedicatedEpoch
		&& claims.policyVersion === DEDICATED_SETTINGS_POLICY_VERSION
		&& claims.profileKey === dedicatedProfileKey();
	const resolveFreshDedicatedTarget = async ({ settings, authContext, domain, claims, snapshot }) => {
		const rows = readDedicatedRows(settings);
		const gate = dedicatedWriteGate(settings);
		if (!gate.available) return { ok: false, status: 503, error: gate.reason === "audit-unavailable" ? "audit-unavailable" : "capability-unavailable" };
		if (domain === "models") {
			const kind = typeof claims.kind === "string" && claims.kind !== "" ? claims.kind : "provider";
			if (typeof claims.ns !== "string" || claims.ns === "") return { ok: false, status: 409, error: "target-changed" };
			const directory = await readDedicatedModelDirectory();
			if (!directory.ok) return { ok: false, status: 503, error: "capability-unavailable" };
			if (kind === "provider") {
				if (!safeProviderId(claims.provider)) return { ok: false, status: 409, error: "target-changed" };
				const matches = listModelProviderEntries(directory, rows).filter((entry) => entry.provider === claims.provider && entry.settingsNs === claims.ns);
				if (matches.length !== 1) return { ok: false, status: 409, error: "target-changed" };
				const built = buildDedicatedModelTarget({ dirEntry: matches[0], rows, snapshot, gate, authContext });
				if (!built.internal || !built.publicTarget.targetId || claims.ruleId !== built.internal.rule.id) return { ok: false, status: 409, error: "target-changed", target: built.publicTarget };
				return { ok: true, target: built.publicTarget, internal: built.internal };
			}
			if (kind === "add-catalog" || kind === "add-custom") {
				const addTargets = buildDedicatedAddModelTargets({ rows, snapshot, gate, authContext, directory });
				const match = addTargets.find((item) => item.internal && item.internal.kind === kind
					&& item.internal.ns === claims.ns
					&& item.internal.rule?.id === claims.ruleId
					&& (kind !== "add-catalog" || item.internal.provider === claims.provider));
				if (!match || !match.publicTarget.targetId) return { ok: false, status: 409, error: "target-changed" };
				return { ok: true, target: match.publicTarget, internal: match.internal };
			}
			return { ok: false, status: 409, error: "target-changed" };
		}
		if (domain === "agent-presets") {
			if (claims.kind === "permission-default") {
				const rule = DEDICATED_PERMISSION_DEFAULT_POLICY.entry;
				if (claims.ns !== rule.ns || claims.ruleId !== rule.id) return { ok: false, status: 409, error: "target-changed" };
				const permissionState = await readPermissionPresetState(ctx?.get?.("permissionPresets"));
				const built = buildDedicatedPermissionDefault({ rows, snapshot, gate, authContext, permissionState });
				if (!built.internal || !built.publicTarget.targetId) return { ok: false, status: 409, error: "target-changed", target: built.publicTarget };
				return { ok: true, target: built.publicTarget, internal: built.internal };
			}
			if (claims.kind !== "agent-default") return { ok: false, status: 409, error: "target-changed" };
			const rule = DEDICATED_AGENT_DEFAULT_POLICY.entry;
			if (claims.ns !== rule.ns || claims.ruleId !== rule.id) return { ok: false, status: 409, error: "target-changed" };
			const presetState = await readAgentPresetState(getAgentPresets?.());
			const built = buildDedicatedAgentDefault({ rows, snapshot, gate, authContext, presetState });
			if (!built.internal || !built.publicTarget.targetId) return { ok: false, status: 409, error: "target-changed", target: built.publicTarget };
			return { ok: true, target: built.publicTarget, internal: built.internal };
		}
		if (domain === "official-cards") {
			if (claims.kind !== "official-card" || typeof claims.cardId !== "string" || typeof claims.fieldKey !== "string") return { ok: false, status: 409, error: "target-changed" };
			const fieldDef = findOfficialCardField(claims.cardId, claims.fieldKey);
			if (!fieldDef || claims.ns !== fieldDef.ns || !Array.isArray(claims.path)
				|| claims.path.length !== fieldDef.path.length || !claims.path.every((seg, index) => seg === fieldDef.path[index])) {
				return { ok: false, status: 409, error: "target-changed" };
			}
			const built = buildDedicatedOfficialCardTarget({ fieldDef, rows, snapshot, gate, authContext });
			if (!built.internal || !built.publicTarget.targetId || claims.ruleId !== built.internal.rule.id) {
				return { ok: false, status: 409, error: "target-changed", target: built.publicTarget };
			}
			return { ok: true, target: built.publicTarget, internal: built.internal };
		}
		return { ok: false, status: 409, error: "target-changed" };
	};
	const readDedicatedModels = async ({ settings: settingsArg, authContext, transport, dedicatedNamespaces, dedicatedDirectoryUnavailable = false, context }) => {
		const settings = settingsArg ?? getSettings();
		const directory = await readDedicatedModelDirectory();
		if (!directory.ok) return { status: 503, body: dedicatedErrorBody("capability-unavailable") };
		const rows = readDedicatedRows(settings);
		const snapshot = createWriteSnapshot();
		const gate = dedicatedWriteGate(settings);
		const entries = listModelProviderEntries(directory, rows);
		const credentialWrite = credentialWriteCapability(settings, { transport });
		const credentialMeta = {
			available: credentialWrite.available === true,
			reason: credentialWrite.reason || "",
			optedIn: credentialWrite.optedIn === true,
			secureTransport: credentialWrite.secure === true,
			transport: credentialWrite.transport || "insecure",
		};
		const dedicatedSet = new Set(Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []);
		const targets = [];
		for (const dirEntry of entries) {
			const matched = matchDedicatedModelProvider(dirEntry);
			if (matched) {
				const row = uniqueDedicatedRow(rows, matched.rule.ns);
				// 未配置的目录 provider 作为添加模板出现在 addTargets；不再伪装成可查看的已配置目标。
				if (!modelProviderConfigured(row, matched.rule, matched.profilePath)) continue;
			}
			const built = buildDedicatedModelTarget({ dirEntry, rows, snapshot, gate, authContext });
			const target = built.publicTarget;
			const internal = built.internal;
			if (internal?.credential && target.key && (internal.credential.eligible || internal.credential.canBind)) {
				// 密钥 UI 状态只读投影：密钥状态来自受管 describe；不返回 ref/值/长度/掩码/摘要。
				if (credentialWrite.available || internal.credential.needsBinding) {
					target.key = internal.credential.needsBinding
						? { state: "unknown", canSet: false, canUnset: false, canBind: true, reason: "credential-ref-missing" }
						: await readModelKeyView({
							settings, rows, rule: internal.rule, provider: internal.provider, profilePath: internal.profilePath,
							credential: internal.credential, snapshot, transport, dedicatedSet, context,
						});
				} else {
					target.key = {
						state: "unknown", canSet: false, canUnset: false,
						...(internal.credential.canBind ? { canBind: true } : {}),
						reason: credentialWrite.reason || "capability-unavailable",
					};
				}
			}
			targets.push(target);
		}
		const addTargets = buildDedicatedAddModelTargets({ rows, snapshot, gate, authContext, directory }).map((item) => item.publicTarget);
		return {
			status: 200,
			body: {
				ok: true,
				protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
				epoch: dedicatedEpoch,
				policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
				targets,
				addTargets,
				credentialWrite: credentialMeta,
			},
		};
	};
	/**
	 * C4b 目录离线候选：仅对目录 declared:false 的可信 pi-ai provider 调用宿主 discovery；
	 * 请求对象只有 { provider }，不传 baseURL/apiKey/api/headers，不读凭据、不写配置、不联网探测。
	 */
	const readDedicatedCatalogCandidates = async ({ providerId } = {}) => {
		const error = (status, code) => ({ status, body: dedicatedErrorBody(code) });
		if (typeof providerId !== "string" || providerId === "" || providerId.length > 200 || !safeProviderId(providerId)) {
			return error(400, "invalid-provider-id");
		}
		const directory = await readDedicatedModelDirectory();
		if (!directory.ok) return error(503, "capability-unavailable");
		const matches = directory.list.filter((entry) => entry.provider === providerId);
		if (matches.length !== 1) return error(404, "catalog-provider-not-found");
		const entry = matches[0];
		const matched = matchDedicatedModelProvider(entry);
		if (!matched || entry.declared !== false || matched.rule.ns !== "llm-pi-ai" || matched.rule.allowCustom !== true) {
			return error(404, "catalog-provider-not-found");
		}
		const base = (reason) => ({
			status: 200,
			body: {
				ok: true,
				protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
				providerId,
				mode: "catalog-inventory",
				candidates: [],
				truncated: false,
				...(reason ? { reason } : {}),
			},
		});
		let llm;
		try { llm = ctx?.get?.("llm"); } catch { llm = null; }
		if (!llm || typeof llm.discoverModels !== "function") return base("discovery-unavailable");
		const controller = new AbortController();
		let timeoutHandle;
		const timeout = new Promise((resolve) => {
			timeoutHandle = setTimeout(() => {
				try { controller.abort(); } catch { /* ignore */ }
				resolve({ timedOut: true });
			}, 3000);
			if (typeof timeoutHandle?.unref === "function") timeoutHandle.unref();
		});
		const call = Promise.resolve().then(() => llm.discoverModels(entry.settingsNs, { provider: entry.provider }, controller.signal))
			.then((value) => ({ ok: true, value }), (err) => ({ ok: false, err }));
		let outcome;
		try {
			outcome = await Promise.race([call, timeout]);
		} catch {
			outcome = { ok: false };
		} finally {
			clearTimeout(timeoutHandle);
		}
		if (!outcome || outcome.timedOut || !outcome.ok) return base("catalog-unavailable");
		const raw = outcome.value;
		if (!Array.isArray(raw)) return base("catalog-unavailable");
		const seen = new Set();
		let candidates = [];
		let truncated = false;
		let skippedInvalid = false;
		for (const item of raw) {
			// 真实目录可能包含写不入配置的模型 ID（如 `~vendor/...`、`@cf/...`）：逐项跳过，绝不投影/返回；
			// 只有非数组/调用异常/超时等整包问题才 fail-closed。跳过即标记 truncated，供 App 判断候选不完整。
			if (!isPlainRecord(item) || typeof item.id !== "string" || !safeModelId(item.id)) {
				skippedInvalid = true;
				truncated = true;
				continue;
			}
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			if (candidates.length >= 200) {
				truncated = true;
				break;
			}
			const candidate = { id: item.id };
			if (typeof item.name === "string") {
				const name = dedicatedSafeText(item.name, 120);
				if (name !== "") candidate.name = name;
			}
			candidates.push(candidate);
		}
		const makeBody = (reason) => ({
			ok: true,
			protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
			providerId,
			mode: "catalog-inventory",
			candidates,
			truncated,
			...(reason ? { reason } : {}),
		});
		// 全部项被过滤时给出稳定 catalog-unavailable（App 显示暂未取得，而不是“目录暂无候选”）。
		let body = makeBody(candidates.length === 0 && raw.length > 0 && skippedInvalid ? "catalog-unavailable" : "");
		while (Buffer.byteLength(JSON.stringify(body), "utf8") > 65536 && candidates.length > 0) {
			candidates.pop();
			truncated = true;
			body = makeBody(candidates.length === 0 && raw.length > 0 ? "catalog-unavailable" : "");
		}
		return { status: 200, body };
	};
	const readDedicatedAgentPresets = async ({ settings: settingsArg, authContext }) => {
		const settings = settingsArg ?? getSettings();
		const rows = readDedicatedRows(settings);
		const snapshot = createWriteSnapshot();
		const gate = dedicatedWriteGate(settings);
		const presets = getAgentPresets?.();
		const presetState = await readAgentPresetState(presets);
		const built = buildDedicatedAgentDefault({ rows, snapshot, gate, authContext, presetState });
		const permissionState = await readPermissionPresetState(ctx?.get?.("permissionPresets"));
		const permissionBuilt = buildDedicatedPermissionDefault({ rows, snapshot, gate, authContext, permissionState });
		return {
			status: 200,
			body: {
				ok: true,
				protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
				epoch: dedicatedEpoch,
				policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
				agentDefault: built.publicTarget,
				permissionDefault: permissionBuilt.publicTarget,
				creator: buildDedicatedCreatorInfo({ presetState, presets }),
			},
		};
	};
	const readDedicatedOfficialCards = async ({ settings: settingsArg, authContext }) => {
		const settings = settingsArg ?? getSettings();
		const rows = readDedicatedRows(settings);
		const snapshot = createWriteSnapshot();
		const gate = dedicatedWriteGate(settings);
		const targets = DEDICATED_OFFICIAL_CARD_FIELDS.map((fieldDef) => buildDedicatedOfficialCardTarget({ fieldDef, rows, snapshot, gate, authContext }).publicTarget);
		return {
			status: 200,
			body: { ok: true, protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION, epoch: dedicatedEpoch, policyVersion: DEDICATED_SETTINGS_POLICY_VERSION, targets },
		};
	};
	const planDedicatedMutation = async ({ domain, env, resolved, bindOccupancy = null, customCandidate = null }) => {
		const internal = resolved.internal;
		if (domain === "models") {
			if (internal.kind === "provider") {
				if (env.action === "bindCredentialRef") {
					// pi-ai 目录 provider 缺省 apiKeyEnv：经既有配置 CAS/强确认绑定服务端派生 ref；ref 不来自客户端。
					if (!internal.credential?.canBind || internal.credential.needsBinding !== true) {
						return { ok: false, status: 409, error: "target-changed", view: resolved.target };
					}
					const sharedCount = bindOccupancy?.sharedBuiltinConsumers ?? 0;
					const sharedKinds = Array.isArray(bindOccupancy?.sharedBuiltinKinds) ? [...bindOccupancy.sharedBuiltinKinds] : [];
					return {
						ok: true,
						plan: {
							ns: internal.ns,
							hostOps: [{ op: "set", path: [...internal.credential.fieldPath], value: internal.credential.ref }],
							auditFields: [{ pathTemplate: [...internal.auditProfilePath, "apiKeyEnv"], action: "set" }],
							diff: [{
								kind: "bind-credential-ref",
								provider: internal.provider,
								effect: "derived",
								...(sharedCount > 0 ? { sharedBuiltinConsumers: sharedCount, sharedBuiltinKinds: sharedKinds } : {}),
							}],
							riskReasons: ["credential-ref-bound", "strong-confirmation", ...(sharedCount > 0 ? ["shared-builtin-credential"] : [])],
						},
					};
				}
				if (env.action === "editModels") {
					if (!internal.modelsAction) return { ok: false, status: 409, error: "target-changed", view: resolved.target };
					const built = buildModelEditPlan({ currentModels: internal.currentModels, modelPath: internal.modelPath, auditModelPath: internal.auditModelPath, desiredModels: env.payload.changes.models });
					if (!built.ok) {
						if (built.reason === "order-unsupported" || built.reason === "too-many-ops") {
							return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "models", code: built.reason }] };
						}
						return { ok: false, status: 409, error: "target-changed", view: resolved.target };
					}
					if (!built.changed) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "models", code: "no-changes" }] };
					return { ok: true, plan: { ns: internal.ns, hostOps: built.ops, auditFields: built.auditFields, diff: built.diff, riskReasons: ["models-changed", "strong-confirmation"] } };
				}
				if (env.action === "editProvider") {
					const cfg = internal.config.internal;
					const changes = env.payload.changes;
					const ops = [];
					const auditFields = [];
					const diff = [];
					const fieldErrors = [];
					const auditBase = [...internal.auditProfilePath];
					if (Object.hasOwn(changes, "baseURL")) {
						const checked = validateModelBaseURL(changes.baseURL);
						if (!checked.ok) {
							fieldErrors.push({ field: "baseURL", code: checked.code });
						} else if (!cfg.baseURL.editable || !cfg.baseURL.currentOrigin) {
							fieldErrors.push({ field: "baseURL", code: "base-url-unproven" });
						} else if (checked.origin !== cfg.baseURL.currentOrigin) {
							// 同源约束：即使强确认也不接受跨源目的地，避免把已有/隐式密钥转发到新地址。
							fieldErrors.push({ field: "baseURL", code: "destination-not-allowed" });
						} else if (checked.value !== cfg.baseURL.currentRaw) {
							ops.push({ op: "set", path: [...cfg.baseURL.path], value: checked.value });
							auditFields.push({ pathTemplate: [...auditBase, "baseURL"], action: "set" });
							diff.push({ kind: "edit", field: "apiBase", before: cfg.baseURL.currentOrigin, after: checked.value, sameOrigin: true });
						}
					}
					if (Object.hasOwn(changes, "reasoning")) {
						if (!cfg.reasoning.editable) {
							fieldErrors.push({ field: "reasoning", code: cfg.reasoning.reason || "reasoning-unproven" });
						} else if (typeof changes.reasoning !== "string") {
							fieldErrors.push({ field: "reasoning", code: "invalid-type" });
						} else if (!cfg.reasoning.choices.includes(changes.reasoning)) {
							fieldErrors.push({ field: "reasoning", code: "not-in-enum" });
						} else if (changes.reasoning !== cfg.reasoning.current) {
							ops.push({ op: "set", path: [...cfg.reasoning.path], value: changes.reasoning });
							auditFields.push({ pathTemplate: [...auditBase, internal.rule.reasoningKey], action: "set" });
							diff.push({ kind: "edit", field: "reasoning", before: cfg.reasoning.current ?? "", after: changes.reasoning });
						}
					}
					if (Object.hasOwn(changes, "retry")) {
						const retry = changes.retry;
						if (!isPlainRecord(retry)) {
							fieldErrors.push({ field: "retry", code: "invalid-type" });
						} else {
							for (const [key, value] of Object.entries(retry)) {
								if (key === "mode") {
									// 当前切片不开放 normal/always 模式切换（完整分支语义见 C2b/后续）。
									fieldErrors.push({ field: "retry.mode", code: "mode-change-unsupported" });
									continue;
								}
								const field = cfg.retry.fields[key];
								if (!field) {
									const code = (cfg.retry.invalidKeys ?? []).includes(key) || cfg.retry.reason === "retry-current-invalid"
										? "retry-current-invalid"
										: "retry-unproven";
									fieldErrors.push({ field: `retry.${key}`, code });
									continue;
								}
								const def = field.def;
								if (typeof value !== "number" || !Number.isFinite(value)) {
									fieldErrors.push({ field: `retry.${key}`, code: "invalid-type" });
									continue;
								}
								if ((def.kind === "int" && !Number.isSafeInteger(value)) || value < def.min || value > def.max) {
									fieldErrors.push({ field: `retry.${key}`, code: "out-of-range" });
									continue;
								}
								if (field.current === value) continue;
								ops.push({ op: "set", path: [...field.path], value });
								auditFields.push({ pathTemplate: [...auditBase, ...field.def.path], action: "set" });
								diff.push({ kind: "edit", field: `retry.${key}`, before: field.current ?? null, after: value });
							}
						}
					}
					if (fieldErrors.length > 0) return { ok: false, status: 422, error: "validation", fieldErrors };
					if (ops.length === 0) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "changes", code: "no-changes" }] };
					if (ops.length > DEDICATED_SETTINGS_LIMITS.maxOps) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "changes", code: "too-many-ops" }] };
					return { ok: true, plan: { ns: internal.ns, hostOps: ops, auditFields, diff, riskReasons: ["provider-config-changed", "strong-confirmation"] } };
				}
				if (env.action === "deleteProvider") {
					const blocked = internal.deleteReason || "";
					if (blocked) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "provider", code: blocked }] };
					const defaultInfo = await readModelDefaultProvider();
					if (!defaultInfo.known) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "provider", code: "default-provider-unproven" }] };
					if (defaultInfo.provider === internal.provider) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "provider", code: "provider-default" }] };
					if (internal.profilePath.length === 0) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "provider", code: "provider-builtin" }] };
					if (profileAtPath(internal.row.value, internal.profilePath) === undefined) return { ok: false, status: 409, error: "target-changed", view: resolved.target };
					return {
						ok: true,
						plan: {
							ns: internal.ns,
							hostOps: [{ op: "unset", path: [...internal.profilePath] }],
							auditFields: [{ pathTemplate: [...internal.auditProfilePath], action: "unset" }],
							diff: [{
								kind: "remove-provider",
								provider: internal.provider,
								name: (() => {
									const profile = internal.row ? profileAtPath(internal.row.value, internal.profilePath) : undefined;
									const label = isPlainRecord(profile) && typeof profile.displayName === "string" ? dedicatedSafeText(profile.displayName, 120) : "";
									return label || internal.provider;
								})(),
								credentialsRetained: true,
							}],
							riskReasons: ["provider-removed", "strong-confirmation"],
						},
					};
				}
				return { ok: false, status: 409, error: "target-changed", view: resolved.target };
			}
			if (internal.kind === "add-custom") {
				if (env.action !== "addCustomProvider") return { ok: false, status: 409, error: "target-changed", view: resolved.target };
				if (!customCandidate || !isCustomProviderId(customCandidate.id) || !isCustomCredentialRef(customCandidate.ref) || deriveCustomCredentialRef(customCandidate.id) !== customCandidate.ref) {
					return { ok: false, status: 409, error: "target-changed", view: resolved.target };
				}
				const p = env.payload;
				if (!Array.isArray(internal.protocols) || !internal.protocols.includes(p.api)) {
					return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "api", code: "not-in-enum" }] };
				}
				const base = validateModelBaseURL(p.baseURL, { customDestination: true });
				if (!base.ok) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "baseURL", code: base.code }] };
				if (!internal.row || !isPlainRecord(internal.row.value) || !isPlainRecord(internal.row.value.providers)) {
					return { ok: false, status: 409, error: "target-changed", view: resolved.target };
				}
				if (profileAtPath(internal.row.value, ["providers", customCandidate.id]) !== undefined) {
					return { ok: false, status: 409, error: "target-changed", view: resolved.target };
				}
				const models = p.models.map((model) => ({ id: model.id, ...(typeof model.name === "string" ? { name: model.name } : {}) }));
				const profile = {
					api: p.api,
					baseURL: base.value,
					displayName: p.displayName,
					apiKeyEnv: customCandidate.ref,
					models,
				};
				return {
					ok: true,
					plan: {
						ns: internal.ns,
						hostOps: [{ op: "set", path: ["providers", customCandidate.id], value: profile }],
						auditFields: [
							{ pathTemplate: "providers.*", action: "set" },
							{ pathTemplate: "providers.*.apiKeyEnv", action: "set" },
						],
						diff: [{
							kind: "add-provider",
							provider: customCandidate.id,
							name: p.displayName,
							api: p.api,
							apiBase: base.value,
							apiBaseOrigin: base.origin,
							models: models.length,
							credentialsCopied: false,
							credentialRefWritten: true,
							keyWrittenSeparately: true,
							staticDestinationOnly: true,
						}],
						riskReasons: ["provider-added", "custom-provider", "custom-destination-static-only", "strong-confirmation"],
					},
				};
			}
			if (internal.kind === "add-catalog") {
				if (env.action !== "addCatalogProvider") return { ok: false, status: 409, error: "target-changed", view: resolved.target };
				const p = env.payload;
				const base = validateModelBaseURL(internal.defaultBaseURL);
				if (!base.ok) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "baseURL", code: "default-endpoint-unavailable" }] };
				const models = p.models.map((model) => ({ id: model.id, ...(typeof model.name === "string" ? { name: model.name } : {}) }));
				const diffEntry = {
					kind: "add-provider",
					provider: internal.provider,
					name: internal.displayName || internal.provider,
					apiBase: base.value,
					models: models.length,
					credentialsCopied: false,
					credentialRefWritten: false,
					nativeAuthMayApply: internal.nativeAuthMayApply === true,
					defaultEndpoint: true,
				};
				if (internal.profilePath.length === 0) {
					if (!internal.row || !isPlainRecord(internal.row.value) || Object.keys(internal.row.value).length > 0) return { ok: false, status: 409, error: "target-changed", view: resolved.target };
					return {
						ok: true,
						plan: {
							ns: internal.ns,
							hostOps: [
								{ op: "set", path: ["baseURL"], value: base.value },
								{ op: "set", path: ["models"], value: models },
							],
							auditFields: [
								{ pathTemplate: ["baseURL"], action: "set" },
								{ pathTemplate: ["models"], action: "set" },
							],
							diff: [diffEntry],
							riskReasons: ["provider-added", "strong-confirmation"],
						},
					};
				}
				if (!internal.row || profileAtPath(internal.row.value, internal.profilePath) !== undefined) return { ok: false, status: 409, error: "target-changed", view: resolved.target };
				const profile = { baseURL: base.value, models };
				return {
					ok: true,
					plan: {
						ns: internal.ns,
						hostOps: [{ op: "set", path: [...internal.profilePath], value: profile }],
						auditFields: [{ pathTemplate: [...internal.auditProfilePath], action: "set" }],
						diff: [diffEntry],
						riskReasons: ["provider-added", "strong-confirmation"],
					},
				};
			}
			return { ok: false, status: 409, error: "target-changed", view: resolved.target };
		}
		if (domain === "official-cards") {
			if (internal.kind !== "official-card" || env.action !== "setOfficialCardField") {
				return { ok: false, status: 409, error: "target-changed", view: resolved.target };
			}
			const checked = validateOfficialCardValue(internal.fieldDef, env.payload.value);
			if (!checked.ok) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "value", code: checked.code }] };
			if (checked.value === internal.currentValue) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "value", code: "no-changes" }] };
			return {
				ok: true,
				plan: {
					ns: internal.ns,
					hostOps: [{ op: "set", path: [...internal.path], value: checked.value }],
					auditFields: [{ pathTemplate: [...internal.path], action: "set" }],
					diff: [{ kind: "edit", cardId: internal.cardId, field: internal.fieldKey, before: internal.currentValue, after: checked.value }],
					riskReasons: ["official-card-changed", "strong-confirmation"],
				},
			};
		}
		const isPermission = internal.kind === "permission-default";
		const expectedAction = isPermission ? "setPermissionDefault" : "setAgentDefault";
		if (env.action !== expectedAction) return { ok: false, status: 409, error: "target-changed", view: resolved.target };
		const choiceId = env.payload.choiceId;
		const choice = Array.isArray(resolved.target.choices) ? resolved.target.choices.find((item) => item && item.choiceId === choiceId) : null;
		if (!choice || choice.disabled === true) {
			return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "choiceId", code: !choice ? "not-in-enum" : "disabled" }] };
		}
		if (choiceId === internal.effective) return { ok: false, status: 422, error: "validation", fieldErrors: [{ field: "choiceId", code: "no-changes" }] };
		const diff = isPermission
			? [{
				kind: "edit",
				field: "defaultPreset",
				before: internal.effective,
				after: choiceId,
				beforeEffect: (() => {
					const row = (resolved.internal.rows ?? []).find((item) => item.choiceId === internal.effective);
					return { sandbox: row?.sandbox ?? null, approval: row?.approval ?? null };
				})(),
				afterEffect: { sandbox: choice.sandbox ?? null, approval: choice.approval ?? null },
			}]
			: [{ kind: "edit", field: "selectedDefault", before: internal.effective, after: choiceId }];
		return {
			ok: true,
			plan: {
				ns: internal.ns,
				hostOps: [{ op: "set", path: [...internal.rule.path], value: choiceId }],
				auditFields: [{ pathTemplate: [...internal.rule.path], action: "set" }],
				diff,
				riskReasons: isPermission ? ["permission-default-changed", "strong-confirmation"] : ["default-preset-changed", "strong-confirmation"],
			},
		};
	};
	const prepareDedicated = async ({ settings: settingsArg, authContext, domain, body }) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseDedicatedEnvelope(body, { mutate: false, domain });
		if (parsed.malformed) return { status: 400, body: dedicatedErrorBody("malformed", { requestId: parsed.requestId }) };
		if (parsed.validation) return { status: 422, body: dedicatedErrorBody("validation", { requestId: parsed.requestId, fieldErrors: parsed.validation }) };
		const env = parsed.envelope;
		if (env.epoch !== dedicatedEpoch) return { status: 409, body: dedicatedErrorBody("epoch-changed", { requestId: env.requestId }) };
		if (env.policyVersion !== DEDICATED_SETTINGS_POLICY_VERSION) return { status: 409, body: dedicatedErrorBody("schema-changed", { requestId: env.requestId }) };
		const gate = dedicatedWriteGate(settings);
		if (!gate.available) return { status: 503, body: dedicatedErrorBody(gate.reason === "audit-unavailable" ? "audit-unavailable" : "capability-unavailable", { requestId: env.requestId }) };
		const storedTarget = readDedicatedTarget(env.targetId);
		const claims = storedTarget?.claims;
		if (!storedTarget || !claims || !verifyDedicatedClaims(claims, { domain, authContext })) return { status: 409, body: dedicatedErrorBody("target-changed", { requestId: env.requestId }) };
		const snapshot = createWriteSnapshot();
		const resolved = await resolveFreshDedicatedTarget({ settings, authContext, domain, claims, snapshot });
		if (!resolved.ok) return { status: resolved.status, body: dedicatedErrorBody(resolved.error, { requestId: env.requestId, ...(resolved.target ? { view: resolved.target } : {}) }) };
		const freshRevision = resolved.internal.revision;
		if (freshRevision !== env.expectedRevision) {
			return { status: 409, body: dedicatedErrorBody("revision-conflict", { requestId: env.requestId, latestRevision: freshRevision, view: resolved.target }) };
		}
		if (resolved.internal.bindingDigest !== storedTarget.bindingDigest) {
			return { status: 409, body: dedicatedErrorBody("target-changed", { requestId: env.requestId, view: resolved.target }) };
		}
		let bindOccupancy = null;
		if (domain === "models" && env.action === "bindCredentialRef") {
			bindOccupancy = await assessBindCredentialOccupancy({ settings, internal: resolved.internal, snapshot, context: null });
			if (!bindOccupancy.ok) return { status: bindOccupancy.error === "target-changed" ? 409 : 403, body: dedicatedErrorBody(bindOccupancy.error, { requestId: env.requestId }) };
		}
		let customCandidate = null;
		if (domain === "models" && env.action === "addCustomProvider") {
			if (!resolved.internal || resolved.internal.kind !== "add-custom") {
				return { status: 409, body: dedicatedErrorBody("target-changed", { requestId: env.requestId }) };
			}
			const directory = await readDedicatedModelDirectory();
			if (!directory.ok) return { status: 503, body: dedicatedErrorBody("capability-unavailable", { requestId: env.requestId }) };
			const dedicatedSetResolved = await resolveLockedDedicatedSet(new Set());
			const dedicatedSet = dedicatedSetResolved.ok ? dedicatedSetResolved.set : new Set();
			customCandidate = await generateCustomCandidate({
				settings, rows: readDedicatedRows(settings), directory, snapshot: createWriteSnapshot(), dedicatedSet, context: null,
			});
			if (!customCandidate.ok) {
				return { status: 503, body: dedicatedErrorBody(customCandidate.error || "capability-unavailable", { requestId: env.requestId }) };
			}
		}
		const planned = await planDedicatedMutation({ domain, env, resolved, bindOccupancy, customCandidate });
		if (!planned.ok) {
			return {
				status: planned.status,
				body: dedicatedErrorBody(planned.error, {
					requestId: env.requestId,
					...(planned.fieldErrors ? { fieldErrors: planned.fieldErrors } : {}),
					...(planned.view ? { view: planned.view } : {}),
				}),
			};
		}
		const plan = planned.plan;
		const atMs = nowMs(now);
		pruneTickets(atMs);
		const ticketToken = crypto.randomBytes(32).toString("base64url");
		const expiresAtMs = atMs + writePolicy.ticketTtlMs;
		const payloadDigest = hmacHex(processSecret, JSON.stringify({ domain, action: env.action, payload: env.payload }));
		const bindRiskDigest = env.action === "bindCredentialRef" && bindOccupancy
			? hmacHex(processSecret, JSON.stringify({
				riskReasons: plan.riskReasons,
				sharedBuiltinConsumers: bindOccupancy.sharedBuiltinConsumers,
				sharedBuiltinKinds: bindOccupancy.sharedBuiltinKinds,
			}))
			: "";
		const customBinding = customCandidate ? { customId: customCandidate.id, routeIdDigest: sha256(customCandidate.id), refDigest: sha256(customCandidate.ref) } : null;
		const digest = hmacHex(processSecret, JSON.stringify({
			dedicated: true, domain, action: env.action, authContext, epoch: env.epoch, policyVersion: env.policyVersion,
			targetId: env.targetId, expectedRevision: env.expectedRevision, requestId: env.requestId,
			payloadDigest, revision: freshRevision, ...(bindRiskDigest ? { bindRiskDigest } : {}),
			...(customBinding ? { routeIdDigest: customBinding.routeIdDigest, refDigest: customBinding.refDigest } : {}),
		}));
		tickets.set(ticketToken, {
			token: ticketToken, expiresAtMs, dedicated: true, domain, authContext,
			epoch: env.epoch, policyVersion: env.policyVersion, targetId: env.targetId,
			expectedRevision: env.expectedRevision, requestId: env.requestId, action: env.action,
			payloadDigest, digest, ...(bindRiskDigest ? { bindRiskDigest } : {}),
			...(customBinding ? customBinding : {}),
			requiredConfirmation: "strong", riskReasons: plan.riskReasons, consumed: false,
		});
		pruneTickets(nowMs(now));
		return {
			status: 200,
			body: {
				ok: true,
				protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
				requestId: env.requestId,
				ticket: ticketToken,
				expiresAt: isoOf(expiresAtMs),
				requiredConfirmation: "strong",
				confirmationRequired: true,
				riskReasons: plan.riskReasons,
				diff: plan.diff,
				revision: freshRevision,
			},
		};
	};
	const modelAuditFieldsForAction = (action, claims) => {
		const rule = claims && typeof claims.ns === "string" ? modelRuleForNs(claims.ns) : null;
		const base = rule ? [...rule.profilePath] : [];
		if (action === "editModels") return [{ pathTemplate: [...(base.length ? base : []), "models"], action: "set" }];
		if (action === "bindCredentialRef") return [{ pathTemplate: [...base, "apiKeyEnv"], action: "set" }];
		if (action === "editProvider") {
			return [
				{ pathTemplate: [...base, "baseURL"], action: "set" },
				{ pathTemplate: [...base, rule?.reasoningKey ?? "reasoningEffort"], action: "set" },
				{ pathTemplate: [...base, "retryPolicy"], action: "set" },
			];
		}
		if (action === "deleteProvider") return [{ pathTemplate: base.length ? base : ["provider"], action: "unset" }];
		if (action === "addCatalogProvider") {
			if (base.length > 0) return [{ pathTemplate: base, action: "set" }, { pathTemplate: [...base, "models"], action: "set" }];
			return [{ pathTemplate: ["baseURL"], action: "set" }, { pathTemplate: ["models"], action: "set" }];
		}
		if (action === "addCustomProvider") return [{ pathTemplate: ["providers", "*"], action: "set" }, { pathTemplate: ["providers", "*", "apiKeyEnv"], action: "set" }];
		return [{ pathTemplate: ["models"], action: "set" }];
	};
	const mutateDedicated = async ({ settings: settingsArg, authContext, domain, body, transport = undefined }) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseDedicatedEnvelope(body, { mutate: true, domain });
		if (parsed.malformed) {
			await recordRefusal({ requestId: body?.requestId, ns: "unknown", fields: [], result: "rejected", reasonCode: "malformed", source: "mobileDedicated" });
			return { status: 400, body: dedicatedErrorBody("malformed", { requestId: parsed.requestId }) };
		}
		if (parsed.validation) {
			await recordRefusal({ requestId: parsed.requestId, ns: "unknown", fields: [], result: "validation-failed", reasonCode: "validation", source: "mobileDedicated" });
			return { status: 422, body: dedicatedErrorBody("validation", { requestId: parsed.requestId, fieldErrors: parsed.validation }) };
		}
		const env = parsed.envelope;
		const atMs = nowMs(now);
		pruneRequests(atMs);
		const dedupeKey = `${sha256(String(authContext ?? ""))}:dedicated:${env.epoch}:${env.requestId}`;
		const intentHash = hmacHex(processSecret, JSON.stringify({ dedicated: true, domain, action: env.action, targetId: env.targetId, expectedRevision: env.expectedRevision, payload: env.payload }));
		const existing = requests.get(dedupeKey);
		if (existing) {
			if (existing.intentHash !== intentHash) return { status: 409, body: dedicatedErrorBody("request-reused", { requestId: env.requestId }) };
			if (existing.status === "in-progress") return { status: 409, body: dedicatedErrorBody("in-progress", { requestId: env.requestId }) };
			return replayDedicatedSummary(existing.summary, env.requestId);
		}
		const recordEntry = { intentHash, status: "in-progress", atMs };
		requests.set(dedupeKey, recordEntry);
		const finishRequest = (status, responseBody, { keep = true } = {}) => {
			if (keep) {
				recordEntry.status = "done";
				recordEntry.atMs = nowMs(now);
				recordEntry.summary = {
					status,
					body: status >= 200 && status < 300
						? { result: responseBody.result ?? "applied", ...(Number.isInteger(responseBody.revision) ? { revision: responseBody.revision } : {}) }
						: {
							error: responseBody.error,
							...(responseBody.result ? { result: responseBody.result } : {}),
							...(Number.isInteger(responseBody.latestRevision) ? { latestRevision: responseBody.latestRevision } : {}),
							...(responseBody.fieldErrors ? { fieldErrors: responseBody.fieldErrors } : {}),
						},
				};
			} else {
				requests.delete(dedupeKey);
			}
			return { status, body: responseBody };
		};
		const fail = (status, error, extra = {}, keep = true) => finishRequest(status, dedicatedErrorBody(error, { requestId: env.requestId, ...extra }), { keep });
		const peekClaims = readDedicatedTarget(env.targetId)?.claims;
		let defaultAuditFields = domain === "models"
			? modelAuditFieldsForAction(env.action, peekClaims)
			: domain === "official-cards"
				? [{ pathTemplate: "official-cards", action: "set" }]
				: [{ pathTemplate: "selectedDefault", action: "set" }];
		// 早期拒绝（gate/epoch/policy/target 漂移）按 action 与已签发目标模板记录；无效 token 用 action 兜底。
		if (domain === "agent-presets" && peekClaims?.kind === "permission-default") {
			defaultAuditFields = [{ pathTemplate: "defaultPreset", action: "set" }];
		} else if (domain === "official-cards" && peekClaims?.kind === "official-card" && Array.isArray(peekClaims.path)) {
			defaultAuditFields = [{ pathTemplate: peekClaims.path.join("."), action: "set" }];
		}
		let pendingAuditId = null;
		try {
			const gate = dedicatedWriteGate(settings);
			if (!gate.available) {
				const error = gate.reason === "audit-unavailable" ? "audit-unavailable" : "capability-unavailable";
				await recordRefusal({ requestId: env.requestId, ns: "unknown", fields: defaultAuditFields, result: "rejected", reasonCode: error, source: "mobileDedicated" });
				return fail(503, error, {}, false);
			}
			if (env.epoch !== dedicatedEpoch) {
				await recordRefusal({ requestId: env.requestId, ns: "unknown", fields: defaultAuditFields, result: "conflict", reasonCode: "epoch-changed", source: "mobileDedicated" });
				return fail(409, "epoch-changed", {}, false);
			}
			if (env.policyVersion !== DEDICATED_SETTINGS_POLICY_VERSION) {
				await recordRefusal({ requestId: env.requestId, ns: "unknown", fields: defaultAuditFields, result: "conflict", reasonCode: "schema-changed", source: "mobileDedicated" });
				return fail(409, "schema-changed", {}, false);
			}
			const storedTarget = readDedicatedTarget(env.targetId);
			const claims = storedTarget?.claims;
			if (!storedTarget || !claims || !verifyDedicatedClaims(claims, { domain, authContext })) {
				await recordRefusal({ requestId: env.requestId, ns: "unknown", fields: defaultAuditFields, result: "conflict", reasonCode: "target-changed", source: "mobileDedicated" });
				return fail(409, "target-changed", {}, false);
			}
			if (domain === "models") defaultAuditFields = modelAuditFieldsForAction(env.action, claims);
			else if (domain === "agent-presets" && claims.kind === "permission-default") defaultAuditFields = [{ pathTemplate: "defaultPreset", action: "set" }];
			else if (domain === "official-cards" && claims.kind === "official-card" && Array.isArray(claims.path)) defaultAuditFields = [{ pathTemplate: claims.path.join("."), action: "set" }];
			const ns = typeof claims.ns === "string" && validNamespaceName(claims.ns) ? claims.ns : "";
			if (!ns) {
				await recordRefusal({ requestId: env.requestId, ns: "unknown", fields: defaultAuditFields, result: "conflict", reasonCode: "target-changed", source: "mobileDedicated" });
				return fail(409, "target-changed", {}, false);
			}
			return await withNsLock(ns, async () => {
				const lockGate = dedicatedWriteGate(settings);
				if (!lockGate.available) {
					const error = lockGate.reason === "audit-unavailable" ? "audit-unavailable" : "capability-unavailable";
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "rejected", reasonCode: error, source: "mobileDedicated" });
					return fail(503, error, {}, false);
				}
				const snapshot = createWriteSnapshot();
				const resolved = await resolveFreshDedicatedTarget({ settings, authContext, domain, claims, snapshot });
				if (!resolved.ok) {
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: resolved.status === 409 ? "conflict" : "rejected", reasonCode: resolved.error, source: "mobileDedicated" });
					return fail(resolved.status, resolved.error, resolved.target ? { view: resolved.target } : {}, false);
				}
				const freshRevision = resolved.internal.revision;
				if (freshRevision !== env.expectedRevision) {
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "conflict", reasonCode: "revision-conflict", revisionBefore: env.expectedRevision, revisionAfter: freshRevision, source: "mobileDedicated" });
					return fail(409, "revision-conflict", { latestRevision: freshRevision, view: resolved.target }, false);
				}
				if (resolved.internal.bindingDigest !== storedTarget.bindingDigest) {
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "conflict", reasonCode: "target-changed", revisionBefore: env.expectedRevision, revisionAfter: freshRevision, source: "mobileDedicated" });
					return fail(409, "target-changed", { view: resolved.target }, false);
				}
				let bindOccupancy = null;
				if (domain === "models" && env.action === "bindCredentialRef") {
					bindOccupancy = await assessBindCredentialOccupancy({ settings, internal: resolved.internal, snapshot: createWriteSnapshot(), context: null });
					if (!bindOccupancy.ok) {
						await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "rejected", reasonCode: bindOccupancy.error, revisionBefore: env.expectedRevision, source: "mobileDedicated" });
						return fail(bindOccupancy.error === "target-changed" ? 409 : 403, bindOccupancy.error, {}, false);
					}
				}
				const ticket = tickets.get(env.ticket);
				const customTicketBound = env.action === "addCustomProvider" && ticket && ticket.action === env.action
					&& typeof ticket.customId === "string" && typeof ticket.routeIdDigest === "string" && typeof ticket.refDigest === "string"
					? { customId: ticket.customId, routeIdDigest: ticket.routeIdDigest, refDigest: ticket.refDigest }
					: null;
				const consumeAtMs = nowMs(now);
				if (ticket && ticket.expiresAtMs <= consumeAtMs) {
					if (ticket.dedicated === true && ticket.requestId === env.requestId) tickets.delete(env.ticket);
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "rejected", reasonCode: "ticket-expired", revisionBefore: env.expectedRevision, source: "mobileDedicated" });
					return fail(409, "ticket-expired", {}, false);
				}
				const payloadDigest = hmacHex(processSecret, JSON.stringify({ domain, action: env.action, payload: env.payload }));
				const bindRiskReasons = ["credential-ref-bound", "strong-confirmation", ...(bindOccupancy?.sharedBuiltinConsumers > 0 ? ["shared-builtin-credential"] : [])];
				const bindRiskDigest = env.action === "bindCredentialRef" && bindOccupancy
					? hmacHex(processSecret, JSON.stringify({
						riskReasons: bindRiskReasons,
						sharedBuiltinConsumers: bindOccupancy.sharedBuiltinConsumers,
						sharedBuiltinKinds: bindOccupancy.sharedBuiltinKinds,
					}))
					: "";
				const expectedDigest = hmacHex(processSecret, JSON.stringify({
					dedicated: true, domain, action: env.action, authContext, epoch: env.epoch, policyVersion: env.policyVersion,
					targetId: env.targetId, expectedRevision: env.expectedRevision, requestId: env.requestId,
					payloadDigest, revision: freshRevision, ...(bindRiskDigest ? { bindRiskDigest } : {}),
					...(customTicketBound ? { routeIdDigest: customTicketBound.routeIdDigest, refDigest: customTicketBound.refDigest } : {}),
				}));
				if (!ticket || ticket.dedicated !== true || ticket.consumed === true
					|| ticket.domain !== domain || ticket.authContext !== authContext || ticket.epoch !== env.epoch
					|| ticket.policyVersion !== env.policyVersion || ticket.targetId !== env.targetId
					|| ticket.expectedRevision !== env.expectedRevision || ticket.requestId !== env.requestId
					|| ticket.action !== env.action || ticket.payloadDigest !== payloadDigest || ticket.digest !== expectedDigest
					|| (env.action === "bindCredentialRef" && ticket.bindRiskDigest !== bindRiskDigest)) {
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "rejected", reasonCode: "confirmation-required", revisionBefore: env.expectedRevision, source: "mobileDedicated" });
					return fail(403, "confirmation-required", {}, false);
				}
				if (env.confirmation !== "strong") {
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "rejected", reasonCode: "confirmation-required", revisionBefore: env.expectedRevision, source: "mobileDedicated" });
					return fail(403, "confirmation-required", {}, false);
				}
				let customCandidate = null;
				if (env.action === "addCustomProvider") {
					const id = customTicketBound?.customId ?? "";
					const ref = deriveCustomCredentialRef(id) ?? "";
					if (!isCustomProviderId(id) || !ref || sha256(id) !== customTicketBound.routeIdDigest || sha256(ref) !== customTicketBound.refDigest) {
						await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "conflict", reasonCode: "target-changed", revisionBefore: env.expectedRevision, source: "mobileDedicated" });
						return fail(409, "target-changed", {}, false);
					}
					const directory = await readDedicatedModelDirectory();
					if (!directory.ok) {
						await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "rejected", reasonCode: "capability-unavailable", revisionBefore: env.expectedRevision, source: "mobileDedicated" });
						return fail(503, "capability-unavailable", {}, false);
					}
					const dedicatedSetResolved = await resolveLockedDedicatedSet(new Set());
					const occupancy = await assessCustomCandidate({
						settings, rows: readDedicatedRows(settings), directory, snapshot: createWriteSnapshot(),
						dedicatedSet: dedicatedSetResolved.ok ? dedicatedSetResolved.set : new Set(), context: null, id, ref,
					});
					if (!occupancy.ok) {
						const normalized = occupancy.reason === "custom-id-occupied" ? "target-changed" : (occupancy.reason || "capability-unavailable");
						const status = occupancy.reason === "custom-id-occupied" ? 409
							: (normalized === "credential-service-unavailable" || normalized === "credential-shared-unconfirmed" ? 503 : 403);
						await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: status === 409 ? "conflict" : "rejected", reasonCode: normalized, revisionBefore: env.expectedRevision, source: "mobileDedicated" });
						return fail(status, normalized, {}, false);
					}
					customCandidate = { id, ref };
				}
				ticket.consumed = true;
				tickets.delete(env.ticket);
				const planned = await planDedicatedMutation({ domain, env, resolved, bindOccupancy, customCandidate });
				if (!planned.ok) {
					if (planned.status === 409) {
						await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "conflict", reasonCode: "target-changed", revisionBefore: env.expectedRevision, source: "mobileDedicated" });
						return fail(409, "target-changed", { ...(planned.view ? { view: planned.view } : {}) }, false);
					}
					await recordRefusal({ requestId: env.requestId, ns, fields: defaultAuditFields, result: "validation-failed", reasonCode: "validation", revisionBefore: env.expectedRevision, source: "mobileDedicated" });
					return fail(planned.status, "validation", { fieldErrors: planned.fieldErrors }, false);
				}
				const plan = planned.plan;
				let auditId;
				try {
					const pending = audit.begin({
						ns,
						fields: plan.auditFields,
						revisionBefore: env.expectedRevision,
						requestId: env.requestId,
						source: "mobileDedicated",
					});
					auditId = pending.id;
					pendingAuditId = auditId;
				} catch {
					return fail(503, "audit-unavailable", {}, false);
				}
				let applied = false;
				try {
					await settings.mutate(ns, plan.hostOps, env.expectedRevision);
					applied = true;
					// 宿主写已生效（含后续审计终态失败）：立即失效目录缓存，App 重新读取即可见新模型/默认值。
					if (typeof onDedicatedWriteApplied === "function") {
						try { onDedicatedWriteApplied({ domain, ns }); } catch { /* cache invalidation is best-effort */ }
					}
				} catch (error) {
					const conflict = error?.code === "SETTINGS_CONFLICT" || error?.name === "SettingsConflictError";
					if (conflict) {
						let latest = null;
						try {
							const freshResolved = await resolveFreshDedicatedTarget({ settings, authContext, domain, claims, snapshot: createWriteSnapshot() });
							if (freshResolved.ok) latest = freshResolved.target;
						} catch { /* ignore readback failure on conflict */ }
						const latestRevision = latest && Number.isInteger(latest.revision) ? latest.revision : (Number.isInteger(error?.actual) ? error.actual : undefined);
						try {
							audit.finish(auditId, { result: "conflict", reasonCode: "revision-conflict", ...(Number.isInteger(latestRevision) ? { revisionAfter: latestRevision } : {}) });
						} catch { /* audit failure closes later writes; this refusal is still a conflict */ }
						pendingAuditId = null;
						return fail(409, "revision-conflict", {
							...(Number.isInteger(latestRevision) ? { latestRevision } : {}),
							...(latest ? { view: latest } : {}),
						});
					}
					try { audit.finish(auditId, { result: "unknown", reasonCode: "host-error" }); } catch { /* keep pending */ }
					pendingAuditId = null;
					return fail(503, "outcome-unknown", { result: "unknown" });
				}
				if (!applied) return fail(503, "outcome-unknown", { result: "unknown" });
				let latest = null;
				if (env.action === "addCustomProvider" && customCandidate) {
					try {
						const freshRows = readDedicatedRows(settings);
						const freshDirectory = await readDedicatedModelDirectory();
						if (Array.isArray(freshRows) && freshDirectory.ok) {
							const matches = listModelProviderEntries(freshDirectory, freshRows).filter((entry) => entry.provider === customCandidate.id && entry.settingsNs === resolved.internal.ns);
							if (matches.length === 1) {
								const built = buildDedicatedModelTarget({ dirEntry: matches[0], rows: freshRows, snapshot: createWriteSnapshot(), gate: dedicatedWriteGate(settings), authContext });
								if (built.publicTarget && built.publicTarget.providerId === customCandidate.id && built.publicTarget.canWrite) {
									if (built.internal?.credential) {
										const keyWrite = credentialWriteCapability(settings, { transport });
										if (keyWrite.available) {
											const dedicatedResolved = await resolveLockedDedicatedSet(new Set());
											built.publicTarget.key = await readModelKeyView({
												settings, rows: freshRows, rule: built.internal.rule, provider: built.internal.provider,
												profilePath: built.internal.profilePath, credential: built.internal.credential,
												snapshot: createWriteSnapshot(), transport,
												dedicatedSet: dedicatedResolved.ok ? dedicatedResolved.set : new Set(), context: null,
											});
										} else {
											built.publicTarget.key = { state: "unknown", canSet: false, canUnset: false, reason: keyWrite.reason || "capability-unavailable" };
										}
									}
									latest = built.publicTarget;
								}
							}
						}
					} catch { latest = null; }
				} else {
					try {
						const freshResolved = await resolveFreshDedicatedTarget({ settings, authContext, domain, claims, snapshot: createWriteSnapshot() });
						if (freshResolved.ok) latest = freshResolved.target;
					} catch { latest = null; }
				}
				const revisionAfter = latest && Number.isInteger(latest.revision) ? latest.revision : undefined;
				try {
					audit.finish(auditId, { result: "applied", ...(Number.isInteger(revisionAfter) ? { revisionAfter } : {}) });
				} catch {
					pendingAuditId = null;
					return fail(503, "audit-unavailable", { result: "applied", refreshRequired: true });
				}
				pendingAuditId = null;
				return finishRequest(200, {
					ok: true,
					protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
					requestId: env.requestId,
					result: "applied",
					...(Number.isInteger(revisionAfter) ? { revision: revisionAfter } : {}),
					...(latest ? { view: latest } : { refreshRequired: true }),
				});
			});
		} catch {
			if (pendingAuditId) {
				try { audit.finish(pendingAuditId, { result: "unknown", reasonCode: "internal-error" }); } catch { /* keep pending */ }
			}
			return fail(503, "outcome-unknown", { result: "unknown" });
		}
	};

	// ── T10：config secret / credential-ref 只写替换与清除（独立 /secret、/credential） ──
	const withCredentialLock = async (key, fn) => {
		const previous = credentialLocks.get(key) ?? Promise.resolve();
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const tail = previous.then(() => gate, () => gate);
		credentialLocks.set(key, tail);
		try {
			await previous.catch(() => {});
			return await fn();
		} finally {
			release();
			if (credentialLocks.get(key) === tail) credentialLocks.delete(key);
		}
	};

	const pruneSecretRequests = (atMs) => {
		for (const [key, entry] of secretRequests) {
			if (atMs - entry.atMs > writePolicy.requestMemoryMs) secretRequests.delete(key);
		}
		if (secretRequests.size > writePolicy.maxRequestEntries) {
			const ordered = [...secretRequests.entries()].sort((a, b) => a[1].atMs - b[1].atMs);
			for (const [key] of ordered.slice(0, secretRequests.size - writePolicy.maxRequestEntries)) secretRequests.delete(key);
		}
	};

	const parseSecretEnvelope = (body, expectedChannel) => {
		if (!isPlainRecord(body)) return { malformed: "malformed" };
		const allowed = new Set(["epoch", "policyVersion", "requestId", "ns", "expectedRevision", "channel", "slot", "ops", "ticket", "confirmation"]);
		if (Object.keys(body).some((key) => !allowed.has(key))) return { malformed: "malformed", requestId: body.requestId };
		if (typeof body.epoch !== "string" || body.epoch === "" || body.epoch.length > 128) return { malformed: "malformed", requestId: body.requestId };
		if (!Number.isInteger(body.policyVersion) || body.policyVersion < 0) return { malformed: "malformed", requestId: body.requestId };
		if (!safeRequestId(body.requestId)) return { malformed: "malformed", requestId: body.requestId };
		if (!validNamespaceName(body.ns)) return { malformed: "malformed", requestId: body.requestId };
		if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) return { malformed: "malformed", requestId: body.requestId };
		if (body.channel !== undefined && body.channel !== expectedChannel) return { malformed: "malformed", requestId: body.requestId };
		const hasSlot = Object.hasOwn(body, "slot");
		const hasOps = Object.hasOwn(body, "ops");
		if (hasSlot === hasOps) return { malformed: "malformed", requestId: body.requestId };
		let rawSlot;
		if (hasSlot) rawSlot = body.slot;
		else {
			if (!Array.isArray(body.ops) || body.ops.length !== 1) return { malformed: "malformed", requestId: body.requestId };
			rawSlot = body.ops[0];
		}
		if (!isPlainRecord(rawSlot)) return { malformed: "malformed", requestId: body.requestId };
		const op = rawSlot.op;
		if (op !== "set" && op !== "unset") return { malformed: "malformed", requestId: body.requestId };
		if (!safeFieldId(rawSlot.fieldId)) return { malformed: "malformed", requestId: body.requestId };
		const allowedSlotKeys = op === "set" ? new Set(["op", "fieldId", "value"]) : new Set(["op", "fieldId"]);
		if (Object.keys(rawSlot).some((key) => !allowedSlotKeys.has(key))) return { malformed: "malformed", requestId: body.requestId };
		const hasTicket = Object.hasOwn(body, "ticket");
		const hasConfirmation = Object.hasOwn(body, "confirmation");
		if (hasConfirmation && !hasTicket) return { malformed: "malformed", requestId: body.requestId };
		const execute = hasTicket || hasConfirmation;
		if (op === "set" && !execute && Object.hasOwn(rawSlot, "value")) {
			return { malformed: "malformed", requestId: body.requestId };
		}
		if (execute) {
			if (typeof body.ticket !== "string" || body.ticket === "" || body.ticket.length > 256) return { malformed: "malformed", requestId: body.requestId };
			if (body.confirmation !== "review" && body.confirmation !== "strong") return { malformed: "malformed", requestId: body.requestId };
		}
		const slot = { op, fieldId: rawSlot.fieldId };
		if (op === "set" && execute) slot.value = rawSlot.value;
		return {
			execute,
			envelope: {
				epoch: body.epoch,
				policyVersion: body.policyVersion,
				requestId: body.requestId,
				ns: body.ns,
				expectedRevision: body.expectedRevision,
				channel: expectedChannel,
				ops: [slot],
				...(execute ? { ticket: body.ticket, confirmation: body.confirmation } : {}),
			},
		};
	};

	const findFieldByRawPath = (view, rawPath) => {
		const wanted = rawPath.map(String).join("\u0000");
		let found = null;
		const visit = (field) => {
			if (!field || found) return;
			const internal = field[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
			if (internal && Array.isArray(internal.rawPath) && internal.rawPath.map(String).join("\u0000") === wanted) {
				found = field;
				return;
			}
			if (Array.isArray(field.children)) for (const child of field.children) visit(child);
		};
		for (const field of Array.isArray(view?.fields) ? view.fields : []) visit(field);
		return found;
	};

	const credentialUsagesInView = (view, ns) => {
		const usages = [];
		const visit = (field) => {
			if (!field || typeof field !== "object") return;
			if (field.role === "credential-ref") {
				const internal = field[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
				if (internal && typeof internal.ref === "string") {
					usages.push({ ns, fieldId: field.fieldId, ref: internal.ref });
				}
			}
			if (Array.isArray(field.children)) for (const child of field.children) visit(child);
		};
		for (const field of Array.isArray(view?.fields) ? view.fields : []) visit(field);
		return usages;
	};

	const collectAllCredentialUsages = (settings, dedicatedSet, writeSnapshot, context, targetView, targetNs) => {
		// B2：只能基于完整投影证明唯一归属；目标或任一目录命名空间不完整/异常即 fail-closed。
		if (!targetView || targetView.complete !== true) return null;
		let rows;
		try { rows = settings.describe({ redactSecrets: true }); } catch { return null; }
		if (!Array.isArray(rows)) return null;
		const nsSet = new Set();
		for (const row of rows) {
			if (!isPlainRecord(row) || !validNamespaceName(row.ns) || nsSet.has(row.ns)) return null;
			nsSet.add(row.ns);
		}
		if (!nsSet.has(targetNs)) return null;
		const usages = [...credentialUsagesInView(targetView, targetNs)];
		for (const ns of nsSet) {
			if (ns === targetNs) continue;
			const fresh = readFreshView(settings, ns, dedicatedSet, writeSnapshot, context);
			// 任一命名空间无法完成投影 → 无法确认共享引用影响，按 fail-closed 拒绝。
			if (fresh.error) return null;
			if (fresh.view.complete !== true) return null;
			usages.push(...credentialUsagesInView(fresh.view, ns));
		}
		return usages;
	};

	const enrichCredentialView = async (view, ns, snapshot = null) => {
		if (!view || !Array.isArray(view.fields)) return;
		const credentials = credentialService();
		const visit = async (field) => {
			if (!field || typeof field !== "object") return;
			if (field.role === "credential-ref") {
				field.configured = null;
				const internal = field[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
				const rawPath = Array.isArray(internal?.rawPath) ? internal.rawPath : null;
				const mapping = rawPath ? matchCredentialWritePolicy(ns, rawPath, credentialPolicy) : null;
				const ref = rawPath ? resolveCredentialRef(ns, rawPath, internal, snapshot) : null;
				const policyOk = Boolean(
					mapping &&
					credentialIdentityOk(ns, mapping, snapshot) &&
					typeof ref === "string" &&
					credentialRefAllowedByPolicy(mapping, ref),
				);
				if (credentials && policyOk) {
					try {
						const info = await credentials.describe(credentialRef(ref));
						field.configured = info?.configured === true ? true : info?.configured === false ? false : null;
					} catch {
						field.configured = null;
					}
				}
			}
			if (Array.isArray(field.children)) {
				for (const child of field.children) await visit(child);
			}
		};
		for (const field of Array.isArray(view.fields) ? view.fields : []) await visit(field);
	};

	const safeSecretValue = (value) =>
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 4096 &&
		value.trim().length > 0 &&
		!value.includes("\u0000");

	const evaluateT10Target = async ({
		settings,
		view,
		ns,
		env,
		channel,
		transport,
		dedicatedSet,
		writeSnapshot,
		context,
		stage,
	}) => {
		const op = env.ops[0];
		const fail = (status, error, code, result = "rejected", auditFields = [{ pathTemplate: "unknown", action: op.op }]) => ({
			error: { status, error, fieldErrors: op.fieldId ? [{ fieldId: op.fieldId, code }] : undefined, result, reasonCode: error === "validation" ? "validation" : code },
			auditFields,
			result,
		});
		const { map, duplicates } = collectFields(view);
		if (duplicates.size > 0) return { error: { status: 409, error: "schema-changed", result: "conflict", reasonCode: "schema-changed" }, auditFields: [{ pathTemplate: "unknown", action: op.op }] };
		const hit = map.get(op.fieldId);
		if (!hit) return fail(422, "validation", "unknown-field", "validation-failed");
		const field = hit.field;
		const internal = field[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
		const auditFields = [{ pathTemplate: field.path, action: op.op }];
		const rawPath = Array.isArray(internal?.rawPath) ? internal.rawPath.map(String) : null;
		const validRawPath = Array.isArray(rawPath) && rawPath.length > 0 && rawPath.every((segment) =>
			typeof segment === "string" && segment !== "" && segment !== "*" && !/^(?:__proto__|prototype|constructor)$/i.test(segment));
		if (channel === "secret") {
			if (field.role !== "secret" || !validRawPath) return fail(403, "policy-denied", "not-writable", "rejected", auditFields);
			if (field.writable !== true) return fail(403, "policy-denied", "not-writable", "rejected", auditFields);
			if (op.op === "unset") {
				if (field.configured !== true) return fail(403, "policy-denied", "configured-unknown", "rejected", auditFields);
				if (userOwnPropertyWitness(ns, rawPath) !== true) {
					return fail(403, "policy-denied", "override-unproven", "rejected", auditFields);
				}
			}
			if (!Array.isArray(field.allowedOps) || !field.allowedOps.includes(op.op)) {
				return fail(403, "policy-denied", "not-writable", "rejected", auditFields);
			}
			if (op.op === "set" && stage === "execute" && !safeSecretValue(op.value)) {
				return fail(422, "validation", "invalid-value", "validation-failed", auditFields);
			}
			return { ok: true, field, rawPath, auditFields, effect: op.op === "unset" ? "overrideRemoved" : "replaced", transportState: secretTransportState(transport) };
		}
		if (field.role !== "credential-ref" || !validRawPath) return fail(403, "policy-denied", "not-writable", "rejected", auditFields);
		if (field.writable !== true || !Array.isArray(field.allowedOps) || !field.allowedOps.includes(op.op)) {
			return fail(403, "policy-denied", "not-writable", "rejected", auditFields);
		}
		const mapping = matchCredentialWritePolicy(ns, rawPath, credentialPolicy);
		if (!mapping) return fail(403, "policy-denied", "credential-policy-denied", "rejected", auditFields);
		const ref = resolveCredentialRef(ns, rawPath, internal, writeSnapshot);
		if (!ref) return fail(403, "policy-denied", "credential-ref-unresolved", "rejected", auditFields);
		if (!credentialRefAllowedByPolicy(mapping, ref)) return fail(403, "policy-denied", "credential-ref-out-of-scope", "rejected", auditFields);
		if (!credentialIdentityOk(ns, mapping, writeSnapshot)) return fail(403, "policy-denied", "credential-identity-unproven", "rejected", auditFields);
		const credentials = credentialService();
		if (!credentials) return fail(503, "capability-unavailable", "credentials-unavailable", "rejected", auditFields);
		if (op.op === "set" && stage === "execute" && !safeSecretValue(op.value)) {
			return fail(422, "validation", "invalid-value", "validation-failed", auditFields);
		}
		let info;
		try { info = await credentials.describe(credentialRef(ref)); } catch {
			return fail(503, "capability-unavailable", "credentials-unavailable", "rejected", auditFields);
		}
		const configured = info?.configured === true;
		const writable = info?.writable === true;
		const source = typeof info?.source === "string" ? info.source : "";
		const knownSources = new Set(["file", "env", "project-env", "user-env"]);
		if (!writable) return fail(403, "policy-denied", "credential-not-writable", "rejected", auditFields);
		if (configured && !knownSources.has(source)) return fail(403, "policy-denied", "credential-source-unknown", "rejected", auditFields);
		if (!configured && source !== "" && !knownSources.has(source)) return fail(403, "policy-denied", "credential-source-unknown", "rejected", auditFields);
		if (op.op === "unset" && (!configured || source !== "file")) return fail(403, "policy-denied", "credential-not-managed", "rejected", auditFields);
		const usages = collectAllCredentialUsages(settings, dedicatedSet, writeSnapshot, context, view, ns);
		if (usages === null) return fail(403, "policy-denied", "credential-shared-unconfirmed", "rejected", auditFields);
		const sameRef = usages.filter((usage) => usage.ref === ref);
		if (sameRef.length !== 1 || sameRef[0].fieldId !== op.fieldId || sameRef[0].ns !== ns) {
			return fail(403, "policy-denied", "credential-shared-ref", "rejected", auditFields);
		}
		return {
			ok: true,
			field,
			rawPath,
			auditFields,
			ref,
			credentials,
			effect: op.op === "unset" ? "managedRemoved" : "replaced",
			before: { configured, writable, source },
			overriddenAmbient: op.op === "set" && configured && source !== "file",
			transportState: secretTransportState(transport),
		};
	};

	const prepareT10Ticket = ({ authContext, env, evalRes, channel, transport }) => {
		const riskReasons = new Set();
		if (channel === "secret") riskReasons.add("secret");
		else riskReasons.add("credentialRef");
		if (env.ops[0].op === "unset") riskReasons.add("unsetOverride");
		if (evalRes.transportState.optedIn && !evalRes.transportState.secure) riskReasons.add("insecureTransport");
		const identities = [resolveWriteIdentity(env.ns, evalRes.field.path, env.ops[0].op, createWriteSnapshot())];
		const created = createTicket({
			authContext,
			envelope: env,
			requiredConfirmation: "strong",
			riskReasons: [...riskReasons],
			identities,
		});
		return {
			ticket: created.ticket,
			expiresAt: created.expiresAt,
			requiredConfirmation: "strong",
			riskReasons: [...riskReasons],
			revision: null,
			channel,
			optedIn: evalRes.transportState.optedIn,
			secureTransport: evalRes.transportState.secure,
			transport: evalRes.transportState.transport,
		};
	};

	const secretWrite = async ({
		settings: settingsArg,
		dedicatedNamespaces,
		dedicatedDirectoryUnavailable = false,
		authContext,
		body,
		channel: expectedChannel = "secret",
		transport,
	}) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseSecretEnvelope(body, expectedChannel);
		if (parsed.malformed || parsed.tooLarge) {
			const error = parsed.tooLarge ? "too-large" : "malformed";
			const executeIntent = isPlainRecord(body) && (Object.hasOwn(body, "ticket") || Object.hasOwn(body, "confirmation"));
			if (executeIntent) {
				await recordRefusal({ requestId: body?.requestId, ns: "unknown", fields: [], result: "rejected", reasonCode: error });
			}
			return { status: parsed.tooLarge ? 413 : 400, body: errorBody(error, { requestId: body?.requestId }) };
		}
		const env = parsed.envelope;
		const op = env.ops[0];
		const execute = parsed.execute;
		const auditUnknown = [{ pathTemplate: "unknown", action: op.op }];
		const auditRefusal = async ({ fields, result, reasonCode, revisionBefore, revisionAfter }) => {
			if (!execute) return;
			await recordRefusal({
				requestId: env.requestId,
				ns: env.ns,
				fields: fields ?? auditUnknown,
				result,
				reasonCode,
				...(Number.isInteger(revisionBefore) ? { revisionBefore } : {}),
				...(Number.isInteger(revisionAfter) ? { revisionAfter } : {}),
			});
		};
		const fail = async ({ status, error, fieldErrors, latestRevision, view, result = "rejected", reasonCode = error, auditFields, revisionBefore, revisionAfter }) => {
			await auditRefusal({ fields: auditFields, result, reasonCode, revisionBefore, revisionAfter });
			return {
				status,
				body: errorBody(error, {
					requestId: env.requestId,
					...(fieldErrors ? { fieldErrors } : {}),
					...(Number.isInteger(latestRevision) ? { latestRevision } : {}),
					...(view ? { view } : {}),
					...(result === "unknown" ? { result: "unknown" } : {}),
				}),
			};
		};
		const atMs = nowMs(now);
		const requestKey = sha256(`${String(authContext ?? "")}:${env.epoch}:${env.requestId}`);
		const secretRequestSeen = () => {
			pruneSecretRequests(nowMs(now));
			return secretRequests.has(requestKey);
		};
		const claimSecretRequest = () => {
			// 同步检查+登记（中间无 await，JS 单线程下原子）；只记录已见 requestId，不保存值/引用/摘要。
			pruneSecretRequests(nowMs(now));
			if (secretRequests.has(requestKey)) return false;
			secretRequests.set(requestKey, { atMs: nowMs(now) });
			return true;
		};
		if (execute && secretRequestSeen()) {
			await auditRefusal({ fields: auditUnknown, result: "rejected", reasonCode: "request-reused" });
			return { status: 409, body: errorBody("request-reused", { requestId: env.requestId }) };
		}
		if (dedicatedDirectoryUnavailable === true) {
			await auditRefusal({ fields: auditUnknown, result: "rejected", reasonCode: "capability-unavailable" });
			return { status: 503, body: errorBody("capability-unavailable", { requestId: env.requestId }) };
		}
		const dedicatedSet = new Set(Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []);
		const context = { transport };
		const run = async () => {
			const gate = requireGate(settings);
			if (!gate.ok) {
				await auditRefusal({ fields: auditUnknown, result: "rejected", reasonCode: gate.error });
				return { status: gate.status, body: errorBody(gate.error, { requestId: env.requestId }) };
			}
			const capGate = expectedChannel === "secret"
				? secretWriteCapability(settings, { transport })
				: credentialWriteCapability(settings, { transport });
			if (!capGate.available) {
				const policyDenied = capGate.reason === "insecure-transport" || capGate.reason === "secret-write-disabled" || capGate.reason === "credential-write-disabled";
				const status = policyDenied ? 403 : 503;
				const error = policyDenied ? "policy-denied" : "capability-unavailable";
				const code = capGate.reason || error;
				await auditRefusal({ fields: auditUnknown, result: "rejected", reasonCode: error });
				return {
					status,
					body: errorBody(error, {
						requestId: env.requestId,
						...(policyDenied ? { fieldErrors: [{ fieldId: op.fieldId, code }] } : {}),
					}),
				};
			}
			let writeSnapshot = createWriteSnapshot();
			let fresh = readFreshView(settings, env.ns, dedicatedSet, writeSnapshot, context);
			if (fresh.error) {
				await auditRefusal({ fields: auditUnknown, result: "rejected", reasonCode: fresh.error.body.error });
				return fresh.error;
			}
			const viewConflict = (view) => {
				if (view.ns !== env.ns) return { status: 404, error: "namespace-gone", result: "rejected", reasonCode: "namespace-gone" };
				if (env.epoch !== view.epoch) return { status: 409, error: "epoch-changed", result: "conflict", reasonCode: "epoch-changed", view };
				if (env.policyVersion !== view.policyVersion) return { status: 409, error: "schema-changed", result: "conflict", reasonCode: "schema-changed", view };
				if (!Number.isInteger(view.revision)) return { status: 503, error: "capability-unavailable", result: "rejected", reasonCode: "capability-unavailable", view };
				if (view.revision !== env.expectedRevision) return { status: 409, error: "revision-conflict", result: "conflict", reasonCode: "revision-conflict", view };
				return null;
			};
			let conflict = viewConflict(fresh.view);
			if (conflict) {
				return fail({
					status: conflict.status,
					error: conflict.error,
					result: conflict.result,
					reasonCode: conflict.reasonCode,
					...(conflict.view && Number.isInteger(conflict.view.revision) ? { latestRevision: conflict.view.revision } : {}),
					...(conflict.error === "revision-conflict" || conflict.error === "epoch-changed" || conflict.error === "schema-changed" ? { view: conflict.view } : {}),
					revisionBefore: env.expectedRevision,
					...(conflict.view && Number.isInteger(conflict.view.revision) ? { revisionAfter: conflict.view.revision } : {}),
				});
			}
			const preliminary = await evaluateT10Target({
				settings, view: fresh.view, ns: env.ns, env, channel: expectedChannel,
				transport, dedicatedSet, writeSnapshot, context, stage: "prepare",
			});
			if (preliminary.error) {
				return fail({
					status: preliminary.error.status,
					error: preliminary.error.error,
					fieldErrors: preliminary.error.fieldErrors,
					result: preliminary.error.result,
					reasonCode: preliminary.error.reasonCode,
					auditFields: preliminary.auditFields,
					revisionBefore: env.expectedRevision,
				});
			}
			const finishCredential = async (evalRes) => {
				const { credentials, ref, rawPath } = evalRes;
				if (!execute) {
					const prepared = prepareT10Ticket({ authContext, env, evalRes, channel: expectedChannel, transport });
					return {
						status: 200,
						body: okBody({
							...prepared,
							revision: fresh.view.revision,
						}),
					};
				}
				// ticket 校验（绑定认证上下文/epoch/policy/ns/revision/channel/单槽/确认）
				const ticket = tickets.get(env.ticket);
				const consumeAtMs = nowMs(now);
				const identities = [resolveWriteIdentity(env.ns, evalRes.field.path, op.op, writeSnapshot)];
				const mismatch = !ticket ||
					ticket.consumed === true ||
					ticket.expiresAtMs <= consumeAtMs ||
					ticket.authContext !== authContext ||
					ticket.epoch !== env.epoch ||
					ticket.policyVersion !== env.policyVersion ||
					ticket.ns !== env.ns ||
					ticket.expectedRevision !== env.expectedRevision ||
					ticket.channel !== env.channel ||
					ticket.requestId !== env.requestId ||
					ticket.opsDigest !== ticketOpsDigest(env.ops) ||
					ticket.digest !== ticketDigest({ ...env, ops: env.ops, identities });
				if (mismatch) {
					if (ticket && ticket.expiresAtMs <= consumeAtMs) tickets.delete(env.ticket);
					return fail({
						status: 403, error: "confirmation-required", result: "rejected", reasonCode: "confirmation-required",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				if (env.confirmation !== "strong") {
					return fail({
						status: 403, error: "confirmation-required", result: "rejected", reasonCode: "confirmation-required",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				if (!claimSecretRequest()) {
					return fail({
						status: 409, error: "request-reused", result: "rejected", reasonCode: "request-reused",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				ticket.consumed = true;
				tickets.delete(env.ticket);
				// 操作前（锁内）复核映射/来源（evaluateT10Target 已在锁内重跑；此处再次确认执行值后写）
				let auditId;
				try {
					const pending = audit.begin({
						ns: env.ns,
						fields: evalRes.auditFields,
						revisionBefore: env.expectedRevision,
						requestId: env.requestId,
						source: "mobile",
					});
					auditId = pending.id;
				} catch {
					return fail({
						status: 503, error: "audit-unavailable", result: "rejected", reasonCode: "audit-unavailable",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				let writeError = null;
				try {
					if (op.op === "set") await credentials.set(credentialRef(ref), op.value);
					else await credentials.unset(credentialRef(ref));
				} catch {
					writeError = "unknown";
				}
				if (writeError !== null) {
					try { audit.finish(auditId, { result: "unknown", reasonCode: "host-error" }); } catch { /* keep pending */ }
					// 已写终态 unknown 审计一次；不再经 fail() 二次记录拒绝审计。
					return { status: 503, body: errorBody("outcome-unknown", { requestId: env.requestId, result: "unknown" }) };
				}
				// 写后回读配置映射与凭据状态（只读；不对新映射目标补写）
				let afterInfo = null;
				try { afterInfo = await credentials.describe(credentialRef(ref)); } catch { afterInfo = null; }
				const afterInfoValid = isPlainRecord(afterInfo) && typeof afterInfo.configured === "boolean";
				const configuredAfter = afterInfoValid ? (afterInfo.configured === true) : null;
				const afterSource = typeof afterInfo?.source === "string" ? afterInfo.source : "";
				let latestView = null;
				try {
					const back = readFreshView(settings, env.ns, dedicatedSet, writeSnapshot, context);
					if (!back.error) latestView = back.view;
				} catch { latestView = null; }
				const mappingReadFailed = latestView === null;
				let mappingChanged = false;
				if (latestView) {
					const afterField = findFieldByRawPath(latestView, rawPath);
					const afterInternal = afterField?.[HOST_SETTINGS_V2_INTERNAL_FIELD_META];
					const afterRef = typeof afterInternal?.ref === "string" ? afterInternal.ref : null;
					if (afterRef !== ref) mappingChanged = true;
				}
				const revisionAfter = Number.isInteger(latestView?.revision) ? latestView.revision : undefined;
				try {
					audit.finish(auditId, {
						result: "applied",
						...(Number.isInteger(revisionAfter) ? { revisionAfter } : {}),
					});
				} catch {
					// 已生效但审计终态失败：与 config secret 一致，返回 applied + refreshRequired，不伪报未执行。
					return {
						status: 503,
						body: errorBody("audit-unavailable", {
							requestId: env.requestId,
							result: "applied",
							refreshRequired: true,
						}),
					};
				}
				const fallbackRemaining = op.op === "unset" && configuredAfter === true && afterSource !== "file";
				return {
					status: 200,
					body: okBody({
						requestId: env.requestId,
						result: "applied",
						fieldId: op.fieldId,
						configured: configuredAfter,
						effect: evalRes.effect,
						...(Number.isInteger(revisionAfter) ? { revision: revisionAfter } : {}),
						...(mappingChanged ? { mappingChanged: true } : {}),
						...(mappingChanged || !afterInfoValid || mappingReadFailed ? { refreshRequired: true } : {}),
						...(evalRes.overriddenAmbient && op.op === "set" ? { overriddenAmbient: true } : {}),
						...(fallbackRemaining ? { fallbackRemaining: true } : {}),
					}),
				};
			};
			if (expectedChannel === "credential") {
				const ref = typeof preliminary.ref === "string" ? preliminary.ref : "";
				if (!ref) return fail({ status: 403, error: "policy-denied", fieldErrors: [{ fieldId: op.fieldId, code: "credential-ref-unresolved" }], result: "rejected", reasonCode: "policy-denied", auditFields: preliminary.auditFields, revisionBefore: env.expectedRevision });
				return withCredentialLock(sha256(ref), async () => {
					if (execute && secretRequestSeen()) {
						await auditRefusal({ fields: preliminary.auditFields, result: "rejected", reasonCode: "request-reused" });
						return { status: 409, body: errorBody("request-reused", { requestId: env.requestId }) };
					}
					// T11：锁内重新解析动态专页目录，不沿用锁外集合；目录失败/畸形 fail-closed。
					const lockedDedicated = await resolveLockedDedicatedSet(dedicatedSet);
					if (!lockedDedicated.ok) {
						await auditRefusal({ fields: preliminary.auditFields, result: "rejected", reasonCode: "capability-unavailable" });
						return { status: 503, body: errorBody("capability-unavailable", { requestId: env.requestId }) };
					}
					const lockDedicatedSet = lockedDedicated.set;
					// 锁内重读映射快照；映射变化/并发修改以 409 拒绝，绝不对新目标写
					writeSnapshot = createWriteSnapshot();
					fresh = readFreshView(settings, env.ns, lockDedicatedSet, writeSnapshot, context);
					if (fresh.error) {
						await auditRefusal({ fields: preliminary.auditFields, result: "rejected", reasonCode: fresh.error.body.error });
						return fresh.error;
					}
					conflict = viewConflict(fresh.view);
					if (conflict) {
						return fail({
							status: conflict.status, error: conflict.error, result: conflict.result, reasonCode: conflict.reasonCode,
							fieldErrors: conflict.status === 409 ? [{ fieldId: op.fieldId, code: "revision-conflict" }] : undefined,
							...(conflict.view && Number.isInteger(conflict.view.revision) ? { latestRevision: conflict.view.revision, revisionAfter: conflict.view.revision } : {}),
							...(conflict.error === "revision-conflict" || conflict.error === "epoch-changed" || conflict.error === "schema-changed" ? { view: conflict.view } : {}),
							auditFields: preliminary.auditFields, revisionBefore: env.expectedRevision,
						});
					}
					const lockedEval = await evaluateT10Target({
						settings, view: fresh.view, ns: env.ns, env, channel: expectedChannel,
						transport, dedicatedSet: lockDedicatedSet, writeSnapshot, context, stage: execute ? "execute" : "prepare",
					});
					if (lockedEval.error) {
						return fail({
							status: lockedEval.error.status, error: lockedEval.error.error, fieldErrors: lockedEval.error.fieldErrors,
							result: lockedEval.error.result, reasonCode: lockedEval.error.reasonCode,
							auditFields: lockedEval.auditFields, revisionBefore: env.expectedRevision,
						});
					}
					if (lockedEval.ref !== ref) {
						// 锁内重读的最终映射 ref 与取得锁时不一致：拒绝写（不向新目标/错误目标写入），提示刷新重试。
						return fail({
							status: 409, error: "schema-changed", result: "conflict", reasonCode: "mapping-changed",
							fieldErrors: [{ fieldId: op.fieldId, code: "credential-mapping-changed" }],
							latestRevision: Number.isInteger(fresh.view.revision) ? fresh.view.revision : undefined,
							view: fresh.view,
							auditFields: lockedEval.auditFields, revisionBefore: env.expectedRevision,
							revisionAfter: Number.isInteger(fresh.view.revision) ? fresh.view.revision : undefined,
						});
					}
					return finishCredential(lockedEval);
				});
			}
			// config secret：复用同一 namspace 锁内的 CAS mutate
			return withNsLock(env.ns, async () => {
				if (execute && secretRequestSeen()) {
					await auditRefusal({ fields: preliminary.auditFields, result: "rejected", reasonCode: "request-reused" });
					return { status: 409, body: errorBody("request-reused", { requestId: env.requestId }) };
				}
				const lockedDedicated = await resolveLockedDedicatedSet(dedicatedSet);
				if (!lockedDedicated.ok) {
					await auditRefusal({ fields: preliminary.auditFields, result: "rejected", reasonCode: "capability-unavailable" });
					return { status: 503, body: errorBody("capability-unavailable", { requestId: env.requestId }) };
				}
				const lockDedicatedSet = lockedDedicated.set;
				writeSnapshot = createWriteSnapshot();
				fresh = readFreshView(settings, env.ns, lockDedicatedSet, writeSnapshot, context);
				if (fresh.error) {
					await auditRefusal({ fields: preliminary.auditFields, result: "rejected", reasonCode: fresh.error.body.error });
					return fresh.error;
				}
				conflict = viewConflict(fresh.view);
				if (conflict) {
					return fail({
						status: conflict.status, error: conflict.error, result: conflict.result, reasonCode: conflict.reasonCode,
						fieldErrors: conflict.status === 409 ? [{ fieldId: op.fieldId, code: "revision-conflict" }] : undefined,
						...(conflict.view && Number.isInteger(conflict.view.revision) ? { latestRevision: conflict.view.revision, revisionAfter: conflict.view.revision } : {}),
						...(conflict.error === "revision-conflict" || conflict.error === "epoch-changed" || conflict.error === "schema-changed" ? { view: conflict.view } : {}),
						auditFields: preliminary.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				const evalRes = await evaluateT10Target({
					settings, view: fresh.view, ns: env.ns, env, channel: "secret",
					transport, dedicatedSet: lockDedicatedSet, writeSnapshot, context, stage: execute ? "execute" : "prepare",
				});
				if (evalRes.error) {
					return fail({
						status: evalRes.error.status, error: evalRes.error.error, fieldErrors: evalRes.error.fieldErrors,
						result: evalRes.error.result, reasonCode: evalRes.error.reasonCode,
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				if (!execute) {
					const prepared = prepareT10Ticket({ authContext, env, evalRes, channel: "secret", transport });
					return { status: 200, body: okBody({ ...prepared, revision: fresh.view.revision }) };
				}
				const ticket = tickets.get(env.ticket);
				const consumeAtMs = nowMs(now);
				const identities = [resolveWriteIdentity(env.ns, evalRes.field.path, op.op, writeSnapshot)];
				const mismatch = !ticket ||
					ticket.consumed === true ||
					ticket.expiresAtMs <= consumeAtMs ||
					ticket.authContext !== authContext ||
					ticket.epoch !== env.epoch ||
					ticket.policyVersion !== env.policyVersion ||
					ticket.ns !== env.ns ||
					ticket.expectedRevision !== env.expectedRevision ||
					ticket.channel !== env.channel ||
					ticket.requestId !== env.requestId ||
					ticket.opsDigest !== ticketOpsDigest(env.ops) ||
					ticket.digest !== ticketDigest({ ...env, ops: env.ops, identities });
				if (mismatch) {
					if (ticket && ticket.expiresAtMs <= consumeAtMs) tickets.delete(env.ticket);
					return fail({
						status: 403, error: "confirmation-required", result: "rejected", reasonCode: "confirmation-required",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				if (env.confirmation !== "strong") {
					return fail({
						status: 403, error: "confirmation-required", result: "rejected", reasonCode: "confirmation-required",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				if (!claimSecretRequest()) {
					return fail({
						status: 409, error: "request-reused", result: "rejected", reasonCode: "request-reused",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				ticket.consumed = true;
				tickets.delete(env.ticket);
				let auditId;
				try {
					const pending = audit.begin({
						ns: env.ns,
						fields: evalRes.auditFields,
						revisionBefore: env.expectedRevision,
						requestId: env.requestId,
						source: "mobile",
					});
					auditId = pending.id;
				} catch {
					return fail({
						status: 503, error: "audit-unavailable", result: "rejected", reasonCode: "audit-unavailable",
						auditFields: evalRes.auditFields, revisionBefore: env.expectedRevision,
					});
				}
				let mutateApplied = false;
				try {
					await settings.mutate(env.ns, op.op === "set"
						? [{ op: "set", path: evalRes.rawPath, value: op.value }]
						: [{ op: "unset", path: evalRes.rawPath }], env.expectedRevision);
					mutateApplied = true;
				} catch (error) {
					const isConflict = error?.code === "SETTINGS_CONFLICT" || error?.name === "SettingsConflictError";
					if (isConflict) {
						let latestView = null;
						try {
							const latest = readFreshView(settings, env.ns, dedicatedSet, writeSnapshot, context);
							if (!latest.error) latestView = latest.view;
						} catch { /* ignore */ }
						const latestRevision = Number.isInteger(latestView?.revision)
							? latestView.revision
							: (Number.isInteger(error?.actual) ? error.actual : undefined);
						try {
							audit.finish(auditId, {
								result: "conflict",
								reasonCode: "revision-conflict",
								...(Number.isInteger(latestRevision) ? { revisionAfter: latestRevision } : {}),
							});
						} catch { /* audit close; still conflict */ }
						return {
							status: 409,
							body: errorBody("revision-conflict", {
								requestId: env.requestId,
								...(Number.isInteger(latestRevision) ? { latestRevision } : {}),
								...(latestView ? { view: latestView } : {}),
							}),
						};
					}
					try { audit.finish(auditId, { result: "unknown", reasonCode: "host-error" }); } catch { /* keep pending */ }
					return { status: 503, body: errorBody("outcome-unknown", { requestId: env.requestId, result: "unknown" }) };
				}
				if (!mutateApplied) return { status: 503, body: errorBody("outcome-unknown", { requestId: env.requestId, result: "unknown" }) };
				let latestView = null;
				try {
					const back = readFreshView(settings, env.ns, dedicatedSet, writeSnapshot, context);
					if (!back.error) latestView = back.view;
				} catch { latestView = null; }
				const afterField = latestView ? findFieldByRawPath(latestView, evalRes.rawPath) : null;
				const configured = afterField ? (afterField.configured === true ? true : afterField.configured === false ? false : null) : null;
				const revisionAfter = Number.isInteger(latestView?.revision) ? latestView.revision : undefined;
				try {
					audit.finish(auditId, { result: "applied", ...(Number.isInteger(revisionAfter) ? { revisionAfter } : {}) });
				} catch {
					return {
						status: 503,
						body: errorBody("audit-unavailable", { requestId: env.requestId, result: "applied", refreshRequired: true }),
					};
				}
				return {
					status: 200,
					body: okBody({
						requestId: env.requestId,
						result: "applied",
						fieldId: op.fieldId,
						configured,
						effect: evalRes.effect,
						...(Number.isInteger(revisionAfter) ? { revision: revisionAfter } : {}),
						...(latestView ? {} : { refreshRequired: true }),
					}),
				};
			});
		};
		try {
			return await run();
		} catch {
			return { status: 503, body: errorBody("outcome-unknown", { requestId: env.requestId, result: "unknown" }) };
		}
	};

	// ── C2b：模型 API Key 只写替换/清除（独立 /dsh-settings/dedicated/v1/models/credential） ──
	/**
	 * 与 T10 相同的安全底线：安全传输门禁（默认拒绝 LAN 明文；仅既有显式 opt-in 可写）、
	 * 受管 credentials.describe/set/unset、受管 file 才可清除、全量共享引用 fail-closed、
	 * 一次性 60s 票 + strong 确认 + 请求 UUID 防重、只写一次、写后回读、异常 unknown 不重试。
	 * 官方 key 不调用 settings.mutate/CAS；expectedRevision 仅用于目标映射新鲜度证明，不是凭据 CAS。
	 */
	const modelCredentialWrite = async ({
		settings: settingsArg,
		authContext,
		body,
		mutate = false,
		transport,
		dedicatedNamespaces,
		context,
	}) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseModelCredentialEnvelope(body, { mutate });
		const auditFallback = (action) => [{ pathTemplate: "apiKeyEnv", action: action === "unsetKey" ? "unset" : "set" }];
		if (parsed.malformed) {
			if (mutate) {
				await recordRefusal({ requestId: body?.requestId, ns: "unknown", fields: auditFallback(body?.action), result: "rejected", reasonCode: "malformed", source: "mobileDedicated" });
			}
			return { status: 400, body: dedicatedErrorBody("malformed", { requestId: parsed.requestId }) };
		}
		if (parsed.validation) {
			if (mutate) {
				await recordRefusal({ requestId: parsed.requestId, ns: "unknown", fields: auditFallback(body?.action), result: "validation-failed", reasonCode: "validation", source: "mobileDedicated" });
			}
			return { status: 422, body: dedicatedErrorBody("validation", { requestId: parsed.requestId, fieldErrors: parsed.validation }) };
		}
		const env = parsed.envelope;
		const previewClaims = readDedicatedTarget(env.targetId)?.claims;
		const previewRule = previewClaims && typeof previewClaims.ns === "string" ? modelRuleForNs(previewClaims.ns) : null;
		const auditFieldsFor = (claims) => {
			const rule = claims && typeof claims.ns === "string" ? modelRuleForNs(claims.ns) : null;
			const base = rule ? [...rule.profilePath] : [];
			const field = rule?.credential?.field ?? "apiKeyEnv";
			return [{ pathTemplate: [...base, field], action: env.action === "setKey" ? "set" : "unset" }];
		};
		let defaultAuditFields = auditFieldsFor(previewClaims);
		if (!previewRule) defaultAuditFields = auditFallback(env.action);
		const dedupeKey = `${sha256(String(authContext ?? ""))}:credential:${env.epoch}:${env.requestId}`;
		let recordEntry = null;
		const payloadHash = mutate && env.action === "setKey" ? sha256(env.payload.value) : "";
		const intentHash = hmacHex(processSecret, JSON.stringify({
			credential: true, action: env.action, targetId: env.targetId,
			expectedRevision: env.expectedRevision, payloadHash,
		}));
		const finish = (status, responseBody, { keep = false } = {}) => {
			if (mutate && recordEntry) {
				if (keep) {
					recordEntry.status = "done";
					recordEntry.atMs = nowMs(now);
					recordEntry.summary = {
						status,
						body: status >= 200 && status < 300
							? {
								result: responseBody.result ?? "applied",
								...(Object.hasOwn(responseBody, "configured") ? { configured: responseBody.configured } : {}),
								...(typeof responseBody.effect === "string" ? { effect: responseBody.effect } : {}),
								...(responseBody.overriddenAmbient === true ? { overriddenAmbient: true } : {}),
								...(responseBody.fallbackRemaining === true ? { fallbackRemaining: true } : {}),
							}
							: {
								error: responseBody.error,
								...(responseBody.result ? { result: responseBody.result } : {}),
								...(Array.isArray(responseBody.fieldErrors) ? { fieldErrors: responseBody.fieldErrors } : {}),
							},
					};
				} else {
					requests.delete(dedupeKey);
				}
			}
			return { status, body: responseBody };
		};
		const reject = async (status, error, { fieldErrors, view, reasonResult = "rejected", reasonCode, keep = false, revisionBefore } = {}) => {
			// 与 A2/T10 一致：无票预检拒绝不写审计；只有带票提交（mutate）的拒绝才审计。
			if (mutate) {
				await recordRefusal({
					requestId: env.requestId,
					ns: "unknown",
					fields: defaultAuditFields,
					result: reasonResult,
					reasonCode: reasonCode ?? error,
					...(Number.isInteger(revisionBefore) ? { revisionBefore } : {}),
					source: "mobileDedicated",
				});
			}
			return finish(status, dedicatedErrorBody(error, {
				requestId: env.requestId,
				...(Array.isArray(fieldErrors) ? { fieldErrors } : {}),
				...(view ? { view } : {}),
			}), { keep });
		};
		if (mutate) {
			const atMs = nowMs(now);
			pruneRequests(atMs);
			const existing = requests.get(dedupeKey);
			if (existing) {
				if (existing.intentHash !== intentHash) {
					await recordRefusal({ requestId: env.requestId, ns: "unknown", fields: defaultAuditFields, result: "rejected", reasonCode: "request-reused", source: "mobileDedicated" });
					return { status: 409, body: dedicatedErrorBody("request-reused", { requestId: env.requestId }) };
				}
				if (existing.status === "in-progress") return { status: 409, body: dedicatedErrorBody("in-progress", { requestId: env.requestId }) };
				return replayDedicatedSummary(existing.summary, env.requestId);
			}
			recordEntry = { intentHash, status: "in-progress", atMs };
			requests.set(dedupeKey, recordEntry);
		}
		// 早期 gate / 版本 / 目标证明
		const gate = dedicatedWriteGate(settings);
		if (!gate.available) {
			const error = gate.reason === "audit-unavailable" ? "audit-unavailable" : "capability-unavailable";
			return reject(503, error, { keep: false });
		}
		if (env.epoch !== dedicatedEpoch) return reject(409, "epoch-changed", { reasonResult: "conflict", keep: false });
		if (env.policyVersion !== DEDICATED_SETTINGS_POLICY_VERSION) return reject(409, "schema-changed", { reasonResult: "conflict", keep: false });
		const storedTarget = readDedicatedTarget(env.targetId);
		const claims = storedTarget?.claims;
		if (!storedTarget || !claims || !verifyDedicatedClaims(claims, { domain: "models", authContext }) || claims.kind !== "provider") {
			return reject(409, "target-changed", { reasonResult: "conflict", keep: false });
		}
		defaultAuditFields = auditFieldsFor(claims);
		const ruleForRef = typeof claims.ns === "string" ? modelRuleForNs(claims.ns) : null;
		if (!ruleForRef || typeof claims.provider !== "string" || claims.ruleId !== ruleForRef.id || !ruleForRef.credential) {
			return reject(409, "target-changed", { reasonResult: "conflict", keep: false });
		}
		const expectedRef = isCustomProviderId(claims.provider)
			? deriveCustomCredentialRef(claims.provider)
			: ruleForRef.credential.mode === "fixed"
				? ruleForRef.credential.ref
				: deriveModelCredentialRef(claims.provider);
		if (typeof expectedRef !== "string" || !SAFE_MODEL_CREDENTIAL_REF.test(expectedRef)) {
			return reject(409, "target-changed", { reasonResult: "conflict", keep: false });
		}
		const refDigest = sha256(expectedRef);
		const dedicatedSet = new Set(Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []);
		return withCredentialLock(sha256(expectedRef), async () => {
			const lockedDedicated = await resolveLockedDedicatedSet(dedicatedSet);
			if (!lockedDedicated.ok) return reject(503, "capability-unavailable", { keep: false });
			const lockDedicatedSet = lockedDedicated.set;
			const snapshot = createWriteSnapshot();
			const resolved = await resolveFreshDedicatedTarget({ settings, authContext, domain: "models", claims, snapshot });
			if (!resolved.ok) return reject(resolved.status, resolved.error, { view: resolved.target, reasonResult: resolved.status === 409 ? "conflict" : "rejected", keep: false });
			const freshRevision = resolved.internal.revision;
			if (freshRevision !== env.expectedRevision) {
				return reject(409, "revision-conflict", { view: resolved.target, reasonResult: "conflict", keep: false, revisionBefore: env.expectedRevision });
			}
			if (resolved.internal.bindingDigest !== storedTarget.bindingDigest) {
				return reject(409, "target-changed", { view: resolved.target, reasonResult: "conflict", keep: false, revisionBefore: env.expectedRevision });
			}
			const credential = resolved.internal.credential;
			if (!credential || credential.eligible !== true || credential.ref !== expectedRef) {
				return reject(403, credential?.reason || "credential-provider-unverified", { keep: false });
			}
			if (credential.needsBinding) {
				return reject(422, "validation", {
					fieldErrors: [{ field: "key", code: "credential-ref-missing" }],
					view: resolved.target,
					keep: false,
				});
			}
			const capability = credentialWriteCapability(settings, { transport });
			if (!capability.available) {
				if (capability.reason === "insecure-transport") return reject(403, "insecure-transport", { keep: false });
				return reject(503, "capability-unavailable", { keep: false });
			}
			const usage = discoverModelCredentialConsumers({
				settings, rows: readDedicatedRows(settings), rule: resolved.internal.rule, provider: resolved.internal.provider,
				profilePath: resolved.internal.profilePath, credential, snapshot, context, dedicatedSet: lockDedicatedSet,
			});
			if (!usage.ok) return reject(403, "credential-shared-unconfirmed", { keep: false });
			if (usage.unverified) return reject(403, "credential-shared-ref", { keep: false });
			const sharedBuiltinConsumers = usage.builtinCount;
			const sharedBuiltinKinds = [...usage.builtinKinds];
			const sharedFields = sharedBuiltinConsumers > 0 ? { sharedBuiltinConsumers, sharedBuiltinKinds } : {};
			const credentials = credentialService();
			if (!credentials) return reject(503, "capability-unavailable", { keep: false });
			let info;
			try { info = await credentials.describe(credentialRef(expectedRef)); } catch {
				return reject(503, "credentials-unavailable", { keep: false });
			}
			const parsedInfo = parseCredentialDescribe(info);
			if (!parsedInfo.ok) {
				if (parsedInfo.reason === "credential-source-unknown") return reject(403, "credential-source-unknown", { keep: false });
				return reject(503, "credential-state-unknown", { keep: false });
			}
			const configured = parsedInfo.configured;
			const writable = parsedInfo.writable;
			const source = parsedInfo.source;
			const customCredential = isCustomProviderId(resolved.internal.provider);
			if (customCredential && source !== "file" && (configured || source !== "")) {
				return reject(403, "credential-ambient-present", { keep: false });
			}
			if (!writable) return reject(403, "credential-not-writable", { keep: false });
			if ((configured || source !== "") && !knownCredentialSources.has(source)) return reject(403, "credential-source-unknown", { keep: false });
			if (env.action === "unsetKey" && (!configured || source !== "file")) return reject(403, "credential-not-managed", { keep: false });
			const overriddenAmbient = env.action === "setKey" && configured && source !== "file";
			const riskReasons = [];
			if (env.action === "setKey") {
				riskReasons.push("credential-replaced");
				if (overriddenAmbient) riskReasons.push("credential-ambient-overridden");
			} else {
				riskReasons.push("credential-removed");
			}
			if (customCredential) riskReasons.push("custom-provider-credential");
			if (sharedBuiltinConsumers > 0) riskReasons.push("shared-builtin-credential");
			if (capability.optedIn && !capability.secure) riskReasons.push("insecure-transport");
			const sourceClass = configured ? (source || "unknown") : (source ? source : "missing");
			const riskDigest = sha256(JSON.stringify({
				riskReasons,
				configured,
				source: sourceClass,
				sharedBuiltinConsumers,
				sharedBuiltinKinds: [...sharedBuiltinKinds].sort(),
			}));
			if (!mutate) {
				const atMs = nowMs(now);
				pruneTickets(atMs);
				const ticketToken = crypto.randomBytes(32).toString("base64url");
				const expiresAtMs = atMs + writePolicy.ticketTtlMs;
				const digest = hmacHex(processSecret, JSON.stringify({
					credential: true, action: env.action, authContext, epoch: env.epoch, policyVersion: env.policyVersion,
					targetId: env.targetId, expectedRevision: env.expectedRevision, requestId: env.requestId,
					bindingDigest: resolved.internal.bindingDigest, refDigest, riskDigest,
				}));
				tickets.set(ticketToken, {
					token: ticketToken, expiresAtMs, dedicated: true, credential: true, domain: "models",
					authContext, epoch: env.epoch, policyVersion: env.policyVersion, targetId: env.targetId,
					expectedRevision: env.expectedRevision, requestId: env.requestId, action: env.action,
					bindingDigest: resolved.internal.bindingDigest, refDigest, riskDigest, digest,
					requiredConfirmation: "strong", riskReasons, consumed: false,
				});
				pruneTickets(nowMs(now));
				return {
					status: 200,
					body: {
						ok: true,
						protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
						requestId: env.requestId,
						ticket: ticketToken,
						expiresAt: isoOf(expiresAtMs),
						requiredConfirmation: "strong",
						confirmationRequired: true,
						riskReasons,
						action: env.action,
						...sharedFields,
						credential: {
							state: configured ? "configured" : "missing",
							effect: env.action === "setKey" ? "replaced" : "managedRemoved",
						},
					},
				};
			}
			const ticket = tickets.get(env.ticket);
			const nowAt = nowMs(now);
			if (ticket && ticket.expiresAtMs <= nowAt) {
				if (ticket.dedicated === true && ticket.requestId === env.requestId) tickets.delete(env.ticket);
				return reject(409, "ticket-expired", { reasonResult: "rejected", keep: false });
			}
			const expectedDigest = hmacHex(processSecret, JSON.stringify({
				credential: true, action: env.action, authContext, epoch: env.epoch, policyVersion: env.policyVersion,
				targetId: env.targetId, expectedRevision: env.expectedRevision, requestId: env.requestId,
				bindingDigest: resolved.internal.bindingDigest, refDigest, riskDigest,
			}));
			const ticketMatches = Boolean(
				ticket && ticket.credential === true && ticket.dedicated === true && ticket.domain === "models"
				&& ticket.consumed !== true && ticket.authContext === authContext && ticket.epoch === env.epoch
				&& ticket.policyVersion === env.policyVersion && ticket.targetId === env.targetId
				&& ticket.expectedRevision === env.expectedRevision && ticket.requestId === env.requestId
				&& ticket.action === env.action && ticket.bindingDigest === resolved.internal.bindingDigest
				&& ticket.refDigest === refDigest && ticket.riskDigest === riskDigest && ticket.digest === expectedDigest,
			);
			if (!ticketMatches || env.confirmation !== "strong") {
				return reject(403, "confirmation-required", { keep: false });
			}
			ticket.consumed = true;
			tickets.delete(env.ticket);
			let auditId;
			try {
				const pending = audit.begin({
					ns: resolved.internal.ns,
					fields: defaultAuditFields,
					revisionBefore: env.expectedRevision,
					requestId: env.requestId,
					source: "mobileDedicated",
				});
				auditId = pending.id;
			} catch {
				return reject(503, "audit-unavailable", { keep: false });
			}
			let writeFailed = false;
			try {
				if (env.action === "setKey") await credentials.set(credentialRef(expectedRef), env.payload.value);
				else await credentials.unset(credentialRef(expectedRef));
			} catch {
				writeFailed = true;
			}
			if (writeFailed) {
				try { audit.finish(auditId, { result: "unknown", reasonCode: "host-error" }); } catch { /* keep pending */ }
				return finish(503, dedicatedErrorBody("outcome-unknown", { requestId: env.requestId, result: "unknown" }), { keep: true });
			}
			let afterInfo = null;
			try { afterInfo = await credentials.describe(credentialRef(expectedRef)); } catch { afterInfo = null; }
			const afterParsed = parseCredentialDescribe(afterInfo);
			const afterInfoValid = afterParsed.ok;
			const configuredAfter = afterParsed.ok ? afterParsed.configured : null;
			const afterSourceKnown = afterParsed.ok && knownCredentialSources.has(afterParsed.source);
			const effect = env.action === "setKey" ? "replaced" : "managedRemoved";
			// 仅已知来源枚举可断言 ambient 回落；未知来源只给 refreshRequired/未知，不宣称环境回退。
			const fallbackRemaining = env.action === "unsetKey" && afterParsed.ok && afterParsed.configured === true && afterSourceKnown && afterParsed.source !== "file";
			const readbackUncertain = !afterParsed.ok || (afterParsed.configured === true && !afterSourceKnown);
			let mappingChanged = false;
			let afterResolved = null;
			try { afterResolved = await resolveFreshDedicatedTarget({ settings, authContext, domain: "models", claims, snapshot: createWriteSnapshot() }); } catch { afterResolved = null; }
			if (!afterResolved || !afterResolved.ok) mappingChanged = true;
			else if (afterResolved.internal.bindingDigest !== storedTarget.bindingDigest || afterResolved.internal.revision !== freshRevision) mappingChanged = true;
			try {
				audit.finish(auditId, { result: "applied", ...(Number.isInteger(freshRevision) ? { revisionAfter: freshRevision } : {}) });
			} catch {
				return finish(503, dedicatedErrorBody("audit-unavailable", { requestId: env.requestId, result: "applied", refreshRequired: true }), { keep: true });
			}
			return finish(200, {
				ok: true,
				protocol: DEDICATED_SETTINGS_PROTOCOL_VERSION,
				requestId: env.requestId,
				result: "applied",
				configured: configuredAfter,
				effect,
				...sharedFields,
				...(env.action === "setKey" && overriddenAmbient ? { overriddenAmbient: true } : {}),
				...(fallbackRemaining ? { fallbackRemaining: true } : {}),
				...(mappingChanged || !afterInfoValid || readbackUncertain ? { refreshRequired: true } : {}),
			}, { keep: true });
		});
	};

	return {
		writePolicy,
		writeCapability,
		secretWriteCapability,
		credentialWriteCapability,
		createWriteSnapshot,
		authorizeField,
		trustedNamespace,
		prepare,
		mutate,
		secretWrite,
		modelCredentialWrite,
		readDedicatedCatalogCandidates,
		enrichCredentialView,
		recordRefusal,
		readDedicatedModels,
		readDedicatedAgentPresets,
		readDedicatedOfficialCards,
		prepareDedicated,
		mutateDedicated,
	};
}
