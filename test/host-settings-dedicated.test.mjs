// #264 A2（#259 最小协议）：模型列表编辑 + Agent 默认预设专用页安全写入。
// 覆盖：目标证明/只读降级、路径定点 ops 保留隐藏兄弟/未知属性、票据/强确认/CAS、
// 目录/身份/版本漂移、409 保留、unknown 不重试、审计 source=mobileDedicated 仅元数据、
// 旧路由与通用旁路继续拒绝，以及不泄漏 baseURL/apiKeyEnv/密钥哨兵。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsAuditPath } from "../lib/settings/host-settings-audit.js";
import {
	DEDICATED_SETTINGS_POLICY_VERSION,
	DEDICATED_SETTINGS_PROTOCOL_VERSION,
} from "../lib/settings/host-settings-dedicated.js";

let apply;
let baseHome;
test.before(async () => {
	baseHome = await mkdtemp(join(tmpdir(), "dsh-mobile-dedicated-home-"));
	process.env.HOME = baseHome;
	({ apply } = await import("../lib/index.js"));
});
test.after(async () => { await rm(baseHome, { recursive: true, force: true }); });

const TOKEN = "1234567890123456";
const CONFIG = {
	path: "/m", authToken: TOKEN, cookieName: "dsh_mobile_token", trustedHosts: [],
	sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up", maxConnections: 4,
	warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: "minimal",
	rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" }, approvalMode: "mobile",
};
const REQUEST_ID = (n = 1) => `123e4567-e89b-42d3-a456-${String(426614174000 + (Number(n) % 1000)).padStart(12, "0")}`;

class FakeResponse extends EventEmitter {
	constructor() { super(); this.headersSent = false; this.chunks = []; }
	writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); return true; }
	end(chunk = "") { if (chunk !== "") this.chunks.push(String(chunk)); this.writableEnded = true; this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
	on(event, fn) { super.on(event, fn); return this; }
}
class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super();
		this.url = url; this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": TOKEN, "content-type": "application/json", ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
		this.complete = true; this.readable = true; this.destroyed = false;
	}
	pause() {}
}

class SettingsConflictError extends Error {
	constructor(ns, expected, actual) {
		super(`settings conflict for ${ns}: expected ${expected}, actual ${actual}`);
		this.name = "SettingsConflictError";
		this.code = "SETTINGS_CONFLICT";
		this.expected = expected; this.actual = actual;
	}
}

const applyPathOp = (root, op) => {
	const edit = (input, path, index) => {
		if (index >= path.length) return op.op === "set" ? structuredClone(op.value) : undefined;
		const key = path[index];
		const last = index === path.length - 1;
		if (Array.isArray(input)) {
			if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new TypeError("bad array index");
			const at = Number(key);
			if (at > input.length) throw new TypeError("array index out of range");
			const next = [...input];
			if (last && op.op === "unset") {
				if (at >= input.length) throw new TypeError("array unset out of range");
				next.splice(at, 1);
			} else if (last && op.op === "set" && at === input.length) {
				next.push(edit(undefined, path, index + 1));
			} else {
				next[at] = edit(input[at], path, index + 1);
			}
			return next;
		}
		const next = input && typeof input === "object" ? { ...input } : {};
		if (last && op.op === "unset") {
			delete next[key];
			return next;
		}
		next[key] = edit(next[key], path, index + 1);
		if (next[key] === undefined) delete next[key];
		return next;
	};
	return edit(root, op.path, 0);
};

class DedicatedSettings {
	constructor(rows, { writable = true } = {}) {
		this.rows = structuredClone(rows);
		this._writable = writable;
		this.mutateCalls = [];
		this.describeCount = 0;
		this.beforeMutate = null;
		this.afterMutate = null;
	}
	get writable() { return this._writable; }
	set writable(value) { this._writable = value; }
	describe(options) { this.describeCount += 1; this.lastDescribeOptions = options; return structuredClone(this.rows); }
	async mutate(ns, ops, expectedRevision) {
		this.mutateCalls.push({ ns, ops: structuredClone(ops), expectedRevision });
		if (this.beforeMutate) await this.beforeMutate(this, { ns, ops, expectedRevision });
		const row = this.rows.find((item) => item.ns === ns);
		if (!row) throw Object.assign(new Error("missing"), { code: "NO_ENTRY" });
		if (expectedRevision !== undefined && row.revision !== expectedRevision) throw new SettingsConflictError(ns, expectedRevision, row.revision);
		let next = structuredClone(row.value);
		for (const op of ops) next = applyPathOp(next, op);
		row.value = next;
		// 简化追踪 user 层（仅用于展示形状，不参与断言）
		let user = structuredClone(row.user ?? {});
		for (const op of ops) {
			if (op.op === "set" && op.path.length > 0) {
				// 仅记录 set 路径，避免数组下标语义复杂性；真实宿主由 settings.mutate 承担。
			}
		}
		row.user = user;
		row.revision += 1;
		if (this.afterMutate) await this.afterMutate(this, { ns, ops, expectedRevision });
	}
}

const schemaEnvelope = (refs, rootUid) => ({ uid: rootUid, refs });

const deepseekSchema = () => schemaEnvelope({
	1: { type: "array", meta: {}, inner: 2 },
	2: { type: "object", meta: {}, dict: {
		id: 3,
		name: 4,
		contextWindow: 5,
		inputModalities: 6,
		compat: 7,
	} },
	3: { type: "string", meta: { title: "ID" } },
	4: { type: "string", meta: { title: "显示名" } },
	5: { type: "number", meta: { title: "上下文" } },
	6: { type: "array", meta: {}, inner: 3 },
	7: { type: "object", meta: {}, dict: { supportsStore: 8 } },
	8: { type: "boolean", meta: {} },
	9: { type: "object", meta: {}, dict: {
		baseURL: 10,
		apiKeyEnv: 11,
		models: 1,
		retryPolicy: 12,
	} },
	10: { type: "string", meta: {}, },
	11: { type: "string", meta: { role: "credential-ref" } },
	12: { type: "string", meta: {} },
}, 9);

const piAiSchema = () => schemaEnvelope({
	1: { type: "array", meta: {}, inner: 2 },
	2: { type: "object", meta: {}, dict: { id: 3, name: 4, contextWindow: 5 } },
	3: { type: "string", meta: {} },
	4: { type: "string", meta: {} },
	5: { type: "number", meta: {} },
	6: { type: "object", meta: {}, dict: { apiKeyEnv: 7, baseURL: 8, models: 1 } },
	7: { type: "string", meta: { role: "credential-ref" } },
	8: { type: "string", meta: {} },
	9: { type: "dict", meta: {}, inner: 6 },
	10: { type: "object", meta: {}, dict: { providers: 9 } },
}, 10);

// 真实 DSH describe 只投影 volatile 字段：仅 selectedDefault，不含非 volatile 的 default。
const agentSchema = () => schemaEnvelope({
	1: { type: "object", meta: {}, dict: { selectedDefault: 2 } },
	2: { type: "string", meta: {} },
}, 1);

const deepseekRow = (overrides = {}) => ({
	ns: "llm-deepseek",
	revision: 3,
	schema: deepseekSchema(),
	value: {
		baseURL: "https://api.deepseek.com/anthropic",
		apiKeyEnv: "DEEPSEEK_API_KEY_REF_SENTINEL",
		retryPolicy: "retry-sentinel",
		models: [
			{ id: "deepseek-flash", name: "旧显示名", contextWindow: 1048576, inputModalities: ["text", "image"], compat: { supportsStore: true }, unknownSibling: "KEEP-ME" },
			{ id: "deepseek-v4-pro", contextWindow: 1048576, customFlag: 7 },
		],
	},
	base: {},
	user: {},
	secrets: [],
	...overrides,
});

const piAiRow = (overrides = {}) => ({
	ns: "llm-pi-ai",
	revision: 5,
	schema: piAiSchema(),
	value: {
		providers: {
			"opencode-go": {
				apiKeyEnv: "OPENCODE_KEY_REF_SENTINEL",
				baseURL: "https://pi.example/secret-path",
				models: [{ id: "hy4", name: "Hy4", contextWindow: 128000, hiddenProp: "PI-KEEP" }],
			},
			"untrusted-shape": { apiKeyEnv: "X", baseURL: "https://x.example", models: "not-array" },
		},
	},
	base: {},
	user: {},
	secrets: [],
	...overrides,
});

const agentRow = (selectedDefault = undefined, revision = 2) => ({
	ns: "agent-preset-registry",
	revision,
	schema: agentSchema(),
	value: selectedDefault === undefined ? {} : { selectedDefault },
	base: {},
	user: {},
	secrets: [],
});

