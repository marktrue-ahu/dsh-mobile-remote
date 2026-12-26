// #264 A2（#259 最小协议）：模型列表编辑与 Agent 默认预设的专用页面安全写入辅助。
//
// 仅承载纯策略/校验/差异计算与不透明目标句柄；锁、票据、请求防重、CAS、审计与鉴权
// 仍在 host-settings-write.js / lib/index.js 的共享安全内核内复用（不复制另一套锁）。
// 范围：模型列表 add/edit/delete（仅 id/可选显示名，按路径定点写，保留隐藏兄弟与
// 未知属性）；Agent 默认 selectedDefault 与权限默认 permission.defaultPreset 分开目标/
// 动作/审计；官方插件卡片仅 trust policy 已登记标量字段（逐字段单 ns）；Creator 仅按
// 能力给出入口。baseURL、API Key、添加/删除 provider、模型发现、任意 ref 均不开放。
import crypto from "node:crypto";
import { isIP } from "node:net";

export const DEDICATED_SETTINGS_PROTOCOL_VERSION = 1;
export const DEDICATED_SETTINGS_POLICY_VERSION = 1;
export const DEDICATED_SETTINGS_LIMITS = Object.freeze({
	maxModels: 100,
	modelIdMaxLength: 120,
	modelNameMaxLength: 120,
	modelBaseUrlMaxLength: 512,
	maxBodyBytes: 65536,
	maxOps: 256,
});

/** 模型列表编辑的可信 provider 证明表（来源 bundle + 包 + entry + 目录地址 + 路径模板）。 */
export const DEDICATED_MODEL_PROVIDER_POLICY = Object.freeze({
	version: 1,
	entries: Object.freeze([
		Object.freeze({
			id: "deepseek-api-key/llm-deepseek",
			provider: "deepseek-official",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-llm-deepseek-api-key",
			entryId: "llm-deepseek",
			ns: "llm-deepseek",
			profilePath: Object.freeze([]),
			modelPath: Object.freeze(["models"]),
			auditModelPath: Object.freeze(["models"]),
			inheritsCatalogWhenEmpty: false,
			builtin: true,
			allowCustom: false,
			defaultBaseURL: "https://api.deepseek.com/anthropic",
			reasoningKey: "reasoningEffort",
			reasoningChoices: Object.freeze(["off", "low", "high", "max"]),
		}),
		Object.freeze({
			id: "pi-ai/llm-pi-ai",
			provider: "*",
			source: "@deepseek-ai/dsh-base",
			packageName: "@deepseek-ai/dsh-llm-pi-ai",
			entryId: "llm-pi-ai",
			ns: "llm-pi-ai",
			profilePath: Object.freeze(["providers", "*"]),
			modelPath: Object.freeze(["providers", "*", "models"]),
			auditModelPath: Object.freeze(["providers", "*", "models"]),
			inheritsCatalogWhenEmpty: true,
			builtin: false,
			allowCustom: true,
			defaultBaseURL: "",
			reasoningKey: "reasoning",
			reasoningChoices: Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh"]),
		}),
	]),
});

/** Agent 默认预设的可信入口证明（只做 agent-preset-registry.selectedDefault）。 */
export const DEDICATED_AGENT_DEFAULT_POLICY = Object.freeze({
	version: 1,
	entry: Object.freeze({
		id: "agent-preset-registry/selectedDefault",
		source: "@deepseek-ai/dsh-base",
		packageName: "@deepseek-ai/dsh-agent-preset-registry",
		entryId: "agent-preset-registry",
		ns: "agent-preset-registry",
		path: Object.freeze(["selectedDefault"]),
		action: "setAgentDefault",
	}),
});

/** 权限默认预设的可信入口证明（只做 permission.defaultPreset；与 Agent 默认完全分开）。 */
export const DEDICATED_PERMISSION_DEFAULT_POLICY = Object.freeze({
	version: 1,
	entry: Object.freeze({
		id: "permission/defaultPreset",
		source: "@deepseek-ai/dsh-base",
		packageName: "@deepseek-ai/dsh-permission-presets",
		entryId: "permission",
		ns: "permission",
		path: Object.freeze(["defaultPreset"]),
		action: "setPermissionDefault",
	}),
});

/**
 * C1 官方插件卡片可写字段白名单：仅复用 HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY 已登记条目，
 * 每个字段一次最小安全动作，不跨 namespace、不接受客户端 ns/path/ref。
 * Shell（bash-sandbox/pwsh-sandbox）与 Session Log 无已证明策略/安全字段，保持只读。
 */
