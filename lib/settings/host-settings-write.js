// #231 / #246（T8）：宿主设置 v2 标量写入（prepare/mutate）、策略、CAS 与审计接入。
//
// 本切片范围：单命名空间标量叶字段 set/unset（string/integer/number/boolean/enum），
// 强制 expectedRevision；不实现复杂字段整体写（T9）、secret/credential-ref 写（T10）、
// 审计查询（T11）。安全与降级约束见 #231 note 4959 §1/§3/§5。
import crypto from "node:crypto";
import {
	HOST_SETTINGS_V2_CONTRACT_VERSION,
	HOST_SETTINGS_V2_LIMITS,
	HOST_SETTINGS_V2_POLICY_VERSION,
	isKnownBuiltinNamespace,
	isKnownDesktopUiNamespace,
} from "./host-settings-v2.js";
import { sanitizeAuditFields } from "./host-settings-audit.js";

export const HOST_SETTINGS_V2_WRITE_POLICY = Object.freeze({
	version: 1,
	scalarKinds: Object.freeze(["string", "integer", "number", "boolean", "enum"]),
	ticketTtlMs: 60_000,
	maxTickets: 256,
	requestMemoryMs: 10 * 60_000,
	maxRequestEntries: 512,
});

const isPlainRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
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
		if (typeof value !== "string") return "invalid-type";
		const chars = [...value].length;
		if (Number.isInteger(constraints.minLength) && chars < constraints.minLength) return "too-short";
		if (Number.isInteger(constraints.maxLength) && chars > constraints.maxLength) return "too-long";
		if (chars > 512) return "too-long";
		if (/[\u0000-\u001f\u007f]/.test(value)) return "invalid-value";
		// 与读取投影同源：会被读策略擦除/拒绝的字符串不允许写入，避免写后立即不可读。
		if (/[\\/]/.test(value) || /[a-z][a-z0-9+.-]*:\/\//i.test(value)) return "invalid-value";
		if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return "invalid-value";
		if (/^(?:Bearer|Basic)\s+/i.test(value)) return "invalid-value";
		if (/(?:^|\s)(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(value)) return "invalid-value";
		if (/^(?:localhost|[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+|[A-Za-z0-9.-]+):[0-9]{1,5}$/.test(value)) return "invalid-value";
		return null;
	}
	if (kind === "integer") {
		if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return "invalid-type";
		if (typeof constraints.min === "number" && value < constraints.min) return "out-of-range";
		if (typeof constraints.max === "number" && value > constraints.max) return "out-of-range";
		if (typeof constraints.step === "number" && constraints.step > 0) {
			const base = typeof constraints.min === "number" ? constraints.min : 0;
			if (!Number.isInteger((value - base) / constraints.step)) return "invalid-step";
		}
		return null;
	}
	if (kind === "number") {
		if (typeof value !== "number" || !Number.isFinite(value)) return "invalid-type";
		if (typeof constraints.min === "number" && value < constraints.min) return "out-of-range";
		if (typeof constraints.max === "number" && value > constraints.max) return "out-of-range";
		if (typeof constraints.step === "number" && constraints.step > 0) {
			const base = typeof constraints.min === "number" ? constraints.min : 0;
			const ratio = (value - base) / constraints.step;
			if (Math.abs(ratio - Math.round(ratio)) > 1e-9) return "invalid-step";
		}
		return null;
	}
	if (kind === "boolean") {
		if (typeof value !== "boolean") return "invalid-type";
		return null;
	}
	if (kind === "enum") {
		const options = Array.isArray(field.options) ? field.options : [];
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "invalid-type";
		const match = options.some((option) => option?.value === value);
		if (!match) return "not-in-enum";
		return null;
	}
	return "not-writable";
};

export function createHostSettingsV2Writer({
	ctx,
	runtime = {},
	audit,
	getReader,
	getSettings = () => ctx?.get?.("settings"),
	getDedicatedNamespaces = async () => [],
	now = () => Date.now(),
	pluginRoot = "",
} = {}) {
	const processSecret = crypto.randomBytes(32);
	const tickets = new Map();
	const requests = new Map();
	const nsLocks = new Map();
	const writePolicy = HOST_SETTINGS_V2_WRITE_POLICY;

	const packageNameOf = (ns) => {
		try {
			const editor = ctx?.get?.("configEditor");
			if (!editor || typeof editor.entries !== "function") return "";
			const entries = editor.entries();
			if (!Array.isArray(entries)) return "";
			const matches = entries.filter((entry) => entry?.options?.id === ns);
			if (matches.length !== 1) return "";
			const name = matches[0]?.options?.name;
			return typeof name === "string" ? name.trim() : "";
		} catch { return ""; }
	};

	const trustedPackage = (name) => typeof name === "string" && /^@deepseek-ai\/dsh(?:-[a-z0-9][a-z0-9-]*)?$/.test(name);
	const trustedNamespace = (ns) => isKnownBuiltinNamespace(ns) && trustedPackage(packageNameOf(ns));

	const verifyCasMutate = (settings) => {
		if (!settings || typeof settings !== "object") return false;
		let writable = false;
		try { writable = settings.writable === true; } catch { return false; }
		if (!writable) return false;
		let fn;
		try { fn = settings.mutate; } catch { return false; }
		if (typeof fn !== "function" || fn.length < 3) return false;
		let source = "";
		try { source = Function.prototype.toString.call(fn); } catch { return false; }
		if (!/\bexpectedRevision\b/.test(source)) return false;
		const close = source.indexOf(")");
		const open = source.indexOf("(");
		const body = close > open && open >= 0 ? source.slice(close + 1) : source;
		const strippedBody = body.replace(/\bexpectedRevision\b/g, "");
		const attested = runtime.settingsWriteContract === "cas-v1" || runtime.settingsCasVerified === true;
		const formsClass = settings.constructor?.name === "SettingsForms";
		const knownImplementation = formsClass && /\b(?:write|edit)\s*\(/.test(source);
		const casSignal = /SETTINGS_CONFLICT|SettingsConflictError|\brevision\b|\bconflict\b|\bwrite\s*\(|\bedit\s*\(/i.test(strippedBody);
		return attested || knownImplementation || casSignal;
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
		viewComplete,
		field,
		ancestors = [],
		writeAvailable = false,
		trustedNamespace: trustedNs = false,
	}) => {
		const baseRiskReasons = Array.isArray(field.riskReasons) ? [...field.riskReasons] : [];
		let risk = ["normal", "sensitive", "blocked"].includes(field.risk) ? field.risk : "sensitive";
		const reasons = new Set(baseRiskReasons);
		if (!trustedNs) {
			reasons.add(isKnownBuiltinNamespace(ns) ? "packageUnverified" : "thirdPartyUnclassified");
			if (risk !== "blocked") risk = "sensitive";
		}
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
		const kindOk = scalarKind(field.kind);
		const fieldOk = field.readable === true &&
			field.hidden !== true &&
			field.businessObject !== true &&
			field.role === "plain" &&
			kindOk &&
			field.risk !== "blocked";
		const ancestorsOk = ancestors.every((ancestor) =>
			ancestor?.kind === "object" &&
			ancestor.readable === true &&
			ancestor.hidden !== true &&
			ancestor.businessObject !== true &&
			ancestor.role === "plain" &&
			ancestor.risk !== "blocked");
		let writable = writeAvailable && viewComplete === true && excludedReason === "" && fieldOk && ancestorsOk && risk !== "blocked";
		if (!Array.isArray(field.allowedOps)) field.allowedOps = [];
		if (!fieldOk && field.readOnlyReason === undefined) field.readOnlyReason = "write-unavailable";
		const allowedOps = writable ? ["set", "unset"] : [];
		let readOnlyReason;
		if (!writable) {
			if (excludedReason !== "") readOnlyReason = excludedReason;
			else if (viewComplete !== true) readOnlyReason = "projection-incomplete";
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

	const readFreshView = (settings, ns, dedicatedSet) => {
		const reader = getReader?.();
		if (!reader || typeof reader.describe !== "function") return { error: { status: 503, body: errorBody("capability-unavailable") } };
		const described = reader.describe(settings, { ns, dedicatedNamespaces: [...dedicatedSet] });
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
	const ticketDigest = ({ authContext, epoch, policyVersion, ns, expectedRevision, channel, requestId, ops }) =>
		hmacHex(processSecret, JSON.stringify({
			authContext,
			epoch,
			policyVersion,
			ns,
			expectedRevision,
			channel,
			requestId,
			ops: ops.map((op) => [op.op, op.fieldId]),
		}));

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
				const actionBlocked = excludedReason !== "" || view.complete !== true || field.writable !== true;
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

	const createTicket = ({ authContext, envelope, requiredConfirmation, riskReasons }) => {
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
			digest: ticketDigest({ ...envelope, ops }),
			requiredConfirmation,
			riskReasons,
			consumed: false,
		});
		pruneTickets(atMs);
		return { ticket: token, expiresAt: isoOf(expiresAtMs), expiresAtMs };
	};

	const prepare = async ({ settings: settingsArg, dedicatedNamespaces, authContext, body }) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseEnvelope(body, false);
		if (parsed.malformed || parsed.tooLarge) {
			const error = parsed.tooLarge ? "too-large" : "malformed";
			await recordRefusal({ requestId: body?.requestId, ns: body?.ns, fields: [], result: "rejected", reasonCode: error });
			return { status: parsed.tooLarge ? 413 : 400, body: errorBody(error, { requestId: body?.requestId }) };
		}
		const envelope = parsed.envelope;
		const gate = requireGate(settings);
		if (!gate.ok) {
			await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: [], result: "rejected", reasonCode: gate.error });
			return { status: gate.status, body: errorBody(gate.error, { requestId: envelope.requestId }) };
		}
		const dedicatedSet = new Set(Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []);
		const fresh = readFreshView(settings, envelope.ns, dedicatedSet);
		if (fresh.error) {
			await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: [], result: "rejected", reasonCode: fresh.error.body.error });
			return fresh.error;
		}
		const check = validateEnvelopeAgainstView({ envelope, view: fresh.view, dedicatedSet });
		if (check.error) {
			const fields = auditFieldsFromMapped(check.mapped);
			await recordRefusal({
				requestId: envelope.requestId,
				ns: envelope.ns,
				fields,
				result: check.result ?? "rejected",
				reasonCode: check.reasonCode ?? check.error.body.error,
				revisionBefore: envelope.expectedRevision,
				revisionAfter: check.error.body.latestRevision,
			});
			return check.error;
		}
		const mapped = check.mapped;
		let requiredConfirmation = "review";
		const riskReasons = new Set();
		for (const item of mapped) {
			const field = item.field;
			for (const reason of Array.isArray(field.riskReasons) ? field.riskReasons : []) {
				if (typeof reason === "string" && reason !== "") riskReasons.add(reason);
			}
			if (field.risk !== "normal" || field.requiresConfirmation === "strong") requiredConfirmation = "strong";
		}
		const created = createTicket({
			authContext,
			envelope,
			requiredConfirmation,
			riskReasons: [...riskReasons],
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

	const mutate = async ({ settings: settingsArg, dedicatedNamespaces, authContext, body }) => {
		const settings = settingsArg ?? getSettings();
		const parsed = parseEnvelope(body, true);
		if (parsed.malformed || parsed.tooLarge) {
			const error = parsed.tooLarge ? "too-large" : "malformed";
			await recordRefusal({ requestId: body?.requestId, ns: body?.ns, fields: [], result: "rejected", reasonCode: error });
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
			const gate = requireGate(settings);
			if (!gate.ok) {
				await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: envelope.ops.map((op) => ({ pathTemplate: "unknown", action: op.op })), result: "rejected", reasonCode: gate.error });
				return fail(gate.status, gate.error, {}, false);
			}
			const dedicatedSet = new Set(Array.isArray(dedicatedNamespaces) ? dedicatedNamespaces : []);
			return await withNsLock(envelope.ns, async () => {
				const fresh = readFreshView(settings, envelope.ns, dedicatedSet);
				if (fresh.error) {
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: envelope.ops.map((op) => ({ pathTemplate: "unknown", action: op.op })), result: "rejected", reasonCode: fresh.error.body.error });
					return fail(fresh.error.status, fresh.error.body.error, {}, false);
				}
				const view = fresh.view;
				const precheck = validateEnvelopeAgainstView({ envelope, view, dedicatedSet, applyPolicy: false });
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
				const ticketMismatch = !ticket ||
					ticket.consumed === true ||
					ticket.expiresAtMs <= atMs ||
					ticket.authContext !== authContext ||
					ticket.epoch !== envelope.epoch ||
					ticket.policyVersion !== envelope.policyVersion ||
					ticket.ns !== envelope.ns ||
					ticket.expectedRevision !== envelope.expectedRevision ||
					ticket.channel !== envelope.channel ||
					ticket.requestId !== envelope.requestId ||
					ticket.opsDigest !== ticketOpsDigest(envelope.ops) ||
					ticket.digest !== ticketDigest({ ...envelope, ops: envelope.ops });
				if (ticketMismatch) {
					if (ticket && ticket.expiresAtMs <= atMs) tickets.delete(envelope.ticket);
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: auditFields, result: "rejected", reasonCode: "confirmation-required" });
					return fail(403, "confirmation-required", {}, false);
				}
				let requiredConfirmation = ticket.requiredConfirmation === "strong" ? "strong" : "review";
				const riskReasons = new Set();
				for (const item of mapped) {
					const field = item.field;
					for (const reason of Array.isArray(field.riskReasons) ? field.riskReasons : []) {
						if (typeof reason === "string" && reason !== "") riskReasons.add(reason);
					}
					if (field.risk !== "normal" || field.requiresConfirmation === "strong") requiredConfirmation = "strong";
				}
				if (requiredConfirmation === "strong" ? envelope.confirmation !== "strong" : !["review", "strong"].includes(envelope.confirmation)) {
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: auditFields, result: "rejected", reasonCode: "confirmation-required" });
					return fail(403, "confirmation-required", {}, false);
				}
				// 通过票/确认检查后消费一次性票据（之后任何失败都需重新 prepare）。
				ticket.consumed = true;
				tickets.delete(envelope.ticket);
				const policyCheck = validateEnvelopeAgainstView({ envelope, view, dedicatedSet, applyPolicy: true });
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
					const error = validateScalarValue(item.field, item.op.value);
					if (error) fieldErrors.push({ fieldId: item.op.fieldId, code: error });
				}
				if (fieldErrors.length > 0) {
					await recordRefusal({ requestId: envelope.requestId, ns: envelope.ns, fields: auditFields, result: "validation-failed", reasonCode: "validation", revisionBefore: envelope.expectedRevision });
					return fail(422, "validation", { fieldErrors }, false);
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
					? { op: "set", path: [...item.field.path], value: item.op.value }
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
							const latest = readFreshView(settings, envelope.ns, dedicatedSet);
							if (!latest.error) latestView = latest.view;
						} catch { /* ignore readback failure on conflict */ }
						const latestRevision = Number.isInteger(error?.actual)
							? error.actual
							: Number.isInteger(latestView?.revision) ? latestView.revision : undefined;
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
					const back = readFreshView(settings, envelope.ns, dedicatedSet);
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
		authorizeField,
		trustedNamespace,
		prepare,
		mutate,
		recordRefusal,
	};
}