const basePatchEntries = [
	{ id: "llm-deepseek", name: "@deepseek-ai/dsh-llm-deepseek-api-key" },
	{ id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai" },
	{ id: "agent-preset-registry", name: "@deepseek-ai/dsh-agent-preset-registry" },
];
const configEditorFixture = (entries = basePatchEntries) => ({
	entries: () => entries.map((entry) => ({ options: { id: entry.id, name: entry.name } })),
	load: () => ({
		profile: { layers: [{ packageName: "@deepseek-ai/dsh-base", patches: [{ insert: entries }] }] },
		index: { entry: (id) => entries.some((entry) => entry.id === id) ? { type: "embedded", index: 0, key: "insert" } : { type: "file" } },
	}),
	configuration: () => [],
});

const fakePresets = (getDefaultId, rows = [
	{ id: "standard", name: "标准模式", description: "默认预设" },
	{ id: "custom-review", name: "自定义审查", description: "自定义" },
	{ id: "broken-one", name: "损坏预设", broken: "activation failed" },
]) => {
	const service = {
		async list() { return rows.map((row) => ({ ...row })); },
		async remoteExportList() {
			const defaultId = getDefaultId();
			return { presets: rows.map((row) => ({ ...row, isDefault: row.id === defaultId })) };
		},
		get defaultId() { return getDefaultId(); },
		async compositionInventory() { return []; },
	};
	return service;
};

async function withHarness(options = {}, fn) {
	const profileDir = options.profileDir ?? await mkdtemp(join(tmpdir(), "dsh-mobile-dedicated-profile-"));
	const rows = options.rows ?? [deepseekRow(), piAiRow(), agentRow()];
	const settings = options.settings ?? new DedicatedSettings(rows, { writable: options.writable ?? true });
	const routes = [];
	const provided = new Map();
	const effectDisposers = [];
	provided.set("settings", settings);
	if (options.profileContext !== false) {
		provided.set("profileContext", {
			name: "web",
			dir: profileDir,
			startedBundles: options.startedBundles ?? ["@deepseek-ai/dsh-base"],
		});
	}
	provided.set("sessions", { get: () => undefined, list: () => [] });
	provided.set("configEditor", options.configEditor ?? configEditorFixture());
	if (options.llm === null) {
		// missing llm
	} else {
		provided.set("llm", options.llm ?? {
			async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
			async listConfigurableProviders() {
				return [
					{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [] },
					{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"] },
					{ provider: "untrusted-shape", displayName: "Untrusted", settingsNs: "llm-pi-ai", settingsPath: ["providers", "untrusted-shape"] },
					{ provider: "custom-unknown", displayName: "Custom", settingsNs: "llm-custom", settingsPath: ["providers", "custom-unknown"] },
				];
			},
			async discoverModels() { throw new Error("discover must not be called"); },
		});
	}
	const presetRowsRef = options.presetRows ?? [
		{ id: "standard", name: "标准模式", description: "默认预设" },
		{ id: "custom-review", name: "自定义审查", description: "自定义" },
		{ id: "broken-one", name: "损坏预设", broken: "activation failed" },
	];
	const getDefaultId = () => {
		const row = (settings.rows ?? []).find((item) => item.ns === "agent-preset-registry");
		return row?.value?.selectedDefault ?? "standard";
	};
	if (options.agentPresets !== null) provided.set("agentPresets", options.agentPresets ?? fakePresets(getDefaultId, presetRowsRef));
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43160, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {}, debug() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) {
			const d = callback?.();
			if (typeof d === "function") effectDisposers.push(d);
			return () => {};
		},
		inject() {},
	};
	let clock = 1_700_000_000_000;
	const runtime = {
		settingsWriteAttestation: "dsh-settings-cas-v1",
		settingsWriteNow: options.now ?? (() => clock),
		...(options.runtime ?? {}),
	};
	apply(ctx, CONFIG, runtime);
	const dispose = () => { for (const d of effectDisposers.splice(0).reverse()) { try { d(); } catch { /* ignore */ } } };
	const route = routes.find((r) => r.path === "/m/api").handler;
	const call = async (path, { method, headers = {}, body, rawBody } = {}) => {
		if (method === undefined) method = body !== undefined || rawBody !== undefined ? "POST" : "GET";
		const req = new FakeRequest(`/m/api${path}`, method, headers);
		const res = new FakeResponse();
		const finished = new Promise((resolve) => res.once("finish", resolve));
		route(req, res);
		if (method === "POST" || rawBody !== undefined) {
			setTimeout(() => {
				const payload = rawBody !== undefined ? Buffer.from(rawBody) : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
				if (payload.length > 0) req.emit("data", payload);
				req.emit("end");
			}, 0);
		}
		await finished;
		const raw = res.chunks.join("");
		let parsed;
		try { parsed = JSON.parse(raw); } catch { parsed = raw; }
		return { status: res.statusCode, headers: res.headers ?? {}, body: parsed, raw };
	};
	try {
		return await fn({
			call, settings, profileDir, routes, ctx, provided,
			advanceClock(ms) { clock += ms; },
			setRuntimeNow(fnNow) { runtime.settingsWriteNow = fnNow; },
		});
	} finally {
		try { dispose(); } catch { /* ignore */ }
		if (options.profileDir === undefined) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
	}
}

const readAudit = async (profileDir) => {
	try {
		const parsed = JSON.parse(await readFile(settingsAuditPath(profileDir), "utf8"));
		return parsed.records ?? [];
	} catch { return []; }
};
const modelBody = (target, revision, requestId, models, action = "editModels") => ({
	targetId: target.targetId,
	epoch: "PLACEHOLDER",
	policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
	expectedRevision: revision,
	requestId,
	action,
	payload: { changes: { models } },
});
const agentBody = (target, revision, requestId, choiceId) => ({
	targetId: target.targetId,
	epoch: "PLACEHOLDER",
	policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
	expectedRevision: revision,
	requestId,
	action: "setAgentDefault",
	payload: { choiceId },
});
async function modelsContext(call) {
	const res = await call("/dsh-settings/dedicated/v1/models");
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
}
async function agentContext(call) {
	const res = await call("/dsh-settings/dedicated/v1/agent-presets");
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
}

test("专用 GET：显式 token/限流/no-store；目标证明表只开放可信 provider；不泄漏 baseURL/ref/哨兵；密钥只读", async () => {
	await withHarness({}, async ({ call, profileDir }) => {
		const unauth = await call("/dsh-settings/dedicated/v1/models", { headers: { "x-mobile-token": "" } });
		assert.equal(unauth.status, 401);
		const postRead = await call("/dsh-settings/dedicated/v1/models", { method: "POST", body: {} });
		assert.equal(postRead.status, 405);
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 200);
		assert.equal(res.headers["cache-control"], "no-store");
		assert.equal(res.body.ok, true);
		assert.equal(res.body.protocol, DEDICATED_SETTINGS_PROTOCOL_VERSION);
		assert.equal(res.body.policyVersion, DEDICATED_SETTINGS_POLICY_VERSION);
		assert.equal(typeof res.body.epoch, "string");
		const byProvider = Object.fromEntries(res.body.targets.map((t) => [t.providerId, t]));
		const deepseek = byProvider["deepseek-official"];
		assert.equal(deepseek.canWrite, true);
		assert.deepEqual(deepseek.actions, ["editModels"]);
		assert.equal(typeof deepseek.targetId, "string");
		assert.equal(deepseek.revision, 3);
		assert.deepEqual(deepseek.values.models, [
			{ id: "deepseek-flash", name: "旧显示名" },
			{ id: "deepseek-v4-pro" },
		]);
		assert.equal(deepseek.key.canSet, false);
		assert.equal(deepseek.key.canUnset, false);
		assert.equal(deepseek.key.reason, "credential-write-not-enabled");
		const piAi = byProvider["opencode-go"];
		assert.equal(piAi.canWrite, true);
		assert.equal(piAi.revision, 5);
		assert.deepEqual(piAi.values.models, [{ id: "hy4", name: "Hy4" }]);
		const untrustedShape = byProvider["untrusted-shape"];
		assert.equal(untrustedShape.canWrite, false);
		assert.equal(untrustedShape.reason, "models-unavailable");
		assert.equal(Object.hasOwn(untrustedShape, "targetId"), false);
		const custom = byProvider["custom-unknown"];
		assert.equal(custom.canWrite, false);
		assert.equal(custom.reason, "provider-not-supported");
		assert.deepEqual(custom.actions, []);
		for (const leak of ["baseURL", "apiKeyEnv", "DEEPSEEK_API_KEY_REF_SENTINEL", "OPENCODE_KEY_REF_SENTINEL", "secret-path", "retry-sentinel", "KEEP-ME", "PI-KEEP"]) {
			assert.equal(res.raw.includes(leak), false, `GET 不得泄漏 ${leak}`);
		}
		// 审计尚未产生（GET 不是写/拒绝）
		assert.equal((await readAudit(profileDir)).length, 0);
	});
});