export const DEDICATED_OFFICIAL_CARD_FIELDS = Object.freeze([
	Object.freeze({ cardId: "subagent", key: "maxDepth", ns: "subagent", path: Object.freeze(["maxDepth"]), kind: "number", min: 0, max: 64, label: "最大层级", labelEn: "Max depth" }),
	Object.freeze({ cardId: "subagent", key: "maxActiveSubagents", ns: "subagent", path: Object.freeze(["maxActiveSubagents"]), kind: "number", min: 1, max: 64, label: "最大并发子代理", labelEn: "Max active subagents" }),
	Object.freeze({ cardId: "web-search", key: "model", ns: "web-search-deepseek", path: Object.freeze(["model"]), kind: "string", label: "搜索模型", labelEn: "Search model" }),
	Object.freeze({ cardId: "web-search", key: "maxTokens", ns: "web-search-deepseek", path: Object.freeze(["maxTokens"]), kind: "number", min: 1, max: 1_000_000, label: "回复 token 上限", labelEn: "Max reply tokens" }),
	Object.freeze({ cardId: "agent-loop", key: "maxParallelToolCalls", ns: "agent-loop", path: Object.freeze(["maxParallelToolCalls"]), kind: "number", min: 1, max: 64, label: "最大并行工具调用", labelEn: "Max parallel tool calls" }),
	Object.freeze({ cardId: "action-cards", key: "enabled", ns: "action-cards", path: Object.freeze(["enabled"]), kind: "boolean", label: "启用交互卡片", labelEn: "Enable action cards" }),
]);

/** 校验官方卡片字段值（标量、类型与范围/模型 ID 形状）；无 unset。 */
export const validateOfficialCardValue = (field, value) => {
	if (!isPlainRecord(field)) return { ok: false, code: "not-writable" };
	if (field.kind === "boolean") {
		return typeof value === "boolean" ? { ok: true, value } : { ok: false, code: "invalid-type" };
	}
	if (field.kind === "number") {
		if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, code: "invalid-type" };
		if (!Number.isSafeInteger(value)) return { ok: false, code: "invalid-value" };
		if (Number.isInteger(field.min) && value < field.min) return { ok: false, code: "out-of-range" };
		if (Number.isInteger(field.max) && value > field.max) return { ok: false, code: "out-of-range" };
		return { ok: true, value };
	}
	if (field.kind === "string") {
		if (typeof value !== "string") return { ok: false, code: "invalid-type" };
		if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, code: "invalid-value" };
		const trimmed = value.trim();
		if (trimmed === "" || trimmed !== value) return { ok: false, code: "invalid-value" };
		// 搜索模型 ID：沿用安全模型 ID 形状（长度 ≤120，不允许空白/路径穿越/URL）。
		if (field.ns === "web-search-deepseek" && field.key === "model") {
			if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) || value.includes("..") || /(^|\/)\.\.(\/|$)/.test(value)) {
				return { ok: false, code: "invalid-value" };
			}
			return SAFE_MODEL_ID.test(value) ? { ok: true, value } : { ok: false, code: "invalid-value" };
		}
		return value.length <= 128 ? { ok: true, value } : { ok: false, code: "too-long" };
	}
	return { ok: false, code: "not-writable" };
};

export const findOfficialCardField = (cardId, key) => DEDICATED_OFFICIAL_CARD_FIELDS.find((field) => field.cardId === cardId && field.key === key) ?? null;

const SAFE_PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/;
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,119}$/;
const SAFE_CHOICE_ID = /^[A-Za-z0-9][A-Za-z0-9._@:/-]{0,127}$/;
const SAFE_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_ACTION = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

const isPlainRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const safeText = (value, max) => {
	if (typeof value !== "string") return "";
	const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
	return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
};
export const dedicatedSafeText = safeText;

export const safeModelId = (value) => typeof value === "string" && SAFE_MODEL_ID.test(value);
export const safeChoiceId = (value) => typeof value === "string" && SAFE_CHOICE_ID.test(value) && !value.includes("..");
export const safeProviderId = (value) => typeof value === "string" && SAFE_PROVIDER_ID.test(value);

/**
 * 权限错误分类（Agent 预设服务/远程列表）：code/name/message/status 任一体现 owner-only、
 * forbidden、unauthorized、permission-denied、access-denied、not-authorized 或 401/403 → 403。
 */
export const isDedicatedPermissionError = (error) => {
	const parts = [];
	const seen = new Set();
	const collect = (err, depth) => {
		if (!err || typeof err !== "object" || depth > 4 || seen.has(err)) return;
		seen.add(err);
		for (const key of ["code", "name", "message", "status", "statusCode"]) {
			let value;
			try { value = err[key]; } catch { value = undefined; }
			if (typeof value === "string" && value.trim() !== "") parts.push(value.trim());
			else if (typeof value === "number" && Number.isFinite(value)) parts.push(String(value));
		}
		for (const key of ["cause", "error", "inner", "details"]) {
			let nested;
			try { nested = err[key]; } catch { nested = undefined; }
			if (nested && typeof nested === "object") collect(nested, depth + 1);
		}
	};
	collect(error, 0);
	const text = parts.join(" ").toLowerCase();
	if (/(owner[-_/ ]?(required|only)|forbidden|unauthori[sz]ed|permission[-_/ ]?denied|access[-_/ ]?denied|not[-_/ ]?authori[sz]ed|access\s*[/_]\s*denied)/.test(text)) return true;
	const statuses = [...text.matchAll(/\b(401|403)\b/g)].map((match) => Number(match[1]));
	if (statuses.includes(401) || statuses.includes(403)) return true;
	return false;
};

/** 根据目录项匹配可信 provider 策略；返回带解析路径规则的匹配或 null。 */
export const matchDedicatedModelProvider = (directoryEntry) => {
	if (!isPlainRecord(directoryEntry)) return null;
	const provider = directoryEntry.provider;
	const ns = directoryEntry.settingsNs;
	const rawPath = Array.isArray(directoryEntry.settingsPath) ? directoryEntry.settingsPath : [];
	if (!safeProviderId(provider) || typeof ns !== "string" || ns === "") return null;
	for (const rule of DEDICATED_MODEL_PROVIDER_POLICY.entries) {
		if (rule.provider !== "*" && rule.provider !== provider) continue;
		if (rule.ns !== ns) continue;
		const expectedPath = rule.profilePath.map((segment) => segment === "*" ? provider : segment);
		if (rawPath.length !== expectedPath.length) continue;
		if (!rawPath.every((segment, index) => segment === expectedPath[index])) continue;
		const modelPath = rule.modelPath.map((segment) => segment === "*" ? provider : segment);
		const auditModelPath = [...rule.auditModelPath];
		return { rule, provider, ns, profilePath: expectedPath, modelPath, auditModelPath };
	}
	return null;
};

const normalizeName = (value) => {
	if (typeof value !== "string") return { ok: false, code: "invalid-type" };
	if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, code: "invalid-value" };
	const trimmed = value.trim();
	if (trimmed === "") return { ok: false, code: "invalid-value" };
	if (trimmed.length > DEDICATED_SETTINGS_LIMITS.modelNameMaxLength) return { ok: false, code: "too-long" };
	return { ok: true, value: trimmed };
};

/** 校验客户端提交的最终模型列表；只接受 `{id, name?}`，拒绝未知键/重复/超长/空。 */
export const validateDesiredModels = (raw) => {
	if (!Array.isArray(raw)) return { ok: false, fieldErrors: [{ field: "models", code: "invalid-type" }] };
	if (raw.length === 0) return { ok: false, fieldErrors: [{ field: "models", code: "too-few" }] };
	if (raw.length > DEDICATED_SETTINGS_LIMITS.maxModels) return { ok: false, fieldErrors: [{ field: "models", code: "too-many" }] };
	const seen = new Set();
	const models = [];
	const fieldErrors = [];
	for (let index = 0; index < raw.length; index += 1) {
		const item = raw[index];
		const field = `models[${index}]`;
		if (!isPlainRecord(item)) { fieldErrors.push({ field, code: "invalid-type" }); continue; }
		const keys = Object.keys(item);
		if (keys.some((key) => key !== "id" && key !== "name")) { fieldErrors.push({ field, code: "unknown-field" }); continue; }
		if (!safeModelId(item.id)) { fieldErrors.push({ field, code: "invalid-id" }); continue; }
		if (seen.has(item.id)) { fieldErrors.push({ field, code: "duplicate-id" }); continue; }
		seen.add(item.id);
		const model = { id: item.id };
		if (Object.hasOwn(item, "name") && item.name !== undefined) {
			const checked = normalizeName(item.name);
			if (!checked.ok) { fieldErrors.push({ field, code: checked.code }); continue; }
			model.name = checked.value;
		}
		models.push(model);
	}
	if (fieldErrors.length > 0) return { ok: false, fieldErrors };
	return { ok: true, models };
};