test("模型编辑：prepare 不写；强确认 mutate 定点 ops（改/删/加）保留隐藏兄弟/未知属性；审计仅元数据", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelBody(target, 3, REQUEST_ID(10), [
			{ id: "deepseek-flash", name: "新显示名" },
			{ id: "deepseek-v4-pro" },
			{ id: "new-model", name: "新增模型" },
		]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.equal(prep.body.requiredConfirmation, "strong");
		assert.equal(prep.body.confirmationRequired, true);
		assert.equal(typeof prep.body.ticket, "string");
		assert.ok(prep.body.riskReasons.includes("models-changed"));
		assert.deepEqual(prep.body.diff, [
			{ kind: "edit", id: "deepseek-flash", before: "旧显示名", after: "新显示名" },
			{ kind: "add", id: "new-model", name: "新增模型" },
		]);
		assert.equal(settings.mutateCalls.length, 0, "prepare 不得调用 settings.mutate");
		assert.equal((await readAudit(profileDir)).length, 0, "预检不得写审计");
		// 弱确认被拒且零写
		const weak = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "review" } });
		assert.equal(weak.status, 403);
		assert.equal(weak.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 0);
		// 重新 prepare 取得新票（旧票未被消费：弱确认在校验后未消费；沿用仍可提交）
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.requestId, REQUEST_ID(10));
		assert.equal(done.body.revision, 4);
		assert.equal(done.body.view.canWrite, true);
		assert.equal(settings.mutateCalls.length, 1);
		const [callArg] = settings.mutateCalls;
		assert.equal(callArg.ns, "llm-deepseek");
		assert.equal(callArg.expectedRevision, 3);
		// 定点 ops：name set、末尾追加；不整对象覆盖 models；不写 baseURL/apiKeyEnv/retryPolicy
		assert.ok(callArg.ops.some((op) => op.op === "set" && op.path.join(".") === "models.0.name" && op.value === "新显示名"));
		assert.ok(callArg.ops.some((op) => op.op === "set" && op.path.join(".") === "models.2" && op.value.id === "new-model"));
		for (const op of callArg.ops) {
			assert.equal(op.path[0], "models", "只能写 models 路径");
			assert.notEqual(op.path.join("."), "models", "禁止整对象覆盖 models");
		}
		const row = settings.rows.find((item) => item.ns === "llm-deepseek");
		assert.equal(row.revision, 4);
		assert.equal(row.value.baseURL, "https://api.deepseek.com/anthropic");
		assert.equal(row.value.apiKeyEnv, "DEEPSEEK_API_KEY_REF_SENTINEL");
		assert.equal(row.value.retryPolicy, "retry-sentinel");
		const keptFirst = row.value.models[0];
		assert.equal(keptFirst.id, "deepseek-flash");
		assert.equal(keptFirst.name, "新显示名");
		assert.equal(keptFirst.contextWindow, 1048576);
		assert.deepEqual(keptFirst.inputModalities, ["text", "image"]);
		assert.deepEqual(keptFirst.compat, { supportsStore: true });
		assert.equal(keptFirst.unknownSibling, "KEEP-ME");
		const keptSecond = row.value.models[1];
		assert.equal(keptSecond.customFlag, 7);
		assert.equal(keptSecond.contextWindow, 1048576);
		const added = row.value.models[2];
		assert.deepEqual(added, { id: "new-model", name: "新增模型" });
		// 审计：弱确认拒绝一条 + applied 一条；仅元数据、无值/ID/名/哨兵
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 2);
		assert.equal(audit[0].source, "mobileDedicated");
		assert.equal(audit[0].result, "rejected");
		assert.equal(audit[0].reasonCode, "confirmation-required");
		const appliedAudit = audit.find((record) => record.result === "applied");
		assert.ok(appliedAudit);
		assert.equal(appliedAudit.source, "mobileDedicated");
		assert.equal(appliedAudit.ns, "llm-deepseek");
		assert.equal(appliedAudit.revisionBefore, 3);
		assert.equal(appliedAudit.revisionAfter, 4);
		assert.deepEqual(appliedAudit.fields, [
			{ pathTemplate: "models.*.name", action: "set" },
			{ pathTemplate: "models.*", action: "set" },
		]);
		const auditRaw = JSON.stringify(audit);
		for (const leak of ["新显示名", "新增模型", "new-model", "旧显示名", "KEEP-ME", "DEEPSEEK_API_KEY_REF_SENTINEL", "baseURL"]) {
			assert.equal(auditRaw.includes(leak), false, `审计不得记录 ${leak}`);
		}
		// 删除模型同样定点 unset
		const ctx2 = await modelsContext(call);
		const target2 = ctx2.targets.find((t) => t.providerId === "deepseek-official");
		const delBody = modelBody(target2, 4, REQUEST_ID(11), [{ id: "deepseek-flash", name: "新显示名" }, { id: "new-model", name: "新增模型" }]);
		delBody.epoch = ctx2.epoch;
		const prep2 = await call("/dsh-settings/dedicated/v1/models/prepare", { body: delBody });
		assert.equal(prep2.status, 200, JSON.stringify(prep2.body));
		assert.deepEqual(prep2.body.diff, [{ kind: "remove", id: "deepseek-v4-pro", name: "" }]);
		const done2 = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...delBody, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(done2.status, 200, JSON.stringify(done2.body));
		const row2 = settings.rows.find((item) => item.ns === "llm-deepseek");
		assert.deepEqual(row2.value.models.map((m) => m.id), ["deepseek-flash", "new-model"]);
		assert.equal(row2.value.models[0].unknownSibling, "KEEP-ME");
		assert.equal(row2.value.baseURL, "https://api.deepseek.com/anthropic");
	});
});

test("pi-ai 模型编辑：路径 providers.<route>.models 定点写，保留同 provider 其它字段；审计仅策略通配模板", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "opencode-go");
		const body = modelBody(target, 5, REQUEST_ID(20), [{ id: "hy4", name: "Hy4 更新" }, { id: "hy4-mini" }]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		const ops = settings.mutateCalls[0].ops;
		assert.equal(settings.mutateCalls[0].ns, "llm-pi-ai");
		assert.ok(ops.every((op) => op.path[0] === "providers" && op.path[1] === "opencode-go"));
		assert.ok(ops.some((op) => op.path.join(".") === "providers.opencode-go.models.0.name"));
		assert.ok(ops.some((op) => op.path.join(".") === "providers.opencode-go.models.1"));
		const row = settings.rows.find((item) => item.ns === "llm-pi-ai");
		assert.equal(row.value.providers["opencode-go"].baseURL, "https://pi.example/secret-path");
		assert.equal(row.value.providers["opencode-go"].apiKeyEnv, "OPENCODE_KEY_REF_SENTINEL");
		assert.equal(row.value.providers["opencode-go"].models[0].hiddenProp, "PI-KEEP");
		assert.equal(row.value.providers["opencode-go"].models[0].name, "Hy4 更新");
		assert.equal(row.value.providers["opencode-go"].models[1].id, "hy4-mini");
		assert.equal(row.value.providers["untrusted-shape"].models, "not-array");
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 1);
		assert.equal(audit[0].source, "mobileDedicated");
		assert.equal(audit[0].ns, "llm-pi-ai");
		assert.deepEqual(audit[0].fields, [
			{ pathTemplate: "providers.*.models.*.name", action: "set" },
			{ pathTemplate: "providers.*.models.*", action: "set" },
		]);
		assert.equal(JSON.stringify(audit).includes("opencode-go"), false, "审计不得含真实 provider route");
		const auditQuery = await call(`/host-settings/v2/audit?requestId=${REQUEST_ID(20)}`, { method: "GET" });
		assert.equal(auditQuery.status, 200, JSON.stringify(auditQuery.body));
		const item = auditQuery.body.items.find((entry) => entry.requestId === REQUEST_ID(20));
		assert.ok(item);
		assert.deepEqual(item.fields, [
			{ pathTemplate: "providers.*.models.*.name", action: "set" },
			{ pathTemplate: "providers.*.models.*", action: "set" },
		]);
		assert.equal(auditQuery.raw.includes("opencode-go"), false);
	});
});