const readAtPath = (root, path) => {
	let current = root;
	for (const segment of path) {
		if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
		if (!Object.hasOwn(current, segment)) return undefined;
		current = current[segment];
	}
	return current;
};

/** 提取当前有效模型列表；任何畸形/重复/超长/无效 id 都 fail-closed 返回 null（只读）。 */
export const extractCurrentModels = (raw) => {
	if (!Array.isArray(raw)) return null;
	if (raw.length > DEDICATED_SETTINGS_LIMITS.maxModels) return null;
	const seen = new Set();
	const models = [];
	for (const item of raw) {
		if (!isPlainRecord(item) || !safeModelId(item.id) || seen.has(item.id)) return null;
		seen.add(item.id);
		const model = { id: item.id };
		if (Object.hasOwn(item, "name") && item.name !== undefined) {
			if (typeof item.name !== "string") return null;
			if (/[\u0000-\u001f\u007f]/.test(item.name) || item.name.length > DEDICATED_SETTINGS_LIMITS.modelNameMaxLength) return null;
			const trimmed = item.name.trim();
			if (trimmed === "") return null;
			model.name = trimmed;
		}
		models.push(model);
	}
	return models;
};

/** 对外的安全模型投影：只给 id/可选 name，不复制其它属性。 */
export const modelViewsOf = (raw) => {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const item of raw.slice(0, DEDICATED_SETTINGS_LIMITS.maxModels)) {
		if (!isPlainRecord(item) || !safeModelId(item.id)) continue;
		const name = typeof item.name === "string" ? safeText(item.name, DEDICATED_SETTINGS_LIMITS.modelNameMaxLength) : "";
		out.push({ id: item.id, ...(name ? { name } : {}) });
	}
	return out;
};

export const modelsAtPath = (rowValue, modelPath) => readAtPath(rowValue, modelPath);
export const profileAtPath = (rowValue, profilePath) => readAtPath(rowValue, profilePath);

/**
 * 计算定点 commands：只改 `models` 数组元素的目标子路径（name）或删/加元素；
 * 现有条目绝不整对象覆盖，未提及字段与隐藏兄弟保持原样。不支持重排（新模型只能追加在末尾）。
 * 返回 hostOps（顺序执行）、审计字段（静态模板，动态下标折成 *）、脱敏 diff。
 */
export const buildModelEditPlan = ({ currentModels, modelPath, auditModelPath, desiredModels }) => {
	if (!Array.isArray(currentModels)) return { ok: false, reason: "models-unavailable" };
	const currentIds = currentModels.map((model) => model.id);
	const desiredIds = desiredModels.map((model) => model.id);
	const currentIdSet = new Set(currentIds);
	const desiredIdSet = new Set(desiredIds);
	const kept = currentIds.filter((id) => desiredIdSet.has(id));
	const desiredKept = desiredIds.filter((id) => currentIdSet.has(id));
	if (kept.length !== desiredKept.length || kept.some((id, index) => id !== desiredKept[index])) {
		return { ok: false, reason: "order-unsupported" };
	}
	const keptSequence = desiredIds.filter((id) => currentIdSet.has(id));
	const addedSequence = desiredIds.filter((id) => !currentIdSet.has(id));
	if (keptSequence.some((id, index) => id !== kept[index])) return { ok: false, reason: "order-unsupported" };
	// 现有模型保持相对顺序；新模型只能在末尾追加，最终列表才与请求完全一致。
	if (JSON.stringify([...keptSequence, ...addedSequence]) !== JSON.stringify(desiredIds)) {
		return { ok: false, reason: "order-unsupported" };
	}
	// 新模型只能追加在末尾（不提供数组重排）；现有模型之后若又出现新模型则拒绝。
	let seenAdded = false;
	for (const id of desiredIds) {
		if (currentIdSet.has(id)) {
			if (seenAdded) return { ok: false, reason: "order-unsupported" };
		} else {
			seenAdded = true;
		}
	}
	const desiredById = new Map(desiredModels.map((model) => [model.id, model]));
	const currentById = new Map(currentModels.map((model) => [model.id, model]));
	const ops = [];
	const auditFields = [];
	const diff = [];
	const templateBase = Array.isArray(auditModelPath) && auditModelPath.length > 0 ? auditModelPath : modelPath;
	const nameTemplate = [...templateBase, "*", "name"];
	const elementTemplate = [...templateBase, "*"];
	// 先改现有条目的 name（仍使用原始下标，尚未删元素）。
	for (let index = 0; index < currentModels.length; index += 1) {
		const current = currentModels[index];
		const desired = desiredById.get(current.id);
		if (!desired) continue;
		const before = typeof current.name === "string" ? current.name : undefined;
		const after = typeof desired.name === "string" ? desired.name : undefined;
		if (before === after) continue;
		const path = [...modelPath, String(index), "name"];
		if (after === undefined) {
			ops.push({ op: "unset", path });
			auditFields.push({ pathTemplate: nameTemplate, action: "unset" });
			diff.push({ kind: "edit", id: current.id, before: before ?? "", after: "", inherit: true });
		} else {
			ops.push({ op: "set", path, value: after });
			auditFields.push({ pathTemplate: nameTemplate, action: "set" });
			diff.push({ kind: "edit", id: current.id, before: before ?? "", after });
		}
	}
	// 删除：按下标倒序，避免位移；每项只删自己的元素。
	const removeIndexes = [];
	for (let index = 0; index < currentModels.length; index += 1) {
		if (!desiredIdSet.has(currentModels[index].id)) removeIndexes.push(index);
	}
	for (const index of [...removeIndexes].reverse()) {
		const current = currentModels[index];
		ops.push({ op: "unset", path: [...modelPath, String(index)] });
		auditFields.push({ pathTemplate: elementTemplate, action: "unset" });
		diff.push({ kind: "remove", id: current.id, name: typeof current.name === "string" ? current.name : "" });
	}
	// 追加新模型：位于删除后的末尾；只写 {id, name?} 新元素。
	const baseIndex = currentModels.length - removeIndexes.length;
	const additions = addedSequence.map((id) => desiredById.get(id));
	for (let offset = 0; offset < additions.length; offset += 1) {
		const model = additions[offset];
		const value = { id: model.id, ...(typeof model.name === "string" ? { name: model.name } : {}) };
		ops.push({ op: "set", path: [...modelPath, String(baseIndex + offset)], value });
		auditFields.push({ pathTemplate: elementTemplate, action: "set" });
		diff.push({ kind: "add", id: model.id, name: typeof model.name === "string" ? model.name : "" });
	}
	if (ops.length === 0) return { ok: true, changed: false, ops: [], auditFields: [], diff: [] };
	if (ops.length > DEDICATED_SETTINGS_LIMITS.maxOps) return { ok: false, reason: "too-many-ops" };
	return { ok: true, changed: true, ops, auditFields, diff };
};

const DEDICATED_RETRY_FIELDS = Object.freeze({
	mode: Object.freeze({ path: Object.freeze(["retryPolicy", "mode"]), kind: "enum", values: Object.freeze(["normal", "always"]) }),
	maxRetries: Object.freeze({ path: Object.freeze(["retryPolicy", "maxRetries"]), kind: "int", min: 0, max: 10 }),
	initialDelayMs: Object.freeze({ path: Object.freeze(["retryPolicy", "backoff", "initialDelayMs"]), kind: "int", min: 1, max: 60_000 }),
	maxDelayMs: Object.freeze({ path: Object.freeze(["retryPolicy", "backoff", "maxDelayMs"]), kind: "int", min: 1, max: 60_000 }),
	jitterRatio: Object.freeze({ path: Object.freeze(["retryPolicy", "backoff", "jitterRatio"]), kind: "number", min: 0, max: 1 }),
});
export const DEDICATED_MODEL_RETRY_FIELDS = DEDICATED_RETRY_FIELDS;

/** 自定义 provider 安全 route id（小写字母开头，小写字母/数字/连字符，禁用凭据记录式地址）。 */
export const safeCustomProviderId = (value) => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);