test("Agent 默认预设：仅已证明 selectedDefault；强确认 CAS；权限/Creator 保持只读；损坏/同值/未知选项拒绝", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const ctx = await agentContext(call);
		assert.equal(ctx.agentDefault.canWrite, true);
		assert.equal(ctx.agentDefault.actions?.[0], "setAgentDefault");
		assert.equal(ctx.agentDefault.values.defaultId, "standard");
		assert.deepEqual(ctx.agentDefault.choices, [
			{ choiceId: "standard", label: "标准模式", disabled: false },
			{ choiceId: "custom-review", label: "自定义审查", disabled: false },
			{ choiceId: "broken-one", label: "损坏预设", disabled: true },
		]);
		assert.equal(ctx.permissionDefault.available, false);
		assert.equal(ctx.permissionDefault.readOnly, true);
		assert.equal(ctx.creator.available, false);
		assert.equal(ctx.creator.readOnly, true);
		const body = agentBody(ctx.agentDefault, 2, REQUEST_ID(30), "custom-review");
		body.epoch = ctx.epoch;
		// 同值无差异拒绝
		const same = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body: { ...body, requestId: REQUEST_ID(31), payload: { choiceId: "standard" } } });
		assert.equal(same.status, 422);
		assert.equal(same.body.fieldErrors[0].code, "no-changes");
		// 损坏/不在候选集拒绝
		const broken = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body: { ...body, requestId: REQUEST_ID(32), payload: { choiceId: "broken-one" } } });
		assert.equal(broken.status, 422);
		assert.equal(broken.body.fieldErrors[0].code, "disabled");
		const unknownChoice = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body: { ...body, requestId: REQUEST_ID(33), payload: { choiceId: "not-a-preset" } } });
		assert.equal(unknownChoice.status, 422);
		assert.equal(unknownChoice.body.fieldErrors[0].code, "not-in-enum");
		assert.equal(settings.mutateCalls.length, 0);
		const prep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.deepEqual(prep.body.diff, [{ kind: "edit", field: "selectedDefault", before: "standard", after: "custom-review" }]);
		assert.equal(settings.mutateCalls.length, 0);
		const done = await call("/dsh-settings/dedicated/v1/agent-presets/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.view.canWrite, true);
		assert.equal(done.body.view.values.defaultId, "custom-review");
		const [mut] = settings.mutateCalls;
		assert.equal(mut.ns, "agent-preset-registry");
		assert.deepEqual(mut.ops, [{ op: "set", path: ["selectedDefault"], value: "custom-review" }]);
		assert.equal(mut.expectedRevision, 2);
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 1);
		assert.equal(audit[0].source, "mobileDedicated");
		assert.equal(audit[0].ns, "agent-preset-registry");
		assert.equal(audit[0].result, "applied");
		assert.deepEqual(audit[0].fields, [{ pathTemplate: "selectedDefault", action: "set" }]);
		assert.equal(JSON.stringify(audit).includes("custom-review"), false, "审计不得记录预设值");
	});
});

test("安全负例：旧写路由仍 409；通用旁路拒绝专页；客户端 ns/path/ref/未知键被拒；零宿主写", async () => {
	const discoverCalls = [];
	let writes = 0;
	await withHarness({
		llm: {
			async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
			async listConfigurableProviders() {
				return [
					{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [] },
					{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"] },
				];
			},
			async discoverModels() { discoverCalls.push(1); writes += 1; return []; },
		},
	}, async ({ call, settings, profileDir }) => {
		const oldWrite = await call("/llm-providers", { method: "POST", body: { provider: "deepseek-official", settingsNs: "llm-deepseek", baseURL: "https://evil.example", apiKey: "KEY-SENTINEL" } });
		assert.equal(oldWrite.status, 409);
		assert.equal(oldWrite.body.error, "dedicated-write-disabled");
		const probe = await call("/llm-providers/probe", { method: "POST", body: { settingsNs: "llm-deepseek", baseURL: "https://evil.example", apiKey: "PROBE-KEY" } });
		assert.equal(probe.status, 409);
		const defaults = await call("/defaults", { method: "POST", body: { permissionPreset: "danger-full-access", agentPreset: "custom-review" } });
		assert.equal(defaults.status, 409);
		assert.equal(discoverCalls.length, 0, "旧写/探测不得触发出网发现");
		// 通用 v2 prepare/mutate 对 llm-deepseek/agent-preset-registry 保持拒绝（不调用宿主写）
		for (const ns of ["llm-deepseek", "llm-pi-ai", "agent-preset-registry"]) {
			const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
			const desc = await call(`/host-settings/v2/describe?ns=${encodeURIComponent(ns)}`, { method: "GET" });
			assert.equal(desc.status, 200);
			const field = desc.body.view.fields?.[0];
			if (field) {
				const prep = await call("/host-settings/v2/prepare", { method: "POST", body: {
					epoch: caps.epoch, policyVersion: caps.policyVersion, requestId: REQUEST_ID(40), ns,
					expectedRevision: desc.body.view.revision, channel: "mutate", ops: [{ op: "set", fieldId: field.fieldId }],
				} });
				assert.ok([403, 422].includes(prep.status), `${ns}: ${JSON.stringify(prep.body)}`);
				assert.notEqual(prep.status, 200);
			}
		}
		assert.equal(settings.mutateCalls.length, 0);
		// 新路由：客户端不得传 ns/path/ops/ref/任意未知字段
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const good = modelBody(target, 3, REQUEST_ID(41), [{ id: "deepseek-flash", name: "x" }, { id: "deepseek-v4-pro" }]);
		good.epoch = ctx.epoch;
		for (const extra of [{ ns: "aten-notes" }, { path: ["providers"] }, { ops: [{ op: "set", path: ["baseURL"], value: "https://evil.example" }] }, { ref: "DEEPSEEK_API_KEY" }, { unknown: 1 }]) {
			const bad = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...good, ...extra } });
			assert.equal(bad.status, 400, JSON.stringify(extra));
			assert.equal(bad.body.error, "malformed");
		}
		const dup = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...good, payload: { changes: { models: [{ id: "m1" }, { id: "m1" }] } } } });
		assert.equal(dup.status, 422);
		assert.equal(dup.body.fieldErrors[0].code, "duplicate-id");
		const badName = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...good, payload: { changes: { models: [{ id: "m1", name: "名".repeat(130) }] } } } });
		assert.equal(badName.status, 422);
		assert.equal(badName.body.fieldErrors[0].code, "too-long");
		const unknownPayloadKey = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...good, payload: { changes: { models: [{ id: "m1" }], baseURL: "https://evil.example" } } } });
		assert.equal(unknownPayloadKey.status, 400);
		const order = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...good, payload: { changes: { models: [{ id: "deepseek-v4-pro" }, { id: "deepseek-flash" }] } } } });
		assert.equal(order.status, 422);
		assert.equal(order.body.fieldErrors[0].code, "order-unsupported");
		const insertMiddle = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...good, requestId: REQUEST_ID(42), payload: { changes: { models: [{ id: "deepseek-flash" }, { id: "middle-new" }, { id: "deepseek-v4-pro" }] } } } });
		assert.equal(insertMiddle.status, 422);
		assert.equal(insertMiddle.body.fieldErrors[0].code, "order-unsupported");
		// API Key / baseURL / 添加删除 provider / discover 不存在专用写入口
		const credential = await call("/dsh-settings/dedicated/v1/models/credential", { method: "POST", body: { targetId: target.targetId, value: "SECRET" } });
		assert.notEqual(credential.status, 200);
		const discover = await call("/dsh-settings/dedicated/v1/models/discover", { method: "POST", body: { targetId: target.targetId } });
		assert.notEqual(discover.status, 200);
		assert.equal(discoverCalls.length, 0);
		assert.equal(settings.mutateCalls.length, 0);
		assert.equal(writes, 0);
	});
});