/** 校验模型 API 地址：仅 HTTPS、公网域名，拒 userinfo/query/fragment/路径凭据/路径穿越/内网/回环/元数据/IP 字面量。 */
export const validateModelBaseURL = (raw) => {
	if (typeof raw !== "string") return { ok: false, code: "invalid-type" };
	const value = raw.trim();
	if (value === "" || value !== raw || value.length > DEDICATED_SETTINGS_LIMITS.modelBaseUrlMaxLength || /[\u0000-\u001f\u007f\s]/.test(value)) {
		return { ok: false, code: "invalid-value" };
	}
	if (value.includes("..") || value.includes("\\")) return { ok: false, code: "path-not-allowed" };
	let url;
	try { url = new URL(value); } catch { return { ok: false, code: "invalid-url" }; }
	if (url.protocol !== "https:") return { ok: false, code: "https-required" };
	if (url.username !== "" || url.password !== "") return { ok: false, code: "credentials-not-allowed" };
	if (value.includes("?") || value.includes("#") || url.search !== "" || url.hash !== "") return { ok: false, code: "query-or-fragment-not-allowed" };
	let host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	while (host.endsWith(".")) host = host.slice(0, -1);
	if (host === "" || !host.includes(".") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home.arpa") || host === "metadata.google.internal" || host === "metadata" || host === "instance-data") {
		return { ok: false, code: "destination-not-allowed" };
	}
	if (isIP(host) !== 0) return { ok: false, code: "destination-not-allowed" };
	const path = url.pathname;
	if (value.includes("\\") || path.includes("%") || path.includes("@") || path.includes("//")) return { ok: false, code: "path-not-allowed" };
	const segments = path.split("/");
	for (let i = 0; i < segments.length; i += 1) {
		const seg = segments[i];
		if (i === 0 || (i === segments.length - 1 && seg === "")) continue;
		if (seg === "" || seg === "." || seg === ".." || !/^[A-Za-z0-9._~-]+$/.test(seg)) return { ok: false, code: "path-not-allowed" };
	}
	return { ok: true, value: url.href, origin: url.origin };
};

/** 校验 provider 配置变更值（baseURL/reasoning/retry）；未知键由解析层拒绝，类型/范围在此 fail-closed。 */
export const validateProviderConfigChanges = (ns, changes) => {
	if (!isPlainRecord(changes)) return { ok: false, fieldErrors: [{ field: "changes", code: "invalid-type" }] };
	const fieldErrors = [];
	const normalized = {};
	for (const key of ["baseURL", "reasoning", "retry"]) {
		if (!Object.hasOwn(changes, key)) continue;
		if (key === "baseURL") {
			const checked = validateModelBaseURL(changes.baseURL);
			if (!checked.ok) fieldErrors.push({ field: "baseURL", code: checked.code });
			else normalized.baseURL = checked;
		} else if (key === "reasoning") {
			const rule = Object.values(DEDICATED_MODEL_PROVIDER_POLICY.entries).find((item) => item.ns === ns);
			const choices = rule?.reasoningChoices ?? [];
			if (typeof changes.reasoning !== "string") fieldErrors.push({ field: "reasoning", code: "invalid-type" });
			else if (!choices.includes(changes.reasoning)) fieldErrors.push({ field: "reasoning", code: "not-in-enum" });
			else normalized.reasoning = changes.reasoning;
		} else {
			const retry = changes.retry;
			if (!isPlainRecord(retry)) { fieldErrors.push({ field: "retry", code: "invalid-type" }); continue; }
			const keys = Object.keys(retry);
			if (keys.length === 0) { fieldErrors.push({ field: "retry", code: "empty" }); continue; }
			const out = {};
			for (const sub of keys) {
				const def = DEDICATED_RETRY_FIELDS[sub];
				if (!def) { fieldErrors.push({ field: `retry.${sub}`, code: "unknown-field" }); continue; }
				const value = retry[sub];
				if (def.kind === "enum") {
					if (typeof value !== "string") fieldErrors.push({ field: `retry.${sub}`, code: "invalid-type" });
					else if (!def.values.includes(value)) fieldErrors.push({ field: `retry.${sub}`, code: "not-in-enum" });
					else out[sub] = value;
				} else if (def.kind === "int") {
					if (typeof value !== "number" || !Number.isFinite(value)) fieldErrors.push({ field: `retry.${sub}`, code: "invalid-type" });
					else if (!Number.isSafeInteger(value) || value < def.min || value > def.max) fieldErrors.push({ field: `retry.${sub}`, code: "out-of-range" });
					else out[sub] = value;
				} else {
					if (typeof value !== "number" || !Number.isFinite(value)) fieldErrors.push({ field: `retry.${sub}`, code: "invalid-type" });
					else if (value < def.min || value > def.max) fieldErrors.push({ field: `retry.${sub}`, code: "out-of-range" });
					else out[sub] = value;
				}
			}
			if (Object.keys(out).length > 0) normalized.retry = out;
		}
	}
	if (fieldErrors.length > 0) return { ok: false, fieldErrors };
	if (Object.keys(normalized).length === 0) return { ok: false, fieldErrors: [{ field: "changes", code: "no-changes" }] };
	return { ok: true, changes: normalized };
};