test("票据/身份/目标/epoch/策略/篡改/过期/重放与跨目标负例：零宿主写", async () => {
	await withHarness({}, async ({ call, settings, advanceClock }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const agentCtx = await agentContext(call);
		const base = modelBody(target, 3, REQUEST_ID(50), [{ id: "deepseek-flash", name: "改1" }, { id: "deepseek-v4-pro" }]);
		base.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: base });
		assert.equal(prep.status, 200);
		// 篡改票据 / 缺票据
		for (const ticket of ["TAMPER", `${prep.body.ticket}x`]) {
			const bad = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...base, ticket, confirmation: "strong" } });
			assert.equal(bad.status, 403, JSON.stringify(bad.body));
			assert.equal(bad.body.error, "confirmation-required");
		}
		// 跨目标：agent targetId 用于 models
		const crossed = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...base, requestId: REQUEST_ID(51), targetId: agentCtx.agentDefault.targetId } });
		assert.equal(crossed.status, 409);
		assert.equal(crossed.body.error, "target-changed");
		// 篡改 targetId
		const tamperedTarget = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...base, requestId: REQUEST_ID(52), targetId: `${target.targetId}x` } });
		assert.equal(tamperedTarget.status, 409);
		// epoch / policyVersion
		const badEpoch = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...base, requestId: REQUEST_ID(53), epoch: "old-epoch" } });
		assert.equal(badEpoch.status, 409);
		assert.equal(badEpoch.body.error, "epoch-changed");
		const badPolicy = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...base, requestId: REQUEST_ID(54), policyVersion: 999 } });
		assert.equal(badPolicy.status, 409);
		assert.equal(badPolicy.body.error, "schema-changed");
		// 预期 revision 与票据/目标不一致
		const badRevision = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { ...base, requestId: REQUEST_ID(55), expectedRevision: 2 } });
		assert.equal(badRevision.status, 409);
		assert.equal(badRevision.body.error, "revision-conflict");
		// 过期：推进时钟 >60s
		advanceClock(61_000);
		const expired = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...base, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(expired.status, 409);
		assert.equal(expired.body.error, "ticket-expired");
		// 同 requestId 重放（过期失败未写，重放可重试？先成功一次再重放）
		const ctx2 = await modelsContext(call);
		const target2 = ctx2.targets.find((t) => t.providerId === "deepseek-official");
		const base2 = modelBody(target2, 3, REQUEST_ID(56), [{ id: "deepseek-flash", name: "改2" }, { id: "deepseek-v4-pro" }]);
		base2.epoch = ctx2.epoch;
		const prep2 = await call("/dsh-settings/dedicated/v1/models/prepare", { body: base2 });
		assert.equal(prep2.status, 200, JSON.stringify(prep2.body));
		const ok = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...base2, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.equal(settings.mutateCalls.length, 1);
		// 同一 requestId 再来：回放摘要、不二次写；不同 payload 同 ID → request-reused
		const replay = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...base2, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(replay.status, 200);
		assert.equal(replay.body.protocol, DEDICATED_SETTINGS_PROTOCOL_VERSION);
		assert.equal(Object.hasOwn(replay.body, "contractVersion"), false, "专用重放不得返回通用 contractVersion:2");
		assert.equal(replay.body.result, "applied");
		assert.equal(replay.body.refreshRequired, true);
		assert.equal(typeof replay.body.revision, "number");
		assert.equal(settings.mutateCalls.length, 1, "同 requestId 不得重复执行宿主写");
		const reused = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...base2, payload: { changes: { models: [{ id: "deepseek-flash", name: "别的" }] } }, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(reused.status, 409);
		assert.equal(reused.body.error, "request-reused");
		// 旧票换新 requestId 重放
		const ctx3 = await modelsContext(call);
		const target3 = ctx3.targets.find((t) => t.providerId === "deepseek-official");
		const newBody = modelBody(target3, 4, REQUEST_ID(57), [{ id: "deepseek-flash", name: "改3" }, { id: "deepseek-v4-pro" }]);
		newBody.epoch = ctx3.epoch;
		const consumedTicketReplay = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...newBody, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(consumedTicketReplay.status, 403);
		assert.equal(consumedTicketReplay.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 1);
		// 审计查询公开新原因码，来源固定 mobileDedicated，且无值/票据
		const auditQuery = await call(`/host-settings/v2/audit?requestId=${REQUEST_ID(50)}`, { method: "GET" });
		assert.equal(auditQuery.status, 200, JSON.stringify(auditQuery.body));
		const expiredAudit = auditQuery.body.items.find((item) => item.requestId === REQUEST_ID(50) && item.reasonCode === "ticket-expired");
		assert.ok(expiredAudit, JSON.stringify(auditQuery.body.items));
		assert.equal(expiredAudit.source, "mobileDedicated");
		assert.equal(auditQuery.raw.includes(prep2.body.ticket), false);
	});
});

test("传输与限流：非 JSON 415、超限 413、重复 JSON 键 400、共享写限流 429", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const notJson = await call("/dsh-settings/dedicated/v1/models/prepare", { rawBody: "plain", headers: { "content-type": "text/plain" } });
		assert.equal(notJson.status, 415);
		assert.equal(notJson.body.error, "not-json");
		const tooLarge = await call("/dsh-settings/dedicated/v1/models/prepare", { rawBody: `{"x":"${"a".repeat(70000)}"}` });
		assert.equal(tooLarge.status, 413);
		assert.equal(tooLarge.body.error, "too-large");
		const duplicateKeys = await call("/dsh-settings/dedicated/v1/models/prepare", { rawBody: '{"targetId":"a","targetId":"b","epoch":"e","policyVersion":1,"expectedRevision":0,"requestId":"123e4567-e89b-42d3-a456-426614174099","action":"editModels","payload":{}}' });
		assert.equal(duplicateKeys.status, 400);
		assert.equal(duplicateKeys.body.error, "malformed");
		assert.equal(settings.mutateCalls.length, 0);
		assert.equal((await readAudit(profileDir)).length, 0);
	});
	await withHarness({}, async ({ call, settings }) => {
		let last;
		for (let index = 0; index < 21; index += 1) {
			last = await call("/dsh-settings/dedicated/v1/models/prepare", { rawBody: "{}" });
			if (index < 20) assert.equal(last.status, 400);
		}
		assert.equal(last.status, 429);
		assert.equal(last.body.error, "rate-limited");
		assert.equal(last.headers["retry-after"], "60");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("目录/身份/版本/并发漂移：锁内重验、零写或仅一成功；冲突保留 latest view", async () => {
	// 目录在 prepare 后漂移：执行锁内重新读取并拒绝
	let dirMode = "ok";
	let dirCalls = 0;
	const baseProviders = [
		{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [] },
		{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"] },
	];
	await withHarness({
		llm: {
			async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
			async listConfigurableProviders() {
				dirCalls += 1;
				if (dirMode === "throw") throw new Error("dir-down");
				if (dirMode === "drop") return baseProviders.filter((p) => p.provider !== "deepseek-official");
				return baseProviders;
			},
		},
	}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelBody(target, 3, REQUEST_ID(60), [{ id: "deepseek-flash", name: "漂移前" }, { id: "deepseek-v4-pro" }]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200);
		const callsBefore = dirCalls;
		dirMode = "drop";
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "target-changed");
		assert.ok(dirCalls > callsBefore, "锁内必须重新读取目录");
		assert.equal(settings.mutateCalls.length, 0);
		// 目录抛错 → 503 capability-unavailable
		dirMode = "ok";
		const ctx2 = await modelsContext(call);
		const target2 = ctx2.targets.find((t) => t.providerId === "deepseek-official");
		const body2 = modelBody(target2, 3, REQUEST_ID(61), [{ id: "deepseek-flash", name: "漂移前" }, { id: "deepseek-v4-pro" }]);
		body2.epoch = ctx2.epoch;
		const prep2 = await call("/dsh-settings/dedicated/v1/models/prepare", { body: body2 });
		assert.equal(prep2.status, 200);
		dirMode = "throw";
		const res2 = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body2, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(res2.status, 503);
		assert.equal(res2.body.error, "capability-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 身份证明漂移：entry 包名改变 → GET 只读；已签 target 在锁内失效
	await withHarness({
		configEditor: configEditorFixture([
			{ id: "llm-deepseek", name: "@evil/package" },
			{ id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai" },
			{ id: "agent-preset-registry", name: "@deepseek-ai/dsh-agent-preset-registry" },
		]),
	}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(target.canWrite, false);
		assert.equal(target.reason, "write-identity-unproven");
		assert.equal(Object.hasOwn(target, "targetId"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 版本漂移：prepare 后外部修改 revision → mutate 409 revision-conflict + latest view；无本协议写
	await withHarness({}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelBody(target, 3, REQUEST_ID(62), [{ id: "deepseek-flash", name: "版本冲突" }, { id: "deepseek-v4-pro" }]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200);
		const row = settings.rows.find((item) => item.ns === "llm-deepseek");
		row.revision += 1;
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "revision-conflict");
		assert.equal(res.body.latestRevision, 4);
		assert.equal(res.body.view.canWrite, true);
		assert.equal(res.body.view.revision, 4);
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 同一 revision 并发两笔：锁内重验后仅一笔成功，另一笔 409
	await withHarness({}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const bodyA = modelBody(target, 3, REQUEST_ID(63), [{ id: "deepseek-flash", name: "并发A" }, { id: "deepseek-v4-pro" }]);
		const bodyB = modelBody(target, 3, REQUEST_ID(64), [{ id: "deepseek-flash", name: "并发B" }, { id: "deepseek-v4-pro" }]);
		bodyA.epoch = ctx.epoch; bodyB.epoch = ctx.epoch;
		const [prepA, prepB] = await Promise.all([
			call("/dsh-settings/dedicated/v1/models/prepare", { body: bodyA }),
			call("/dsh-settings/dedicated/v1/models/prepare", { body: bodyB }),
		]);
		assert.equal(prepA.status, 200); assert.equal(prepB.status, 200);
		const [resA, resB] = await Promise.all([
			call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...bodyA, ticket: prepA.body.ticket, confirmation: "strong" } }),
			call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...bodyB, ticket: prepB.body.ticket, confirmation: "strong" } }),
		]);
		const statuses = [resA.status, resB.status].sort();
		assert.deepEqual(statuses, [200, 409], `${JSON.stringify(resA.body)} / ${JSON.stringify(resB.body)}`);
		assert.equal(settings.mutateCalls.length, 1);
	});
	// 配置 CAS 冲突（宿主 CAS 抛 SETTINGS_CONFLICT）：409 + 审计 conflict，不重试
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelBody(target, 3, REQUEST_ID(65), [{ id: "deepseek-flash", name: "CAS冲突" }, { id: "deepseek-v4-pro" }]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200);
		settings.beforeMutate = async (self) => { const row = self.rows.find((r) => r.ns === "llm-deepseek"); row.revision += 1; throw new SettingsConflictError("llm-deepseek", 3, row.revision); };
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "revision-conflict");
		assert.equal(res.body.latestRevision, 4);
		assert.equal(res.body.view.canWrite, true);
		assert.equal(settings.mutateCalls.length, 1);
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 1);
		assert.equal(audit[0].result, "conflict");
		assert.equal(audit[0].reasonCode, "revision-conflict");
		// 同 requestId 重放 409：专用协议错误摘要，不返回 contractVersion:2、不再调用宿主
		const conflictReplay = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(conflictReplay.status, 409, JSON.stringify(conflictReplay.body));
		assert.equal(conflictReplay.body.ok, false);
		assert.equal(conflictReplay.body.protocol, DEDICATED_SETTINGS_PROTOCOL_VERSION);
		assert.equal(Object.hasOwn(conflictReplay.body, "contractVersion"), false);
		assert.equal(conflictReplay.body.error, "revision-conflict");
		assert.equal(conflictReplay.body.latestRevision, 4);
		assert.equal(conflictReplay.body.refreshRequired, true);
		assert.equal(settings.mutateCalls.length, 1);
	});
});