/** 严格解析 E 信封；未知键/危险字段/错误类型一律 malformed，不尝试猜测或忽略。 */
export const parseDedicatedEnvelope = (body, { mutate = false, domain } = {}) => {
	if (!isPlainRecord(body)) return { malformed: "malformed" };
	const allowed = new Set(["targetId", "epoch", "policyVersion", "expectedRevision", "requestId", "action", "payload"]);
	if (mutate) { allowed.add("ticket"); allowed.add("confirmation"); }
	const requestId = body.requestId;
	if (Object.keys(body).some((key) => !allowed.has(key))) return { malformed: "malformed", requestId };
	if (typeof body.targetId !== "string" || body.targetId === "" || body.targetId.length > 4096) return { malformed: "malformed", requestId };
	if (typeof body.epoch !== "string" || body.epoch === "" || body.epoch.length > 128) return { malformed: "malformed", requestId };
	if (!Number.isInteger(body.policyVersion) || body.policyVersion < 0) return { malformed: "malformed", requestId };
	if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) return { malformed: "malformed", requestId };
	if (typeof requestId !== "string" || !SAFE_REQUEST_ID.test(requestId)) return { malformed: "malformed", requestId };
	if (typeof body.action !== "string" || !SAFE_ACTION.test(body.action)) return { malformed: "malformed", requestId };
	if (!isPlainRecord(body.payload)) return { malformed: "malformed", requestId };
	const allowedActions = domain === "models"
		? ["editModels", "editProvider", "deleteProvider", "addCatalogProvider", "addCustomProvider"]
		: domain === "agent-presets"
			? ["setAgentDefault", "setPermissionDefault"]
			: domain === "official-cards"
				? ["setOfficialCardField"]
				: [];
	if (!allowedActions.includes(body.action)) return { malformed: "malformed", requestId };
	if (mutate) {
		if (typeof body.ticket !== "string" || body.ticket === "" || body.ticket.length > 256) return { malformed: "malformed", requestId };
		if (body.confirmation !== "review" && body.confirmation !== "strong") return { malformed: "malformed", requestId };
	}
	let payload;
	if (domain === "models") {
		const action = body.action;
		if (action === "editModels") {
			const payloadKeys = Object.keys(body.payload);
			if (payloadKeys.some((key) => key !== "changes")) return { malformed: "malformed", requestId };
			const changes = body.payload.changes;
			if (!isPlainRecord(changes)) return { malformed: "malformed", requestId };
			if (Object.keys(changes).some((key) => key !== "models")) return { malformed: "malformed", requestId };
			const checked = validateDesiredModels(changes.models);
			if (!checked.ok) return { validation: checked.fieldErrors, requestId };
			payload = { changes: { models: checked.models } };
		} else if (action === "editProvider") {
			if (Object.keys(body.payload).some((key) => key !== "changes")) return { malformed: "malformed", requestId };
			const changes = body.payload.changes;
			if (!isPlainRecord(changes)) return { malformed: "malformed", requestId };
			if (Object.keys(changes).some((key) => !["baseURL", "reasoning", "retry"].includes(key))) return { malformed: "malformed", requestId };
			if (isPlainRecord(changes.retry) && Object.keys(changes.retry).some((key) => !["mode", "maxRetries", "initialDelayMs", "maxDelayMs", "jitterRatio"].includes(key))) {
				return { malformed: "malformed", requestId };
			}
			if (changes.retry !== undefined && !isPlainRecord(changes.retry)) return { validation: [{ field: "retry", code: "invalid-type" }], requestId };
			const rawChanges = {};
			if (Object.hasOwn(changes, "baseURL")) rawChanges.baseURL = changes.baseURL;
			if (Object.hasOwn(changes, "reasoning")) rawChanges.reasoning = changes.reasoning;
			if (Object.hasOwn(changes, "retry")) rawChanges.retry = changes.retry;
			if (Object.keys(rawChanges).length === 0) return { validation: [{ field: "changes", code: "no-changes" }], requestId };
			payload = { changes: rawChanges };
		} else if (action === "deleteProvider") {
			if (Object.keys(body.payload).length !== 0) return { malformed: "malformed", requestId };
			payload = {};
		} else if (action === "addCustomProvider") {
			const keys = ["provider", "baseURL", "displayName", "models"];
			if (Object.keys(body.payload).some((key) => !keys.includes(key))) return { malformed: "malformed", requestId };
			if (typeof body.payload.provider !== "string" || body.payload.provider.length > 64) return { validation: [{ field: "provider", code: "invalid-type" }], requestId };
			if (typeof body.payload.baseURL !== "string" || body.payload.baseURL.length > DEDICATED_SETTINGS_LIMITS.modelBaseUrlMaxLength) return { validation: [{ field: "baseURL", code: "invalid-type" }], requestId };
			if (body.payload.displayName !== undefined && (typeof body.payload.displayName !== "string" || body.payload.displayName.length > 120)) return { validation: [{ field: "displayName", code: "invalid-type" }], requestId };
			const checked = validateDesiredModels(body.payload.models);
			if (!checked.ok) return { validation: checked.fieldErrors, requestId };
			payload = {
				provider: body.payload.provider,
				baseURL: body.payload.baseURL,
				...(body.payload.displayName === undefined ? {} : { displayName: body.payload.displayName }),
				models: checked.models,
			};
		} else {
			if (Object.keys(body.payload).some((key) => !["baseURL", "models"].includes(key))) return { malformed: "malformed", requestId };
			if (body.payload.baseURL !== undefined && (typeof body.payload.baseURL !== "string" || body.payload.baseURL.length > DEDICATED_SETTINGS_LIMITS.modelBaseUrlMaxLength)) {
				return { validation: [{ field: "baseURL", code: "invalid-type" }], requestId };
			}
			const checked = validateDesiredModels(body.payload.models);
			if (!checked.ok) return { validation: checked.fieldErrors, requestId };
			payload = {
				...(body.payload.baseURL === undefined ? {} : { baseURL: body.payload.baseURL }),
				models: checked.models,
			};
		}
	} else if (domain === "official-cards") {
		if (Object.keys(body.payload).some((key) => key !== "value")) return { malformed: "malformed", requestId };
		const value = body.payload.value;
		if (typeof value === "string" || typeof value === "boolean") payload = { value };
		else if (typeof value === "number" && Number.isFinite(value)) payload = { value };
		else return { malformed: "malformed", requestId };
	} else {
		if (Object.keys(body.payload).some((key) => key !== "choiceId")) return { malformed: "malformed", requestId };
		if (!safeChoiceId(body.payload.choiceId)) return { malformed: "malformed", requestId };
		payload = { choiceId: body.payload.choiceId };
	}
	const envelope = {
		targetId: body.targetId,
		epoch: body.epoch,
		policyVersion: body.policyVersion,
		expectedRevision: body.expectedRevision,
		requestId,
		action: body.action,
		payload,
		...(mutate ? { ticket: body.ticket, confirmation: body.confirmation } : {}),
	};
	return { envelope };
};