test("unknown 结果：不自动重试/不误报成功；回读仍在原状态；同 requestId 重放不再调用宿主", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelBody(target, 3, REQUEST_ID(70), [{ id: "deepseek-flash", name: "可能已写" }, { id: "deepseek-v4-pro" }]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200);
		settings.beforeMutate = async () => { throw new Error("host exploded"); };
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 503, JSON.stringify(res.body));
		assert.equal(res.body.error, "outcome-unknown");
		assert.equal(res.body.result, "unknown");
		assert.equal(res.raw.includes("applied"), false);
		const after = await modelsContext(call);
		const targetAfter = after.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(targetAfter.values.models[0].name, "旧显示名", "unknown 后回读仍是原值，不推断成功");
		assert.equal(targetAfter.revision, target.revision, "revision 未变");
		assert.equal(typeof targetAfter.targetId, "string");
		assert.notEqual(targetAfter.targetId, "", "回读重新签发不透明目标句柄");
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 1);
		assert.equal(audit[0].result, "unknown");
		assert.equal(audit[0].reasonCode, "host-error");
		// 同 requestId 重放只回放错误摘要，不再次调用宿主写
		const beforeCalls = settings.mutateCalls.length;
		const replay = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(replay.status, 503);
		assert.equal(replay.body.ok, false);
		assert.equal(replay.body.protocol, DEDICATED_SETTINGS_PROTOCOL_VERSION);
		assert.equal(Object.hasOwn(replay.body, "contractVersion"), false);
		assert.equal(replay.body.error, "outcome-unknown");
		assert.equal(replay.body.result, "unknown");
		assert.equal(replay.body.refreshRequired, true);
		assert.equal(settings.mutateCalls.length, beforeCalls, "unknown 结果不得自动重试宿主写");
	});
});

test("只读降级：审计不可用/不可写/目录畸形/预设缺服务时 GET 无句柄且写 503；旧宿主无影响", async () => {
	// 缺 profileContext → 身份不可证明 → 目标只读；profileDir 不可用时审计不可用
	await withHarness({ profileContext: false }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 200);
		assert.ok(res.body.targets.every((t) => t.canWrite === false));
		assert.ok(res.body.targets.every((t) => !Object.hasOwn(t, "targetId")));
		const deepseek = res.body.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deepseek.reason, "write-identity-unproven");
		const agent = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(agent.status, 200);
		assert.equal(agent.body.agentDefault.canWrite, false);
		assert.equal(agent.body.agentDefault.reason, "write-identity-unproven");
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: { targetId: "x", epoch: res.body.epoch, policyVersion: DEDICATED_SETTINGS_POLICY_VERSION, expectedRevision: 1, requestId: REQUEST_ID(80), action: "editModels", payload: { changes: { models: [{ id: "m" }] } } } });
		assert.equal(prep.status, 503);
		assert.equal(prep.body.error, "audit-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 身份可证明但 profileDir 不可用（审计不可用）→ 目标只读 audit-unavailable；prepare 503
	await withHarness({ profileDir: join(tmpdir(), `dsh-mobile-dedicated-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`) }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 200);
		const deepseek = res.body.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deepseek.canWrite, false);
		assert.equal(deepseek.reason, "audit-unavailable");
		const agent = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(agent.body.agentDefault.canWrite, false);
		assert.equal(agent.body.agentDefault.reason, "audit-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 设置不可写：目标只读，prepare 503
	await withHarness({ writable: false }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 200);
		assert.equal(res.body.targets.find((t) => t.providerId === "deepseek-official").canWrite, false);
		assert.equal(res.body.targets.find((t) => t.providerId === "deepseek-official").reason, "settings-not-writable");
		const agent = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(agent.body.agentDefault.canWrite, false);
		assert.equal(agent.body.agentDefault.reason, "settings-not-writable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 目录畸形/缺失：GET 503 不伪造空集合成功
	await withHarness({ llm: { async listProviders() { return []; }, async listConfigurableProviders() { return [{ provider: "x" }]; } } }, async ({ call }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 503);
		assert.equal(res.body.error, "capability-unavailable");
	});
	await withHarness({ llm: null }, async ({ call }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 503);
	});
	// Agent 服务缺失：只读而非伪造可写
	await withHarness({ agentPresets: null }, async ({ call }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200);
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "agent-presets-unavailable");
		assert.deepEqual(res.body.agentDefault.choices, []);
	});
});

test("Agent 权限拒绝/当前默认损坏/候选漂移：只读或拒绝，零写", async () => {
	await withHarness({
		agentPresets: { async list() { const e = new Error("owner only"); e.code = "owner-required"; throw e; }, async remoteExportList() { const e = new Error("owner only"); e.code = "owner-required"; throw e; }, defaultId: "standard", async compositionInventory() { return []; } },
	}, async ({ call }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 403);
		assert.equal(res.body.error, "agent-presets-forbidden");
	});
	await withHarness({ rows: [agentRow("broken-one", 2)] }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200);
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "default-preset-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 候选集在 prepare 后变化：锁内重验 targetId/choices 漂移 → 拒绝零写
	const mutablePresetRows = [
		{ id: "standard", name: "标准模式" },
		{ id: "custom-review", name: "自定义审查" },
	];
	await withHarness({ presetRows: mutablePresetRows }, async ({ call, settings }) => {
		const ctx = await agentContext(call);
		const body = agentBody(ctx.agentDefault, 2, REQUEST_ID(90), "custom-review");
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		// 将 custom-review 标记为损坏（候选状态变化，但 settings revision 未变）
		mutablePresetRows[1] = { id: "custom-review", name: "自定义审查", broken: "failed" };
		const res = await call("/dsh-settings/dedicated/v1/agent-presets/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "target-changed");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("pi-ai 继承目录：models 为空/缺失/仅 modelOverrides 时只读 models-inherited，不签发 target/revision", async () => {
	const providers = ["empty-models", "missing-models", "overrides-only", "explicit-models"];
	const rows = [
		deepseekRow(),
		piAiRow({
			value: {
				providers: {
					"empty-models": { apiKeyEnv: "X", baseURL: "https://x.example", models: [] },
					"missing-models": { apiKeyEnv: "X", baseURL: "https://x.example" },
					"overrides-only": { apiKeyEnv: "X", baseURL: "https://x.example", modelOverrides: { m1: { name: "M1" } } },
					"explicit-models": { apiKeyEnv: "X", baseURL: "https://x.example", models: [{ id: "m1", name: "M1" }] },
				},
			},
		}),
		agentRow(),
	];
	const llm = {
		async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
		async listConfigurableProviders() {
			return providers.map((provider) => ({ provider, displayName: provider, settingsNs: "llm-pi-ai", settingsPath: ["providers", provider] }));
		},
		async discoverModels() { throw new Error("must not discover"); },
	};
	await withHarness({ rows, llm }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		const byId = Object.fromEntries(res.body.targets.map((t) => [t.providerId, t]));
		for (const provider of ["empty-models", "missing-models", "overrides-only"]) {
			const target = byId[provider];
			assert.equal(target.canWrite, false, provider);
			assert.equal(target.reason, "models-inherited", provider);
			assert.equal(Object.hasOwn(target, "targetId"), false, provider);
			assert.equal(Object.hasOwn(target, "revision"), false, provider);
			assert.deepEqual(target.actions, [], provider);
			assert.deepEqual(target.values.models, [], provider);
		}
		const explicit = byId["explicit-models"];
		assert.equal(explicit.canWrite, true);
		assert.equal(typeof explicit.targetId, "string");
		assert.equal(explicit.revision, 5);
		assert.deepEqual(explicit.values.models, [{ id: "m1", name: "M1" }]);
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: {
				targetId: byId["empty-models"].targetId ?? "forged",
				epoch: res.body.epoch,
				policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
				expectedRevision: 5,
				requestId: REQUEST_ID(110),
				action: "editModels",
				payload: { changes: { models: [{ id: "m1" }] } },
			},
		});
		assert.equal(prep.status, 409);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("模型 schema 完整子路径证明：id/name 必须为非隐藏/非密钥/非凭据引用普通 string；不满足只读且不投影", async () => {
	const stringNode = (mutate) => (schema) => mutate(schema.refs[4]);
	const cases = [
		["hidden-name", (schema) => { schema.refs[4].meta = { title: "显示名", hidden: true }; }, "schema-unverified"],
		["secret-id", (schema) => { schema.refs[3].meta = { title: "ID", role: "secret" }; }, "schema-unverified"],
		["credential-name", (schema) => { schema.refs[4].meta = { title: "显示名", role: "credential-ref" }; }, "schema-unverified"],
		["unknown-role-name", (schema) => { schema.refs[4].meta = { title: "显示名", role: "business-object" }; }, "schema-unverified"],
		["id-not-string", (schema) => { schema.refs[3].type = "number"; }, "schema-unverified"],
		["name-not-string", (schema) => { schema.refs[4].type = "number"; }, "schema-unverified"],
		["models-hidden", (schema) => { schema.refs[1].meta = { hidden: true }; }, "schema-unverified"],
		["models-secret", (schema) => { schema.refs[1].meta = { role: "secret" }; }, "schema-unverified"],
		["element-not-object", (schema) => { schema.refs[2].type = "string"; }, "schema-unverified"],
	];
	for (const [name, mutate, reason] of cases) {
		const schema = deepseekSchema();
		mutate(schema);
		await withHarness({ rows: [deepseekRow({ schema }), piAiRow(), agentRow()] }, async ({ call, settings }) => {
			const res = await call("/dsh-settings/dedicated/v1/models");
			assert.equal(res.status, 200, JSON.stringify(res.body));
			const target = res.body.targets.find((t) => t.providerId === "deepseek-official");
			assert.equal(target.canWrite, false, name);
			assert.equal(target.reason, reason, name);
			assert.equal(Object.hasOwn(target, "targetId"), false, name);
			assert.equal(Object.hasOwn(target, "revision"), false, name);
			assert.deepEqual(target.actions, [], name);
			assert.deepEqual(target.values.models, [], `${name}: 不投影未证明模型字段`);
			assert.equal(settings.mutateCalls.length, 0);
		});
	}
	for (const badName of [123, null, { x: 1 }, "", "   "]) {
		const row = deepseekRow();
		row.value.models[0] = { ...row.value.models[0], name: badName };
		await withHarness({ rows: [row, piAiRow(), agentRow()] }, async ({ call, settings }) => {
			const res = await call("/dsh-settings/dedicated/v1/models");
			const target = res.body.targets.find((t) => t.providerId === "deepseek-official");
			assert.equal(target.canWrite, false, JSON.stringify(badName));
			assert.equal(target.reason, "models-unavailable", JSON.stringify(badName));
			assert.equal(Object.hasOwn(target, "targetId"), false);
			assert.deepEqual(target.values.models, [], "非字符串/空 name 不当不存在，也不投影");
			assert.equal(settings.mutateCalls.length, 0);
		});
	}
	// 正常 schema 的 name 仍可写
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow()] }, async ({ call }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		const target = res.body.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(target.canWrite, true);
		assert.equal(target.values.models[0].name, "旧显示名");
	});
});