export const safeShapeDigest = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * 已由 JSON.parse 验证合法后，扫描原文检测任意对象层的重复键（JSON.parse 默认后值覆盖前值）。
 * 仅做键存在性扫描，不替代 JSON.parse 的类型/语法校验。
 */
export const hasDuplicateJsonKeys = (text) => {
	if (typeof text !== "string") return false;
	let i = 0;
	const n = text.length;
	const ws = () => { while (i < n && /\s/.test(text[i])) i += 1; };
	const parseString = () => {
		const start = i;
		i += 1;
		while (i < n) {
			if (text[i] === "\\") { i += 2; continue; }
			if (text[i] === '"') { i += 1; break; }
			i += 1;
		}
		const raw = text.slice(start, i);
		try { return JSON.parse(raw); } catch { return raw; }
	};
	const parseValue = () => {
		ws();
		if (i >= n) return false;
		if (text[i] === '"') { parseString(); return false; }
		if (text[i] === "{") {
			i += 1;
			const keys = new Set();
			ws();
			if (text[i] === "}") { i += 1; return false; }
			while (i < n) {
				ws();
				if (text[i] !== '"') return false;
				const key = parseString();
				if (keys.has(key)) return true;
				keys.add(key);
				ws();
				if (text[i] === ":") i += 1;
				if (parseValue()) return true;
				ws();
				if (text[i] === ",") { i += 1; continue; }
				if (text[i] === "}") { i += 1; return false; }
				return false;
			}
			return false;
		}
		if (text[i] === "[") {
			i += 1;
			ws();
			if (text[i] === "]") { i += 1; return false; }
			while (i < n) {
				if (parseValue()) return true;
				ws();
				if (text[i] === ",") { i += 1; continue; }
				if (text[i] === "]") { i += 1; return false; }
				return false;
			}
			return false;
		}
		while (i < n && !/[\s,\]}]/.test(text[i])) i += 1;
		return false;
	};
	try { return parseValue(); } catch { return false; }
};