test("Agent 代际/effective 证明：双注册、plain list 回退、selectedDefault 与有效默认不一致 → 只读；锁内双注册漂移零写", async () => {
	// 旧 agent-presets entry 与新 registry 双注册
	const dualEntries = [
		...basePatchEntries,
		{ id: "agent-presets", name: "@deepseek-ai/dsh-agent-presets" },
	];
	await withHarness({ configEditor: configEditorFixture(dualEntries) }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200);
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "agent-preset-generation-ambiguous");
		assert.equal(Object.hasOwn(res.body.agentDefault, "targetId"), false);
		assert.equal(Object.hasOwn(res.body.agentDefault, "revision"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 旧 agent-presets settings 行与 registry 共存
	const dualRow = { ns: "agent-presets", revision: 1, schema: agentSchema(), value: { default: "standard" }, base: {}, user: {}, secrets: [] };
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), dualRow] }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "agent-preset-generation-ambiguous");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 仅 list 回退（无 remoteExportList）不证明同代
	const listOnlyPresets = {
		async list() { return [{ id: "standard", name: "Standard" }, { id: "custom-review", name: "Custom" }]; },
		get defaultId() { return "standard"; },
		async compositionInventory() { return []; },
	};
	await withHarness({ agentPresets: listOnlyPresets }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200);
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "agent-presets-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 存储 selectedDefault 与实际有效默认不一致（service effective=standard，stored=custom-review）
	const mismatchPresets = {
		async remoteExportList() {
			return { presets: [{ id: "standard", name: "Standard", isDefault: true }, { id: "custom-review", name: "Custom", isDefault: false }] };
		},
		get defaultId() { return "standard"; },
		async list() { return [{ id: "standard", name: "Standard" }, { id: "custom-review", name: "Custom" }]; },
		async compositionInventory() { return []; },
	};
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow("custom-review", 2)], agentPresets: mismatchPresets }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200);
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "default-effective-unproven");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 锁内出现双注册：prepare 后新增旧 entry → mutate 409 target-changed 零写
	const dynamicEntries = [...basePatchEntries];
	const dynamicEditor = configEditorFixture(dynamicEntries);
	await withHarness({ configEditor: dynamicEditor }, async ({ call, settings }) => {
		const ctx = await agentContext(call);
		const body = agentBody(ctx.agentDefault, 2, REQUEST_ID(120), "custom-review");
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		dynamicEntries.push({ id: "agent-presets", name: "@deepseek-ai/dsh-agent-presets" });
		const res = await call("/dsh-settings/dedicated/v1/agent-presets/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "target-changed");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("Agent 权限分类：owner-only/forbidden/unauthorized/permission-denied/access-denied/not-authorized/401/403 均 403 不降级只读", async () => {
	const variants = [
		() => Object.assign(new Error("x"), { code: "owner-only" }),
		() => Object.assign(new Error("x"), { code: "owner-required" }),
		() => Object.assign(new Error(""), { name: "ForbiddenError" }),
		() => new Error("unauthorized"),
		() => new Error("permission-denied"),
		() => new Error("access denied"),
		() => new Error("not_authorized"),
		() => Object.assign(new Error("x"), { status: 401 }),
		() => Object.assign(new Error("x"), { status: 403 }),
		() => new Error("access/denied"),
		() => Object.assign(new Error("x"), { code: "permission/denied" }),
		() => Object.assign(new Error("outer"), { cause: Object.assign(new Error("inner"), { code: "access/denied" }) }),
	];
	await withHarness({}, async ({ call, provided, settings }) => {
		for (const make of variants) {
			provided.set("agentPresets", {
				async remoteExportList() { throw make(); },
				get defaultId() { return "standard"; },
				async list() { return []; },
				async compositionInventory() { return []; },
			});
			const res = await call("/dsh-settings/dedicated/v1/agent-presets");
			assert.equal(res.status, 403, `${String(make())} → ${JSON.stringify(res.body)}`);
			assert.equal(res.body.error, "agent-presets-forbidden");
			assert.equal(res.body.agentDefault, undefined, "权限错误不得降级 200 只读目标");
		}
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("100→100 模型替换：200 个定点 ops 在 maxOps=256 内成功，不误报 409/422", async () => {
	const current = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}` }));
	const row = deepseekRow({ value: { ...deepseekRow().value, models: current } });
	await withHarness({ rows: [row, piAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const desired = Array.from({ length: 100 }, (_, index) => ({ id: `n${index}` }));
		const body = modelBody(target, 3, REQUEST_ID(130), desired);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(settings.mutateCalls.length, 1);
		assert.equal(settings.mutateCalls[0].ops.length, 200);
		const updated = settings.rows.find((item) => item.ns === "llm-deepseek");
		assert.equal(updated.value.models.length, 100);
		assert.deepEqual(updated.value.models.map((m) => m.id), desired.map((m) => m.id));
	});
});

test("保存后 /catalog 15s 缓存失效：模型显示名与 Agent 默认值重新读取即见新值", async () => {
	let settingsRef = null;
	const llm = {
		async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
		async listConfigurableProviders() {
			return [{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [] }];
		},
		async listModels(providerId) {
			if (providerId !== "deepseek-official" || !settingsRef) return [];
			const row = settingsRef.rows.find((item) => item.ns === "llm-deepseek");
			return (row?.value?.models ?? []).map((model) => ({ id: model.id, name: model.name ?? model.id }));
		},
		async discoverModels() { throw new Error("must not discover"); },
	};
	await withHarness({ llm }, async ({ call, settings }) => {
		settingsRef = settings;
		const first = await call("/catalog", { method: "GET" });
		assert.equal(first.status, 200, JSON.stringify(first.body));
		const firstFlash = first.body.models.find((m) => m.provider === "deepseek-official" && m.id === "deepseek-flash");
		assert.ok(firstFlash, JSON.stringify(first.body));
		assert.equal(firstFlash.name, "旧显示名");
		assert.equal(first.body.defaults?.agentPreset, "standard");
		// 模型列表修改 → 不需要 refresh=1 即读到新名字（说明 15s 缓存已清）
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelBody(target, 3, REQUEST_ID(140), [{ id: "deepseek-flash", name: "缓存后新名" }, { id: "deepseek-v4-pro" }]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		const second = await call("/catalog", { method: "GET" });
		assert.equal(second.status, 200);
		const secondFlash = second.body.models.find((m) => m.provider === "deepseek-official" && m.id === "deepseek-flash");
		assert.ok(secondFlash);
		assert.equal(secondFlash.name, "缓存后新名");
		// Agent 默认预设修改 → 下一次 catalog 也见新默认
		const agentCtx = await agentContext(call);
		const agentReq = agentBody(agentCtx.agentDefault, 2, REQUEST_ID(141), "custom-review");
		agentReq.epoch = agentCtx.epoch;
		const agentPrep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body: agentReq });
		assert.equal(agentPrep.status, 200, JSON.stringify(agentPrep.body));
		const agentDone = await call("/dsh-settings/dedicated/v1/agent-presets/mutate", { body: { ...agentReq, ticket: agentPrep.body.ticket, confirmation: "strong" } });
		assert.equal(agentDone.status, 200, JSON.stringify(agentDone.body));
		const third = await call("/catalog", { method: "GET" });
		assert.equal(third.status, 200);
		assert.equal(third.body.defaults?.agentPreset, "custom-review");
	});
});

test("Agent 真实 describe 形态：value:{}（仅 volatile selectedDefault 投影）+ 服务默认 standard → GET→prepare→mutate；显式不一致只读零写", async () => {
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow()] }, async ({ call, settings }) => {
		const row = settings.rows.find((item) => item.ns === "agent-preset-registry");
		assert.deepEqual(row.value, {}, "真实 describe 新装 profile 仅投影 volatile selectedDefault，value 为空对象");
		const ctx = await agentContext(call);
		assert.equal(ctx.agentDefault.canWrite, true);
		assert.equal(ctx.agentDefault.values.defaultId, "standard");
		assert.equal(typeof ctx.agentDefault.targetId, "string");
		const body = agentBody(ctx.agentDefault, 2, REQUEST_ID(170), "custom-review");
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.deepEqual(prep.body.diff, [{ kind: "edit", field: "selectedDefault", before: "standard", after: "custom-review" }]);
		assert.equal(settings.mutateCalls.length, 0);
		const done = await call("/dsh-settings/dedicated/v1/agent-presets/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.view.values.defaultId, "custom-review");
		assert.equal(settings.mutateCalls.length, 1);
		assert.deepEqual(settings.mutateCalls[0].ops, [{ op: "set", path: ["selectedDefault"], value: "custom-review" }]);
		assert.deepEqual(row.value, { selectedDefault: "custom-review" }, "只写 volatile selectedDefault，不造 default");
	});
	// 显式 selectedDefault 与服务有效默认不一致 → 只读、不签发目标、零写
	const mismatchPresets = {
		async remoteExportList() {
			return { presets: [{ id: "standard", name: "Standard", isDefault: true }, { id: "custom-review", name: "Custom", isDefault: false }] };
		},
		get defaultId() { return "standard"; },
		async list() { return []; },
		async compositionInventory() { return []; },
	};
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow("custom-review", 2)], agentPresets: mismatchPresets }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200);
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "default-effective-unproven");
		assert.equal(Object.hasOwn(res.body.agentDefault, "targetId"), false);
		assert.equal(Object.hasOwn(res.body.agentDefault, "revision"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("catalog 清缓存 generation：在途旧读（模型改名前的 catalog）不回填缓存", async () => {
	let settingsRef = null;
	let resolveStarted;
	const started = new Promise((resolve) => { resolveStarted = resolve; });
	let releaseFirst;
	const gate = new Promise((resolve) => { releaseFirst = resolve; });
	let resolveCalls = 0;
	const llm = {
		async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
		async listConfigurableProviders() {
			return [{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [] }];
		},
		async listModels(providerId) {
			if (providerId !== "deepseek-official" || !settingsRef) return [];
			const row = settingsRef.rows.find((item) => item.ns === "llm-deepseek");
			return (row?.value?.models ?? []).map((model) => ({ id: model.id, name: model.name ?? model.id }));
		},
		async resolveModelInfo() {
			resolveCalls += 1;
			if (resolveCalls === 1) {
				resolveStarted();
				await gate;
			}
			return { inputModalities: [] };
		},
		async discoverModels() { throw new Error("must not discover"); },
	};
	await withHarness({ llm }, async ({ call, settings }) => {
		settingsRef = settings;
		const ctx = await modelsContext(call);
		const target = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelBody(target, 3, REQUEST_ID(180), [{ id: "deepseek-flash", name: "竞态新名" }, { id: "deepseek-v4-pro" }]);
		body.epoch = ctx.epoch;
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		// 旧读在模型列表构造后暂停（持有旧名），此时完成专用写并清缓存
		const pendingCatalog = call("/catalog", { method: "GET" });
		await started;
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		releaseFirst();
		const raced = await pendingCatalog;
		assert.equal(raced.status, 200, JSON.stringify(raced.body));
		// 下一次无 refresh=1 的 catalog 必须重新计算得到新名；旧读不能回填缓存
		const next = await call("/catalog", { method: "GET" });
		assert.equal(next.status, 200);
		const flash = next.body.models.find((m) => m.provider === "deepseek-official" && m.id === "deepseek-flash");
		assert.ok(flash, JSON.stringify(next.body));
		assert.equal(flash.name, "竞态新名");
	});
});
