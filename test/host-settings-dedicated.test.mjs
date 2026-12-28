// #264 A2（#259 最小协议）+ #265 C1：模型列表编辑、Agent/权限默认预设、Creator 与官方卡片安全字段。
// 覆盖：目标证明/只读降级、路径定点 ops 保留隐藏兄弟/未知属性、票据/强确认/CAS、
// 目录/身份/版本漂移、409 保留、unknown 不重试、审计 source=mobileDedicated 仅元数据、
// 旧路由与通用旁路继续拒绝，以及不泄漏 baseURL/apiKeyEnv/密钥哨兵。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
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

const REAL_PROVIDER_SCHEMA = JSON.parse(readFileSync(new URL("./fixtures/dsh-030-rc4-provider-schema.json", import.meta.url), "utf8"));
const REAL_PROVIDER_SCHEMA_040 = JSON.parse(readFileSync(new URL("./fixtures/dsh-040rc1-provider-schema.json", import.meta.url), "utf8"));
const REAL_C3_SCHEMAS = JSON.parse(readFileSync(new URL("./fixtures/dsh-030-rc4-c3-schemas.json", import.meta.url), "utf8"));
const REAL_WEB_SEARCH_SCHEMA = JSON.parse(readFileSync(new URL("./fixtures/dsh-030-rc4-web-search-deepseek-schema.json", import.meta.url), "utf8")).schema;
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
	if (options.credentials !== undefined) provided.set("credentials", options.credentials);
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
					// 真实 DeepSeek 目录注册不传 defaultBaseURL；服务端须使用受信规则内官方默认端点。
					{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false, nativeAuth: { env: ["DEEPSEEK_API_KEY"], oauth: false } },
					{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/secret-path" },
					{ provider: "untrusted-shape", displayName: "Untrusted", settingsNs: "llm-pi-ai", settingsPath: ["providers", "untrusted-shape"], declared: false },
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
	const call = async (path, { method, headers = {}, body, rawBody, remoteAddress, tls } = {}) => {
		if (method === undefined) method = body !== undefined || rawBody !== undefined ? "POST" : "GET";
		const req = new FakeRequest(`/m/api${path}`, method, headers);
		if (remoteAddress !== undefined) req.socket.remoteAddress = remoteAddress;
		if (tls === true) req.socket.encrypted = true;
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
		assert.deepEqual(deepseek.actions, ["editModels", "editProvider"]);
		assert.equal(typeof deepseek.targetId, "string");
		assert.equal(deepseek.revision, 3);
		assert.deepEqual(deepseek.values.models, [
			{ id: "deepseek-flash", name: "旧显示名" },
			{ id: "deepseek-v4-pro" },
		]);
		assert.equal(deepseek.key.canSet, false);
		assert.equal(deepseek.key.canUnset, false);
		assert.equal(deepseek.key.reason, "credential-ref-custom", "自定义 apiKeyEnv 的 key 只读并说明");
		const piAi = byProvider["opencode-go"];
		assert.equal(piAi.canWrite, true);
		assert.equal(piAi.revision, 5);
		assert.deepEqual(piAi.values.models, [{ id: "hy4", name: "Hy4" }]);
		const untrustedShape = byProvider["untrusted-shape"];
		// 动作解耦：models 值非法只读 editModels，但 baseURL 配置证明仍可 editProvider；不签发 editModels 动作。
		assert.equal(untrustedShape.canWrite, true);
		assert.equal(untrustedShape.modelsReason, "models-unavailable");
		assert.deepEqual(untrustedShape.actions, ["editProvider"]);
		assert.equal(untrustedShape.actions.includes("editModels"), false);
		assert.equal(typeof untrustedShape.targetId, "string");
		assert.deepEqual(untrustedShape.values.models, []);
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

test("Agent 默认预设：仅已证明 selectedDefault；强确认 CAS；无权限服务时权限/Creator 只读；损坏/同值/未知选项拒绝", async () => {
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
		assert.equal(ctx.permissionDefault.canWrite, false);
		assert.equal(ctx.permissionDefault.reason, "permission-presets-unavailable");
		assert.deepEqual(ctx.permissionDefault.actions, []);
		assert.equal(Object.hasOwn(ctx.permissionDefault, "targetId"), false);
		assert.equal(ctx.creator.available, false);
		assert.equal(ctx.creator.reason, "cordis-unavailable");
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
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "agent-presets-forbidden");
		assert.equal(res.body.creator.available, false);
		assert.equal(res.body.creator.reason, "agent-presets-forbidden");
		assert.equal(res.body.permissionDefault.canWrite, false);
		assert.equal(res.body.permissionDefault.reason, "permission-presets-unavailable");
	});
	// 权限预设可写而 Agent roster 权限拒绝时，权限目标仍独立可写
	const independentRows = [deepseekRow(), piAiRow(), agentRow("standard", 2), permissionRow()];
	const independentEditor = configEditorFixture(permissionEntries());
	const independentPresets = {
		async list() { throw Object.assign(new Error("owner only"), { code: "owner-required" }); },
		async remoteExportList() { throw Object.assign(new Error("owner only"), { code: "owner-required" }); },
		defaultId: "standard",
		async compositionInventory() { return []; },
	};
	await withHarness({ rows: independentRows, configEditor: independentEditor, agentPresets: independentPresets }, async ({ call, settings, provided }) => {
		provided.set("permissionPresets", permissionService());
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.agentDefault.canWrite, false);
		assert.equal(res.body.agentDefault.reason, "agent-presets-forbidden");
		assert.equal(res.body.permissionDefault.canWrite, true);
		const body = genericBody(res.body, res.body.permissionDefault, 4, REQUEST_ID(215), "setPermissionDefault", { choiceId: "read-only" });
		const prep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const done = await call("/dsh-settings/dedicated/v1/agent-presets/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(settings.mutateCalls.length, 1);
		assert.equal(settings.mutateCalls[0].ns, "permission");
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
			// 这些测试 route 为适配器声明的自定义路由（declared:true），非目录内置。
			return providers.map((provider) => ({ provider, displayName: provider, settingsNs: "llm-pi-ai", settingsPath: ["providers", provider], declared: true }));
		},
		async discoverModels() { throw new Error("must not discover"); },
	};
	await withHarness({ rows, llm }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		const byId = Object.fromEntries(res.body.targets.map((t) => [t.providerId, t]));
		for (const provider of ["empty-models", "missing-models", "overrides-only"]) {
			const target = byId[provider];
			// 动作解耦：继承目录不开放 editModels，也不投影模型；配置/删除仍按独立动作证明可写。
			assert.equal(target.actions.includes("editModels"), false, provider);
			assert.equal(target.modelsReason, "models-inherited", provider);
			assert.equal(target.canWrite, true, provider);
			assert.deepEqual(target.actions, ["editProvider", "deleteProvider"], provider);
			assert.equal(typeof target.targetId, "string", provider);
			assert.equal(target.revision, 5, provider);
			assert.deepEqual(target.values.models, [], provider);
		}
		const explicit = byId["explicit-models"];
		assert.equal(explicit.canWrite, true);
		assert.equal(typeof explicit.targetId, "string");
		assert.equal(explicit.revision, 5);
		assert.deepEqual(explicit.actions, ["editModels", "editProvider", "deleteProvider"]);
		assert.deepEqual(explicit.values.models, [{ id: "m1", name: "M1" }]);
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: {
				targetId: byId["empty-models"].targetId,
				epoch: res.body.epoch,
				policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
				expectedRevision: 5,
				requestId: REQUEST_ID(110),
				action: "editModels",
				payload: { changes: { models: [{ id: "m1" }] } },
			},
		});
		assert.equal(prep.status, 409);
		assert.equal(prep.body.error, "target-changed");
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
			// 动作解耦：模型 schema 失败只禁用 editModels；未证明模型字段不投影；配置/删除按独立动作证明。
			assert.equal(target.actions.includes("editModels"), false, name);
			assert.equal(target.modelsReason, reason, name);
			assert.equal(target.canWrite, true, name);
			assert.equal(typeof target.targetId, "string", name);
			assert.equal(target.revision, 3, name);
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
			assert.equal(target.actions.includes("editModels"), false, JSON.stringify(badName));
			assert.equal(target.modelsReason, "models-unavailable", JSON.stringify(badName));
			assert.equal(target.canWrite, true, JSON.stringify(badName));
			assert.equal(typeof target.targetId, "string", JSON.stringify(badName));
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

test("Agent 权限分类：owner-only/forbidden/unauthorized/permission-denied/access-denied/not-authorized/401/403 均只读 agent-presets-forbidden，不降级通用 unavailable", async () => {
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
			assert.equal(res.status, 200, `${String(make())} → ${JSON.stringify(res.body)}`);
			assert.equal(res.body.agentDefault.canWrite, false);
			assert.equal(res.body.agentDefault.reason, "agent-presets-forbidden", "权限错误必须保留明确 forbidden 只读原因，不降级通用 unavailable/unsupported");
			assert.equal(Object.hasOwn(res.body.agentDefault, "targetId"), false);
			assert.equal(res.body.creator.available, false);
			assert.equal(res.body.creator.reason, "agent-presets-forbidden");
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


// ── #265 C1：permission.defaultPreset / Creator / 官方卡片安全字段 ─────────────
const permissionSchema = () => schemaEnvelope({
	1: { type: "object", meta: {}, dict: { defaultPreset: 2 } },
	2: { type: "string", meta: {} },
}, 1);
const permissionRow = (stored, revision = 4) => ({
	ns: "permission",
	revision,
	schema: permissionSchema(),
	value: stored === undefined ? {} : { defaultPreset: stored },
	base: {},
	user: {},
	secrets: [],
});
const permissionEntries = () => [...basePatchEntries, { id: "permission", name: "@deepseek-ai/dsh-permission-presets" }];
const PERMISSION_SPECS = {
	"read-only": { sandbox: "read-only", approval: "ask", name: "只读", description: "只读沙箱" },
	"workspace-write": { sandbox: "workspace-write", approval: "ask", name: "工作区写入" },
	"danger-full-access": { sandbox: "danger-full-access", approval: "never", name: "完全访问" },
};
const permissionService = (overrides = {}) => ({
	get defaultPreset() {
		if (Object.hasOwn(overrides, "getter")) return overrides.getter;
		return overrides.catalog?.defaultPreset ?? "workspace-write";
	},
	async catalog() {
		return overrides.catalog ?? {
			defaultOptions: [
				{ value: "read-only", name: "只读" },
				{ value: "workspace-write", name: "工作区写入" },
				{ value: "danger-full-access", name: "完全访问" },
			],
			defaultPreset: "workspace-write",
			options: [],
		};
	},
	resolve(name) {
		if (overrides.resolve) return overrides.resolve(name);
		const spec = PERMISSION_SPECS[name];
		if (!spec) throw new Error(`unknown preset ${name}`);
		return spec;
	},
});
const genericBody = (eyebrow, target, revision, requestId, action, payload) => ({
	targetId: target.targetId,
	epoch: eyebrow.epoch,
	policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
	expectedRevision: revision,
	requestId,
	action,
	payload,
});

test("permission.defaultPreset：独立目标/动作/审计；value:{} + 服务有效默认可写；不一致只读；跨动作拒绝", async () => {
	await withHarness({
		rows: [deepseekRow(), piAiRow(), agentRow(), permissionRow()],
		configEditor: configEditorFixture(permissionEntries()),
	}, async ({ call, settings, provided, profileDir }) => {
		const effective = () => settings.rows.find((r) => r.ns === "permission")?.value?.defaultPreset ?? "workspace-write";
		provided.set("permissionPresets", {
			get defaultPreset() { return effective(); },
			async catalog() {
				return {
					defaultOptions: [
						{ value: "read-only", name: "只读" },
						{ value: "workspace-write", name: "工作区写入" },
						{ value: "danger-full-access", name: "完全访问" },
					],
					defaultPreset: effective(),
					options: [],
				};
			},
			resolve(name) {
				const spec = PERMISSION_SPECS[name];
				if (!spec) throw new Error(`unknown preset ${name}`);
				return spec;
			},
		});
		const ctx = await agentContext(call);
		assert.equal(ctx.agentDefault.canWrite, true);
		assert.equal(ctx.permissionDefault.canWrite, true);
		assert.equal(typeof ctx.permissionDefault.targetId, "string");
		assert.notEqual(ctx.permissionDefault.targetId, ctx.agentDefault.targetId, "两种默认必须是独立目标");
		assert.equal(ctx.permissionDefault.revision, 4);
		assert.equal(ctx.permissionDefault.actions[0], "setPermissionDefault");
		assert.equal(ctx.permissionDefault.values.defaultId, "workspace-write");
		assert.equal(ctx.permissionDefault.values.effectiveDefaultId, "workspace-write");
		assert.equal(ctx.permissionDefault.values.storedDefaultId, null);
		assert.deepEqual(ctx.permissionDefault.choices.map((c) => c.choiceId), ["read-only", "workspace-write", "danger-full-access"]);
		assert.deepEqual(ctx.permissionDefault.choices.map((c) => [c.sandbox, c.approval]), [
			["read-only", "ask"],
			["workspace-write", "ask"],
			["danger-full-access", "never"],
		]);
		assert.equal(ctx.agentDefault.values.effectiveDefaultId, "standard");
		assert.equal(ctx.agentDefault.values.storedDefaultId, null);
		assert.equal(ctx.creator.available, false);
		// 跨动作/跨目标：权限 target 用 setAgentDefault，或 Agent target 用 setPermissionDefault，均拒绝零写
		const cross1 = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", {
			body: genericBody(ctx, ctx.permissionDefault, 4, REQUEST_ID(200), "setAgentDefault", { choiceId: "read-only" }),
		});
		assert.equal(cross1.status, 409, JSON.stringify(cross1.body));
		assert.equal(cross1.body.error, "target-changed");
		const cross2 = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", {
			body: genericBody(ctx, ctx.agentDefault, 2, REQUEST_ID(201), "setPermissionDefault", { choiceId: "read-only" }),
		});
		assert.equal(cross2.status, 409, JSON.stringify(cross2.body));
		assert.equal(cross2.body.error, "target-changed");
		assert.equal(settings.mutateCalls.length, 0);
		// 同值/未知选项拒绝
		const same = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", {
			body: genericBody(ctx, ctx.permissionDefault, 4, REQUEST_ID(202), "setPermissionDefault", { choiceId: "workspace-write" }),
		});
		assert.equal(same.status, 422);
		assert.equal(same.body.fieldErrors[0].code, "no-changes");
		const unknown = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", {
			body: genericBody(ctx, ctx.permissionDefault, 4, REQUEST_ID(203), "setPermissionDefault", { choiceId: "auto" }),
		});
		assert.equal(unknown.status, 422);
		assert.equal(unknown.body.fieldErrors[0].code, "not-in-enum");
		// 正常 prepare → 强确认 mutate；只写 permission ns 的 defaultPreset；agent 默认不动
		const body = genericBody(ctx, ctx.permissionDefault, 4, REQUEST_ID(204), "setPermissionDefault", { choiceId: "danger-full-access" });
		const prep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.deepEqual(prep.body.diff, [{
			kind: "edit",
			field: "defaultPreset",
			before: "workspace-write",
			after: "danger-full-access",
			beforeEffect: { sandbox: "workspace-write", approval: "ask" },
			afterEffect: { sandbox: "danger-full-access", approval: "never" },
		}]);
		assert.equal(settings.mutateCalls.length, 0);
		const done = await call("/dsh-settings/dedicated/v1/agent-presets/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.view.values.defaultId, "danger-full-access");
		assert.equal(settings.mutateCalls.length, 1);
		assert.equal(settings.mutateCalls[0].ns, "permission");
		assert.deepEqual(settings.mutateCalls[0].ops, [{ op: "set", path: ["defaultPreset"], value: "danger-full-access" }]);
		assert.deepEqual(settings.rows.find((r) => r.ns === "permission").value, { defaultPreset: "danger-full-access" });
		assert.deepEqual(settings.rows.find((r) => r.ns === "agent-preset-registry").value, {});
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 1);
		assert.equal(audit[0].source, "mobileDedicated");
		assert.equal(audit[0].ns, "permission");
		assert.equal(JSON.stringify(audit[0]).includes("danger-full-access"), false, "审计不得落值");
		assert.equal(JSON.stringify(audit[0]).includes("defaultPreset"), true);
	});
});

test("permission.defaultPreset 负例：显式不一致/非字符串/服务畸形/权限错误/缺 entry/隐藏 schema 均只读零写", async () => {
	const entry = configEditorFixture(permissionEntries());
	const cases = [
		["mismatch", permissionRow("read-only"), permissionService(), "default-effective-unproven"],
		["non-string stored", { ...permissionRow(), value: { defaultPreset: 7 } }, permissionService(), "schema-unverified"],
	];
	for (const [name, row, service, reason] of cases) {
		await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), row], configEditor: entry }, async ({ call, settings, provided }) => {
			provided.set("permissionPresets", service);
			const ctx = await agentContext(call);
			assert.equal(ctx.permissionDefault.canWrite, false, name);
			assert.equal(ctx.permissionDefault.reason, reason, name);
			assert.equal(Object.hasOwn(ctx.permissionDefault, "targetId"), false, name);
			assert.equal(settings.mutateCalls.length, 0);
		});
	}
	// 公开 getter 与 catalog().defaultPreset 不一致/缺 getter/缺 resolve/duplicate/空选项/非法 defaultPreset → unavailable
	const badServices = [
		permissionService({ getter: "read-only" }),
		{ async catalog() { return { defaultOptions: [{ value: "workspace-write", name: "W" }], defaultPreset: "workspace-write" }; }, resolve() { return PERMISSION_SPECS["workspace-write"]; } },
		{ get defaultPreset() { return "workspace-write"; }, async catalog() { return { defaultOptions: [{ value: "workspace-write", name: "W" }], defaultPreset: "workspace-write" }; } },
		{ get defaultPreset() { return "workspace-write"; }, async catalog() { return { defaultOptions: [{ value: "workspace-write", name: "W" }], defaultPreset: "workspace-write" }; }, resolve() { return { sandbox: "workspace-write" }; } },
		{ get defaultPreset() { return "workspace-write"; }, async catalog() { return { defaultOptions: [], defaultPreset: "workspace-write" }; }, resolve() { return PERMISSION_SPECS["workspace-write"]; } },
		{ get defaultPreset() { return "workspace-write"; }, async catalog() { return { defaultOptions: [{ value: "workspace-write", name: "W" }, { value: "workspace-write", name: "dup" }], defaultPreset: "workspace-write" }; }, resolve() { return PERMISSION_SPECS["workspace-write"]; } },
		{ get defaultPreset() { return "workspace-write"; }, async catalog() { return { defaultOptions: [{ value: "read-only", name: "R" }], defaultPreset: "workspace-write" }; }, resolve() { return PERMISSION_SPECS["read-only"]; } },
		{ get defaultPreset() { return "custom"; }, async catalog() { return { defaultOptions: [{ value: "read-only", name: "R" }], defaultPreset: "custom" }; }, resolve() { return PERMISSION_SPECS["read-only"]; } },
	];
	for (const service of badServices) {
		await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), permissionRow()], configEditor: entry }, async ({ call, settings, provided }) => {
			provided.set("permissionPresets", service);
			const res = await call("/dsh-settings/dedicated/v1/agent-presets");
			assert.equal(res.status, 200);
			assert.equal(res.body.permissionDefault.canWrite, false);
			assert.equal(res.body.permissionDefault.reason, "permission-presets-unavailable");
			assert.equal(Object.hasOwn(res.body.permissionDefault, "targetId"), false);
			assert.equal(settings.mutateCalls.length, 0);
		});
	}
	// 权限错误只读，不使整个 Agent 默认 GET 403；agent 仍可写
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), permissionRow()], configEditor: entry }, async ({ call, provided }) => {
		provided.set("permissionPresets", { get defaultPreset() { return "workspace-write"; }, async catalog() { throw Object.assign(new Error("x"), { code: "owner-required" }); }, resolve() { return PERMISSION_SPECS["workspace-write"]; } });
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.permissionDefault.reason, "permission-presets-forbidden");
		assert.equal(res.body.agentDefault.canWrite, true);
	});
	// 缺 permission entry → write-identity-unproven；隐藏 defaultPreset → schema-unverified；显式可写 selectedDefault 不受影响
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), permissionRow()], configEditor: configEditorFixture(basePatchEntries) }, async ({ call, provided }) => {
		provided.set("permissionPresets", permissionService());
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.body.permissionDefault.reason, "write-identity-unproven");
	});
	const hiddenSchema = permissionSchema();
	hiddenSchema.refs[2].meta = { hidden: true };
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), permissionRow(undefined, 4)].map((r) => r.ns === "permission" ? { ...r, schema: hiddenSchema } : r), configEditor: entry }, async ({ call, provided }) => {
		provided.set("permissionPresets", permissionService());
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.body.permissionDefault.reason, "schema-unverified");
	});
});

test("权限候选语义变化（同名变权）：choices/stateDigest 绑定 sandbox/approval，旧目标 409 target-changed 零写", async () => {
	let approval = "ask";
	const specs = {
		"workspace-write": { sandbox: "workspace-write", approval: "ask", name: "工作区写入" },
		"read-only": { sandbox: "read-only", approval: "never", name: "只读" },
	};
	const service = {
		get defaultPreset() { return "workspace-write"; },
		async catalog() { return { defaultOptions: [{ value: "workspace-write", name: "工作区写入" }, { value: "read-only", name: "只读" }], defaultPreset: "workspace-write" }; },
		resolve(name) { const base = specs[name]; return { ...base, approval: name === "workspace-write" ? approval : base.approval }; },
	};
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), permissionRow()], configEditor: configEditorFixture(permissionEntries()) }, async ({ call, settings, provided }) => {
		provided.set("permissionPresets", service);
		const ctx = await agentContext(call);
		assert.equal(ctx.permissionDefault.canWrite, true);
		assert.deepEqual(ctx.permissionDefault.choices.find((c) => c.choiceId === "workspace-write"), {
			choiceId: "workspace-write", label: "工作区写入", sandbox: "workspace-write", approval: "ask", disabled: false,
		});
		approval = "never";
		const body = genericBody(ctx, ctx.permissionDefault, 4, REQUEST_ID(210), "setPermissionDefault", { choiceId: "read-only" });
		const prep = await call("/dsh-settings/dedicated/v1/agent-presets/prepare", { body });
		assert.equal(prep.status, 409, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "target-changed");
		const fresh = await agentContext(call);
		assert.equal(fresh.permissionDefault.canWrite, true);
		assert.equal(fresh.permissionDefault.choices.find((c) => c.choiceId === "workspace-write").approval, "never");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("storedDefaultId 投影门禁：身份不可信/代际歧义/隐藏或非普通 schema/服务 forbidden 均不返回；正向仍显示已存与生效", async () => {
	const hiddenAgentSchema = schemaEnvelope({ 1: { type: "object", meta: {}, dict: { selectedDefault: 2 } }, 2: { type: "string", meta: { hidden: true } } }, 1);
	const secretAgentSchema = schemaEnvelope({ 1: { type: "object", meta: {}, dict: { selectedDefault: 2 } }, 2: { type: "string", meta: { role: "secret" } } }, 1);
	const hiddenPermSchema = schemaEnvelope({ 1: { type: "object", meta: {}, dict: { defaultPreset: 2 } }, 2: { type: "string", meta: { hidden: true } } }, 1);
	const secretPermSchema = schemaEnvelope({ 1: { type: "object", meta: {}, dict: { defaultPreset: 2 } }, 2: { type: "string", meta: { role: "secret" } } }, 1);
	const assertNoAgentStoredLeak = async (opts, sentinel, expectedReason) => {
		await withHarness(opts.harness, async ({ call, settings }) => {
			if (opts.permissionService) opts.provide?.set("permissionPresets", opts.permissionService);
			const res = await call("/dsh-settings/dedicated/v1/agent-presets");
			assert.equal(res.status, 200, JSON.stringify(res.body));
			const target = res.body.agentDefault;
			assert.equal(target.canWrite, false, expectedReason);
			assert.equal(target.reason, expectedReason);
			assert.equal(target.values.storedDefaultId, null, `${expectedReason}: 不得投影 storedDefaultId`);
			assert.equal(res.raw.includes(sentinel), false, `${expectedReason}: 原始响应不得出现 stored 哨兵`);
			assert.equal(settings.mutateCalls.length, 0);
		});
	};
	const badAgentEntries = basePatchEntries.map((entry) => entry.id === "agent-preset-registry" ? { ...entry, name: "@evil/agent-preset-registry" } : entry);
	// Agent 身份不可信
	await assertNoAgentStoredLeak({ harness: { rows: [deepseekRow(), piAiRow(), agentRow("SENTINEL-agent-identity")], configEditor: configEditorFixture(badAgentEntries) } }, "SENTINEL-agent-identity", "write-identity-unproven");
	// Agent 代际歧义（双 row）
	await assertNoAgentStoredLeak({
		harness: {
			rows: [deepseekRow(), piAiRow(), agentRow("SENTINEL-agent-generation"), { ...agentRow(), ns: "agent-presets" }],
			configEditor: configEditorFixture(basePatchEntries),
		},
	}, "SENTINEL-agent-generation", "agent-preset-generation-ambiguous");
	// Agent 隐藏 schema / 非普通 role
	await assertNoAgentStoredLeak({ harness: { rows: [deepseekRow(), piAiRow(), { ...agentRow("SENTINEL-agent-hidden"), schema: hiddenAgentSchema }] } }, "SENTINEL-agent-hidden", "schema-unverified");
	await assertNoAgentStoredLeak({ harness: { rows: [deepseekRow(), piAiRow(), { ...agentRow("SENTINEL-agent-secret"), schema: secretAgentSchema }] } }, "SENTINEL-agent-secret", "schema-unverified");
	// Agent 服务 forbidden
	await assertNoAgentStoredLeak({
		harness: {
			rows: [deepseekRow(), piAiRow(), agentRow("SENTINEL-agent-forbidden")],
			agentPresets: { async list() { throw Object.assign(new Error("owner only"), { code: "owner-required" }); }, async remoteExportList() { throw Object.assign(new Error("owner only"), { code: "owner-required" }); }, get defaultId() { return "SENTINEL-agent-forbidden"; }, async compositionInventory() { return []; } },
		},
	}, "SENTINEL-agent-forbidden", "agent-presets-forbidden");
	// 权限侧：身份不可信 / 隐藏 / 非普通 schema / forbidden
	for (const [label, row, configEditor, permissionPresets, reason] of [
		["permission-identity", permissionRow("SENTINEL-perm-identity"), configEditorFixture(permissionEntries().map((entry) => entry.id === "permission" ? { ...entry, name: "@evil/permission-presets" } : entry)), null, "write-identity-unproven"],
		["permission-hidden", { ...permissionRow("SENTINEL-perm-hidden"), schema: hiddenPermSchema }, configEditorFixture(permissionEntries()), null, "schema-unverified"],
		["permission-secret", { ...permissionRow("SENTINEL-perm-secret"), schema: secretPermSchema }, configEditorFixture(permissionEntries()), null, "schema-unverified"],
		["permission-forbidden", permissionRow("SENTINEL-perm-forbidden"), configEditorFixture(permissionEntries()), { get defaultPreset() { return "workspace-write"; }, async catalog() { throw Object.assign(new Error("x"), { code: "owner-required" }); }, resolve() { return PERMISSION_SPECS["workspace-write"]; } }, "permission-presets-forbidden"],
	]) {
		await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), row], configEditor }, async ({ call, settings, provided }) => {
			provided.set("permissionPresets", permissionPresets ?? permissionService());
			const res = await call("/dsh-settings/dedicated/v1/agent-presets");
			const target = res.body.permissionDefault;
			assert.equal(target.canWrite, false, label);
			assert.equal(target.reason, reason, label);
			assert.equal(target.values.storedDefaultId, null, `${label}: 不得投影 storedDefaultId`);
			assert.equal(res.raw.includes("SENTINEL-perm-"), false, `${label}: 原始响应不得出现 stored 哨兵`);
			assert.equal(settings.mutateCalls.length, 0);
		});
	}
	// 正向：身份/代际/普通 schema/服务/形状/一致全部成立且可写时，Agent 与权限均显示已存与生效
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow("custom-review")] }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.agentDefault.canWrite, true);
		assert.equal(res.body.agentDefault.values.effectiveDefaultId, "custom-review");
		assert.equal(res.body.agentDefault.values.storedDefaultId, "custom-review");
		assert.equal(settings.mutateCalls.length, 0);
	});
	await withHarness({ rows: [deepseekRow(), piAiRow(), agentRow(), permissionRow("workspace-write")], configEditor: configEditorFixture(permissionEntries()) }, async ({ call, settings, provided }) => {
		provided.set("permissionPresets", permissionService());
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.permissionDefault.canWrite, true);
		assert.equal(res.body.permissionDefault.values.effectiveDefaultId, "workspace-write");
		assert.equal(res.body.permissionDefault.values.storedDefaultId, "workspace-write");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("Creator：仅当 cordis 可用、resolve/mount 与 agents.create 能力齐备时可用；不自动新建/发送", async () => {
	const entries = configEditorFixture(permissionEntries());
	const rows = [deepseekRow(), piAiRow(), agentRow(), permissionRow()];
	const cordisRows = [
		{ id: "standard", name: "标准模式", description: "默认" },
		{ id: "cordis", name: "创造模式", description: "Creator" },
		{ id: "broken-one", name: "损坏", broken: "failed" },
	];
	const makePresets = ({ rows: presetRows = cordisRows, withMount = true } = {}) => ({
		async remoteExportList() { return { presets: presetRows.map((p) => ({ ...p, isDefault: p.id === "standard" })) }; },
		get defaultId() { return "standard"; },
		async list() { return presetRows.map((p) => ({ ...p })); },
		async compositionInventory() { return []; },
		async resolve(id) { return { id }; },
		...(withMount ? { async mount() {} } : {}),
	});
	const writeCalls = [];
	await withHarness({ rows, configEditor: entries, agentPresets: makePresets() }, async ({ call, provided }) => {
		provided.set("permissionPresets", permissionService());
		provided.set("agents", { create(payload) { writeCalls.push(["create", payload]); }, list() { return []; } });
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.status, 200);
		assert.equal(res.body.creator.available, true);
		assert.equal(res.body.creator.presetId, "cordis");
		assert.equal(writeCalls.length, 0, "Creator GET 不得自动创建会话或发送");
	});
	await withHarness({ rows, configEditor: entries, agentPresets: makePresets({ withMount: false }) }, async ({ call, provided }) => {
		provided.set("permissionPresets", permissionService());
		provided.set("agents", { create() {}, list() { return []; } });
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.body.creator.available, false);
		assert.equal(res.body.creator.reason, "new-session-unavailable");
	});
	await withHarness({ rows, configEditor: entries, agentPresets: makePresets({ rows: [{ id: "standard", name: "标准" }, { id: "cordis", name: "创造", broken: "invalid" }] }) }, async ({ call, provided }) => {
		provided.set("permissionPresets", permissionService());
		provided.set("agents", { create() {}, list() { return []; } });
		const res = await call("/dsh-settings/dedicated/v1/agent-presets");
		assert.equal(res.body.creator.available, false);
		assert.equal(res.body.creator.reason, "cordis-unavailable");
	});
});

// 官方卡片：真实可信 policy + PatchIndex/Package 证明；跨 bundle source 分别建层
const layeredEditor = (entries) => {
	const groups = new Map();
	for (const entry of entries) {
		if (!groups.has(entry.source)) groups.set(entry.source, []);
		groups.get(entry.source).push(entry);
	}
	const layers = [];
	const index = new Map();
	let offset = 0;
	for (const [source, list] of groups) {
		layers.push({ packageName: source, patches: [{ insert: list.map(({ id, name }) => ({ id, name })) }] });
		for (const entry of list) index.set(entry.id, offset);
		offset += 1;
	}
	return {
		entries: () => entries.map((entry) => ({ options: { id: entry.id, name: entry.name } })),
		load: () => ({
			profile: { layers },
			index: { entry: (id) => index.has(id) ? { type: "embedded", index: index.get(id), key: "insert" } : { type: "file" } },
		}),
		configuration: () => [],
	};
};
const officialEntries = () => [
	...basePatchEntries,
	{ id: "permission", name: "@deepseek-ai/dsh-permission-presets" },
	{ id: "subagent", name: "@deepseek-ai/dsh-subagent" },
	{ id: "web-search-deepseek", name: "@deepseek-ai/dsh-web-search-deepseek" },
	{ id: "agent-loop", name: "@deepseek-ai/dsh-agent-loop" },
	{ id: "action-cards", name: "@deepseek-ai/dsh-action-cards" },
	{ id: "bash-sandbox", name: "@deepseek-ai/dsh-bash-sandbox" },
	{ id: "pwsh-sandbox", name: "@deepseek-ai/dsh-pwsh-sandbox" },
	{ id: "session-log-deepseek", name: "@deepseek-ai/dsh-session-log-deepseek" },
	{ id: "ui-settings", name: "@deepseek-ai/dsh-client-ui-settings" },
];
const officialEditor = () => layeredEditor(officialEntries().map((entry) => ({
	...entry,
	source: entry.id === "action-cards" || entry.id === "ui-settings" ? "@deepseek-ai/dsh-web-app" : "@deepseek-ai/dsh-base",
})));
const subagentSchema = () => schemaEnvelope({
	1: { type: "object", meta: {}, dict: { maxDepth: 2, maxActiveSubagents: 3 } },
	2: { type: "number", meta: {} },
	3: { type: "number", meta: {} },
}, 1);
const webSearchSchema = () => schemaEnvelope({
	1: { type: "object", meta: {}, dict: { model: 2, maxTokens: 3, baseURL: 4, apiKey: 5 } },
	2: { type: "string", meta: {} },
	3: { type: "number", meta: {} },
	4: { type: "string", meta: {} },
	5: { type: "string", meta: { role: "secret" } },
}, 1);
const agentLoopSchema = () => schemaEnvelope({
	1: { type: "object", meta: {}, dict: { maxParallelToolCalls: 2 } },
	2: { type: "number", meta: {} },
}, 1);
const actionCardsSchema = () => schemaEnvelope({
	1: { type: "object", meta: {}, dict: { enabled: 2 } },
	2: { type: "boolean", meta: {} },
}, 1);
const officialRows = () => [
	deepseekRow(), piAiRow(), agentRow(), permissionRow(),
	{ ns: "subagent", revision: 6, schema: subagentSchema(), value: { maxDepth: 1, maxActiveSubagents: 8 }, base: {}, user: {}, secrets: [] },
	{ ns: "web-search-deepseek", revision: 7, schema: webSearchSchema(), value: { model: "deepseek-chat", maxTokens: 4096, baseURL: "https://secret.example/path", apiKey: "SECRET-SENTINEL" }, base: {}, user: {}, secrets: [] },
	{ ns: "agent-loop", revision: 8, schema: agentLoopSchema(), value: { maxParallelToolCalls: 4 }, base: {}, user: {}, secrets: [] },
	{ ns: "action-cards", revision: 9, schema: actionCardsSchema(), value: { enabled: true }, base: {}, user: {}, secrets: [] },
	{ ns: "bash-sandbox", revision: 11, schema: REAL_C3_SCHEMAS.bashSandbox, value: { timeoutMs: 60000, maxOutputBytes: 64000 }, base: {}, user: {}, secrets: [] },
	{ ns: "pwsh-sandbox", revision: 12, schema: REAL_C3_SCHEMAS.pwshSandbox, value: { timeoutMs: 120000, maxOutputBytes: 64000 }, base: {}, user: {}, secrets: [] },
	{ ns: "session-log-deepseek", revision: 13, schema: REAL_C3_SCHEMAS.sessionLog, value: { enabled: true }, base: {}, user: {}, secrets: [] },
	{ ns: "ui-settings", revision: 14, schema: REAL_C3_SCHEMAS.uiSettings, value: { enabled: true }, base: {}, user: {}, secrets: [] },
];
const officialContext = async (call) => {
	const res = await call("/dsh-settings/dedicated/v1/official-cards");
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return { ...res.body, raw: res.raw };
};

test("官方插件卡片安全字段：复用 trusted policy 逐字段证明/强确认/审计；跨字段/ns 分开写；无 secret/ref 泄漏", async () => {
	const hOpts = {
		rows: officialRows(),
		configEditor: officialEditor(),
		startedBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
	};
	await withHarness(hOpts, async ({ call, settings, profileDir }) => {
		const ctx = await officialContext(call);
		const byId = Object.fromEntries(ctx.targets.map((t) => [t.fieldId, t]));
		assert.deepEqual(Object.keys(byId).sort(), [
			"action-cards:enabled", "agent-loop:maxParallelToolCalls", "general:code-work-view", "session-log:enabled",
			"shell:bash.maxOutputBytes", "shell:bash.timeoutMs", "shell:pwsh.maxOutputBytes", "shell:pwsh.timeoutMs",
			"subagent:maxActiveSubagents", "subagent:maxDepth", "web-search:maxTokens", "web-search:model",
		]);
		for (const id of ["shell:bash.timeoutMs", "shell:bash.maxOutputBytes", "shell:pwsh.timeoutMs", "shell:pwsh.maxOutputBytes", "session-log:enabled", "general:code-work-view"]) {
			assert.equal(byId[id].canWrite, true, `C3 真实 schema/身份可写：${id}`);
			assert.equal(typeof byId[id].targetId, "string", id);
		}
		assert.equal(byId["shell:bash.timeoutMs"].value, 60000);
		assert.equal(byId["shell:bash.maxOutputBytes"].value, 64000);
		assert.equal(byId["shell:pwsh.timeoutMs"].value, 120000);
		assert.equal(byId["session-log:enabled"].value, true);
		assert.equal(byId["general:code-work-view"].value, true);
		assert.equal(byId["shell:bash.timeoutMs"].limits.allowFloat, true);
		assert.equal(byId["shell:bash.timeoutMs"].limits.min, 1);
		assert.equal(byId["shell:bash.timeoutMs"].limits.max, 2147483647);
		assert.equal(byId["shell:bash.maxOutputBytes"].limits.allowFloat, true);
		assert.equal(byId["subagent:maxDepth"].limits.allowFloat, false, "既有整数字段保持 allowFloat:false");
		for (const [fieldId, value] of [["subagent:maxDepth", 1], ["subagent:maxActiveSubagents", 8], ["web-search:model", "deepseek-chat"], ["web-search:maxTokens", 4096], ["agent-loop:maxParallelToolCalls", 4], ["action-cards:enabled", true]]) {
			const t = byId[fieldId];
			assert.equal(t.canWrite, true, fieldId);
			assert.equal(t.value, value, fieldId);
			assert.equal(t.actions[0], "setOfficialCardField");
			assert.equal(typeof t.targetId, "string");
		}
		assert.equal(ctx.raw.includes("SECRET-SENTINEL"), false);
		assert.equal(ctx.raw.includes("secret.example"), false);
		assert.equal(ctx.raw.includes("web-search-deepseek"), false, "目标 DTO 不暴露内部 ns");
		assert.equal(ctx.raw.includes("subagent"), true, "仅 cardId 字段");
		// 跨字段/跨 ns 分开写：web model + maxTokens 各一次请求；subagent 一次；action-cards 一次
		const writes = [
			["web-search:model", 7, "deepseek-reasoner", "web-search-deepseek", ["model"], "model", "deepseek-chat", "deepseek-reasoner"],
			["web-search:maxTokens", 8, 8192, "web-search-deepseek", ["maxTokens"], "maxTokens", 4096, 8192],
			["subagent:maxDepth", 6, 3, "subagent", ["maxDepth"], "maxDepth", 1, 3],
			["subagent:maxActiveSubagents", 7, 6, "subagent", ["maxActiveSubagents"], "maxActiveSubagents", 8, 6],
			["agent-loop:maxParallelToolCalls", 8, 6, "agent-loop", ["maxParallelToolCalls"], "maxParallelToolCalls", 4, 6],
			["action-cards:enabled", 9, false, "action-cards", ["enabled"], "enabled", true, false],
		];
		let n = 300;
		for (const [fieldId, revision, value, ns, path, key, before, after] of writes) {
			const fresh = await officialContext(call);
			const target = fresh.targets.find((t) => t.fieldId === fieldId);
			assert.equal(target.revision, revision, `${fieldId} revision`);
			assert.equal(target.value, before, `${fieldId} current`);
			const body = genericBody(fresh, target, target.revision, REQUEST_ID(n++), "setOfficialCardField", { value });
			const prep = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body });
			assert.equal(prep.status, 200, `${fieldId}: ${JSON.stringify(prep.body)}`);
			assert.equal(prep.body.requiredConfirmation, "strong");
			assert.equal(prep.body.confirmationRequired, true);
			assert.ok(prep.body.riskReasons.includes("official-card-changed"));
			assert.deepEqual(prep.body.diff, [{ kind: "edit", cardId: fieldId.split(":")[0], field: key, before, after }]);
			const done = await call("/dsh-settings/dedicated/v1/official-cards/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(done.status, 200, `${fieldId}: ${JSON.stringify(done.body)}`);
			assert.equal(done.body.result, "applied");
			const callInfo = settings.mutateCalls.at(-1);
			assert.equal(callInfo.ns, ns);
			assert.deepEqual(callInfo.ops, [{ op: "set", path, value }]);
			const updated = settings.rows.find((r) => r.ns === ns).value;
			assert.equal(updated[key], value);
			if (ns === "web-search-deepseek") {
				assert.equal(updated.baseURL, "https://secret.example/path", "隐藏/未登记兄弟保持不变");
				assert.equal(updated.apiKey, "SECRET-SENTINEL");
			}
		}
		// 弱确认、错型、越界、同值、篡改目标均拒绝零额外写
		const beforeCalls = settings.mutateCalls.length;
		const freshCtx = await officialContext(call);
		const t2 = freshCtx.targets.find((x) => x.fieldId === "web-search:maxTokens");
		const weakBody = genericBody(freshCtx, t2, t2.revision, REQUEST_ID(340), "setOfficialCardField", { value: 9000 });
		const prep = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: weakBody });
		assert.equal(prep.status, 200);
		const weak = await call("/dsh-settings/dedicated/v1/official-cards/mutate", { body: { ...weakBody, ticket: prep.body.ticket, confirmation: "review" } });
		assert.equal(weak.status, 403);
		assert.equal(weak.body.error, "confirmation-required");
		const badType = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(freshCtx, t2, t2.revision, REQUEST_ID(341), "setOfficialCardField", { value: "9000" }) });
		assert.equal(badType.status, 422);
		assert.equal(badType.body.fieldErrors[0].code, "invalid-type");
		const depthTarget = freshCtx.targets.find((x) => x.fieldId === "subagent:maxDepth");
		const range = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(freshCtx, depthTarget, depthTarget.revision, REQUEST_ID(343), "setOfficialCardField", { value: 65 }) });
		assert.equal(range.status, 422);
		assert.equal(range.body.fieldErrors[0].code, "out-of-range");
		const same = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(freshCtx, depthTarget, depthTarget.revision, REQUEST_ID(344), "setOfficialCardField", { value: 3 }) });
		assert.equal(same.status, 422);
		assert.equal(same.body.fieldErrors[0].code, "no-changes");
		assert.equal(settings.mutateCalls.length, beforeCalls);
		// 审计：每条只含静态路径模板与 source=mobileDedicated，不含值/secret/URL
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, writes.length + 1, "含一次弱确认拒绝审计");
		for (const record of audit) {
			assert.equal(record.source, "mobileDedicated");
			assert.equal(JSON.stringify(record).includes("SECRET-SENTINEL"), false);
			assert.equal(JSON.stringify(record).includes("secret.example"), false);
			assert.equal(JSON.stringify(record).includes("deepseek-reasoner"), false);
		}
		const successAudit = audit.filter((r) => r.result === "applied");
		assert.deepEqual(successAudit.map((r) => r.ns).sort(), ["action-cards", "agent-loop", "subagent", "subagent", "web-search-deepseek", "web-search-deepseek"]);
		assert.ok(successAudit.some((r) => r.ns === "web-search-deepseek" && JSON.stringify(r.fields).includes("model")));
		assert.ok(successAudit.some((r) => r.ns === "subagent" && JSON.stringify(r.fields).includes("maxDepth")));
	});
});

test("官方卡片负例：缺可信 entry/错误 bundle/缺行/坏值/只读/越权字段 → 只读或拒绝零写", async () => {
	// action-cards 来源 bundle 未启动 → 该项只读 write-identity-unproven，其余仍可写
	await withHarness({
		rows: officialRows(),
		configEditor: officialEditor(),
		startedBundles: ["@deepseek-ai/dsh-base"],
	}, async ({ call, settings }) => {
		const ctx = await officialContext(call);
		const action = ctx.targets.find((t) => t.fieldId === "action-cards:enabled");
		assert.equal(action.canWrite, false);
		assert.equal(action.reason, "write-identity-unproven");
		assert.equal(Object.hasOwn(action, "targetId"), false);
		// 12 字段中 action-cards 与 ui-settings 属 web-app 未启动 → 只读，其余 10 可写
		assert.equal(ctx.targets.filter((t) => t.canWrite).length, 10);
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 包名不符 → 对应字段全部只读 write-identity-unproven
	const badEditor = layeredEditor(officialEntries().map((entry) => ({
		...entry,
		name: entry.id === "web-search-deepseek" ? "@evil/fake-web-search" : entry.name,
		source: entry.id === "action-cards" || entry.id === "ui-settings" ? "@deepseek-ai/dsh-web-app" : "@deepseek-ai/dsh-base",
	})));
	const leakRows = officialRows().map((row) => row.ns === "web-search-deepseek"
		? { ...row, value: { ...row.value, model: "SENTINEL-model-LEAK-123" } }
		: row);
	await withHarness({ rows: leakRows, configEditor: badEditor, startedBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] }, async ({ call }) => {
		const ctx = await officialContext(call);
		for (const t of ctx.targets.filter((x) => x.cardId === "web-search")) {
			assert.equal(t.canWrite, false);
			assert.equal(t.reason, "write-identity-unproven");
			assert.equal(Object.hasOwn(t, "targetId"), false);
			assert.equal(t.value, null, "身份未证明时不得投影当前值");
		}
		assert.equal(ctx.raw.includes("SENTINEL-model-LEAK-123"), false, "只读未证明目标不得泄漏当前值");
		// web-search 2 字段包名不符只读；其余 10 可写
		assert.equal(ctx.targets.filter((t) => t.canWrite).length, 10);
	});
	// 坏当前值/隐藏字段/缺行 → 分别只读
	const hiddenWebSchema = webSearchSchema();
	hiddenWebSchema.refs[2].meta = { hidden: true };
	const badRows = officialRows().map((row) => {
		if (row.ns === "web-search-deepseek") return { ...row, schema: hiddenWebSchema, value: { ...row.value, model: "SENTINEL-hidden-LEAK-456" } };
		if (row.ns === "subagent") return { ...row, value: { maxDepth: "not-number", maxActiveSubagents: 8 } };
		return row;
	}).filter((row) => row.ns !== "agent-loop");
	await withHarness({
		rows: badRows,
		configEditor: officialEditor(),
		startedBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
	}, async ({ call }) => {
		const ctx = await officialContext(call);
		const byId = Object.fromEntries(ctx.targets.map((t) => [t.fieldId, t]));
		assert.equal(byId["web-search:model"].reason, "schema-unverified");
		assert.equal(byId["web-search:model"].value, null, "schema 未证明时不得投影当前值");
		assert.equal(ctx.raw.includes("SENTINEL-hidden-LEAK-456"), false, "隐藏 schema 目标不得泄漏当前值");
		assert.equal(byId["web-search:maxTokens"].canWrite, true);
		assert.equal(byId["subagent:maxDepth"].reason, "field-unavailable");
		assert.equal(byId["subagent:maxActiveSubagents"].canWrite, true);
		assert.equal(byId["agent-loop:maxParallelToolCalls"].reason, "settings-unavailable");
		assert.equal(byId["action-cards:enabled"].canWrite, true);
	});
	// 未落盘/不可写 gate → 全部只读 settings-not-writable；旧/越权动作/字段名不存在
	await withHarness({
		rows: officialRows(),
		configEditor: officialEditor(),
		startedBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
		writable: false,
	}, async ({ call }) => {
		const ctx = await officialContext(call);
		for (const t of ctx.targets) {
			assert.equal(t.canWrite, false);
			assert.equal(t.reason, "settings-not-writable");
			assert.equal(Object.hasOwn(t, "targetId"), false);
		}
		const blockedWrite = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: { targetId: "not-a-token-000000", epoch: ctx.epoch, policyVersion: DEDICATED_SETTINGS_POLICY_VERSION, expectedRevision: 7, requestId: REQUEST_ID(350), action: "setOfficialCardField", payload: { value: 1 } } });
		assert.equal(blockedWrite.status, 503);
		assert.equal(blockedWrite.body.error, "capability-unavailable");
	});
	// 可写 gate 但目标不存在 → 409 target-changed 零写；错动作/跨字段 target 均拒绝
	await withHarness({
		rows: officialRows(),
		configEditor: officialEditor(),
		startedBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
	}, async ({ call, settings }) => {
		const ctx = await officialContext(call);
		const missing = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: { targetId: "not-a-token-000000", epoch: ctx.epoch, policyVersion: DEDICATED_SETTINGS_POLICY_VERSION, expectedRevision: 7, requestId: REQUEST_ID(351), action: "setOfficialCardField", payload: { value: 1 } } });
		assert.equal(missing.status, 409);
		assert.equal(missing.body.error, "target-changed");
		const modelTarget = ctx.targets.find((t) => t.fieldId === "web-search:model");
		for (const badModel of ["https://evil.example/model", "org/../escape", "a..b"]) {
			const bad = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(ctx, modelTarget, modelTarget.revision, REQUEST_ID(354), "setOfficialCardField", { value: badModel }) });
			assert.equal(bad.status, 422, badModel);
			assert.equal(bad.body.fieldErrors[0].code, "invalid-value", badModel);
		}
		const target = ctx.targets.find((t) => t.fieldId === "web-search:maxTokens");
		const wrongAction = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(ctx, target, target.revision, REQUEST_ID(352), "setAgentDefault", { value: 1 }) });
		assert.equal(wrongAction.status, 400);
		const wrongPayload = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(ctx, target, target.revision, REQUEST_ID(353), "setOfficialCardField", { choiceId: "read-only" }) });
		assert.equal(wrongPayload.status, 400);
		assert.equal(settings.mutateCalls.length, 0);
	});
});


// ── #267 C2b：模型 API Key 测试夹具 ──
function fakeCredentials({ refs = {}, records = [], onSet = null, onUnset = null } = {}) {
	const store = new Map(Object.entries(refs).map(([key, value]) => [key, { ...value }]));
	const calls = [];
	const describeCalls = [];
	const service = {
		calls,
		describeCalls,
		store,
		records: records.map((record) => (typeof record === "string" ? { key: record } : { ...record })),
		async listRecords() {
			if (service.listRecordsError) throw new Error("listRecords failed");
			if (service.listRecordsMalformed) return "not-array";
			return service.records.map((record) => ({ ...record }));
		},
		onSet,
		onUnset,
		async describe(ref) {
			const key = String(ref);
			describeCalls.push(key);
			if (service.describeError) throw new Error("describe failed");
			const record = store.get(key);
			if (!record) return { configured: false, writable: true };
			return {
				configured: record.configured !== false,
				...(record.source ? { source: record.source } : {}),
				writable: record.writable !== false,
			};
		},
		async set(ref, value) {
			const key = String(ref);
			calls.push({ op: "set", ref: key });
			if (service.setError) throw new Error("set failed");
			if (typeof value !== "string" || value.length === 0) throw new Error("empty");
			store.set(key, { configured: true, source: "file", writable: true });
			if (typeof service.onSet === "function") await service.onSet(key, value);
		},
		async unset(ref) {
			const key = String(ref);
			calls.push({ op: "unset", ref: key });
			if (service.unsetError) throw new Error("unset failed");
			if (typeof service.onUnset === "function") {
				await service.onUnset(key, store);
				return;
			}
			const record = store.get(key);
			if (record && record.source === "file") store.delete(key);
		},
	};
	return service;
}
const modelKeyBody = (ctx, target, requestId, action, payload = {}, extra = {}) => ({
	targetId: target.targetId,
	epoch: ctx.epoch,
	policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
	expectedRevision: target.revision,
	requestId,
	action,
	payload,
	...extra,
});
const keyPreflight = (call, body, options = {}) => call("/dsh-settings/dedicated/v1/models/credential", { body, ...options });
const keyCommit = (call, body, ticket, confirmation = "strong", options = {}) => call("/dsh-settings/dedicated/v1/models/credential", { body: { ...body, ticket, confirmation }, ...options });

// ── #266 C2a（复核修复）：真实 schema/目录默认端点/关闭自定义/动作解耦/默认与依赖证明 ──
const cloneJson = (value) => JSON.parse(JSON.stringify(value));
const schemaRootOf = (schema) => schema.refs[schema.uid];
const schemaNodeOf = (schema, ref) => (typeof ref === "number" ? schema.refs[ref] : ref);
const modeOfBranch = (schema, branchRef) => {
	const branch = schemaNodeOf(schema, branchRef);
	const modeRef = branch.dict?.mode;
	const mode = schemaNodeOf(schema, modeRef);
	return mode?.type === "const" ? mode.value : null;
};
const c2aDeepseekRow = (overrides = {}) => ({
	...deepseekRow(),
	schema: REAL_PROVIDER_SCHEMA.deepseek,
	value: {
		baseURL: "https://api.deepseek.com/anthropic",
		apiKeyEnv: "C2A-KEY-REF-SENTINEL",
		reasoningEffort: "high",
		retryPolicy: {
			mode: "normal",
			maxRetries: 5,
			backoff: { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1, hiddenSibling: "KEEP-BACKOFF" },
			hiddenSibling: "KEEP-RETRY",
		},
		models: [
			{ id: "deepseek-flash", name: "旧显示名", unknownSibling: "KEEP-MODEL" },
			{ id: "deepseek-v4-pro", unknownSibling: "KEEP-MODEL-2" },
		],
	},
	...overrides,
});
const realPiAiRow = (overrides = {}) => ({
	...piAiRow(),
	schema: REAL_PROVIDER_SCHEMA.piAi,
	...overrides,
});
const realPiAiRow040 = (overrides = {}) => ({
	...piAiRow(),
	schema: REAL_PROVIDER_SCHEMA_040.piAi,
	value: {
		providers: {
			"opencode-go": {
				apiKeyEnv: "OPENCODE_GO_API_KEY",
				baseURL: "https://pi.example/v1",
				models: [{ id: "hy4", name: "Hy4" }],
			},
		},
	},
	...overrides,
});
const piPrivateRow = () => ({
	...piAiRow(),
	schema: REAL_PROVIDER_SCHEMA.piAi,
	value: {
		providers: {
			...piAiRow().value.providers,
			"custom-del": {
				apiKeyEnv: "CUSTOM-DEL-KEY-REF-SENTINEL",
				baseURL: "https://custom.example/v1",
				models: [{ id: "cd-1", name: "CD 1", hiddenProp: "KEEP-CD" }],
				hiddenProfile: "KEEP-PROFILE",
			},
		},
	},
});
const modelProviderEnvelope = (ctx, target, requestId, revision, action, payload) => ({
	targetId: target.targetId,
	epoch: ctx.epoch,
	policyVersion: DEDICATED_SETTINGS_POLICY_VERSION,
	expectedRevision: revision,
	requestId,
	action,
	payload,
});

test("C2a GET：真实 schema 的 reasoning/retry 投影（const/union）、动作解耦、addTargets 只读关闭与目录默认端点", async () => {
	await withHarness({ rows: [c2aDeepseekRow(), realPiAiRow(), agentRow()] }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.deepEqual(deep.actions, ["editModels", "editProvider"]);
		assert.equal(deep.deleteReason, "provider-builtin");
		assert.equal(deep.values.config.apiBaseOrigin, "https://api.deepseek.com");
		assert.equal(deep.values.config.apiBaseEditable, true);
		assert.equal(deep.values.config.sameOriginOnly, true);
		assert.deepEqual(deep.values.config.reasoning, { value: "high", choices: ["off", "low", "high", "max"] });
		assert.deepEqual(deep.values.config.retry, {
			values: { mode: "normal", maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
			editable: ["maxRetries", "initialDelayMs", "maxDelayMs", "jitterRatio"],
			mode: { value: "normal", choices: ["normal", "always"] },
		});
		assert.equal(deep.values.config.nativeAuthMayApply, true);
		const raw = JSON.stringify(ctx);
		assert.equal(raw.includes("C2A-KEY-REF-SENTINEL"), false);
		assert.equal(raw.includes("KEEP-BACKOFF"), false);
		assert.equal(raw.includes("KEEP-RETRY"), false);
		assert.equal(raw.includes("KEEP-MODEL"), false);
		assert.equal(raw.includes("apiKeyEnv"), false);
		assert.equal(raw.includes("secret-path"), false);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		assert.ok(custom);
		assert.equal(custom.canWrite, false);
		assert.equal(custom.reason, "custom-api-unproven");
		assert.deepEqual(custom.actions, []);
		assert.equal(Object.hasOwn(custom, "targetId"), false);
		assert.equal(custom.values.config.custom, true);
		const opencode = ctx.targets.find((t) => t.providerId === "opencode-go");
		assert.ok(opencode.actions.includes("editProvider"));
		assert.equal(opencode.actions.includes("deleteProvider"), false);
		assert.equal(opencode.deleteReason, "provider-builtin");
		assert.deepEqual(opencode.values.config.reasoning, {
			value: null,
			choices: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		});
		assert.equal(opencode.values.config.nativeAuthMayApply, false);
	});
});

test("C2a editProvider：真实 const 枚举/retry 分支映射；同源 baseURL；模式不可切换/异源/不安全 URL/隐藏 schema 全部拒绝零写", async () => {
	await withHarness({ rows: [c2aDeepseekRow(), realPiAiRow(), agentRow()] }, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const modeChange = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(501), 3, "editProvider", { changes: { retry: { mode: "always" } } }),
		});
		assert.equal(modeChange.status, 422, JSON.stringify(modeChange.body));
		assert.equal(modeChange.body.fieldErrors[0].field, "retry.mode");
		assert.equal(modeChange.body.fieldErrors[0].code, "mode-change-unsupported");
		const changes = {
			baseURL: "https://api.deepseek.com/anthropic/v2",
			reasoning: "max",
			retry: { maxRetries: 3, initialDelayMs: 600, maxDelayMs: 12000, jitterRatio: 0.2 },
		};
		const body = modelProviderEnvelope(ctx, deep, REQUEST_ID(502), 3, "editProvider", { changes });
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.deepEqual(prep.body.diff.map((d) => d.field), ["apiBase", "reasoning", "retry.maxRetries", "retry.initialDelayMs", "retry.maxDelayMs", "retry.jitterRatio"]);
		assert.equal(prep.body.diff[0].before, "https://api.deepseek.com");
		assert.equal(prep.body.diff[0].after, "https://api.deepseek.com/anthropic/v2");
		assert.equal(prep.body.diff[0].sameOrigin, true);
		assert.equal(settings.mutateCalls.length, 0);
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		const row = settings.rows.find((item) => item.ns === "llm-deepseek");
		assert.equal(row.value.baseURL, "https://api.deepseek.com/anthropic/v2");
		assert.equal(row.value.reasoningEffort, "max");
		assert.equal(row.value.apiKeyEnv, "C2A-KEY-REF-SENTINEL");
		assert.deepEqual(row.value.retryPolicy, {
			mode: "normal",
			maxRetries: 3,
			backoff: { initialDelayMs: 600, maxDelayMs: 12000, jitterRatio: 0.2, hiddenSibling: "KEEP-BACKOFF" },
			hiddenSibling: "KEEP-RETRY",
		}, "mode 不切换，未知兄弟字段保留");
		assert.deepEqual(row.value.models, [
			{ id: "deepseek-flash", name: "旧显示名", unknownSibling: "KEEP-MODEL" },
			{ id: "deepseek-v4-pro", unknownSibling: "KEEP-MODEL-2" },
		]);
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 1);
		assert.ok(audit[0].fields.some((f) => f.pathTemplate === "baseURL" && f.action === "set"));
		assert.ok(audit[0].fields.some((f) => f.pathTemplate === "reasoningEffort" && f.action === "set"));
		assert.ok(audit[0].fields.some((f) => f.pathTemplate === "retryPolicy.maxRetries" && f.action === "set"));
		assert.ok(audit[0].fields.some((f) => f.pathTemplate === "retryPolicy.backoff.jitterRatio" && f.action === "set"));
		const auditRaw = JSON.stringify(audit[0]);
		assert.equal(auditRaw.includes("C2A-KEY-REF-SENTINEL"), false);
		assert.equal(auditRaw.includes("api.deepseek.com"), false);
		assert.equal(auditRaw.includes("KEEP-BACKOFF"), false);
		const replay = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(replay.status, 200, JSON.stringify(replay.body));
		assert.equal(replay.body.result, "applied");
		assert.equal(settings.mutateCalls.length, 1);
	});

	await withHarness({ rows: [deepseekRow(), realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const opencode = ctx.targets.find((t) => t.providerId === "opencode-go");
		const sameBody = modelProviderEnvelope(ctx, opencode, REQUEST_ID(503), 5, "editProvider", { changes: { baseURL: "https://pi.example/v2", reasoning: "high" } });
		const same = await call("/dsh-settings/dedicated/v1/models/prepare", { body: sameBody });
		assert.equal(same.status, 200, JSON.stringify(same.body));
		assert.equal(same.raw.includes("secret-path"), false, "prepare 不回显旧路径");
		assert.deepEqual(same.body.diff.map((d) => d.field), ["apiBase", "reasoning"], "pi-ai 真实 const 枚举 reasoning 可写");
		const sameDone = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...sameBody, ticket: same.body.ticket, confirmation: "strong" } });
		assert.equal(sameDone.status, 200, JSON.stringify(sameDone.body));
		const row = settings.rows.find((item) => item.ns === "llm-pi-ai");
		assert.equal(row.value.providers["opencode-go"].baseURL, "https://pi.example/v2");
		assert.equal(row.value.providers["opencode-go"].reasoning, "high");
		assert.equal(row.value.providers["opencode-go"].apiKeyEnv, "OPENCODE_KEY_REF_SENTINEL");
		assert.equal(row.value.providers["opencode-go"].models[0].hiddenProp, "PI-KEEP");
		assert.equal(row.value.providers["untrusted-shape"].models, "not-array");
		const ctx2 = await modelsContext(call);
		const target2 = ctx2.targets.find((t) => t.providerId === "opencode-go");
		// 异源即使改到另一个公网域名也拒绝，已有 ambient key 不转发
		const cross = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx2, target2, REQUEST_ID(504), 6, "editProvider", { changes: { baseURL: "https://evil.example/v2" } }),
		});
		assert.equal(cross.status, 422, JSON.stringify(cross.body));
		assert.equal(cross.body.fieldErrors[0].code, "destination-not-allowed");
		assert.equal(settings.rows.find((item) => item.ns === "llm-pi-ai").value.providers["opencode-go"].apiKeyEnv, "OPENCODE_KEY_REF_SENTINEL");
		for (const bad of [
			"http://pi.example/v2",
			"https://user:pass@pi.example/v2",
			"https://pi.example/v2?x=1",
			"https://pi.example/v2#frag",
			"https://127.0.0.1/v2",
			"https://localhost/v2",
			"https://pi.example./v2",
			"https://localhost./v2",
			"https://metadata.google.internal./x",
			"https://169.254.169.254/latest",
			"https://pi.example/../v2",
			"https://pi.example/u@v2",
		]) {
			const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx2, target2, REQUEST_ID(505), 6, "editProvider", { changes: { baseURL: bad } }),
			});
			assert.equal(res.status, 422, `${bad} → ${JSON.stringify(res.body)}`);
			assert.equal(res.body.error, "validation", bad);
		}
		const typeBad = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx2, target2, REQUEST_ID(506), 6, "editProvider", { changes: { baseURL: 123, reasoning: "off", retry: { maxRetries: 1 } } }),
		});
		assert.equal(typeBad.status, 422);
		const reasoningBad = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx2, target2, REQUEST_ID(507), 6, "editProvider", { changes: { reasoning: "ultra" } }),
		});
		assert.equal(reasoningBad.status, 422);
		assert.equal(reasoningBad.body.fieldErrors[0].code, "not-in-enum", "真实 pi-ai schema 的 const 枚举拒绝未知推理等级");
		const retryBad = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx2, target2, REQUEST_ID(508), 6, "editProvider", { changes: { retry: { maxRetries: 999 } } }),
		});
		assert.equal(retryBad.status, 422);
		const unknownPayloadKey = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx2, target2, REQUEST_ID(509), 6, "editProvider", { changes: { baseURL: "https://pi.example/v3", apiKeyEnv: "EVIL" } }),
		});
		assert.equal(unknownPayloadKey.status, 400);
		const unknownRetry = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx2, target2, REQUEST_ID(510), 6, "editProvider", { changes: { retry: { unknownKey: 1 } } }),
		});
		assert.equal(unknownRetry.status, 400);
		assert.equal(settings.mutateCalls.length, 1);
	});

	// 真实 schema 隐藏 reasoningEffort/retry.maxRetries；以及当前 always 分支不允许 maxRetries；伪造 string schema 不开放
	const hiddenSchema = cloneJson(REAL_PROVIDER_SCHEMA.deepseek);
	const hiddenRoot = schemaRootOf(hiddenSchema);
	const hiddenReason = schemaNodeOf(hiddenSchema, hiddenRoot.dict.reasoningEffort);
	hiddenReason.meta = { ...hiddenReason.meta, hidden: true };
	const hiddenRetry = schemaNodeOf(hiddenSchema, hiddenRoot.dict.retryPolicy);
	const normalBranchRef = hiddenRetry.list.find((ref) => modeOfBranch(hiddenSchema, ref) === "normal");
	const normalBranch = schemaNodeOf(hiddenSchema, normalBranchRef);
	const maxRetriesNode = schemaNodeOf(hiddenSchema, normalBranch.dict.maxRetries);
	maxRetriesNode.meta = { ...maxRetriesNode.meta, hidden: true };
	await withHarness({ rows: [c2aDeepseekRow({ schema: hiddenSchema }), realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.values.config.reasoning, undefined);
		assert.deepEqual(deep.values.config.retry, {
			values: { mode: "normal", initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
			editable: ["initialDelayMs", "maxDelayMs", "jitterRatio"],
			mode: { value: "normal", choices: ["normal", "always"] },
		});
		const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(511), 3, "editProvider", { changes: { reasoning: "low", retry: { maxRetries: 1 } } }),
		});
		assert.equal(res.status, 422, JSON.stringify(res.body));
		assert.deepEqual(res.body.fieldErrors.map((f) => `${f.field}:${f.code}`).sort(), ["reasoning:reasoning-unproven", "retry.maxRetries:retry-unproven"]);
		assert.equal(settings.mutateCalls.length, 0);
	});
	const alwaysRow = c2aDeepseekRow({
		value: {
			...c2aDeepseekRow().value,
			retryPolicy: { mode: "always", backoff: { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 }, hiddenSibling: "KEEP-ALWAYS" },
		},
	});
	await withHarness({ rows: [alwaysRow, realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.deepEqual(deep.values.config.retry, {
			values: { mode: "always", initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
			editable: ["initialDelayMs", "maxDelayMs", "jitterRatio"],
			mode: { value: "always", choices: ["normal", "always"] },
		});
		const maxRetries = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(512), 3, "editProvider", { changes: { retry: { maxRetries: 2 } } }),
		});
		assert.equal(maxRetries.status, 422, JSON.stringify(maxRetries.body));
		assert.equal(maxRetries.body.fieldErrors[0].code, "retry-unproven");
		const modeChange = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(513), 3, "editProvider", { changes: { retry: { mode: "normal" } } }),
		});
		assert.equal(modeChange.status, 422);
		assert.equal(modeChange.body.fieldErrors[0].code, "mode-change-unsupported");
		const backoff = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(514), 3, "editProvider", { changes: { retry: { initialDelayMs: 700 } } }),
		});
		assert.equal(backoff.status, 200, JSON.stringify(backoff.body));
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 伪造的普通 string schema（非真实 const 枚举）不能宣称 reasoning/retry 可写
	const fakeSchema = schemaEnvelope({
		1: { type: "object", meta: {}, dict: { baseURL: 2, models: 3, reasoningEffort: 4, retryPolicy: 4 } },
		2: { type: "string", meta: {} },
		3: { type: "array", meta: {}, inner: 5 },
		4: { type: "string", meta: {} },
		5: { type: "object", meta: {}, dict: { id: 2, name: 2 } },
	}, 1);
	await withHarness({ rows: [c2aDeepseekRow({ schema: fakeSchema }), realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.values.config.reasoning, undefined);
		assert.equal(deep.values.config.retry, undefined);
		const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(515), 3, "editProvider", { changes: { reasoning: "low", retry: { initialDelayMs: 600 } } }),
		});
		assert.equal(res.status, 422, JSON.stringify(res.body));
		assert.deepEqual(res.body.fieldErrors.map((f) => f.code).sort(), ["reasoning-unproven", "retry-unproven"].sort());
		assert.equal(Object.hasOwn(res.body, "diff"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 当前 baseURL 非法：baseURL 只读，不产出 diff
	await withHarness({ rows: [c2aDeepseekRow({ value: { ...c2aDeepseekRow().value, baseURL: "http://127.0.0.1/v1" } }), realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.values.config.apiBaseEditable, false);
		assert.equal(deep.values.config.apiBaseReason, "base-url-unproven");
		const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(516), 3, "editProvider", { changes: { baseURL: "https://api.deepseek.com/v2" } }),
		});
		assert.equal(res.status, 422);
		assert.equal(res.body.fieldErrors[0].code, "base-url-unproven");
		assert.equal(Object.hasOwn(res.body, "diff"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("C2a editProvider：CAS 冲突/未知结果/重放审计沿用安全内核", async () => {
	await withHarness({ rows: [c2aDeepseekRow(), realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelProviderEnvelope(ctx, deep, REQUEST_ID(520), 3, "editProvider", { changes: { reasoning: "low" } });
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200);
		settings.rows.find((row) => row.ns === "llm-deepseek").revision += 1;
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "revision-conflict");
		assert.equal(res.body.latestRevision, 4);
		assert.equal(res.body.view.canWrite, true);
		assert.equal(settings.mutateCalls.length, 0);
	});
	await withHarness({ rows: [c2aDeepseekRow(), realPiAiRow(), agentRow()] }, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const body = modelProviderEnvelope(ctx, deep, REQUEST_ID(521), 3, "editProvider", { changes: { retry: { maxRetries: 2 } } });
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200);
		settings.beforeMutate = async () => { throw new Error("host write failed after dispatch"); };
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 503, JSON.stringify(res.body));
		assert.equal(res.body.error, "outcome-unknown");
		assert.equal(res.body.result, "unknown");
		assert.equal(settings.mutateCalls.length, 1);
		const audit = await readAudit(profileDir);
		assert.equal(audit.at(-1).result, "unknown");
		assert.equal(audit.at(-1).reasonCode, "host-error");
		assert.ok(audit.at(-1).fields.some((f) => f.pathTemplate === "retryPolicy.maxRetries"));
		const replay = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(replay.status, 503);
		assert.equal(replay.body.error, "outcome-unknown");
		assert.equal(settings.mutateCalls.length, 1, "unknown 重放不得二次写");
		const row = settings.rows.find((item) => item.ns === "llm-deepseek");
		assert.equal(row.value.reasoningEffort, "high");
		assert.equal(row.value.retryPolicy.maxRetries, 5);
	});
});

test("C2a 添加：addCustomProvider 关闭只读；目录模板仅受信默认端点，拒绝任意 baseURL/ambient key 转发", async () => {
	const catalogDirectory = (extra = []) => ({
		async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
		async listConfigurableProviders() {
			return [
				{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false, nativeAuth: { env: ["DEEPSEEK_API_KEY"], oauth: false } },
				{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/secret-path" },
				{ provider: "untrusted-shape", displayName: "Untrusted", settingsNs: "llm-pi-ai", settingsPath: ["providers", "untrusted-shape"], declared: false },
				...extra,
			];
		},
		async discoverModels() { throw new Error("discover must not be called"); },
	});
	await withHarness({
		rows: [c2aDeepseekRow(), realPiAiRow(), agentRow()],
		llm: catalogDirectory([
			{ provider: "catalog-openai", displayName: "Catalog OpenAI", settingsNs: "llm-pi-ai", settingsPath: ["providers", "catalog-openai"], declared: false, defaultBaseURL: "https://api.openai.example/v1", nativeAuth: { env: ["OPENAI_API_KEY"], oauth: false } },
			{ provider: "declared-route", displayName: "Declared Gateway", settingsNs: "llm-pi-ai", settingsPath: ["providers", "declared-route"], declared: true, defaultBaseURL: "https://gateway.example/v1", nativeAuth: { env: [], oauth: false } },
			{ provider: "no-endpoint", displayName: "No Endpoint", settingsNs: "llm-pi-ai", settingsPath: ["providers", "no-endpoint"], declared: true },
		]),
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) },
	}, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		assert.equal(custom.canWrite, false);
		assert.equal(custom.reason, "custom-api-unproven");
		assert.equal(Object.hasOwn(custom, "targetId"), false);
		// 关闭的 addCustomProvider 动作被解析层拒绝；伪造/未知字段均零写
		const customAttempt = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, { targetId: "forged-token-1234567890" }, REQUEST_ID(530), 5, "addCustomProvider", { provider: "x", baseURL: "https://x.example", models: [{ id: "m1" }] }),
		});
		assert.equal(customAttempt.status, 400, JSON.stringify(customAttempt.body));
		const catalogOpenAi = ctx.addTargets.find((t) => t.kind === "catalog" && t.providerId === "catalog-openai");
		assert.equal(catalogOpenAi.canWrite, true);
		assert.equal(catalogOpenAi.values.config.defaultApiOrigin, "https://api.openai.example");
		assert.equal(catalogOpenAi.values.config.nativeAuthMayApply, true, "目录声明 ambient 认证时明确提示");
		const noEndpoint = ctx.addTargets.find((t) => t.kind === "catalog" && t.providerId === "no-endpoint");
		assert.equal(noEndpoint.canWrite, false);
		assert.equal(noEndpoint.reason, "default-endpoint-unavailable");
		assert.equal(Object.hasOwn(noEndpoint, "targetId"), false);
		const forgedNoEndpoint = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, { targetId: noEndpoint.targetId ?? "forged-token-000000" }, REQUEST_ID(531), 5, "addCatalogProvider", { models: [{ id: "m1" }] }),
		});
		assert.equal(forgedNoEndpoint.status, 409);
		// 任意显式 baseURL（包括同默认 origin）一律 malformed；不把 ambient key 转到非默认地址
		for (const badPayload of [
			{ baseURL: "https://attacker.example/v1", models: [{ id: "m1" }] },
			{ baseURL: "https://api.openai.example/v2", models: [{ id: "m1" }] },
			{ models: [{ id: "m1" }], apiKeyEnv: "EVIL" },
			{ models: [] },
		]) {
			const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, catalogOpenAi, REQUEST_ID(532), 5, "addCatalogProvider", badPayload),
			});
			assert.ok(res.status === 400 || res.status === 422, JSON.stringify(badPayload));
		}
		assert.equal(settings.mutateCalls.length, 0);
		// 目录模板新增：只写默认端点+models，不写/不继承 apiKeyEnv
		const addOpenAiBody = modelProviderEnvelope(ctx, catalogOpenAi, REQUEST_ID(533), 5, "addCatalogProvider", { models: [{ id: "gpt-x", name: "GPT X" }] });
		const prepOpenAi = await call("/dsh-settings/dedicated/v1/models/prepare", { body: addOpenAiBody });
		assert.equal(prepOpenAi.status, 200, JSON.stringify(prepOpenAi.body));
		assert.deepEqual(prepOpenAi.body.diff, [{
			kind: "add-provider",
			provider: "catalog-openai",
			name: "Catalog OpenAI",
			apiBase: "https://api.openai.example/v1",
			models: 1,
			credentialsCopied: false,
			credentialRefWritten: false,
			nativeAuthMayApply: true,
			defaultEndpoint: true,
		}]);
		const doneOpenAi = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...addOpenAiBody, ticket: prepOpenAi.body.ticket, confirmation: "strong" } });
		assert.equal(doneOpenAi.status, 200, JSON.stringify(doneOpenAi.body));
		const row = settings.rows.find((item) => item.ns === "llm-pi-ai");
		assert.deepEqual(row.value.providers["catalog-openai"], {
			baseURL: "https://api.openai.example/v1",
			models: [{ id: "gpt-x", name: "GPT X" }],
		});
		assert.equal(Object.hasOwn(row.value.providers["catalog-openai"], "apiKeyEnv"), false);
		assert.equal(row.value.providers["opencode-go"].apiKeyEnv, "OPENCODE_KEY_REF_SENTINEL");
		assert.equal(row.value.providers["untrusted-shape"].models, "not-array");
		const audit = await readAudit(profileDir);
		assert.equal(audit.at(-1).result, "applied");
		assert.ok(audit.at(-1).fields.some((f) => f.pathTemplate === "providers.*"));
		assert.equal(JSON.stringify(audit.at(-1)).includes("api.openai.example"), false);
		// 刷新后 target 出现；declared:false 仍视为目录内置，不可删
		const refreshed = await modelsContext(call);
		const addedOpenAi = refreshed.targets.find((t) => t.providerId === "catalog-openai");
		assert.equal(addedOpenAi.canWrite, true);
		assert.ok(addedOpenAi.actions.includes("editModels"));
		assert.equal(addedOpenAi.actions.includes("deleteProvider"), false);
		assert.equal(addedOpenAi.deleteReason, "provider-builtin");
		// 已有 ambient key 的 provider：任何跨源改动拒绝且不改写 apiKeyEnv/默认地址
		const cross = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(refreshed, addedOpenAi, REQUEST_ID(534), 6, "editProvider", { changes: { baseURL: "https://attacker.example/v1" } }),
		});
		assert.equal(cross.status, 422, JSON.stringify(cross.body));
		assert.equal(cross.body.fieldErrors[0].code, "destination-not-allowed");
		assert.equal(settings.rows.find((item) => item.ns === "llm-pi-ai").value.providers["catalog-openai"].baseURL, "https://api.openai.example/v1");
		assert.equal(Object.hasOwn(settings.rows.find((item) => item.ns === "llm-pi-ai").value.providers["catalog-openai"], "apiKeyEnv"), false);
		// 真实目录 declared:true 适配器声明自定义路由：新增 → 刷新 → 删除闭环
		const declared = refreshed.addTargets.find((t) => t.kind === "catalog" && t.providerId === "declared-route");
		assert.equal(declared.canWrite, true);
		const addDeclaredBody = modelProviderEnvelope(refreshed, declared, REQUEST_ID(535), 6, "addCatalogProvider", { models: [{ id: "gw-1" }] });
		const prepDeclared = await call("/dsh-settings/dedicated/v1/models/prepare", { body: addDeclaredBody });
		assert.equal(prepDeclared.status, 200, JSON.stringify(prepDeclared.body));
		const doneDeclared = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...addDeclaredBody, ticket: prepDeclared.body.ticket, confirmation: "strong" } });
		assert.equal(doneDeclared.status, 200, JSON.stringify(doneDeclared.body));
		const afterAdd = await modelsContext(call);
		const declaredTarget = afterAdd.targets.find((t) => t.providerId === "declared-route");
		assert.equal(declaredTarget.canWrite, true);
		assert.ok(declaredTarget.actions.includes("deleteProvider"), "declared 实例可按证明删除");
		assert.equal(declaredTarget.deleteReason, undefined);
		const deleteBody = modelProviderEnvelope(afterAdd, declaredTarget, REQUEST_ID(536), 7, "deleteProvider", {});
		const prepDelete = await call("/dsh-settings/dedicated/v1/models/prepare", { body: deleteBody });
		assert.equal(prepDelete.status, 200, JSON.stringify(prepDelete.body));
		const doneDelete = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...deleteBody, ticket: prepDelete.body.ticket, confirmation: "strong" } });
		assert.equal(doneDelete.status, 200, JSON.stringify(doneDelete.body));
		const afterDelete = settings.rows.find((item) => item.ns === "llm-pi-ai");
		assert.equal(Object.hasOwn(afterDelete.value.providers, "declared-route"), false);
		assert.deepEqual(afterDelete.value.providers["catalog-openai"], {
			baseURL: "https://api.openai.example/v1",
			models: [{ id: "gpt-x", name: "GPT X" }],
		});
		assert.equal(afterDelete.value.providers["opencode-go"].apiKeyEnv, "OPENCODE_KEY_REF_SENTINEL");
	});

	// DeepSeek 真实目录（不含 defaultBaseURL）：采用受信规则内官方默认端点；不接受 baseURL；无 apiKeyEnv
	await withHarness({
		rows: [{ ...c2aDeepseekRow(), value: {} }, realPiAiRow(), agentRow()],
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) },
	}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		assert.equal(ctx.targets.some((t) => t.providerId === "deepseek-official"), false);
		const catalog = ctx.addTargets.find((t) => t.kind === "catalog" && t.providerId === "deepseek-official");
		assert.ok(catalog);
		assert.equal(catalog.canWrite, true);
		assert.equal(catalog.values.config.defaultApiOrigin, "https://api.deepseek.com");
		assert.equal(catalog.values.config.nativeAuthMayApply, true);
		const withBase = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, catalog, REQUEST_ID(540), 3, "addCatalogProvider", { baseURL: "https://api.deepseek.com/anthropic", models: [{ id: "deepseek-chat" }] }),
		});
		assert.equal(withBase.status, 400, "addCatalog 不接受客户端 baseURL");
		const body = modelProviderEnvelope(ctx, catalog, REQUEST_ID(541), 3, "addCatalogProvider", { models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] });
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.equal(prep.body.diff[0].defaultEndpoint, true);
		assert.equal(prep.body.diff[0].nativeAuthMayApply, true);
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		const row = settings.rows.find((item) => item.ns === "llm-deepseek");
		assert.deepEqual(row.value, {
			baseURL: "https://api.deepseek.com/anthropic",
			models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
		});
		assert.equal(Object.hasOwn(row.value, "apiKeyEnv"), false);
	});
	// 不可信/畸形 defaultBaseURL 目录模板只读 default-endpoint-unavailable
	await withHarness({
		rows: [c2aDeepseekRow(), realPiAiRow(), agentRow()],
		llm: catalogDirectory([
			{ provider: "bad-endpoint", displayName: "Bad", settingsNs: "llm-pi-ai", settingsPath: ["providers", "bad-endpoint"], declared: true, defaultBaseURL: "http://127.0.0.1/v1", nativeAuth: { env: ["KEY"], oauth: false } },
		]),
	}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const bad = ctx.addTargets.find((t) => t.kind === "catalog" && t.providerId === "bad-endpoint");
		assert.equal(bad.canWrite, false);
		assert.equal(bad.reason, "default-endpoint-unavailable");
		assert.equal(Object.hasOwn(bad, "targetId"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("C2a deleteProvider：仅配置实例、凭据保留；默认缺失/异常/深层依赖拒绝；锁内漂移拒绝", async () => {
	await withHarness({
		rows: [deepseekRow(), piPrivateRow(), agentRow()],
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) },
	}, async ({ call, settings, provided, profileDir }) => {
		const credentialCalls = [];
		provided.set("credentials", {
			async set(...args) { credentialCalls.push(["set", args]); throw new Error("must not call"); },
			async unset(...args) { credentialCalls.push(["unset", args]); throw new Error("must not call"); },
			async describe() { credentialCalls.push(["describe"]); return { configured: true }; },
		});
		const ctx = await modelsContext(call);
		const custom = ctx.targets.find((t) => t.providerId === "custom-del");
		assert.ok(custom);
		assert.equal(custom.canWrite, true);
		assert.ok(custom.actions.includes("deleteProvider"));
		assert.equal(custom.deleteReason, undefined);
		const builtin = ctx.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(builtin.actions.includes("deleteProvider"), false);
		assert.equal(builtin.deleteReason, "provider-builtin");
		const builtinAttempt = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, builtin, REQUEST_ID(550), 5, "deleteProvider", {}),
		});
		assert.equal(builtinAttempt.status, 422, JSON.stringify(builtinAttempt.body));
		assert.equal(builtinAttempt.body.fieldErrors[0].code, "provider-builtin");
		const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(551), 5, "deleteProvider", {});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.deepEqual(prep.body.diff, [{ kind: "remove-provider", provider: "custom-del", name: "custom-del", credentialsRetained: true }]);
		assert.equal(prep.raw.includes("CUSTOM-DEL-KEY-REF-SENTINEL"), false);
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		const row = settings.rows.find((item) => item.ns === "llm-pi-ai");
		assert.equal(Object.hasOwn(row.value.providers, "custom-del"), false);
		assert.equal(row.value.providers["opencode-go"].apiKeyEnv, "OPENCODE_KEY_REF_SENTINEL");
		assert.equal(row.value.providers["opencode-go"].baseURL, "https://pi.example/secret-path");
		assert.equal(row.value.providers["untrusted-shape"].models, "not-array");
		assert.deepEqual(credentialCalls, [], "删除不得触碰凭据服务");
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 1);
		assert.ok(audit[0].fields.some((f) => f.pathTemplate === "providers.*" && f.action === "unset"));
		assert.equal(JSON.stringify(audit[0]).includes("CUSTOM-DEL-KEY-REF-SENTINEL"), false);
	});
	// 默认缺失/异常/非显式结构/字符串/抛错均不可证明；只有显式 {known:true,provider:…} 才可用
	for (const [label, getter, expectedCode] of [
		["explicit-default", async () => ({ known: true, provider: "custom-del" }), "provider-default"],
		["undefined", async () => undefined, "default-provider-unproven"],
		["null-legacy", async () => null, "default-provider-unproven"],
		["known-false", async () => ({ known: false, provider: null }), "default-provider-unproven"],
		["string-legacy", async () => "custom-del", "default-provider-unproven"],
		["missing-provider", async () => ({ known: true, provider: "other" }), ""],
		["throws", async () => { throw new Error("session.models unavailable"); }, "default-provider-unproven"],
	]) {
		await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], runtime: { getDefaultModelProvider: getter } }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.targets.find((t) => t.providerId === "custom-del");
			const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, custom, REQUEST_ID(552), 5, "deleteProvider", {}),
			});
			if (expectedCode === "") {
				assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.body)}`);
				assert.equal(settings.mutateCalls.length, 0);
			} else {
				assert.equal(res.status, 422, `${label}: ${JSON.stringify(res.body)}`);
				assert.equal(res.body.fieldErrors?.[0]?.code, expectedCode, label);
				assert.equal(settings.mutateCalls.length, 0);
			}
		});
	}
	// 深层嵌套依赖（深度超过扫描上限）与 key 引用必须 fail-closed 拒绝删除
	const nestedRef = {};
	let cursor = nestedRef;
	for (let i = 0; i < 10; i += 1) { cursor.next = {}; cursor = cursor.next; }
	cursor.leaf = "custom-del";
	const deepDepRow = {
		ns: "agent-loop",
		revision: 1,
		schema: schemaEnvelope({ 1: { type: "object", meta: {}, dict: {} } }, 1),
		value: { nested: nestedRef },
		base: {}, user: {}, secrets: [],
	};
	const keyDepRow = {
		ns: "agent-loop",
		revision: 1,
		schema: schemaEnvelope({ 1: { type: "object", meta: {}, dict: {} } }, 1),
		value: { providers: { "custom-del": { enabled: true } } },
		base: {}, user: {}, secrets: [],
	};
	for (const [name, dep] of [["deep", deepDepRow], ["key", keyDepRow]]) {
		await withHarness({ rows: [deepseekRow(), piPrivateRow(), dep, agentRow()], runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.targets.find((t) => t.providerId === "custom-del");
			assert.equal(custom.deleteReason, "provider-in-use", name);
			assert.equal(custom.actions.includes("deleteProvider"), false, name);
			const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, custom, REQUEST_ID(553), 5, "deleteProvider", {}),
			});
			assert.equal(res.status, 422, name);
			assert.equal(res.body.fieldErrors[0].code, "provider-in-use", name);
			assert.equal(settings.mutateCalls.length, 0, name);
		});
	}
	// 锁内漂移：prepare 后默认 provider 变目标 / 新增依赖引用 → mutate 拒绝零写
	let driftDefault = { known: true, provider: null };
	let depRows = null;
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], runtime: { getDefaultModelProvider: async () => driftDefault } }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.targets.find((t) => t.providerId === "custom-del");
		const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(555), 5, "deleteProvider", {});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		driftDefault = { known: true, provider: "custom-del" };
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 422, JSON.stringify(res.body));
		assert.equal(res.body.fieldErrors[0].code, "provider-default");
		assert.equal(settings.mutateCalls.length, 0);
		assert.ok(settings.rows.find((item) => item.ns === "llm-pi-ai").value.providers["custom-del"]);
	});
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.targets.find((t) => t.providerId === "custom-del");
		const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(556), 5, "deleteProvider", {});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		// 锁内新增引用：fresh resolve 看到 provider-in-use，mutate 拒绝
		settings.rows.push({
			ns: "agent-loop",
			revision: 99,
			schema: schemaEnvelope({ 1: { type: "object", meta: {}, dict: {} } }, 1),
			value: { provider: "custom-del" },
			base: {}, user: {}, secrets: [],
		});
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 422, JSON.stringify(res.body));
		assert.equal(res.body.fieldErrors[0].code, "provider-in-use");
		assert.equal(settings.mutateCalls.length, 0);
		void depRows;
	});
});

test("C2a 非法当前值门禁：对象/异常字符串/非法数值/超范围/缺失分支/嵌套隐藏不得进入可编辑与 diff；raw 不回显隐藏对象", async () => {
	const baseRow = c2aDeepseekRow();
	const mk = (overrides) => c2aDeepseekRow({ value: { ...baseRow.value, ...overrides } });
	const cases = [
		{
			name: "reasoning-object",
			row: mk({ reasoningEffort: { secret: "KEEP-REASON-OBJ" } }),
			check: (cfg, raw) => {
				assert.equal(raw.includes("KEEP-REASON-OBJ"), false);
				assert.equal(cfg.reasoning, undefined);
				assert.equal(cfg.reasoningReason, "reasoning-current-invalid");
			},
			change: { reasoning: "low" },
			expected: { field: "reasoning", code: "reasoning-current-invalid" },
		},
		{
			name: "reasoning-illegal-string",
			row: mk({ reasoningEffort: "BAD-REASON-STRING" }),
			check: (cfg, raw) => {
				assert.equal(raw.includes("BAD-REASON-STRING"), false);
				assert.equal(cfg.reasoning, undefined);
				assert.equal(cfg.reasoningReason, "reasoning-current-invalid");
			},
			change: { reasoning: "low" },
			expected: { field: "reasoning", code: "reasoning-current-invalid" },
		},
		{
			name: "retry-maxRetries-object",
			row: mk({ retryPolicy: { ...baseRow.value.retryPolicy, maxRetries: { secret: "KEEP-RETRY-OBJ" } } }),
			check: (cfg, raw) => {
				assert.equal(raw.includes("KEEP-RETRY-OBJ"), false);
				assert.equal(cfg.retry.editable.includes("maxRetries"), false);
				assert.equal(cfg.retry.invalid.includes("maxRetries"), true);
				assert.equal(Object.hasOwn(cfg.retry.values, "maxRetries"), false);
			},
			change: { retry: { maxRetries: 2 } },
			expected: { field: "retry.maxRetries", code: "retry-current-invalid" },
		},
		{
			name: "retry-maxRetries-string",
			row: mk({ retryPolicy: { ...baseRow.value.retryPolicy, maxRetries: "5" } }),
			check: (cfg, raw) => {
				assert.equal(cfg.retry.editable.includes("maxRetries"), false);
				assert.equal(cfg.retry.invalid.includes("maxRetries"), true);
			},
			change: { retry: { maxRetries: 2 } },
			expected: { field: "retry.maxRetries", code: "retry-current-invalid" },
		},
		{
			name: "retry-maxRetries-out-of-range",
			row: mk({ retryPolicy: { ...baseRow.value.retryPolicy, maxRetries: 999 } }),
			check: (cfg, raw) => {
				assert.equal(cfg.retry.editable.includes("maxRetries"), false);
				assert.equal(cfg.retry.invalid.includes("maxRetries"), true);
				assert.equal(Object.hasOwn(cfg.retry.values, "maxRetries"), false);
			},
			change: { retry: { maxRetries: 2 } },
			expected: { field: "retry.maxRetries", code: "retry-current-invalid" },
		},
		{
			name: "retry-maxRetries-nan",
			row: mk({ retryPolicy: { ...baseRow.value.retryPolicy, maxRetries: Number.NaN } }),
			check: (cfg, raw) => {
				assert.equal(cfg.retry.editable.includes("maxRetries"), false);
				assert.equal(cfg.retry.invalid.includes("maxRetries"), true);
				assert.equal(raw.includes("NaN"), false);
			},
			change: { retry: { maxRetries: 2 } },
			expected: { field: "retry.maxRetries", code: "retry-current-invalid" },
		},
		{
			name: "retry-backoff-object",
			row: mk({ retryPolicy: { ...baseRow.value.retryPolicy, backoff: { initialDelayMs: { nested: "KEEP-NESTED" }, maxDelayMs: 10000, jitterRatio: 0.1 } } }),
			check: (cfg, raw) => {
				assert.equal(raw.includes("KEEP-NESTED"), false);
				assert.equal(cfg.retry.editable.includes("initialDelayMs"), false);
				assert.equal(cfg.retry.invalid.includes("initialDelayMs"), true);
			},
			change: { retry: { initialDelayMs: 600 } },
			expected: { field: "retry.initialDelayMs", code: "retry-current-invalid" },
		},
		{
			name: "retry-policy-invalid-object",
			row: mk({ retryPolicy: "KEEP-BAD-RETRY-STRING" }),
			check: (cfg, raw) => {
				assert.equal(raw.includes("KEEP-BAD-RETRY-STRING"), false);
				assert.equal(cfg.retry, undefined);
				assert.equal(cfg.retryReason, "retry-current-invalid");
			},
			change: { retry: { initialDelayMs: 600 } },
			expected: { field: "retry.initialDelayMs", code: "retry-current-invalid" },
		},
	];
	for (const item of cases) {
		await withHarness({ rows: [item.row, realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
			item.check(deep.values.config, JSON.stringify(ctx));
			const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, deep, REQUEST_ID(517), 3, "editProvider", { changes: item.change }),
			});
			assert.equal(res.status, 422, `${item.name}: ${JSON.stringify(res.body)}`);
			assert.equal(res.body.error, "validation", item.name);
			const err = res.body.fieldErrors.find((f) => f.field === item.expected.field);
			assert.ok(err, `${item.name}: ${JSON.stringify(res.body)}`);
			assert.equal(err.code, item.expected.code, item.name);
			assert.equal(Object.hasOwn(res.body, "diff"), false, `${item.name}: 不得产出 diff`);
			assert.equal(settings.mutateCalls.length, 0, item.name);
		});
	}
	// 嵌套隐藏 schema（backoff 隐藏）：整个 retry 只读；提交 422；不产出 diff
	const nestedHiddenSchema = cloneJson(REAL_PROVIDER_SCHEMA.deepseek);
	const nRoot = schemaRootOf(nestedHiddenSchema);
	const nRetry = schemaNodeOf(nestedHiddenSchema, nRoot.dict.retryPolicy);
	const nBranch = schemaNodeOf(nestedHiddenSchema, nRetry.list[0]);
	const bNode = schemaNodeOf(nestedHiddenSchema, nBranch.dict.backoff);
	bNode.meta = { ...bNode.meta, hidden: true };
	await withHarness({ rows: [c2aDeepseekRow({ schema: nestedHiddenSchema }), realPiAiRow(), agentRow()] }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.deepEqual(deep.values.config.retry, {
			values: { mode: "normal", maxRetries: 5 },
			editable: ["maxRetries"],
			mode: { value: "normal", choices: ["normal", "always"] },
		}, "嵌套隐藏 backoff 字段不可编辑/不投影，但仍可写的 maxRetries 保持安全标量");
		assert.equal(deep.values.config.retryReason, undefined);
		for (const key of ["initialDelayMs", "maxDelayMs", "jitterRatio"]) {
			assert.equal(deep.values.config.retry.editable.includes(key), false, key);
			assert.equal(Object.hasOwn(deep.values.config.retry.values, key), false, key);
		}
		const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(518), 3, "editProvider", { changes: { retry: { initialDelayMs: 600 } } }),
		});
		assert.equal(res.status, 422, JSON.stringify(res.body));
		assert.equal(res.body.fieldErrors[0].field, "retry.initialDelayMs");
		assert.equal(res.body.fieldErrors[0].code, "retry-unproven");
		assert.equal(Object.hasOwn(res.body, "diff"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("C2a 协议/审计边界：跨 action、未知 action、旧路由/通用旁路、早期拒绝按 action 模板、旧模板与锁内漂移零写", async () => {
	await withHarness({
		rows: [c2aDeepseekRow(), realPiAiRow(), agentRow()],
		llm: {
			async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
			async listConfigurableProviders() {
				return [
					{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false, defaultBaseURL: "https://api.deepseek.com/anthropic" },
					{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/secret-path" },
					{ provider: "untrusted-shape", displayName: "Untrusted", settingsNs: "llm-pi-ai", settingsPath: ["providers", "untrusted-shape"], declared: false },
					{ provider: "protocol-template", displayName: "Protocol Template", settingsNs: "llm-pi-ai", settingsPath: ["providers", "protocol-template"], declared: true, defaultBaseURL: "https://protocol.example/v1" },
				];
			},
			async discoverModels() { throw new Error("must not discover"); },
		},
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) },
	}, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		const template = ctx.addTargets.find((t) => t.kind === "catalog" && t.providerId === "protocol-template");
		assert.equal(custom.canWrite, false);
		assert.equal(template.canWrite, true);
		const forgedAdd = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(560), 3, "addCustomProvider", { provider: "x", baseURL: "https://x.example", models: [{ id: "x" }] }),
		});
		assert.equal(forgedAdd.status, 400, "关闭的 addCustomProvider 动作被解析层拒绝");
		const crossProvider = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(561), 3, "addCatalogProvider", { models: [{ id: "x" }] }),
		});
		assert.equal(crossProvider.status, 409);
		assert.equal(crossProvider.body.error, "target-changed");
		const crossAddTarget = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, template, REQUEST_ID(562), 5, "editModels", { changes: { models: [{ id: "m1" }] } }),
		});
		assert.equal(crossAddTarget.status, 409, JSON.stringify(crossAddTarget.body));
		const crossCustom = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, custom, REQUEST_ID(5621), 5, "editModels", { changes: { models: [{ id: "m1" }] } }),
		});
		assert.equal(crossCustom.status, 400, "只读 custom 目标无 targetId");
		const unknownAction = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(563), 3, "setBaseURLDirect", { baseURL: "https://api.deepseek.com" }),
		});
		assert.equal(unknownAction.status, 400);
		const oldPost = await call("/llm-providers", { method: "POST", body: { provider: "x" } });
		assert.equal(oldPost.status, 409);
		assert.equal(oldPost.body.error ?? oldPost.body?.code, "dedicated-write-disabled");
		assert.equal((await call("/llm-providers/probe", { method: "POST", body: {} })).status, 409);
		assert.equal((await call("/defaults", { method: "POST", body: {} })).status, 409);
		assert.notEqual((await call("/host-settings/v2/prepare", { body: { ns: "llm-deepseek" } })).status, 200);
		assert.equal(settings.mutateCalls.length, 0);

		// 早期拒绝审计按 action 模板：editProvider 不落 models:set
		const editPrep = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, deep, REQUEST_ID(564), 3, "editProvider", { changes: { reasoning: "low" } }),
		});
		assert.equal(editPrep.status, 200);
		const editEpoch = await call("/dsh-settings/dedicated/v1/models/mutate", {
			body: { ...modelProviderEnvelope(ctx, deep, REQUEST_ID(564), 3, "editProvider", { changes: { reasoning: "low" } }), epoch: "old-epoch", ticket: editPrep.body.ticket, confirmation: "strong" },
		});
		assert.equal(editEpoch.status, 409);
		assert.equal(editEpoch.body.error, "epoch-changed");
		let audit = await readAudit(profileDir);
		let last = audit.at(-1);
		assert.equal(last.result, "conflict");
		assert.equal(last.reasonCode, "epoch-changed");
		const editTemplates = last.fields.map((f) => f.pathTemplate).sort();
		assert.deepEqual(editTemplates, ["baseURL", "reasoningEffort", "retryPolicy"], "editProvider 早期拒绝模板不是 models:set");
		assert.equal(JSON.stringify(last).includes("low"), false);

		// 目录新增模板 token 在 profile 被外部补齐后失效（锁内漂移目标变化）
		await withHarness({ rows: [deepseekRow(), realPiAiRow(), agentRow()] }, async ({ call: call2, settings: settings2 }) => {
			const ctx2 = await modelsContext(call2);
			const catalog = ctx2.addTargets.find((t) => t.kind === "catalog" && t.providerId === "deepseek-official");
			// deepseek 已配置，不能作为模板；使用 pi-ai 未配置自定义目录入口不可得 → 改用 deepseek 空配置独立 harness
			assert.equal(catalog, undefined);
		});
	});
	// 目录模板锁内漂移：prepare 后外部创建了同 profile → mutate 409 target-changed 零写
	await withHarness({
		rows: [deepseekRow(), realPiAiRow(), agentRow()],
		llm: {
			async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
			async listConfigurableProviders() {
				return [
					{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false, defaultBaseURL: "https://api.deepseek.com/anthropic" },
					{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/secret-path" },
					{ provider: "untrusted-shape", displayName: "Untrusted", settingsNs: "llm-pi-ai", settingsPath: ["providers", "untrusted-shape"], declared: false },
					{ provider: "drift-template", displayName: "Drift", settingsNs: "llm-pi-ai", settingsPath: ["providers", "drift-template"], declared: true, defaultBaseURL: "https://drift.example/v1" },
				];
			},
			async discoverModels() { throw new Error("must not discover"); },
		},
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) },
	}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const template = ctx.addTargets.find((t) => t.kind === "catalog" && t.providerId === "drift-template");
		const body = modelProviderEnvelope(ctx, template, REQUEST_ID(565), 5, "addCatalogProvider", { models: [{ id: "d1" }] });
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		settings.rows.find((item) => item.ns === "llm-pi-ai").value.providers["drift-template"] = { baseURL: "https://drift.example/v1", models: [{ id: "external" }] };
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "target-changed");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// delete 早期拒绝审计模板：pi-ai 目录实例为 providers.*:unset，不是 models:set
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, profileDir }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.targets.find((t) => t.providerId === "custom-del");
		const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(566), 5, "deleteProvider", {});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200);
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, epoch: "old-epoch", ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409);
		const audit = await readAudit(profileDir);
		const last = audit.at(-1);
		assert.equal(last.reasonCode, "epoch-changed");
		assert.deepEqual(last.fields, [{ pathTemplate: "providers.*", action: "unset" }]);
	});
});

// ── #267 C2b：模型 API Key（安全传输/映射/共享引用/受管来源/回读；自定义 provider 保持关闭） ──
const keyDeepseekRow = ({ apiKeyEnv = "DEEPSEEK_API_KEY", ...overrides } = {}) => {
	const base = c2aDeepseekRow();
	const value = { ...base.value };
	if (apiKeyEnv === null) delete value.apiKeyEnv;
	else value.apiKeyEnv = apiKeyEnv;
	return { ...base, value, ...overrides };
};
const keyPiAiRow = ({ apiKeyEnv = "OPENCODE_GO_API_KEY", baseURL = "https://pi.example/v1", ...overrides } = {}) => {
	const base = realPiAiRow();
	return {
		...base,
		value: {
			providers: {
				"opencode-go": {
					...(apiKeyEnv === null ? {} : { apiKeyEnv }),
					baseURL,
					models: [{ id: "hy4", name: "Hy4", contextWindow: 128000 }],
				},
			},
		},
		...overrides,
	};
};

test("C2b DeepSeek 官方 key：默认 ref 只写替换/清除；无配置 CAS；ambient 不可 unset/回落/自定义 ref 只读", async () => {
	const credentials = fakeCredentials();
	let capturedSet = null;
	credentials.onSet = async (ref, value) => { capturedSet = { ref, value }; };
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials }, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.values.config.apiBaseOrigin, "https://api.deepseek.com");
		assert.equal(deep.key.state, "missing");
		assert.equal(deep.key.canSet, true);
		assert.equal(deep.key.canUnset, false);
		const ctxRaw = JSON.stringify(ctx);
		assert.equal(ctxRaw.includes("DEEPSEEK_API_KEY"), false, "GET 不回显凭据 ref");
		assert.equal(ctxRaw.includes("OPENCODE_GO_API_KEY"), false);
		assert.equal(ctxRaw.includes("C2A-KEY-REF-SENTINEL"), false);
		const preflight = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(700), "setKey", {}));
		assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
		assert.equal(preflight.body.requiredConfirmation, "strong");
		assert.deepEqual(preflight.body.riskReasons, ["credential-replaced"]);
		assert.deepEqual(preflight.body.credential, { state: "missing", effect: "replaced" });
		assert.equal(preflight.raw.includes("DEEPSEEK_API_KEY"), false);
		assert.equal(credentials.calls.length, 0, "预检不得调用凭据服务写");
		assert.equal(settings.mutateCalls.length, 0);
		const finalBody = modelKeyBody(ctx, deep, REQUEST_ID(700), "setKey", { value: "NEW-KEY-SENTINEL-700" });
		const done = await keyCommit(call, finalBody, preflight.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.configured, true);
		assert.equal(done.body.effect, "replaced");
		assert.deepEqual(credentials.calls, [{ op: "set", ref: "DEEPSEEK_API_KEY" }]);
		assert.deepEqual(capturedSet, { ref: "DEEPSEEK_API_KEY", value: "NEW-KEY-SENTINEL-700" });
		assert.equal(settings.mutateCalls.length, 0, "官方 key 写不调用 settings.mutate/CAS");
		const doneRaw = JSON.stringify(done.body);
		assert.equal(doneRaw.includes("NEW-KEY-SENTINEL-700"), false);
		assert.equal(doneRaw.includes("DEEPSEEK_API_KEY"), false);
		assert.equal(doneRaw.includes("masked"), false);
		const replay = await keyCommit(call, finalBody, preflight.body.ticket);
		assert.equal(replay.status, 200, JSON.stringify(replay.body));
		assert.equal(replay.body.result, "applied");
		assert.equal(replay.body.configured, true);
		assert.equal(replay.body.effect, "replaced");
		assert.equal(credentials.calls.length, 1, "同 requestId 重放不得二次写");
		const after = await modelsContext(call);
		const deepAfter = after.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deepAfter.key.state, "configured");
		assert.equal(deepAfter.key.canSet, true);
		assert.equal(deepAfter.key.canUnset, true);
		assert.equal(JSON.stringify(after).includes("NEW-KEY-SENTINEL-700"), false);
		const audit = await readAudit(profileDir);
		const appliedAudit = audit.find((item) => item.result === "applied");
		assert.ok(appliedAudit);
		assert.equal(appliedAudit.source, "mobileDedicated");
		assert.ok(appliedAudit.fields.some((f) => f.pathTemplate === "apiKeyEnv" && f.action === "set"));
		const auditRaw = JSON.stringify(appliedAudit);
		assert.equal(auditRaw.includes("NEW-KEY-SENTINEL-700"), false);
		assert.equal(auditRaw.includes("DEEPSEEK_API_KEY"), false);
		// 清除受管 file
		const unsetPre = await keyPreflight(call, modelKeyBody(after, deepAfter, REQUEST_ID(701), "unsetKey", {}));
		assert.equal(unsetPre.status, 200, JSON.stringify(unsetPre.body));
		assert.deepEqual(unsetPre.body.riskReasons, ["credential-removed"]);
		const unsetDone = await keyCommit(call, modelKeyBody(after, deepAfter, REQUEST_ID(701), "unsetKey", {}), unsetPre.body.ticket);
		assert.equal(unsetDone.status, 200, JSON.stringify(unsetDone.body));
		assert.equal(unsetDone.body.result, "applied");
		assert.equal(unsetDone.body.configured, false);
		assert.equal(unsetDone.body.effect, "managedRemoved");
		assert.equal(unsetDone.body.fallbackRemaining, undefined);
		assert.deepEqual(credentials.calls.map((c) => c.op), ["set", "unset"]);
		assert.equal(unsetDone.raw.includes("DEEPSEEK_API_KEY"), false);
	});
	// 默认 apiKeyEnv 缺省（DeepSeek 默认 DEEPSEEK_API_KEY）可写；用户自定义 ref 只读
	await withHarness({ rows: [keyDeepseekRow({ apiKeyEnv: null }), keyPiAiRow(), agentRow()], credentials: fakeCredentials() }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, true);
		assert.equal(deep.key.canUnset, false);
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(702), "setKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
	});
	await withHarness({ rows: [keyDeepseekRow({ apiKeyEnv: "CUSTOM_REF_SENTINEL" }), keyPiAiRow(), agentRow()], credentials: fakeCredentials() }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.canUnset, false);
		assert.equal(deep.key.reason, "credential-ref-custom");
		assert.equal(JSON.stringify(ctx).includes("CUSTOM_REF_SENTINEL"), false);
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(703), "setKey", {}));
		assert.equal(pre.status, 403, JSON.stringify(pre.body));
		assert.equal(pre.body.error, "credential-ref-custom");
	});
	// env ambient：不可 unset；set 覆盖 ambient 需风险提示并可回读 overriddenAmbient
	const envCreds = fakeCredentials({ refs: { DEEPSEEK_API_KEY: { configured: true, source: "env", writable: true } } });
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: envCreds }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.state, "configured");
		assert.equal(deep.key.canSet, true);
		assert.equal(deep.key.canUnset, false);
		assert.equal(deep.key.unsetReason, "credential-not-managed");
		const unset = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(704), "unsetKey", {}));
		assert.equal(unset.status, 403, JSON.stringify(unset.body));
		assert.equal(unset.body.error, "credential-not-managed");
		assert.equal(envCreds.calls.length, 0);
		const setPre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(705), "setKey", {}));
		assert.equal(setPre.status, 200, JSON.stringify(setPre.body));
		assert.deepEqual(setPre.body.riskReasons, ["credential-replaced", "credential-ambient-overridden"]);
		const setDone = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(705), "setKey", { value: "OVERRIDE-SENTINEL" }), setPre.body.ticket);
		assert.equal(setDone.status, 200, JSON.stringify(setDone.body));
		assert.equal(setDone.body.overriddenAmbient, true);
		assert.equal(JSON.stringify(setDone.body).includes("OVERRIDE-SENTINEL"), false);
		assert.equal(envCreds.calls.length, 1);
	});
	// 清除受管 file 后仍有 ambient 回落：configured=true + fallbackRemaining
	const fallbackCreds = fakeCredentials({
		refs: { DEEPSEEK_API_KEY: { configured: true, source: "file", writable: true } },
		onUnset: async (ref, store) => { store.set(ref, { configured: true, source: "env", writable: true }); },
	});
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: fallbackCreds }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canUnset, true);
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(706), "unsetKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		const done = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(706), "unsetKey", {}), pre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.configured, true);
		assert.equal(done.body.fallbackRemaining, true);
		assert.equal(done.body.effect, "managedRemoved");
		assert.equal(done.raw.includes("DEEPSEEK_API_KEY"), false);
		const after = await modelsContext(call);
		const afterDeep = after.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(afterDeep.key.state, "configured");
		assert.equal(afterDeep.key.canUnset, false);
		assert.equal(afterDeep.key.unsetReason, "credential-not-managed");
	});
});

test("C2b pi-ai 目录 provider：派生 ref 只写；缺省 apiKeyEnv 先经配置 CAS 绑定（ref 不来自客户端/不回显），绑定前不得写 key；自定义/非目录只读", async () => {
	// 已有派生 ref：set/unset 只动凭据，不改配置
	const credsExisting = fakeCredentials({ refs: { OPENCODE_GO_API_KEY: { configured: true, source: "file", writable: true } } });
	let piCaptured = null;
	credsExisting.onSet = async (ref, value) => { piCaptured = { ref, value }; };
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsExisting }, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const pi = ctx.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(pi.key.state, "configured");
		assert.equal(pi.key.canSet, true);
		assert.equal(pi.key.canUnset, true);
		assert.equal(JSON.stringify(ctx).includes("OPENCODE_GO_API_KEY"), false, "GET 不回显派生 ref");
		const setPre = await keyPreflight(call, modelKeyBody(ctx, pi, REQUEST_ID(710), "setKey", {}));
		assert.equal(setPre.status, 200, JSON.stringify(setPre.body));
		const setDone = await keyCommit(call, modelKeyBody(ctx, pi, REQUEST_ID(710), "setKey", { value: "PI-NEW-KEY-710" }), setPre.body.ticket);
		assert.equal(setDone.status, 200, JSON.stringify(setDone.body));
		assert.equal(setDone.body.configured, true);
		assert.equal(setDone.body.effect, "replaced");
		assert.deepEqual(piCaptured, { ref: "OPENCODE_GO_API_KEY", value: "PI-NEW-KEY-710" });
		assert.equal(settings.mutateCalls.length, 0, "已有 apiKeyEnv 时 setKey 不写配置");
		assert.equal(JSON.stringify(setDone.body).includes("OPENCODE_GO_API_KEY"), false);
		assert.equal(JSON.stringify(setDone.body).includes("PI-NEW-KEY-710"), false);
		const unsetPre = await keyPreflight(call, modelKeyBody(ctx, pi, REQUEST_ID(711), "unsetKey", {}));
		assert.equal(unsetPre.status, 200, JSON.stringify(unsetPre.body));
		const unsetDone = await keyCommit(call, modelKeyBody(ctx, pi, REQUEST_ID(711), "unsetKey", {}), unsetPre.body.ticket);
		assert.equal(unsetDone.status, 200, JSON.stringify(unsetDone.body));
		assert.equal(unsetDone.body.configured, false);
		assert.equal(unsetDone.body.effect, "managedRemoved");
		assert.deepEqual(credsExisting.calls.map((c) => `${c.op}:${c.ref}`), ["set:OPENCODE_GO_API_KEY", "unset:OPENCODE_GO_API_KEY"]);
		assert.equal(settings.mutateCalls.length, 0);
		const audit = await readAudit(profileDir);
		assert.ok(audit.filter((a) => a.result === "applied").every((a) => a.fields.some((f) => f.pathTemplate === "providers.*.apiKeyEnv")));
		assert.equal(JSON.stringify(audit).includes("OPENCODE_GO_API_KEY"), false);
		assert.equal(JSON.stringify(audit).includes("PI-NEW-KEY-710"), false);
	});

	// 缺省 apiKeyEnv：setKey 被拒；bindCredentialRef 走配置 CAS 绑定派生 ref；随后才可写 key
	const credsBind = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow({ apiKeyEnv: null }), agentRow()], credentials: credsBind }, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const pi = ctx.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(pi.key.canSet, false);
		assert.equal(pi.key.canBind, true);
		assert.equal(pi.key.reason, "credential-ref-missing");
		assert.ok(pi.actions.includes("bindCredentialRef"));
		assert.equal(Object.hasOwn(pi.values.config, "apiKeyEnv"), false);
		const rawCtx = JSON.stringify(ctx);
		assert.equal(rawCtx.includes("OPENCODE_GO_API_KEY"), false, "绑定前 GET 不回显派生 ref");
		const blocked = await keyPreflight(call, modelKeyBody(ctx, pi, REQUEST_ID(712), "setKey", {}));
		assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
		assert.equal(blocked.body.error, "validation");
		assert.equal(blocked.body.fieldErrors[0].code, "credential-ref-missing");
		assert.equal(credsBind.calls.length, 0, "未绑定 apiKeyEnv 不得继续写 key");
		const bindBody = modelProviderEnvelope(ctx, pi, REQUEST_ID(713), 5, "bindCredentialRef", {});
		const bindPre = await call("/dsh-settings/dedicated/v1/models/prepare", { body: bindBody });
		assert.equal(bindPre.status, 200, JSON.stringify(bindPre.body));
		assert.deepEqual(bindPre.body.diff, [{ kind: "bind-credential-ref", provider: "opencode-go", effect: "derived" }]);
		assert.equal(bindPre.raw.includes("OPENCODE_GO_API_KEY"), false, "绑定预检不回显 ref");
		const bindDone = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...bindBody, ticket: bindPre.body.ticket, confirmation: "strong" } });
		assert.equal(bindDone.status, 200, JSON.stringify(bindDone.body));
		const row = settings.rows.find((r) => r.ns === "llm-pi-ai");
		assert.equal(row.value.providers["opencode-go"].apiKeyEnv, "OPENCODE_GO_API_KEY");
		assert.equal(settings.mutateCalls.length, 1, "绑定必须走配置 CAS mutate");
		assert.equal(credsBind.calls.length, 0, "配置绑定阶段不写 key");
		assert.equal(bindDone.raw.includes("OPENCODE_GO_API_KEY"), false, "绑定结果不回显 ref");
		const audit = await readAudit(profileDir);
		const bindAudit = audit.find((a) => a.result === "applied");
		assert.ok(bindAudit.fields.some((f) => f.pathTemplate === "providers.*.apiKeyEnv" && f.action === "set"));
		const afterBind = await modelsContext(call);
		const piAfter = afterBind.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(piAfter.key.canSet, true);
		assert.equal(piAfter.key.reason, undefined);
		assert.equal(JSON.stringify(afterBind).includes("OPENCODE_GO_API_KEY"), false);
		const setPre = await keyPreflight(call, modelKeyBody(afterBind, piAfter, REQUEST_ID(714), "setKey", {}));
		assert.equal(setPre.status, 200, JSON.stringify(setPre.body));
		const setDone = await keyCommit(call, modelKeyBody(afterBind, piAfter, REQUEST_ID(714), "setKey", { value: "PI-BOUND-KEY-714" }), setPre.body.ticket);
		assert.equal(setDone.status, 200, JSON.stringify(setDone.body));
		assert.deepEqual(credsBind.calls, [{ op: "set", ref: "OPENCODE_GO_API_KEY" }]);
		assert.equal(settings.mutateCalls.length, 1, "setKey 不再改配置");
	});
	// 绑定失败（CAS 冲突）不得继续写 key
	const credsBindFail = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow({ apiKeyEnv: null }), agentRow()], credentials: credsBindFail }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const pi = ctx.targets.find((t) => t.providerId === "opencode-go");
		const bindBody = modelProviderEnvelope(ctx, pi, REQUEST_ID(715), 5, "bindCredentialRef", {});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: bindBody });
		assert.equal(prep.status, 200);
		settings.rows.find((r) => r.ns === "llm-pi-ai").revision += 1;
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...bindBody, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "revision-conflict");
		assert.equal(settings.rows.find((r) => r.ns === "llm-pi-ai").value.providers["opencode-go"].apiKeyEnv, undefined);
		assert.equal(settings.mutateCalls.length, 0);
		assert.equal(credsBindFail.calls.length, 0);
	});
	// 自定义 ref / 非目录 / declared:true 路由：key 只读并说明，不能借 bind 写任意 ref
	for (const scenario of [
		{ name: "custom-ref", options: { rows: [keyDeepseekRow(), keyPiAiRow({ apiKeyEnv: "CUSTOM_PI_REF" }), agentRow()], credentials: fakeCredentials() }, provider: "opencode-go", reason: "credential-ref-custom" },
		{ name: "synthetic", options: { rows: [keyDeepseekRow(), piPrivateRow(), agentRow()], credentials: fakeCredentials() }, provider: "custom-del", reason: "credential-provider-unverified" },
	]) {
		await withHarness(scenario.options, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const target = ctx.targets.find((t) => t.providerId === scenario.provider);
			assert.ok(target, scenario.name);
			assert.equal(target.key.canSet, false, scenario.name);
			assert.equal(target.key.canUnset, false, scenario.name);
			assert.equal(target.key.reason, scenario.reason, scenario.name);
			const setPre = await keyPreflight(call, modelKeyBody(ctx, target, REQUEST_ID(716), "setKey", {}));
			assert.equal(setPre.status, 403, `${scenario.name}: ${JSON.stringify(setPre.body)}`);
			assert.equal(setPre.body.error, scenario.reason, scenario.name);
			assert.equal(settings.mutateCalls.length, 0, scenario.name);
		});
	}
	// declared:true 目录路由（适配器声明自定义路由）不具备官方 key 映射证明
	await withHarness({
		rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()],
		llm: {
			async listProviders() { return []; },
			async listConfigurableProviders() {
				return [
					{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false, nativeAuth: { env: ["DEEPSEEK_API_KEY"], oauth: false } },
					{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: true, defaultBaseURL: "https://pi.example/v1" },
				];
			},
			async discoverModels() { throw new Error("must not discover"); },
		},
		credentials: fakeCredentials(),
	}, async ({ call }) => {
		const ctx = await modelsContext(call);
		const pi = ctx.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(pi.key.canSet, false);
		assert.equal(pi.key.reason, "credential-provider-unverified");
	});
});

const webRefRow = (ref = "DEEPSEEK_API_KEY") => ({
	ns: "web-deepseek-api",
	revision: 1,
	schema: schemaEnvelope({
		1: { type: "object", meta: {}, dict: { searchApiKeyEnv: 2 } },
		2: { type: "string", meta: { role: "credential-ref" } },
	}, 1),
	value: { searchApiKeyEnv: ref },
	base: {}, user: {}, secrets: [],
});

test("C2b 密钥映射安全：共享引用/扫描失败/凭据服务缺失或异常/不可写/未知来源均 fail-closed 零写", async () => {
	// 共享引用：其它 settings 行（Web Search）引用同一 DEEPSEEK_API_KEY → set/unset 都拒绝
	const sharedCreds = fakeCredentials({ refs: { DEEPSEEK_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), webRefRow(), agentRow()], credentials: sharedCreds }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.canUnset, false);
		assert.equal(deep.key.reason, "credential-shared-ref");
		assert.equal(JSON.stringify(ctx).includes("DEEPSEEK_API_KEY"), false);
		const setPre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(720), "setKey", {}));
		assert.equal(setPre.status, 403, JSON.stringify(setPre.body));
		assert.equal(setPre.body.error, "credential-shared-ref");
		const unsetPre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(721), "unsetKey", {}));
		assert.equal(unsetPre.status, 403, JSON.stringify(unsetPre.body));
		assert.equal(unsetPre.body.error, "credential-shared-ref");
		assert.equal(sharedCreds.calls.length, 0);
	});
	// 扫描不可证明（credential-ref 值为对象）→ shared-unconfirmed fail-closed；raw 不回显对象
	const badScanRow = {
		...webRefRow(),
		value: { searchApiKeyEnv: { secret: "KEEP-SCAN-OBJ" } },
	};
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), badScanRow, agentRow()], credentials: fakeCredentials() }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.reason, "credential-shared-unconfirmed");
		assert.equal(JSON.stringify(ctx).includes("KEEP-SCAN-OBJ"), false);
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(722), "setKey", {}));
		assert.equal(pre.status, 403, JSON.stringify(pre.body));
		assert.equal(pre.body.error, "credential-shared-unconfirmed");
	});
	// 凭据服务缺失
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()] }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.reason, "credentials-unavailable");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(723), "setKey", {}));
		assert.equal(pre.status, 503, JSON.stringify(pre.body));
		assert.equal(pre.body.error, "capability-unavailable");
	});
	// describe 异常
	const throwing = fakeCredentials();
	throwing.describeError = true;
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: throwing }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.state, "unknown");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.reason, "credentials-unavailable");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(724), "setKey", {}));
		assert.equal(pre.status, 503, JSON.stringify(pre.body));
	});
	// writable=false / 未知 source
	for (const [name, record, reason] of [
		["not-writable", { configured: true, source: "file", writable: false }, "credential-not-writable"],
		["unknown-source", { configured: true, source: "vault", writable: true }, "credential-source-unknown"],
	]) {
		const creds = fakeCredentials({ refs: { DEEPSEEK_API_KEY: record } });
		await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: creds }, async ({ call }) => {
			const ctx = await modelsContext(call);
			const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
			assert.equal(deep.key.canSet, false, name);
			assert.equal(deep.key.canUnset, false, name);
			assert.equal(deep.key.reason, reason, name);
			const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(725), "setKey", {}));
			assert.equal(pre.status, 403, `${name}: ${JSON.stringify(pre.body)}`);
			assert.equal(pre.body.error, reason, name);
			assert.equal(creds.calls.length, 0, name);
		});
	}
});

test("C2b 目标漂移/票/确认/请求防重/未知结果：只能一次 credentials 写，unknown 不重试，审计仅元数据", async () => {
	// 预检后配置 revision 漂移 → 提交 409 revision-conflict 零写
	const credsDrift = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsDrift }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(730), "setKey", {}));
		assert.equal(pre.status, 200);
		settings.rows.find((r) => r.ns === "llm-deepseek").revision += 1;
		const res = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(730), "setKey", { value: "DRIFT-SECRET" }), pre.body.ticket);
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "revision-conflict");
		assert.ok(res.body.view);
		assert.equal(credsDrift.calls.length, 0);
		assert.equal(JSON.stringify(res.body).includes("DRIFT-SECRET"), false);
		assert.equal(JSON.stringify(res.body).includes("DEEPSEEK_API_KEY"), false);
	});
	// 预检后 apiKeyEnv 被改成自定义 ref → 提交 409 target-changed 零写
	const credsMapDrift = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsMapDrift }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(731), "setKey", {}));
		assert.equal(pre.status, 200);
		settings.rows.find((r) => r.ns === "llm-deepseek").value.apiKeyEnv = "CHANGED_REF";
		const res = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(731), "setKey", { value: "DRIFT2-SECRET" }), pre.body.ticket);
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "target-changed");
		assert.equal(credsMapDrift.calls.length, 0);
	});
	// 预检不得携带密钥值/票；final 仅强确认；票单次；过期拒绝
	const credsTicket = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsTicket }, async ({ call, advanceClock }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const earlyValue = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(732), "setKey", { value: "EARLY-SECRET" }));
		assert.equal(earlyValue.status, 400, "预检携带 value 必须 malformed");
		assert.equal(JSON.stringify(earlyValue.body).includes("EARLY-SECRET"), false);
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(733), "setKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		const review = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(733), "setKey", { value: "REVIEW-SECRET" }), pre.body.ticket, "review");
		assert.equal(review.status, 403, JSON.stringify(review.body));
		assert.equal(review.body.error, "confirmation-required");
		assert.equal(credsTicket.calls.length, 0);
		const wrongTicket = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(733), "setKey", { value: "REVIEW-SECRET" }), "wrong-ticket-token");
		assert.equal(wrongTicket.status, 403, JSON.stringify(wrongTicket.body));
		assert.equal(wrongTicket.body.error, "confirmation-required");
		const done = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(733), "setKey", { value: "REVIEW-SECRET" }), pre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(credsTicket.calls.length, 1);
	});
	// 票单次使用；过期拒绝（独立 harness 避免 5 次/分钟写限流）
	const credsExpire = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsExpire }, async ({ call, advanceClock }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const preA = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(734), "setKey", {}));
		assert.equal(preA.status, 200, JSON.stringify(preA.body));
		await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(734), "setKey", { value: "TICKET-ONCE-SECRET" }), preA.body.ticket);
		assert.equal(credsExpire.calls.length, 1);
		const reusedTicket = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(7341), "setKey", { value: "REUSE-TICKET-SECRET" }), preA.body.ticket);
		assert.equal(reusedTicket.status, 403, JSON.stringify(reusedTicket.body));
		assert.equal(reusedTicket.body.error, "confirmation-required");
		assert.equal(credsExpire.calls.length, 1);
		const preExpired = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(735), "unsetKey", {}));
		assert.equal(preExpired.status, 200, JSON.stringify(preExpired.body));
		advanceClock(61_000);
		const expired = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(735), "unsetKey", {}), preExpired.body.ticket);
		assert.equal(expired.status, 409, JSON.stringify(expired.body));
		assert.equal(expired.body.error, "ticket-expired");
		assert.equal(credsExpire.calls.length, 1);
	});
	// 同 requestId 不同 value 复用 → request-reused；同 value 重放回到摘要；未知结果不自动重试
	const credsReq = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsReq }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const preA = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(736), "setKey", {}));
		const finalA = modelKeyBody(ctx, deep, REQUEST_ID(736), "setKey", { value: "REQ-A-SECRET" });
		const doneA = await keyCommit(call, finalA, preA.body.ticket);
		assert.equal(doneA.status, 200, JSON.stringify(doneA.body));
		const preB = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(737), "setKey", {}));
		const diffValue = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(736), "setKey", { value: "REQ-B-SECRET" }), preB.body.ticket);
		assert.equal(diffValue.status, 409, JSON.stringify(diffValue.body));
		assert.equal(diffValue.body.error, "request-reused");
		assert.equal(credsReq.calls.length, 1);
		const replay = await keyCommit(call, finalA, preA.body.ticket);
		assert.equal(replay.status, 200, JSON.stringify(replay.body));
		assert.equal(replay.body.result, "applied");
		assert.equal(credsReq.calls.length, 1);
		assert.equal(JSON.stringify(replay.body).includes("REQ-A-SECRET"), false);
	});
	const credsUnknown = fakeCredentials();
	credsUnknown.setError = true;
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsUnknown }, async ({ call, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(738), "setKey", {}));
		const body = modelKeyBody(ctx, deep, REQUEST_ID(738), "setKey", { value: "UNKNOWN-SECRET-738" });
		const res = await keyCommit(call, body, pre.body.ticket);
		assert.equal(res.status, 503, JSON.stringify(res.body));
		assert.equal(res.body.error, "outcome-unknown");
		assert.equal(res.body.result, "unknown");
		assert.equal(credsUnknown.calls.length, 1);
		const replay = await keyCommit(call, body, pre.body.ticket);
		assert.equal(replay.status, 503, JSON.stringify(replay.body));
		assert.equal(replay.body.error, "outcome-unknown");
		assert.equal(credsUnknown.calls.length, 1, "unknown 重放不得二次调用 credentials.set");
		assert.equal(JSON.stringify(res.body).includes("UNKNOWN-SECRET-738"), false);
		const audit = await readAudit(profileDir);
		assert.ok(audit.some((a) => a.result === "unknown" && a.reasonCode === "host-error"));
		assert.equal(JSON.stringify(audit).includes("UNKNOWN-SECRET-738"), false);
	});
});

test("C2b 安全传输门禁/能力：LAN 明文默认拒绝，仅既有限显式 opt-in 可写并带风险确认；响应与审计无密钥/ref/摘要", async () => {
	const credsLan = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsLan }, async ({ call }) => {
		const ctxRes = await call("/dsh-settings/dedicated/v1/models", { remoteAddress: "192.168.50.20" });
		assert.equal(ctxRes.status, 200);
		const ctx = ctxRes.body;
		assert.deepEqual(ctx.credentialWrite, { available: false, reason: "insecure-transport", optedIn: false, secureTransport: false, transport: "insecure" });
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.reason, "insecure-transport");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(740), "setKey", {}), { remoteAddress: "192.168.50.20" });
		assert.equal(pre.status, 403, JSON.stringify(pre.body));
		assert.equal(pre.body.error, "insecure-transport");
		assert.equal(credsLan.calls.length, 0);
	});
	const credsOptIn = fakeCredentials();
	let optValue = null;
	credsOptIn.onSet = async (_ref, value) => { optValue = value; };
	await withHarness({
		rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()],
		credentials: credsOptIn,
		runtime: { allowInsecureSecretWrites: true },
	}, async ({ call, profileDir }) => {
		const ctxRes = await call("/dsh-settings/dedicated/v1/models", { remoteAddress: "192.168.50.20" });
		assert.equal(ctxRes.status, 200);
		const ctx = ctxRes.body;
		assert.deepEqual(ctx.credentialWrite, { available: true, reason: "", optedIn: true, secureTransport: false, transport: "insecure-opt-in" });
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, true);
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(741), "setKey", {}), { remoteAddress: "192.168.50.20" });
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		assert.deepEqual(pre.body.riskReasons, ["credential-replaced", "insecure-transport"]);
		const body = modelKeyBody(ctx, deep, REQUEST_ID(741), "setKey", { value: "OPTIN-SECRET-741" });
		const done = await keyCommit(call, body, pre.body.ticket, "strong", { remoteAddress: "192.168.50.20" });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(optValue, "OPTIN-SECRET-741");
		const raw = JSON.stringify(done.body);
		assert.equal(raw.includes("OPTIN-SECRET-741"), false);
		assert.equal(raw.includes("DEEPSEEK_API_KEY"), false);
		assert.equal(raw.includes("masked"), false);
		assert.equal(raw.includes("sha256"), false);
		const audit = await readAudit(profileDir);
		const rawAudit = JSON.stringify(audit);
		assert.equal(rawAudit.includes("OPTIN-SECRET-741"), false);
		assert.equal(rawAudit.includes("DEEPSEEK_API_KEY"), false);
	});
});

test("C2b 传输/协议边界：credential 路由 POST/鉴权/非 JSON/重复键/限流；旧路由与通用旁路继续拒绝；自定义 provider 仍关闭", async () => {
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: fakeCredentials() }, async ({ call, settings }) => {
		const wrongMethod = await call("/dsh-settings/dedicated/v1/models/credential", { method: "GET" });
		assert.equal(wrongMethod.status, 405);
		const noToken = await call("/dsh-settings/dedicated/v1/models/credential", { method: "POST", headers: { "x-mobile-token": "wrong" }, body: {} });
		assert.equal(noToken.status, 401);
		const nonJson = await call("/dsh-settings/dedicated/v1/models/credential", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
		assert.equal(nonJson.status, 415);
		const duplicate = await call("/dsh-settings/dedicated/v1/models/credential", { method: "POST", rawBody: '{"action":"unsetKey","action":"setKey"}' });
		assert.equal(duplicate.status, 400);
		const oldPost = await call("/llm-providers", { method: "POST", body: { provider: "x" } });
		assert.equal(oldPost.status, 409);
		const oldProbe = await call("/llm-providers/probe", { method: "POST", body: {} });
		assert.equal(oldProbe.status, 409);
		const defaults = await call("/defaults", { method: "POST", body: {} });
		assert.equal(defaults.status, 409);
		const generic = await call("/host-settings/v2/prepare", { body: { ns: "llm-deepseek", expectedRevision: 3, ops: [{ op: "set", path: ["apiKeyEnv"], value: "X" }] } });
		assert.notEqual(generic.status, 200);
		const genericCredential = await call("/host-settings/v2/credential", { body: { epoch: "e", policyVersion: 1, requestId: REQUEST_ID(750), ns: "llm-deepseek", expectedRevision: 3, channel: "credential", slot: { op: "set", fieldId: "x" } } });
		assert.notEqual(genericCredential.status, 200, "通用 credential 路由仍拒绝模型专页 ns/未登记映射");
		// 自定义 provider 仍关闭：addTargets custom 只读且 action 被解析层拒绝
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		assert.equal(custom.canWrite, false);
		assert.equal(custom.reason, "custom-api-unproven");
		const forged = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, { targetId: "forged-token-1234567890" }, REQUEST_ID(751), 3, "addCustomProvider", { provider: "x", baseURL: "https://x.example", models: [{ id: "m1" }] }),
		});
		assert.equal(forged.status, 400);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

// ── #267 C2b 复核：受控内置共享 / 绑定占用 / 风险票 / 严格回读 / 预检无审计 / normalise ──
const webSearchRow = ({ apiKeyEnv = "DEEPSEEK_API_KEY", ns = "web-search-deepseek", schema = null } = {}) => ({
	ns,
	revision: 1,
	// 默认使用真实 DSH 0.3.0-rc.4 web-search-deepseek Config.toJSON 与真实默认值（baseURL/apiVersion 等）；
	// 负例可显式覆盖 schema（隐藏引用/未知容器等）。
	schema: schema ?? REAL_WEB_SEARCH_SCHEMA,
	value: {
		apiKeyEnv,
		baseURL: "https://api.deepseek.com/anthropic/v1",
		model: "deepseek-v4-flash",
		apiVersion: "2023-06-01",
		maxTokens: 4096,
		maxUses: 5,
	},
	base: {}, user: {}, secrets: [],
});
const realWebSearchRow = ({ apiKeyEnv = "DEEPSEEK_API_KEY", baseURL = "https://api.deepseek.com/anthropic/v1", apiVersion = "2023-06-01" } = {}) => ({
	ns: "web-search-deepseek",
	revision: 1,
	schema: REAL_WEB_SEARCH_SCHEMA,
	value: {
		apiKeyEnv,
		baseURL,
		model: "deepseek-v4-flash",
		apiVersion,
		maxTokens: 4096,
		maxUses: 5,
	},
	base: {}, user: {}, secrets: [],
});
const trustedCredentialEntries = () => [
	...basePatchEntries,
	{ id: "web-search-deepseek", name: "@deepseek-ai/dsh-web-search-deepseek" },
	{ id: "web-deepseek-api", name: "@deepseek-ai/dsh-web-deepseek-api" },
];
const trustedCredentialConfigEditor = () => configEditorFixture(trustedCredentialEntries());

test("C2b 受控共享：真实 web-search-deepseek 消费 DEEPSEEK_API_KEY 时官方 Key 可写并带共享警告；未知/隐藏/重复/不完整共享仍 fail-closed", async () => {
	const credentials = fakeCredentials();
	await withHarness({
		rows: [keyDeepseekRow(), keyPiAiRow(), webSearchRow(), agentRow()],
		configEditor: trustedCredentialConfigEditor(),
		credentials,
	}, async ({ call, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, true, "受控内置共享不再恒只读");
		assert.equal(deep.key.sharedBuiltinConsumers, 1);
		assert.deepEqual(deep.key.sharedBuiltinKinds, ["web-search-deepseek"]);
		assert.equal(deep.key.canUnset, false);
		assert.equal(JSON.stringify(ctx).includes("DEEPSEEK_API_KEY"), false, "共享元数据不含 ref");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(760), "setKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		assert.equal(pre.body.sharedBuiltinConsumers, 1);
		assert.deepEqual(pre.body.sharedBuiltinKinds, ["web-search-deepseek"]);
		assert.deepEqual(pre.body.riskReasons, ["credential-replaced", "shared-builtin-credential"]);
		assert.equal(pre.raw.includes("DEEPSEEK_API_KEY"), false);
		// 预检拒绝不写审计（另一个 harness：未知消费者）
		const done = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(760), "setKey", { value: "SHARED-KEY-SECRET-760" }), pre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.configured, true);
		assert.equal(done.body.sharedBuiltinConsumers, 1);
		assert.deepEqual(done.body.sharedBuiltinKinds, ["web-search-deepseek"]);
		assert.equal(done.raw.includes("DEEPSEEK_API_KEY"), false);
		assert.equal(done.raw.includes("SHARED-KEY-SECRET-760"), false);
		assert.equal(credentials.calls.length, 1);
		assert.equal(credentials.calls[0].op, "set");
		// 清除共享受管 file 同样需要共享警告/风险；只移除受管 file
		const after = await modelsContext(call);
		const deepAfter = after.targets.find((t) => t.providerId === "deepseek-official");
		const unsetPre = await keyPreflight(call, modelKeyBody(after, deepAfter, REQUEST_ID(761), "unsetKey", {}));
		assert.equal(unsetPre.status, 200, JSON.stringify(unsetPre.body));
		assert.deepEqual(unsetPre.body.riskReasons, ["credential-removed", "shared-builtin-credential"]);
		const unsetDone = await keyCommit(call, modelKeyBody(after, deepAfter, REQUEST_ID(761), "unsetKey", {}), unsetPre.body.ticket);
		assert.equal(unsetDone.status, 200, JSON.stringify(unsetDone.body));
		assert.equal(unsetDone.body.configured, false);
		assert.equal(credentials.calls.length, 2);
		const audit = await readAudit(profileDir);
		assert.equal(JSON.stringify(audit).includes("DEEPSEEK_API_KEY"), false);
		assert.equal(JSON.stringify(audit).includes("SHARED-KEY-SECRET-760"), false);
	});
	// 未知自定义消费者共享：拒绝
	const unknownConsumer = {
		ns: "custom-consumer",
		revision: 1,
		schema: schemaEnvelope({ 1: { type: "object", meta: {}, dict: { key: 2 } }, 2: { type: "string", meta: { role: "credential-ref" } } }, 1),
		value: { key: "DEEPSEEK_API_KEY" },
		base: {}, user: {}, secrets: [],
	};
	const credsUnknown = fakeCredentials();
	await withHarness({
		rows: [keyDeepseekRow(), keyPiAiRow(), webSearchRow(), unknownConsumer, agentRow()],
		configEditor: trustedCredentialConfigEditor(),
		credentials: credsUnknown,
	}, async ({ call, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.canUnset, false);
		assert.equal(deep.key.reason, "credential-shared-ref");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(762), "setKey", {}));
		assert.equal(pre.status, 403, JSON.stringify(pre.body));
		assert.equal(pre.body.error, "credential-shared-ref");
		assert.equal(credsUnknown.calls.length, 0);
		assert.equal(JSON.stringify(ctx).includes("DEEPSEEK_API_KEY"), false);
		const audit = await readAudit(profileDir);
		assert.equal(audit.length, 0, "无票预检拒绝不得写审计");
	});
	// 受控官方行但无信任证明（缺 configEditor 条目）：拒绝
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), webSearchRow(), agentRow()], credentials: fakeCredentials() }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, false);
		assert.equal(deep.key.reason, "credential-shared-ref");
	});
	// 重复 ns、隐藏引用、未知容器、非法 credential 值：fail-closed
	const badCases = [
		["duplicate-ns", [keyDeepseekRow(), keyPiAiRow(), webSearchRow(), webSearchRow({ ns: "web-search-deepseek" }), agentRow()]],
		["hidden-ref", [keyDeepseekRow(), keyPiAiRow(), webSearchRow({ hidden: true, schema: schemaEnvelope({ 1: { type: "object", meta: {}, dict: { apiKeyEnv: 2, model: 3 } }, 2: { type: "string", meta: { role: "credential-ref", hidden: true } }, 3: { type: "string", meta: {} } }, 1) }), agentRow()]],
		["unknown-container", [keyDeepseekRow(), keyPiAiRow(), webSearchRow({ schema: schemaEnvelope({ 1: { type: "object", meta: {}, dict: { apiKeyEnv: 2, model: 3 } }, 2: { type: "weird", meta: {}, inner: 2 }, 3: { type: "string", meta: {} } }, 1) }), agentRow()]],
		["invalid-ref-value", [keyDeepseekRow(), keyPiAiRow(), webSearchRow({ apiKeyEnv: { secret: "KEEP-REF-OBJ" } }), agentRow()]],
	];
	for (const [name, rows] of badCases) {
		const creds = fakeCredentials();
		await withHarness({ rows, configEditor: trustedCredentialConfigEditor(), credentials: creds }, async ({ call, profileDir }) => {
			const ctx = await modelsContext(call);
			const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
			assert.equal(deep.key.canSet, false, name);
			assert.equal(deep.key.reason, "credential-shared-unconfirmed", name);
			assert.equal(JSON.stringify(ctx).includes("KEEP-REF-OBJ"), false, name);
			const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(763), "setKey", {}));
			assert.equal(pre.status, 403, `${name}: ${JSON.stringify(pre.body)}`);
			assert.equal(pre.body.error, "credential-shared-unconfirmed", name);
			assert.equal(creds.calls.length, 0, name);
			const audit = await readAudit(profileDir);
			assert.equal(audit.length, 0, `${name}: 预检拒绝不得写审计`);
		});
	}
});

test("C2b 绑定占用：bindCredentialRef 在 prepare 与锁内 mutate 均先扫描派生 ref 占用，未知/自定义占用零配置写", async () => {
	const creds = fakeCredentials();
	const consumer = {
		ns: "custom-consumer",
		revision: 1,
		schema: schemaEnvelope({ 1: { type: "object", meta: {}, dict: { key: 2 } }, 2: { type: "string", meta: { role: "credential-ref" } } }, 1),
		value: { key: "OPENCODE_GO_API_KEY" },
		base: {}, user: {}, secrets: [],
	};
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow({ apiKeyEnv: null }), consumer, agentRow()], credentials: creds }, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const pi = ctx.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(pi.key.canBind, true);
		const body = modelProviderEnvelope(ctx, pi, REQUEST_ID(770), 5, "bindCredentialRef", {});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "credential-shared-ref");
		assert.equal(settings.mutateCalls.length, 0);
		assert.equal(creds.calls.length, 0);
		assert.equal((await readAudit(profileDir)).length, 0, "prepare 拒绝不写审计");
	});
	// prepare 通过后、锁内 mutate 前新增占用 → 锁内重扫拒绝并审计
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow({ apiKeyEnv: null }), agentRow()], credentials: creds }, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const pi = ctx.targets.find((t) => t.providerId === "opencode-go");
		const body = modelProviderEnvelope(ctx, pi, REQUEST_ID(771), 5, "bindCredentialRef", {});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		settings.rows.push(consumer);
		const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 403, JSON.stringify(res.body));
		assert.equal(res.body.error, "credential-shared-ref");
		assert.equal(settings.mutateCalls.length, 0);
		assert.equal(settings.rows.find((r) => r.ns === "llm-pi-ai").value.providers["opencode-go"].apiKeyEnv, undefined);
		const audit = await readAudit(profileDir);
		assert.ok(audit.some((a) => a.result === "rejected" && a.reasonCode === "credential-shared-ref"));
		assert.equal(creds.calls.length, 0);
	});
});

test("C2b 风险票与严格回读：来源/共享/传输风险变化使票失效；configured 非布尔/未知来源/describe 异常/malformed 不当 ambient 或成功；normalizeApiKey 规则", async () => {
	// 来源变化 missing→ambient 使票失效（重新确认后可用）
	const credsRisk = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsRisk, runtime: { allowInsecureSecretWrites: true } }, async ({ call, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(780), "setKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		// 预检后 ambient 环境出现（missing → env），风险从普通替换变为覆盖 ambient
		credsRisk.store.set("DEEPSEEK_API_KEY", { configured: true, source: "env", writable: true });
		const stale = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(780), "setKey", { value: "RISK-CHANGE-SECRET" }), pre.body.ticket);
		assert.equal(stale.status, 403, JSON.stringify(stale.body));
		assert.equal(stale.body.error, "confirmation-required");
		assert.equal(credsRisk.calls.length, 0, "风险变化后旧票不得写");
		const rePre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(781), "setKey", {}));
		assert.equal(rePre.status, 200, JSON.stringify(rePre.body));
		assert.ok(rePre.body.riskReasons.includes("credential-ambient-overridden"));
		const done = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(781), "setKey", { value: "RISK-CHANGE-SECRET" }), rePre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.overriddenAmbient, true);
		assert.equal(credsRisk.calls.length, 1);
		const audit = await readAudit(profileDir);
		assert.ok(audit.some((a) => a.result === "rejected" && a.reasonCode === "confirmation-required"));
	});
	// 共享警告变化（无共享 → 受控共享）使旧票失效
	const credsShareRisk = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], configEditor: trustedCredentialConfigEditor(), credentials: credsShareRisk }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(782), "setKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		settings.rows.push(webSearchRow());
		const stale = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(782), "setKey", { value: "SHARE-RISK-SECRET" }), pre.body.ticket);
		assert.equal(stale.status, 403, JSON.stringify(stale.body));
		assert.equal(stale.body.error, "confirmation-required");
		assert.equal(credsShareRisk.calls.length, 0);
	});
	// malformed describe（configured 缺失/非布尔）→ GET unknown/不可写；预检 503 credential-state-unknown 且无审计
	for (const malformed of [
		{ writable: true },
		{ configured: "true", writable: true },
		{ configured: null, writable: true },
	]) {
		const creds = fakeCredentials();
		creds.describe = async () => malformed;
		await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: creds }, async ({ call, profileDir }) => {
			const ctx = await modelsContext(call);
			const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
			assert.equal(deep.key.state, "unknown");
			assert.equal(deep.key.canSet, false);
			assert.equal(deep.key.canUnset, false);
			assert.equal(deep.key.reason, "credential-state-unknown");
			const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(783), "setKey", {}));
			assert.equal(pre.status, 503, JSON.stringify(pre.body));
			assert.equal(pre.body.error, "credential-state-unknown");
			assert.equal((await readAudit(profileDir)).length, 0);
		});
	}
	// 写后 describe 抛错 / 未知来源：applied + configured null + refreshRequired，不断言 ambient
	const credsAfterThrow = fakeCredentials();
	let afterWriteThrow = false;
	credsAfterThrow.onSet = async () => { afterWriteThrow = true; };
	const originalDescribe = credsAfterThrow.describe.bind(credsAfterThrow);
	credsAfterThrow.describe = async (ref) => {
		if (afterWriteThrow) throw new Error("after failed");
		return originalDescribe(ref);
	};
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsAfterThrow }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(784), "setKey", {}));
		assert.equal(pre.status, 200);
		const done = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(784), "setKey", { value: "AFTER-THROW-SECRET" }), pre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.configured, null);
		assert.equal(done.body.refreshRequired, true);
		assert.equal(done.body.fallbackRemaining, undefined);
		assert.equal(done.raw.includes("AFTER-THROW-SECRET"), false);
	});
	const credsAfterUnknownSource = fakeCredentials({ refs: { DEEPSEEK_API_KEY: { configured: true, source: "file", writable: true } }, onUnset: async (ref, store) => { store.set(ref, { configured: true, source: "vault", writable: true }); } });
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsAfterUnknownSource }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(785), "unsetKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		const done = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(785), "unsetKey", {}), pre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.configured, null, "未知来源不当作已知已配置");
		assert.equal(done.body.refreshRequired, true);
		assert.equal(done.body.fallbackRemaining, undefined, "未知来源不得断言 ambient 回落");
	});
	// 映射漂移（写后 apiKeyEnv 被改）→ refreshRequired
	const credsMapping = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsMapping }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(786), "setKey", {}));
		assert.equal(pre.status, 200);
		credsMapping.onSet = async () => { settings.rows.find((r) => r.ns === "llm-deepseek").value.apiKeyEnv = "OTHER_REF"; };
		const done = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(786), "setKey", { value: "MAP-DRIFT-SECRET" }), pre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.refreshRequired, true);
		assert.equal(done.body.configured, true);
	});
	// 传输风险变化（loopback → 显式 opt-in LAN）使票失效
	const credsTransport = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsTransport, runtime: { allowInsecureSecretWrites: true } }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(787), "setKey", {}));
		assert.equal(pre.status, 200);
		const stale = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(787), "setKey", { value: "TRANSPORT-RISK-SECRET" }), pre.body.ticket, "strong", { remoteAddress: "192.168.50.20" });
		assert.equal(stale.status, 403, JSON.stringify(stale.body));
		assert.equal(stale.body.error, "confirmation-required");
		assert.equal(credsTransport.calls.length, 0);
	});
	// normalizeApiKey：外围空白 trim 后存储
	const credsNorm = fakeCredentials();
	let capturedNorm = null;
	credsNorm.onSet = async (_ref, value) => { capturedNorm = value; };
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsNorm }, async ({ call, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(788), "setKey", {}));
		assert.equal(pre.status, 200);
		const good = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(788), "setKey", { value: "  NORMAL-KEY-788  " }), pre.body.ticket);
		assert.equal(good.status, 200, JSON.stringify(good.body));
		assert.equal(capturedNorm, "NORMAL-KEY-788", "外围空白对齐 normalizeApiKey trim");
		const auditRaw = JSON.stringify(await readAudit(profileDir));
		assert.equal(auditRaw.includes("NORMAL-KEY-788"), false);
	});
	// 非法字符/控制/非 ASCII/超长拒绝（校验在票前，带占位票即可；每来源限流 5 次/分钟，本 harness 仅 4 次）
	const credsNormBad = fakeCredentials();
	await withHarness({ rows: [keyDeepseekRow(), keyPiAiRow(), agentRow()], credentials: credsNormBad }, async ({ call, profileDir }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		let rid = 789;
		for (const [name, value] of [
			["inner-space", "KEY WITH SPACE"],
			["control", "KEY\u0001CTL\tTAB"],
			["non-ascii", "KEY-密钥"],
			["too-long", `K${"A".repeat(4096)}`],
		]) {
			const bad = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(rid), "setKey", { value }), "placeholder-ticket");
			assert.equal(bad.status, 422, `${name}: ${JSON.stringify(bad.body)}`);
			assert.equal(bad.body.error, "validation", name);
			assert.equal(bad.body.fieldErrors[0].code, "invalid-value", name);
			assert.equal(bad.raw.includes("KEY WITH SPACE"), false, name);
			assert.equal(bad.raw.includes("密钥"), false, name);
			rid += 1;
		}
		assert.equal(credsNormBad.calls.length, 0, "非法密钥值零写");
		const auditRaw = JSON.stringify(await readAudit(profileDir));
		assert.equal(auditRaw.includes("KEY WITH SPACE"), false);
		assert.equal(auditRaw.includes("密钥"), false);
	});
});

test("C2b 受控共享：reader 跳过/完整投影下仍以 schema 全量发现共享（不能忽略 schema 发现）", async () => {
	const credentials = fakeCredentials();
	const llm = {
		async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek API" }]; },
		async listConfigurableProviders() {
			return [
				{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false, nativeAuth: { env: ["DEEPSEEK_API_KEY"], oauth: false } },
				{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/v1" },
				// 该目录项使 web-search-deepseek 进入 dedicatedNamespaces；reader 按设计不投影它，仅 schema 能发现共享。
				{ provider: "web-search-deepseek", displayName: "Web Search", settingsNs: "web-search-deepseek", settingsPath: [], declared: false },
			];
		},
		async discoverModels() { throw new Error("must not discover"); },
	};
	await withHarness({
		rows: [keyDeepseekRow(), keyPiAiRow(), webSearchRow(), agentRow()],
		llm,
		configEditor: trustedCredentialConfigEditor(),
		credentials,
	}, async ({ call }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, true);
		assert.equal(deep.key.sharedBuiltinConsumers, 1);
		assert.deepEqual(deep.key.sharedBuiltinKinds, ["web-search-deepseek"]);
		const pre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(765), "setKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		assert.equal(pre.body.sharedBuiltinConsumers, 1);
		assert.ok(pre.body.riskReasons.includes("shared-builtin-credential"));
	});
});

test("C2b 真实 web-search-deepseek Config.toJSON + 默认值（reader 投影不完整）不导致全局只读：DeepSeek 可写带共享警告、pi-ai 可绑定/写", async () => {
	const credentials = fakeCredentials();
	await withHarness({
		rows: [keyDeepseekRow(), keyPiAiRow({ apiKeyEnv: null }), realWebSearchRow(), agentRow()],
		configEditor: trustedCredentialConfigEditor(),
		credentials,
	}, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const deep = ctx.targets.find((t) => t.providerId === "deepseek-official");
		assert.equal(deep.key.canSet, true, "真实 web-search 行 reader 不完整时仍按 schema 发现受控共享");
		assert.equal(deep.key.sharedBuiltinConsumers, 1);
		assert.deepEqual(deep.key.sharedBuiltinKinds, ["web-search-deepseek"]);
		const pi = ctx.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(pi.key.canBind, true);
		assert.equal(pi.key.canSet, false);
		const deepPre = await keyPreflight(call, modelKeyBody(ctx, deep, REQUEST_ID(772), "setKey", {}));
		assert.equal(deepPre.status, 200, JSON.stringify(deepPre.body));
		assert.deepEqual(deepPre.body.riskReasons, ["credential-replaced", "shared-builtin-credential"]);
		const deepDone = await keyCommit(call, modelKeyBody(ctx, deep, REQUEST_ID(772), "setKey", { value: "REAL-WEB-DEEPSEEK-KEY" }), deepPre.body.ticket);
		assert.equal(deepDone.status, 200, JSON.stringify(deepDone.body));
		assert.equal(deepDone.body.configured, true);
		// pi-ai 缺省 apiKeyEnv：绑定在真实 web-search 行存在（不完整投影）下仍可完成
		const bindBody = modelProviderEnvelope(ctx, pi, REQUEST_ID(773), 5, "bindCredentialRef", {});
		const bindPre = await call("/dsh-settings/dedicated/v1/models/prepare", { body: bindBody });
		assert.equal(bindPre.status, 200, JSON.stringify(bindPre.body));
		const bindDone = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...bindBody, ticket: bindPre.body.ticket, confirmation: "strong" } });
		assert.equal(bindDone.status, 200, JSON.stringify(bindDone.body));
		assert.equal(settings.rows.find((r) => r.ns === "llm-pi-ai").value.providers["opencode-go"].apiKeyEnv, "OPENCODE_GO_API_KEY");
		const after = await modelsContext(call);
		const piAfter = after.targets.find((t) => t.providerId === "opencode-go");
		assert.equal(piAfter.key.canSet, true);
		assert.equal(piAfter.key.sharedBuiltinConsumers, undefined, "派生 ref 未被 web-search 共享，不应误报共享");
		const piPre = await keyPreflight(call, modelKeyBody(after, piAfter, REQUEST_ID(774), "setKey", {}));
		assert.equal(piPre.status, 200, JSON.stringify(piPre.body));
		const piDone = await keyCommit(call, modelKeyBody(after, piAfter, REQUEST_ID(774), "setKey", { value: "REAL-WEB-OPENCODE-KEY" }), piPre.body.ticket);
		assert.equal(piDone.status, 200, JSON.stringify(piDone.body));
		assert.equal(piDone.body.configured, true);
	});
});

// ── #268 C3：官方卡片 Shell/Session Log + 通用设置宿主行 ──
test("C3 官方卡片 Shell/Session Log 与通用宿主行：真实 schema 证明、类型/范围/隐藏/身份负例、CAS/重放/未知/审计、通用页反映", async () => {
	const hOpts = {
		rows: officialRows(),
		configEditor: officialEditor(),
		startedBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
	};
	await withHarness(hOpts, async ({ call, settings, profileDir }) => {
		const ctx = await officialContext(call);
		const byId = Object.fromEntries(ctx.targets.map((t) => [t.fieldId, t]));
		for (const [fieldId, kind] of [
			["shell:bash.timeoutMs", "number"],
			["shell:bash.maxOutputBytes", "number"],
			["shell:pwsh.timeoutMs", "number"],
			["shell:pwsh.maxOutputBytes", "number"],
			["session-log:enabled", "boolean"],
			["general:code-work-view", "boolean"],
		]) {
			assert.ok(byId[fieldId], fieldId);
			assert.equal(byId[fieldId].kind, kind, fieldId);
			assert.equal(byId[fieldId].canWrite, true, fieldId);
		}
		// 写 Shell timeout / maxOutput（真实允许有限 number，包括非整数）、Session Log 开关、通用代码视图开关
		let n = 900;
		const write = async (fieldId, value) => {
			const freshCtx = await officialContext(call);
			const target = freshCtx.targets.find((t) => t.fieldId === fieldId);
			const body = genericBody(freshCtx, target, target.revision, REQUEST_ID(n++), "setOfficialCardField", { value });
			const prep = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body });
			assert.equal(prep.status, 200, `${fieldId}: ${JSON.stringify(prep.body)}`);
			const done = await call("/dsh-settings/dedicated/v1/official-cards/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(done.status, 200, `${fieldId}: ${JSON.stringify(done.body)}`);
			assert.equal(done.body.result, "applied", fieldId);
			return { body, prep, done };
		};
		await write("shell:bash.timeoutMs", 90000);
		await write("shell:bash.maxOutputBytes", 1234.5);
		await write("shell:pwsh.timeoutMs", 180000);
		await write("shell:pwsh.maxOutputBytes", 131072);
		await write("session-log:enabled", false);
		await write("general:code-work-view", false);
		assert.equal(settings.rows.find((r) => r.ns === "bash-sandbox").value.timeoutMs, 90000);
		assert.equal(settings.rows.find((r) => r.ns === "bash-sandbox").value.maxOutputBytes, 1234.5);
		assert.equal(settings.rows.find((r) => r.ns === "pwsh-sandbox").value.timeoutMs, 180000);
		assert.equal(settings.rows.find((r) => r.ns === "pwsh-sandbox").value.maxOutputBytes, 131072);
		assert.equal(settings.rows.find((r) => r.ns === "session-log-deepseek").value.enabled, false);
		assert.equal(settings.rows.find((r) => r.ns === "ui-settings").value.enabled, false);
		// 通用设置 A1 读取应反映新值（同一 settings 行）
		const general = await call("/dsh-settings/general");
		assert.equal(general.status, 200, JSON.stringify(general.body));
		const rowsById = Object.fromEntries(general.body.rows.map((r) => [r.id, r]));
		assert.equal(rowsById["code-work-view"].value, "已关闭");
		assert.equal(rowsById["session-log-upload"].value, "已关闭");
		assert.ok(rowsById["default-permission"]);
		assert.equal(rowsById["dsh-version"].readOnly, true);
		for (const row of general.body.rows) assert.equal(row.readOnly, true, "A1 通用摘要保持只读；写入走已证明专用目标");
		const audit = await readAudit(profileDir);
		const hasAuditPath = (ns, path) => audit.some((a) => a.ns === ns && Array.isArray(a.fields) && a.fields.some((f) => f.pathTemplate === path));
		assert.ok(hasAuditPath("bash-sandbox", "timeoutMs"), "同一审计记录内匹配 bash-sandbox/timeoutMs");
		assert.ok(hasAuditPath("bash-sandbox", "maxOutputBytes"));
		assert.ok(hasAuditPath("pwsh-sandbox", "timeoutMs"));
		assert.ok(hasAuditPath("pwsh-sandbox", "maxOutputBytes"));
		assert.ok(hasAuditPath("session-log-deepseek", "enabled"));
		assert.ok(hasAuditPath("ui-settings", "enabled"));
		const auditRaw = JSON.stringify(audit);
		assert.equal(auditRaw.includes("1234.5"), false);
	});

	// 类型/范围/无变更/未知/敏感字段：拒绝零写
	await withHarness(hOpts, async ({ call, settings }) => {
		const ctx = await officialContext(call);
		const byId = Object.fromEntries(ctx.targets.map((t) => [t.fieldId, t]));
		const base = (fieldId, value) => genericBody(ctx, byId[fieldId], byId[fieldId].revision, REQUEST_ID(950), "setOfficialCardField", { value });
		for (const [fieldId, value, code] of [
			["shell:bash.timeoutMs", "60000", "invalid-type"],
			["shell:bash.timeoutMs", 0, "out-of-range"],
			["shell:bash.timeoutMs", -1, "out-of-range"],
			["shell:bash.timeoutMs", 2147483648, "out-of-range"],
			["shell:bash.maxOutputBytes", 1e12, "out-of-range"],
			["subagent:maxDepth", 1.5, "invalid-value"],
			["session-log:enabled", 1, "invalid-type"],
			["session-log:enabled", "false", "invalid-type"],
			["general:code-work-view", 0, "invalid-type"],
		]) {
			const res = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: base(fieldId, value) });
			assert.equal(res.status, 422, `${fieldId}=${JSON.stringify(value)}: ${JSON.stringify(res.body)}`);
			assert.equal(res.body.error, "validation");
			assert.equal(res.body.fieldErrors[0].code, code, `${fieldId}=${String(value)}`);
		}
		const same = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: base("shell:bash.timeoutMs", 60000) });
		assert.equal(same.status, 422);
		assert.equal(same.body.fieldErrors[0].code, "no-changes");
		// 不在字段白名单的 Shell 字段（maxTimeoutMs/graceMs/cwd 等）不得成为目标/可写
		assert.equal(byId["shell:bash.maxTimeoutMs"], undefined);
		assert.equal(byId["shell:bash.graceMs"], undefined);
		assert.equal(byId["shell:bash.cwd"], undefined);
		// 错字段名（正确 target/语义但 payload 不合法）
		const badPayload = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: { ...base("shell:bash.timeoutMs", 90000), payload: { value: 90000, ns: "bash-sandbox" } } });
		assert.equal(badPayload.status, 400);
		assert.equal(settings.mutateCalls.length, 0);
	});

	// schema 隐藏/类型不符 → 只读不投影；缺 entry/包名不符/来源未启动 → 只读原因
	const hiddenBash = JSON.parse(JSON.stringify(REAL_C3_SCHEMAS.bashSandbox));
	const hiddenRoot = hiddenBash.refs[hiddenBash.uid];
	const timeoutRef = hiddenRoot.dict.timeoutMs;
	const timeoutNode = typeof timeoutRef === "number" ? hiddenBash.refs[timeoutRef] : timeoutRef;
	timeoutNode.meta = { ...timeoutNode.meta, hidden: true };
	const badSchemaRows = officialRows().map((row) => row.ns === "bash-sandbox" ? { ...row, schema: hiddenBash } : row);
	await withHarness({ ...hOpts, rows: badSchemaRows }, async ({ call, settings }) => {
		const ctx = await officialContext(call);
		const target = ctx.targets.find((t) => t.fieldId === "shell:bash.timeoutMs");
		assert.equal(target.canWrite, false);
		assert.equal(target.reason, "schema-unverified");
		assert.equal(target.value, null);
		const res = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(ctx, target, 11, REQUEST_ID(960), "setOfficialCardField", { value: 90000 }) });
		assert.notEqual(res.status, 200);
		assert.equal(settings.mutateCalls.length, 0);
	});
	const missingEntryEditor = layeredEditor(officialEntries().map((entry) => ({ ...entry, source: entry.id === "action-cards" || entry.id === "ui-settings" ? "@deepseek-ai/dsh-web-app" : "@deepseek-ai/dsh-base" })).filter((entry) => entry.id !== "bash-sandbox"));
	await withHarness({ ...hOpts, configEditor: missingEntryEditor }, async ({ call, settings }) => {
		const ctx = await officialContext(call);
		const target = ctx.targets.find((t) => t.fieldId === "shell:bash.timeoutMs");
		assert.equal(target.canWrite, false);
		assert.equal(target.reason, "write-identity-unproven");
		const res = await call("/dsh-settings/dedicated/v1/official-cards/prepare", { body: genericBody(ctx, target, 11, REQUEST_ID(961), "setOfficialCardField", { value: 90000 }) });
		assert.notEqual(res.status, 200);
		assert.equal(settings.mutateCalls.length, 0);
	});
	const wrongPackageEditor = layeredEditor(officialEntries().map((entry) => ({
		...entry,
		name: entry.id === "session-log-deepseek" ? "@evil/fake-session-log" : entry.name,
		source: entry.id === "action-cards" || entry.id === "ui-settings" ? "@deepseek-ai/dsh-web-app" : "@deepseek-ai/dsh-base",
	})));
	await withHarness({ ...hOpts, configEditor: wrongPackageEditor }, async ({ call }) => {
		const ctx = await officialContext(call);
		const target = ctx.targets.find((t) => t.fieldId === "session-log:enabled");
		assert.equal(target.canWrite, false);
		assert.equal(target.reason, "write-identity-unproven");
		assert.equal(target.value, null);
	});
	// 来源 bundle 未启动（ui-settings web-app）→ 只读 write-identity-unproven；bash-sandbox base 仍可写
	await withHarness({ ...hOpts, startedBundles: ["@deepseek-ai/dsh-base"] }, async ({ call }) => {
		const ctx = await officialContext(call);
		const byId = Object.fromEntries(ctx.targets.map((t) => [t.fieldId, t]));
		assert.equal(byId["general:code-work-view"].canWrite, false);
		assert.equal(byId["general:code-work-view"].reason, "write-identity-unproven");
		assert.equal(byId["action-cards:enabled"].canWrite, false);
		assert.equal(byId["shell:bash.timeoutMs"].canWrite, true);
		assert.equal(byId["session-log:enabled"].canWrite, true);
	});

	// 旧路由/旁路：/defaults、/llm-providers POST/probe、模型/通用专页通用旁路继续拒绝
	await withHarness(hOpts, async ({ call, settings }) => {
		assert.equal((await call("/defaults", { method: "POST", body: {} })).status, 409);
		assert.equal((await call("/llm-providers", { method: "POST", body: {} })).status, 409);
		assert.equal((await call("/llm-providers/probe", { method: "POST", body: {} })).status, 409);
		const genericModel = await call("/host-settings/v2/prepare", { body: { ns: "llm-deepseek", expectedRevision: 3, ops: [{ op: "set", path: ["baseURL"], value: "https://x" }] } });
		assert.notEqual(genericModel.status, 200);
		// C3 新增字段只进入 dedicated official-cards 策略；全局 /host-settings/v2 不因本次修改新增可信写入规则
		const genericShell = await call("/host-settings/v2/prepare", { body: { ns: "bash-sandbox", expectedRevision: 11, ops: [{ op: "set", path: ["timeoutMs"], value: 90000 }] } });
		assert.notEqual(genericShell.status, 200);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

// ── #269 C4a：自定义 provider 添加（服务端生成 id/ref；配置与 key 分离） ──
test("C4a 基本闭环：0.4 真实 schema 可添加，服务端生成 id/ref，配置 CAS 后 key 独立写入", async () => {
	await withHarness({
		rows: [keyDeepseekRow(), realPiAiRow040(), agentRow()],
		credentials: fakeCredentials(),
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) },
	}, async ({ call, settings, profileDir }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		assert.ok(custom);
		assert.equal(custom.canWrite, true, JSON.stringify(custom));
		assert.deepEqual(custom.actions, ["addCustomProvider"]);
		assert.equal(typeof custom.targetId, "string");
		assert.equal(custom.revision, 5);
		assert.deepEqual(custom.values.config.protocols, ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
		assert.equal(custom.values.config.staticDestinationOnly, true);
		assert.equal(custom.values.config.keyWrittenSeparately, true);
		assert.equal(custom.values.config.custom, true);
		const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(800), custom.revision, "addCustomProvider", {
			displayName: "My Custom API",
			api: "openai-completions",
			baseURL: "https://api.example.com/v1/chat",
			models: [{ id: "m1", name: "M1" }],
		});
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const diff = prep.body.diff?.[0];
		assert.ok(diff, JSON.stringify(prep.body));
		assert.equal(diff.kind, "add-provider");
		assert.match(diff.provider, /^custom-[0-9a-f]{32}$/);
		assert.equal(diff.api, "openai-completions");
		assert.equal(diff.apiBase, "https://api.example.com/v1/chat");
		assert.equal(diff.apiBaseOrigin, "https://api.example.com");
		assert.equal(diff.credentialsCopied, false);
		assert.equal(diff.credentialRefWritten, true);
		assert.equal(diff.keyWrittenSeparately, true);
		assert.equal(diff.staticDestinationOnly, true);
		assert.deepEqual(prep.body.riskReasons, ["provider-added", "custom-provider", "custom-destination-static-only", "strong-confirmation"]);
		assert.equal(prep.raw.includes("DSH_CUSTOM_"), false, "prepare 不返回 ref");
		assert.equal(settings.mutateCalls.length, 0);
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.view.providerId, diff.provider, "成功返回新 target view");
		assert.equal(done.body.view.kind, "custom");
		assert.equal(done.raw.includes("DSH_CUSTOM_"), false);
		const id = diff.provider;
		const row = settings.rows.find((item) => item.ns === "llm-pi-ai");
		const expectedRef = `DSH_CUSTOM_${id.slice(7).toUpperCase()}_API_KEY`;
		assert.deepEqual(row.value.providers[id], {
			api: "openai-completions",
			baseURL: "https://api.example.com/v1/chat",
			displayName: "My Custom API",
			apiKeyEnv: expectedRef,
			models: [{ id: "m1", name: "M1" }],
		});
		assert.equal(JSON.stringify(done.body).includes(expectedRef), false);
		const audit = await readAudit(profileDir);
		assert.ok(audit.some((a) => a.result === "applied" && a.fields.some((f) => f.pathTemplate === "providers.*") && a.fields.some((f) => f.pathTemplate === "providers.*.apiKeyEnv")));
		const ctx2 = await modelsContext(call);
		const target = ctx2.targets.find((t) => t.providerId === id);
		assert.ok(target);
		assert.equal(target.kind, "custom");
		assert.equal(target.name, "My Custom API");
		assert.equal(target.key.state, "missing");
		assert.equal(target.key.canSet, true);
		assert.equal(target.key.canUnset, false);
		assert.equal(JSON.stringify(ctx2).includes(expectedRef), false, "GET 不返回 ref");
		// key 独立写入
		const keyBody = modelKeyBody(ctx2, target, REQUEST_ID(801), "setKey", {});
		const keyPrep = await keyPreflight(call, keyBody);
		assert.equal(keyPrep.status, 200, JSON.stringify(keyPrep.body));
		assert.ok(keyPrep.body.riskReasons.includes("custom-provider-credential"));
		assert.ok(keyPrep.body.riskReasons.includes("credential-replaced"));
		assert.equal(keyPrep.raw.includes(expectedRef), false);
		const keyDone = await keyCommit(call, modelKeyBody(ctx2, target, REQUEST_ID(801), "setKey", { value: "CUSTOM-KEY-SENTINEL" }), keyPrep.body.ticket);
		assert.equal(keyDone.status, 200, JSON.stringify(keyDone.body));
		assert.equal(keyDone.body.result, "applied");
		assert.equal(keyDone.body.configured, true);
		assert.equal(settings.mutateCalls.length, 1, "key 写不调用 settings.mutate");
	});
});

const customPayload = (overrides = {}) => ({ displayName: "My API", api: "openai-completions", baseURL: "https://api.example.com/v1", models: [{ id: "m1", name: "M1" }], ...overrides });
const customAddHarnessRows = () => [keyDeepseekRow(), realPiAiRow040(), agentRow()];

test("C4a schema/协议/URL/字段负例：0.3 缺 api 只读、真实 0.4 union 证明、额外键/私网/DNS 边界/无密钥泄漏", async () => {
	// 0.3 fixture 缺 api → 自定义模板只读 custom-api-unproven；凭据服务/真实 schema 存在
	await withHarness({ rows: [keyDeepseekRow(), realPiAiRow(), agentRow()], credentials: fakeCredentials() }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		assert.equal(custom.canWrite, false);
		assert.equal(custom.reason, "custom-api-unproven");
		assert.equal(custom.values.config.custom, true);
		assert.deepEqual(custom.actions, []);
		const forged = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, { targetId: "forged-token-1234567890" }, REQUEST_ID(810), custom.revision ?? 5, "addCustomProvider", customPayload()),
		});
		assert.equal(forged.status, 409);
		assert.equal(settings.mutateCalls.length, 0);
	});
	let reqId = 820;
	const invalidPayloads = [
		[{ ...customPayload(), displayName: undefined }, "displayName", "required"],
		[{ ...customPayload(), displayName: "   " }, "displayName", "invalid-value"],
		[{ ...customPayload(), displayName: "a".repeat(81) }, "displayName", "too-long"],
		[{ ...customPayload(), displayName: "bad\u0000name" }, "displayName", "invalid-value"],
		[{ ...customPayload(), api: undefined }, "api", "required"],
		[{ ...customPayload(), api: 123 }, "api", "invalid-type"],
		[{ ...customPayload(), api: "evil-protocol" }, "api", "not-in-enum"],
		[{ ...customPayload(), baseURL: undefined }, "baseURL", "required"],
		[{ ...customPayload(), baseURL: "http://api.example.com/v1" }, "baseURL", "https-required"],
		[{ ...customPayload(), baseURL: "https://user:pass@api.example.com/v1" }, "baseURL", "credentials-not-allowed"],
		[{ ...customPayload(), baseURL: "https://api.example.com/v1?x=1" }, "baseURL", "query-or-fragment-not-allowed"],
		[{ ...customPayload(), baseURL: "https://api.example.com/v1#frag" }, "baseURL", "query-or-fragment-not-allowed"],
		[{ ...customPayload(), baseURL: "https://127.0.0.1/v1" }, "baseURL", "destination-not-allowed"],
		[{ ...customPayload(), baseURL: "https://169.254.169.254/latest" }, "baseURL", "destination-not-allowed"],
		[{ ...customPayload(), baseURL: "https://localhost/v1" }, "baseURL", "destination-not-allowed"],
		[{ ...customPayload(), baseURL: "https://api.example.com./v1" }, "baseURL", "destination-not-allowed"],
		[{ ...customPayload(), baseURL: "https://metadata.google.internal/v1" }, "baseURL", "destination-not-allowed"],
		[{ ...customPayload(), baseURL: "https://api.example.com/v1/../x" }, "baseURL", "path-not-allowed"],
		[{ ...customPayload(), baseURL: "https://api.example.com/v1/%2e%2e/x" }, "baseURL", "path-not-allowed"],
		[{ ...customPayload(), baseURL: "https://api.example.com//v1" }, "baseURL", "path-not-allowed"],
		[{ ...customPayload(), baseURL: "https://api.example.com:8443/v1" }, "baseURL", "port-not-allowed"],
		[{ ...customPayload(), models: undefined }, "models", "required"],
		[{ ...customPayload(), models: [] }, "models", "too-few"],
		[{ ...customPayload(), models: Array.from({ length: 101 }, (_, i) => ({ id: `m${i}` })) }, "models", "too-many"],
		[{ ...customPayload(), models: [{ id: "m1" }, { id: "m1" }] }, "models[1]", "duplicate-id"],
		[{ ...customPayload(), models: [{ id: "../bad" }] }, "models[0]", "invalid-id"],
		[{ ...customPayload(), models: [{ id: "m1", extra: "x" }] }, "models[0]", "unknown-field"],
	];
	// 每 8 个请求换独立 harness，避免触发专用写限流（perSource=20/60s）。
	for (let offset = 0; offset < invalidPayloads.length; offset += 8) {
		const chunk = invalidPayloads.slice(offset, offset + 8);
		await withHarness({ rows: customAddHarnessRows(), credentials: fakeCredentials() }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.addTargets.find((t) => t.kind === "custom");
			for (const [payload, field, code] of chunk) {
				const clean = Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined));
				const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
					body: modelProviderEnvelope(ctx, custom, REQUEST_ID(reqId++), custom.revision, "addCustomProvider", clean),
				});
				assert.equal(res.status, 422, `${field}/${code}: ${JSON.stringify(res.body)}`);
				assert.ok(res.body.fieldErrors?.some((e) => e.field === field && e.code === code), `${field}/${code}: ${JSON.stringify(res.body)}`);
			}
			assert.equal(settings.mutateCalls.length, 0);
		});
	}
	// 额外键一律 400 malformed；prepare 响应不含 ref/apiKeyEnv
	await withHarness({ rows: customAddHarnessRows(), credentials: fakeCredentials() }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		const prepBase = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, custom, REQUEST_ID(reqId++), custom.revision, "addCustomProvider", customPayload()),
		});
		assert.equal(prepBase.status, 200, JSON.stringify(prepBase.body));
		assert.equal(prepBase.raw.includes("DSH_CUSTOM_"), false);
		assert.equal(prepBase.raw.includes("apiKeyEnv"), false);
		for (const key of ["provider", "id", "apiKeyEnv", "ref", "apiKey", "headers", "compat", "modelOverrides", "retryPolicy", "transport", "ns", "settingsPath", "defaultBaseURL"]) {
			const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, custom, REQUEST_ID(reqId++), custom.revision, "addCustomProvider", customPayload({ [key]: "x" })),
			});
			assert.equal(res.status, 400, `${key}: ${JSON.stringify(res.body)}`);
			assert.equal(res.body.error, "malformed", key);
		}
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 真实 0.4 schema 变形：api union 子集 / 非法 const / hidden / 缺 schema → 只读原因
	const schema040 = () => cloneJson(REAL_PROVIDER_SCHEMA_040.piAi);
	const apiRefs = (schema) => {
		const root = schema.refs[schema.uid];
		const providers = schema.refs[root.dict.providers];
		const provider = schema.refs[providers.inner];
		return { provider, api: schema.refs[provider.dict.api], displayName: schema.refs[provider.dict.displayName] };
	};
	const subset = schema040();
	{ const { api, displayName } = apiRefs(subset); api.list = [api.list[0]]; assert.ok(displayName); }
	await withHarness({ rows: [keyDeepseekRow(), { ...realPiAiRow040(), schema: subset }, agentRow()], credentials: fakeCredentials() }, async ({ call, settings }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		assert.equal(custom.canWrite, true);
		assert.deepEqual(custom.values.config.protocols, ["openai-completions"]);
		const bad = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, custom, REQUEST_ID(860), custom.revision, "addCustomProvider", customPayload({ api: "anthropic-messages" })),
		});
		assert.equal(bad.status, 422, JSON.stringify(bad.body));
		assert.equal(bad.body.fieldErrors[0].field, "api");
		assert.equal(bad.body.fieldErrors[0].code, "not-in-enum");
		const ok = await call("/dsh-settings/dedicated/v1/models/prepare", {
			body: modelProviderEnvelope(ctx, custom, REQUEST_ID(861), custom.revision, "addCustomProvider", customPayload({ api: "openai-completions" })),
		});
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.equal(settings.mutateCalls.length, 0);
	});
	for (const [name, mutate, reason] of [
		["api-unknown-const", (schema) => { const { api } = apiRefs(schema); schema.refs[api.list[0]].value = "evil-protocol"; }, "custom-api-unproven"],
		["api-hidden", (schema) => { const { api } = apiRefs(schema); api.meta = { ...api.meta, hidden: true }; }, "custom-api-unproven"],
		["api-not-const", (schema) => { const { api } = apiRefs(schema); api.list = [schema.refs[api.list[0]].type = "string", api.list[0]]; }, "custom-api-unproven"],
		["display-hidden", (schema) => { const { displayName } = apiRefs(schema); displayName.meta = { ...displayName.meta, hidden: true }; }, "custom-schema-unproven"],
		["provider-missing", (schema) => { const { provider } = apiRefs(schema); delete provider.dict.models; }, "custom-schema-unproven"],
	]) {
		const schema = schema040();
		mutate(schema);
		await withHarness({ rows: [keyDeepseekRow(), { ...realPiAiRow040(), schema }, agentRow()], credentials: fakeCredentials() }, async ({ call }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.addTargets.find((t) => t.kind === "custom");
			assert.equal(custom.canWrite, false, name);
			assert.equal(custom.reason, reason, name);
			assert.equal(Object.hasOwn(custom, "targetId"), false, name);
		});
	}
	// 凭据服务缺 listRecords / 身份证明失败 → 只读原因
	await withHarness({ rows: customAddHarnessRows(), credentials: (() => { const c = fakeCredentials(); delete c.listRecords; return c; })() }, async ({ call }) => {
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		assert.equal(custom.canWrite, false);
		assert.equal(custom.reason, "credential-service-unavailable");
	});
});

test("C4a 生成/占用/锁内漂移：8 次碰撞、id/ref/record 重生、锁内占用变化拒绝零写", async () => {
	const origRandomBytes = crypto.randomBytes;
	const id1 = `custom-${"11".repeat(16)}`;
	const id2 = `custom-${"22".repeat(16)}`;
	const id3 = `custom-${"33".repeat(16)}`;
	const ref1 = `DSH_CUSTOM_${"11".repeat(16).toUpperCase()}_API_KEY`;
	const stubHex = (...values) => {
		const queue = [...values];
		return (size, ...rest) => {
			if (size === 16) return Buffer.alloc(16, queue.length > 0 ? queue.shift() : 0x33);
			return origRandomBytes(size, ...rest);
		};
	};
	const occupiedRow = (id) => realPiAiRow040({
		value: {
			providers: {
				"opencode-go": { apiKeyEnv: "OPENCODE_GO_API_KEY", baseURL: "https://pi.example/v1", models: [{ id: "hy4", name: "Hy4" }] },
				[id]: { api: "openai-completions", baseURL: "https://occupied.example/v1", displayName: "Occupied", apiKeyEnv: "OPENCODE_GO_API_KEY", models: [{ id: "occ1" }] },
			},
		},
	});
	const baseOpts = (extra = {}) => ({
		rows: [keyDeepseekRow(), realPiAiRow040(), agentRow()],
		credentials: fakeCredentials(),
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) },
		...extra,
	});
	try {
		// 8 次碰撞仍不干净 → 503 capability-unavailable，不生成票/不写
		crypto.randomBytes = (size, ...rest) => size === 16 ? Buffer.alloc(16, 0x11) : origRandomBytes(size, ...rest);
		await withHarness({ ...baseOpts(), rows: [keyDeepseekRow(), occupiedRow(id1), agentRow()] }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.addTargets.find((t) => t.kind === "custom");
			const res = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, custom, REQUEST_ID(880), custom.revision, "addCustomProvider", customPayload()),
			});
			assert.equal(res.status, 503, JSON.stringify(res.body));
			assert.equal(res.body.error, "capability-unavailable");
			assert.equal(settings.mutateCalls.length, 0);
		});
		// 第一次 id 被占用，第二次重生成功
		crypto.randomBytes = stubHex(0x11, 0x22, 0x33);
		await withHarness({ ...baseOpts(), rows: [keyDeepseekRow(), occupiedRow(id1), agentRow()] }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.addTargets.find((t) => t.kind === "custom");
			const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(881), custom.revision, "addCustomProvider", customPayload());
			const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			assert.equal(prep.body.diff[0].provider, id2);
			assert.equal(JSON.stringify(prep.body).includes(ref1), false);
			const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(done.status, 200, JSON.stringify(done.body));
			const providers = settings.rows.find((r) => r.ns === "llm-pi-ai").value.providers;
			assert.equal(Object.hasOwn(providers, id1), true);
			assert.equal(Object.hasOwn(providers, id2), true);
			assert.equal(providers[id2].apiKeyEnv, `DSH_CUSTOM_${"22".repeat(16).toUpperCase()}_API_KEY`);
		});
		// ref 被 ambient/env 占用 → 重生成
		{
			const creds = fakeCredentials({ refs: { [ref1]: { configured: true, source: "env", writable: true } } });
			crypto.randomBytes = stubHex(0x11, 0x22);
			await withHarness({ ...baseOpts({ credentials: creds }) }, async ({ call }) => {
				const ctx = await modelsContext(call);
				const custom = ctx.addTargets.find((t) => t.kind === "custom");
				const prep = await call("/dsh-settings/dedicated/v1/models/prepare", {
					body: modelProviderEnvelope(ctx, custom, REQUEST_ID(882), custom.revision, "addCustomProvider", customPayload()),
				});
				assert.equal(prep.status, 200, JSON.stringify(prep.body));
				assert.equal(prep.body.diff[0].provider, id2);
			});
		}
		// 凭据 record 占用同名 id → 重生成
		{
			const creds = fakeCredentials({ records: [{ key: `llm-pi-ai/${id1}` }] });
			crypto.randomBytes = stubHex(0x11, 0x22);
			await withHarness({ ...baseOpts({ credentials: creds }) }, async ({ call }) => {
				const ctx = await modelsContext(call);
				const custom = ctx.addTargets.find((t) => t.kind === "custom");
				const prep = await call("/dsh-settings/dedicated/v1/models/prepare", {
					body: modelProviderEnvelope(ctx, custom, REQUEST_ID(883), custom.revision, "addCustomProvider", customPayload()),
				});
				assert.equal(prep.status, 200, JSON.stringify(prep.body));
				assert.equal(prep.body.diff[0].provider, id2);
			});
		}
		// 锁内 records 占用变化 → 403 credential-shared-ref，零写
		{
			const creds = fakeCredentials();
			crypto.randomBytes = stubHex(0x11);
			await withHarness({ ...baseOpts({ credentials: creds }) }, async ({ call, settings }) => {
				const ctx = await modelsContext(call);
				const custom = ctx.addTargets.find((t) => t.kind === "custom");
				const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(884), custom.revision, "addCustomProvider", customPayload());
				const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
				assert.equal(prep.status, 200, JSON.stringify(prep.body));
				const candidateId = prep.body.diff[0].provider;
				creds.records.push({ key: `llm-pi-ai/${candidateId}` });
				const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
				assert.equal(res.status, 403, JSON.stringify(res.body));
				assert.equal(res.body.error, "credential-shared-ref");
				assert.equal(settings.mutateCalls.length, 0);
			});
		}
		// 锁内 id 占用变化 → 409 target-changed，零写
		{
			const creds = fakeCredentials();
			crypto.randomBytes = stubHex(0x11);
			await withHarness({ ...baseOpts({ credentials: creds }) }, async ({ call, settings }) => {
				const ctx = await modelsContext(call);
				const custom = ctx.addTargets.find((t) => t.kind === "custom");
				const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(885), custom.revision, "addCustomProvider", customPayload());
				const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
				assert.equal(prep.status, 200, JSON.stringify(prep.body));
				const candidateId = prep.body.diff[0].provider;
				const row = settings.rows.find((r) => r.ns === "llm-pi-ai");
				row.value.providers[candidateId] = { api: "openai-completions", baseURL: "https://occupied.example/v1", displayName: "Occupied", apiKeyEnv: "OPENCODE_GO_API_KEY", models: [{ id: "occ1" }] };
				const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
				assert.equal(res.status, 409, JSON.stringify(res.body));
				assert.equal(res.body.error, "target-changed");
				assert.equal(settings.mutateCalls.length, 0);
			});
		}
		// 锁内 ref 被受管文件占用 → 403 credential-shared-ref，零写
		{
			const creds = fakeCredentials();
			crypto.randomBytes = stubHex(0x11);
			await withHarness({ ...baseOpts({ credentials: creds }) }, async ({ call, settings }) => {
				const ctx = await modelsContext(call);
				const custom = ctx.addTargets.find((t) => t.kind === "custom");
				const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(886), custom.revision, "addCustomProvider", customPayload());
				const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
				assert.equal(prep.status, 200, JSON.stringify(prep.body));
				const candidateId = prep.body.diff[0].provider;
				creds.store.set(`DSH_CUSTOM_${candidateId.slice(7).toUpperCase()}_API_KEY`, { configured: true, source: "file", writable: true });
				const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
				assert.equal(res.status, 403, JSON.stringify(res.body));
				assert.equal(res.body.error, "credential-shared-ref");
				assert.equal(settings.mutateCalls.length, 0);
			});
		}
		// 配置写异常 → 503 unknown + 审计 unknown，不写 key
		{
			const creds = fakeCredentials();
			crypto.randomBytes = stubHex(0x11);
			await withHarness({ ...baseOpts({ credentials: creds }) }, async ({ call, settings, profileDir }) => {
				const ctx = await modelsContext(call);
				const custom = ctx.addTargets.find((t) => t.kind === "custom");
				const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(887), custom.revision, "addCustomProvider", customPayload());
				const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
				assert.equal(prep.status, 200, JSON.stringify(prep.body));
				settings.beforeMutate = () => { throw new Error("host boom"); };
				const res = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
				assert.equal(res.status, 503, JSON.stringify(res.body));
				assert.equal(res.body.result, "unknown");
				assert.equal(creds.calls.length, 0);
				const audit = await readAudit(profileDir);
				assert.ok(audit.some((a) => a.result === "unknown"));
			});
		}
	} finally {
		crypto.randomBytes = origRandomBytes;
	}
});

test("C4a key 策略/部分成功/删除保留：custom 独立凭据、ambient 拒绝、共享拒绝、删除保留 key 且不复用 id/ref", async () => {
	const callback = async (call, ctx, body, ticket) => {
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket, confirmation: "strong" } });
		return done;
	};
	const addCustom = async (call, ctx, requestId) => {
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(requestId), custom.revision, "addCustomProvider", customPayload({ displayName: "Key Custom" }));
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const done = await callback(call, ctx, body, prep.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.refreshRequired, undefined, "add custom 成功返回新 target view");
		assert.ok(done.body.view, JSON.stringify(done.body));
		assert.equal(done.body.view.providerId, prep.body.diff[0].provider);
		assert.equal(done.body.view.kind, "custom");
		assert.equal(done.body.view.key.state, "missing");
		assert.equal(done.body.view.key.canSet, true);
		assert.equal(done.raw.includes("DSH_CUSTOM_"), false);
		const id = prep.body.diff[0].provider;
		return { id, ref: `DSH_CUSTOM_${id.slice(7).toUpperCase()}_API_KEY` };
	};
	// custom key 写入/清除、删除保留 key、新加不复用旧 id/ref
	const credsStore = fakeCredentials();
	await withHarness({ rows: customAddHarnessRows(), credentials: credsStore, runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings, profileDir }) => {
		const creds = credsStore;
		const ctx = await modelsContext(call);
		const { id, ref } = await addCustom(call, ctx, 900);
		const ctx2 = await modelsContext(call);
		let target = ctx2.targets.find((t) => t.providerId === id);
		assert.equal(target.kind, "custom");
		assert.equal(target.key.state, "missing");
		assert.equal(target.key.canSet, true);
		assert.equal(target.key.canUnset, false);
		assert.equal(JSON.stringify(ctx2).includes(ref), false);
		const setBody = modelKeyBody(ctx2, target, REQUEST_ID(901), "setKey", {});
		const pre = await keyPreflight(call, setBody);
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		assert.deepEqual(pre.body.riskReasons, ["credential-replaced", "custom-provider-credential"]);
		assert.equal(pre.raw.includes(ref), false);
		const done = await keyCommit(call, modelKeyBody(ctx2, target, REQUEST_ID(901), "setKey", { value: "CUSTOM-KEY-901" }), pre.body.ticket);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.configured, true);
		assert.equal(done.body.effect, "replaced");
		assert.equal(done.raw.includes(ref), false);
		const ctx3 = await modelsContext(call);
		target = ctx3.targets.find((t) => t.providerId === id);
		assert.equal(target.key.state, "configured");
		assert.equal(target.key.canUnset, true);
		const unsetPre = await keyPreflight(call, modelKeyBody(ctx3, target, REQUEST_ID(902), "unsetKey", {}));
		assert.equal(unsetPre.status, 200, JSON.stringify(unsetPre.body));
		assert.deepEqual(unsetPre.body.riskReasons, ["credential-removed", "custom-provider-credential"]);
		const unsetDone = await keyCommit(call, modelKeyBody(ctx3, target, REQUEST_ID(902), "unsetKey", {}), unsetPre.body.ticket);
		assert.equal(unsetDone.status, 200, JSON.stringify(unsetDone.body));
		assert.equal(unsetDone.body.configured, false);
		assert.equal(unsetDone.body.effect, "managedRemoved");
		assert.equal(settings.mutateCalls.length, 1, "key 写入/清除不调用 settings.mutate");
		// 模拟已有受管 key 后删除：仅移除配置，key 保留
		creds.store.set(ref, { configured: true, source: "file", writable: true });
		const ctx4 = await modelsContext(call);
		target = ctx4.targets.find((t) => t.providerId === id);
		assert.equal(target.key.state, "configured");
		const deleteBody = modelProviderEnvelope(ctx4, target, REQUEST_ID(904), target.revision, "deleteProvider", {});
		const delPrep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: deleteBody });
		assert.equal(delPrep.status, 200, JSON.stringify(delPrep.body));
		assert.deepEqual(delPrep.body.diff, [{ kind: "remove-provider", provider: id, name: "Key Custom", credentialsRetained: true }]);
		const delDone = await callback(call, ctx4, deleteBody, delPrep.body.ticket);
		assert.equal(delDone.status, 200, JSON.stringify(delDone.body));
		const row = settings.rows.find((r) => r.ns === "llm-pi-ai");
		assert.equal(Object.hasOwn(row.value.providers, id), false);
		assert.equal(creds.store.has(ref), true, "删除配置不删除 key");
		const ctx5 = await modelsContext(call);
		const second = await addCustom(call, ctx5, 905);
		assert.notEqual(second.id, id);
		assert.notEqual(second.ref, ref);
	});
	// ambient：GET 只读 + 预检/提交 403 credential-ambient-present，无覆盖标记/零 credentials 写
	{
		const creds = fakeCredentials();
		await withHarness({ rows: customAddHarnessRows(), credentials: creds, runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const { id, ref } = await addCustom(call, ctx, 910);
			creds.store.set(ref, { configured: true, source: "env", writable: true });
			const ctx2 = await modelsContext(call);
			const target = ctx2.targets.find((t) => t.providerId === id);
			assert.equal(target.key.canSet, false);
			assert.equal(target.key.canUnset, false);
			assert.equal(target.key.reason, "credential-ambient-present");
			assert.equal(target.key.state, "configured");
			for (const action of ["setKey", "unsetKey"]) {
				const pre = await keyPreflight(call, modelKeyBody(ctx2, target, REQUEST_ID(action === "setKey" ? 911 : 912), action, {}));
				assert.equal(pre.status, 403, JSON.stringify(pre.body));
				assert.equal(pre.body.error, "credential-ambient-present");
				assert.equal(Object.hasOwn(pre.body, "overriddenAmbient"), false);
			}
			assert.equal(creds.calls.length, 0);
			assert.equal(settings.mutateCalls.length, 1);
		});
	}
	// 共享：另一个 provider 引用同一 ref → GET/预检只读拒绝，零写
	{
		const creds = fakeCredentials();
		await withHarness({ rows: customAddHarnessRows(), credentials: creds, runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const { id, ref } = await addCustom(call, ctx, 920);
			const row = settings.rows.find((r) => r.ns === "llm-pi-ai");
			row.value.providers["other-custom"] = { api: "openai-completions", baseURL: "https://other.example/v1", displayName: "Other", apiKeyEnv: ref, models: [{ id: "o1" }] };
			const ctx2 = await modelsContext(call);
			const target = ctx2.targets.find((t) => t.providerId === id);
			assert.equal(target.key.canSet, false);
			assert.equal(target.key.reason, "credential-shared-ref");
			const pre = await keyPreflight(call, modelKeyBody(ctx2, target, REQUEST_ID(921), "setKey", {}));
			assert.equal(pre.status, 403, JSON.stringify(pre.body));
			assert.equal(pre.body.error, "credential-shared-ref");
			assert.equal(creds.calls.length, 0);
			assert.equal(settings.mutateCalls.length, 1);
		});
	}
});

test("C4a P1 真实目录 declared:true 自定义 route：GET key 可写、独立提交/ambient/共享拒绝；添加成功回读新 target（失败才 refreshRequired）", async () => {
	const baseDirectory = () => [
		{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false, nativeAuth: { env: ["DEEPSEEK_API_KEY"], oauth: false } },
		{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/v1" },
	];
	const creds = fakeCredentials();
	let addedId = null;
	const llm = {
		async listProviders() { return []; },
		async listConfigurableProviders() {
			const list = baseDirectory();
			if (addedId) {
				list.push({ provider: addedId, displayName: "Directory Custom", settingsNs: "llm-pi-ai", settingsPath: ["providers", addedId], declared: true });
			}
			return list;
		},
		async discoverModels() { throw new Error("discover must not be called"); },
	};
	await withHarness({ rows: [keyDeepseekRow(), realPiAiRow040(), agentRow()], credentials: creds, llm, runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
		settings.afterMutate = async (_s, { ns, ops }) => {
			if (ns !== "llm-pi-ai") return;
			for (const op of ops) {
				if (op.op === "set" && Array.isArray(op.path) && op.path.length === 2 && op.path[0] === "providers") addedId = op.path[1];
			}
		};
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(930), custom.revision, "addCustomProvider", customPayload({ displayName: "Declared Custom" }));
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const id = prep.body.diff[0].provider;
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		assert.equal(done.body.result, "applied");
		assert.equal(done.body.refreshRequired, undefined);
		assert.equal(done.body.view.providerId, id);
		assert.equal(done.body.view.kind, "custom");
		assert.equal(done.body.view.name, "Declared Custom");
		assert.equal(done.body.view.key.state, "missing");
		assert.equal(done.body.view.key.canSet, true);
		assert.equal(done.raw.includes("DSH_CUSTOM_"), false);
		assert.equal(addedId, id);
		// 真实目录 declared:true：GET key 仍可写
		const ctx2 = await modelsContext(call);
		const target = ctx2.targets.find((t) => t.providerId === id);
		assert.ok(target);
		assert.equal(target.kind, "custom");
		assert.equal(target.name, "Declared Custom");
		assert.equal(target.key.canSet, true);
		assert.equal(target.key.state, "missing");
		assert.equal(target.key.reason, undefined);
		assert.equal(JSON.stringify(ctx2).includes("DSH_CUSTOM_"), false);
		const ref = `DSH_CUSTOM_${id.slice(7).toUpperCase()}_API_KEY`;
		const pre = await keyPreflight(call, modelKeyBody(ctx2, target, REQUEST_ID(931), "setKey", {}));
		assert.equal(pre.status, 200, JSON.stringify(pre.body));
		assert.ok(pre.body.riskReasons.includes("custom-provider-credential"));
		const doneKey = await keyCommit(call, modelKeyBody(ctx2, target, REQUEST_ID(931), "setKey", { value: "DECLARED-KEY-931" }), pre.body.ticket);
		assert.equal(doneKey.status, 200, JSON.stringify(doneKey.body));
		assert.equal(doneKey.body.configured, true);
		assert.equal(doneKey.body.effect, "replaced");
		assert.equal(doneKey.raw.includes(ref), false);
		// ambient（env）→ GET 只读、预检 403 不覆盖
		creds.store.set(ref, { configured: true, source: "env", writable: true });
		const ctx3 = await modelsContext(call);
		const ambientTarget = ctx3.targets.find((t) => t.providerId === id);
		assert.equal(ambientTarget.key.canSet, false);
		assert.equal(ambientTarget.key.canUnset, false);
		assert.equal(ambientTarget.key.reason, "credential-ambient-present");
		const ambPre = await keyPreflight(call, modelKeyBody(ctx3, ambientTarget, REQUEST_ID(932), "setKey", {}));
		assert.equal(ambPre.status, 403, JSON.stringify(ambPre.body));
		assert.equal(ambPre.body.error, "credential-ambient-present");
		// 共享：实际目录/row 中另一 provider 引用同一 ref → GET/预检拒绝
		creds.store.delete(ref);
		const row = settings.rows.find((r) => r.ns === "llm-pi-ai");
		const id2 = `custom-${"ee".repeat(16)}`;
		row.value.providers[id2] = { api: "openai-completions", baseURL: "https://other.example/v1", displayName: "Other", apiKeyEnv: ref, models: [{ id: "o1" }] };
		const ctx4 = await modelsContext(call);
		const sharedTarget = ctx4.targets.find((t) => t.providerId === id);
		assert.equal(sharedTarget.key.canSet, false);
		assert.equal(sharedTarget.key.reason, "credential-shared-ref");
		const sharedPre = await keyPreflight(call, modelKeyBody(ctx4, sharedTarget, REQUEST_ID(933), "setKey", {}));
		assert.equal(sharedPre.status, 403, JSON.stringify(sharedPre.body));
		assert.equal(sharedPre.body.error, "credential-shared-ref");
	});

	// 回读失败才 refreshRequired:true（配置已写、无 ref/无 key 自动写）
	{
		const llmFail = {
			async listProviders() { return []; },
			async listConfigurableProviders() {
				if (llmFail.fail) throw new Error("directory read failed");
				return baseDirectory();
			},
			async discoverModels() { throw new Error("discover must not be called"); },
		};
		await withHarness({ rows: [keyDeepseekRow(), realPiAiRow040(), agentRow()], credentials: fakeCredentials(), llm: llmFail, runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
			settings.afterMutate = () => { llmFail.fail = true; };
			const ctx = await modelsContext(call);
			const custom = ctx.addTargets.find((t) => t.kind === "custom");
			const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(934), custom.revision, "addCustomProvider", customPayload());
			const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(done.status, 200, JSON.stringify(done.body));
			assert.equal(done.body.result, "applied");
			assert.equal(done.body.view, undefined);
			assert.equal(done.body.refreshRequired, true);
			assert.equal(done.raw.includes("DSH_CUSTOM_"), false);
		});
	}
});

test("C4a P4 票边界：弱确认/重放/同 requestId 异 payload/过期/跨目标/跨 action/篡改 payload 零写", async () => {
	await withHarness({ rows: [keyDeepseekRow(), realPiAiRow040(), agentRow()], credentials: fakeCredentials(), runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings, advanceClock }) => {
		const fresh = async () => {
			const ctx = await modelsContext(call);
			return { ctx, custom: ctx.addTargets.find((t) => t.kind === "custom") };
		};
		const prepare = async (payload, requestId) => {
			const { ctx, custom } = await fresh();
			const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(requestId), custom.revision, "addCustomProvider", payload);
			const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			return { body, prep, ctx };
		};
		const mutate = (body, ticket, confirmation = "strong") => call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket, confirmation } });

		const first = await prepare(customPayload({ displayName: "Ticket A" }), 940);
		const weak = await mutate(first.body, first.prep.body.ticket, "review");
		assert.equal(weak.status, 403, JSON.stringify(weak.body));
		assert.equal(weak.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 0);
		const applied = await mutate(first.body, first.prep.body.ticket);
		assert.equal(applied.status, 200, JSON.stringify(applied.body));
		assert.equal(applied.body.result, "applied");
		assert.equal(settings.mutateCalls.length, 1);
		const replay = await mutate(first.body, first.prep.body.ticket);
		assert.equal(replay.status, 200, JSON.stringify(replay.body));
		assert.equal(replay.body.result, "applied");
		assert.equal(settings.mutateCalls.length, 1, "重放不得二次写");
		// 同 requestId 异 payload
		const second = await prepare(customPayload({ displayName: "Ticket B" }), 940);
		const reused = await mutate(second.body, second.prep.body.ticket);
		assert.equal(reused.status, 409, JSON.stringify(reused.body));
		assert.equal(reused.body.error, "request-reused");
		assert.equal(settings.mutateCalls.length, 1);
		// 过期票
		const third = await prepare(customPayload({ displayName: "Ticket C" }), 941);
		advanceClock(61_000);
		const expired = await mutate(third.body, third.prep.body.ticket);
		assert.equal(expired.status, 409, JSON.stringify(expired.body));
		assert.equal(expired.body.error, "ticket-expired");
		assert.equal(settings.mutateCalls.length, 1);
		// 跨目标、跨 action、篡改 payload
		const fourth = await prepare(customPayload({ displayName: "Ticket D" }), 942);
		const deep = fourth.ctx.targets.find((t) => t.providerId === "deepseek-official");
		const crossTarget = await mutate({ ...fourth.body, targetId: deep.targetId }, fourth.prep.body.ticket);
		assert.ok([403, 409].includes(crossTarget.status), JSON.stringify(crossTarget.body));
		const crossAction = await mutate({ ...fourth.body, action: "editModels", payload: { changes: { models: [{ id: "x" }] } } }, fourth.prep.body.ticket);
		assert.ok([403, 409].includes(crossAction.status), JSON.stringify(crossAction.body));
		const tamperedPayload = await mutate({ ...fourth.body, payload: customPayload({ displayName: "Tampered" }) }, fourth.prep.body.ticket);
		assert.equal(tamperedPayload.status, 403, JSON.stringify(tamperedPayload.body));
		assert.equal(tamperedPayload.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 1, "所有拒绝均零写");
	});
});

test("C4a P4 URL 规范化精确值；候选 describe/listRecords 异常 → 503 零写；apiKeyEnv 改/删后 key 只读/目标漂移", async () => {
	// URL 规范化 + 候选凭据服务异常
	{
		const creds = fakeCredentials();
		await withHarness({ rows: customAddHarnessRows(), credentials: creds, runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.addTargets.find((t) => t.kind === "custom");
			const base = modelProviderEnvelope(ctx, custom, REQUEST_ID(950), custom.revision, "addCustomProvider", customPayload({ baseURL: "https://API.Example.com:443/v1" }));
			const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: base });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			assert.equal(prep.body.diff[0].apiBase, "https://api.example.com/v1");
			assert.equal(prep.body.diff[0].apiBaseOrigin, "https://api.example.com");
			assert.equal(settings.mutateCalls.length, 0);
			creds.describeError = true;
			const badDescribe = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, custom, REQUEST_ID(951), custom.revision, "addCustomProvider", customPayload()),
			});
			assert.equal(badDescribe.status, 503, JSON.stringify(badDescribe.body));
			assert.equal(badDescribe.body.error, "credential-service-unavailable");
			creds.describeError = false;
			creds.listRecordsError = true;
			const badRecords = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, custom, REQUEST_ID(952), custom.revision, "addCustomProvider", customPayload()),
			});
			assert.equal(badRecords.status, 503, JSON.stringify(badRecords.body));
			assert.equal(badRecords.body.error, "credential-service-unavailable");
			creds.listRecordsError = false;
			creds.listRecordsMalformed = true;
			const malformedRecords = await call("/dsh-settings/dedicated/v1/models/prepare", {
				body: modelProviderEnvelope(ctx, custom, REQUEST_ID(953), custom.revision, "addCustomProvider", customPayload()),
			});
			assert.equal(malformedRecords.status, 503, JSON.stringify(malformedRecords.body));
			assert.equal(malformedRecords.body.error, "credential-service-unavailable");
			assert.equal(settings.mutateCalls.length, 0);
		});
	}
	// apiKeyEnv 被改/删：旧目标 409 target-changed；新目标 key 只读 credential-ref-custom
	{
		const creds = fakeCredentials();
		await withHarness({ rows: customAddHarnessRows(), credentials: creds, runtime: { getDefaultModelProvider: async () => ({ known: true, provider: null }) } }, async ({ call, settings }) => {
			const ctx = await modelsContext(call);
			const custom = ctx.addTargets.find((t) => t.kind === "custom");
			const body = modelProviderEnvelope(ctx, custom, REQUEST_ID(954), custom.revision, "addCustomProvider", customPayload());
			const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(done.status, 200, JSON.stringify(done.body));
			const id = prep.body.diff[0].provider;
			const row = settings.rows.find((r) => r.ns === "llm-pi-ai");
			const targetBefore = (await modelsContext(call)).targets.find((t) => t.providerId === id);
			assert.equal(targetBefore.key.canSet, true);
			row.value.providers[id].apiKeyEnv = "CUSTOM_OTHER_REF";
			const ctxChanged = await modelsContext(call);
			const changed = ctxChanged.targets.find((t) => t.providerId === id);
			assert.equal(changed.key.canSet, false);
			assert.equal(changed.key.reason, "credential-ref-custom");
			const stalePre = await keyPreflight(call, modelKeyBody(ctxChanged, targetBefore, REQUEST_ID(955), "setKey", {}));
			assert.equal(stalePre.status, 409, JSON.stringify(stalePre.body));
			assert.equal(stalePre.body.error, "target-changed");
			const changedPre = await keyPreflight(call, modelKeyBody(ctxChanged, changed, REQUEST_ID(956), "setKey", {}));
			assert.equal(changedPre.status, 403, JSON.stringify(changedPre.body));
			assert.equal(changedPre.body.error, "credential-ref-custom");
			delete row.value.providers[id].apiKeyEnv;
			const ctxDeleted = await modelsContext(call);
			const deleted = ctxDeleted.targets.find((t) => t.providerId === id);
			assert.equal(deleted.key.canSet, false);
			assert.equal(deleted.key.reason, "credential-ref-custom");
			const deletedPre = await keyPreflight(call, modelKeyBody(ctxDeleted, deleted, REQUEST_ID(957), "setKey", {}));
			assert.equal(deletedPre.status, 403, JSON.stringify(deletedPre.body));
			assert.equal(deletedPre.body.error, "credential-ref-custom");
			assert.equal(creds.calls.length, 0);
			assert.equal(settings.mutateCalls.length, 1);
		});
	}
});

test("C4a P4 自定义 provider 编辑/删除：同源改址、跨源拒绝、editModels、declared custom 默认/被引用拒绝、删除保留凭据", async () => {
	const baseDirectory = () => [
		{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false },
		{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/v1" },
	];
	let addedId = null;
	let defaultProvider = null;
	const llm = {
		async listProviders() { return []; },
		async listConfigurableProviders() {
			const list = baseDirectory();
			if (addedId) list.push({ provider: addedId, displayName: "Directory Custom", settingsNs: "llm-pi-ai", settingsPath: ["providers", addedId], declared: true });
			return list;
		},
		async discoverModels() { throw new Error("discover must not be called"); },
	};
	await withHarness({
		rows: [keyDeepseekRow(), realPiAiRow040(), agentRow()],
		credentials: fakeCredentials(), llm,
		runtime: { getDefaultModelProvider: async () => ({ known: true, provider: defaultProvider }) },
	}, async ({ call, settings, profileDir }) => {
		settings.afterMutate = async (_s, { ns, ops }) => {
			if (ns !== "llm-pi-ai") return;
			for (const op of ops) {
				if (op.op === "set" && Array.isArray(op.path) && op.path.length === 2 && op.path[0] === "providers") addedId = op.path[1];
				if (op.op === "unset" && Array.isArray(op.path) && op.path.length === 2 && op.path[0] === "providers" && op.path[1] === addedId) addedId = null;
			}
		};
		const ctx = await modelsContext(call);
		const custom = ctx.addTargets.find((t) => t.kind === "custom");
		const addBody = modelProviderEnvelope(ctx, custom, REQUEST_ID(960), custom.revision, "addCustomProvider", customPayload({ displayName: "Editable Custom" }));
		const prep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: addBody });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const done = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...addBody, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(done.status, 200, JSON.stringify(done.body));
		const id = prep.body.diff[0].provider;
		let target = (await modelsContext(call)).targets.find((t) => t.providerId === id);
		assert.equal(target.kind, "custom");
		assert.ok(target.actions.includes("editModels"));
		assert.ok(target.actions.includes("editProvider"));
		assert.ok(target.actions.includes("deleteProvider"));
		// editModels
		const modelsBody = modelProviderEnvelope((await modelsContext(call)), target, REQUEST_ID(961), target.revision, "editModels", { changes: { models: [{ id: "m1", name: "M1 renamed" }, { id: "m2" }] } });
		const modelsPrep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: modelsBody });
		assert.equal(modelsPrep.status, 200, JSON.stringify(modelsPrep.body));
		const modelsDone = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...modelsBody, ticket: modelsPrep.body.ticket, confirmation: "strong" } });
		assert.equal(modelsDone.status, 200, JSON.stringify(modelsDone.body));
		assert.deepEqual(settings.rows.find((r) => r.ns === "llm-pi-ai").value.providers[id].models, [{ id: "m1", name: "M1 renamed" }, { id: "m2" }]);
		target = (await modelsContext(call)).targets.find((t) => t.providerId === id);
		// editProvider 同源成功，跨源拒绝
		const sameBody = modelProviderEnvelope((await modelsContext(call)), target, REQUEST_ID(962), target.revision, "editProvider", { changes: { baseURL: "https://api.example.com/v2" } });
		const samePrep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: sameBody });
		assert.equal(samePrep.status, 200, JSON.stringify(samePrep.body));
		const sameDone = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...sameBody, ticket: samePrep.body.ticket, confirmation: "strong" } });
		assert.equal(sameDone.status, 200, JSON.stringify(sameDone.body));
		assert.equal(settings.rows.find((r) => r.ns === "llm-pi-ai").value.providers[id].baseURL, "https://api.example.com/v2");
		target = (await modelsContext(call)).targets.find((t) => t.providerId === id);
		const crossBody = modelProviderEnvelope((await modelsContext(call)), target, REQUEST_ID(963), target.revision, "editProvider", { changes: { baseURL: "https://evil.example/v1" } });
		const cross = await call("/dsh-settings/dedicated/v1/models/prepare", { body: crossBody });
		assert.equal(cross.status, 422, JSON.stringify(cross.body));
		assert.equal(cross.body.fieldErrors[0].code, "destination-not-allowed");
		// 默认 provider 不可删
		defaultProvider = id;
		target = (await modelsContext(call)).targets.find((t) => t.providerId === id);
		const delDefault = await call("/dsh-settings/dedicated/v1/models/prepare", { body: modelProviderEnvelope((await modelsContext(call)), target, REQUEST_ID(964), target.revision, "deleteProvider", {}) });
		assert.equal(delDefault.status, 422, JSON.stringify(delDefault.body));
		assert.equal(delDefault.body.fieldErrors[0].code, "provider-default");
		defaultProvider = null;
		// 被其它 row 引用不可删
		settings.rows.find((r) => r.ns === "agent-preset-registry").value.selectedDefault = id;
		target = (await modelsContext(call)).targets.find((t) => t.providerId === id);
		assert.equal(target.deleteReason, "provider-in-use");
		const delRef = await call("/dsh-settings/dedicated/v1/models/prepare", { body: modelProviderEnvelope((await modelsContext(call)), target, REQUEST_ID(965), target.revision, "deleteProvider", {}) });
		assert.equal(delRef.status, 422, JSON.stringify(delRef.body));
		assert.equal(delRef.body.fieldErrors[0].code, "provider-in-use");
		delete settings.rows.find((r) => r.ns === "agent-preset-registry").value.selectedDefault;
		// 删除 declared custom 成功：保留 key（不触碰 credentials），保留兄弟
		target = (await modelsContext(call)).targets.find((t) => t.providerId === id);
		const delBody = modelProviderEnvelope((await modelsContext(call)), target, REQUEST_ID(966), target.revision, "deleteProvider", {});
		const delPrep = await call("/dsh-settings/dedicated/v1/models/prepare", { body: delBody });
		assert.equal(delPrep.status, 200, JSON.stringify(delPrep.body));
		assert.equal(delPrep.body.diff[0].credentialsRetained, true);
		const delDone = await call("/dsh-settings/dedicated/v1/models/mutate", { body: { ...delBody, ticket: delPrep.body.ticket, confirmation: "strong" } });
		assert.equal(delDone.status, 200, JSON.stringify(delDone.body));
		const row = settings.rows.find((r) => r.ns === "llm-pi-ai");
		assert.equal(Object.hasOwn(row.value.providers, id), false);
		assert.equal(Object.hasOwn(row.value.providers, "opencode-go"), true);
		const ctxAfter = await modelsContext(call);
		assert.equal(ctxAfter.targets.some((t) => t.providerId === id), false);
		assert.equal(ctxAfter.addTargets.some((t) => t.kind === "catalog" && t.providerId === id), false);
		const audit = await readAudit(profileDir);
		assert.ok(audit.some((a) => a.fields.some((f) => f.pathTemplate === "providers.*" && f.action === "unset")));
	});
});

// ── #270 C4b：目录离线候选发现（只读，无网络/无密钥/无配置写） ──
const c4bDirectory = ({ includeCustom = false } = {}) => {
	const list = [
		{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek", settingsPath: [], declared: false },
		{ provider: "opencode-go", displayName: "OpenCode Go", settingsNs: "llm-pi-ai", settingsPath: ["providers", "opencode-go"], declared: false, defaultBaseURL: "https://pi.example/secret-path" },
		{ provider: "catalog-openai", displayName: "Catalog OpenAI", settingsNs: "llm-pi-ai", settingsPath: ["providers", "catalog-openai"], declared: false, defaultBaseURL: "https://api.openai.example/v1" },
	];
	if (includeCustom) list.push({ provider: "custom-del", displayName: "Custom Del", settingsNs: "llm-pi-ai", settingsPath: ["providers", "custom-del"], declared: true });
	return list;
};
const c4bLlm = ({ discoverModels, includeCustom = false, failDirectory = false, unmatchedDeclared = false } = {}) => ({
	async listProviders() { return []; },
	async listConfigurableProviders() {
		if (failDirectory) throw new Error("directory unavailable");
		const list = c4bDirectory({ includeCustom });
		if (unmatchedDeclared) list.push({ provider: "unmatched-declared", displayName: "Unmatched Declared", settingsNs: "llm-custom", settingsPath: ["x"], declared: true });
		return list;
	},
	...(discoverModels === undefined ? {} : { discoverModels }),
});

test("C4b 离线候选正例：GET/HEAD 鉴权/限流形状/no-store、仅 {provider}+signal、结果投影去重、无网络/无密钥/无配置写、旧路由拒绝", async () => {
	const creds = fakeCredentials();
	const calls = [];
	const discover = async (ns, request, signal) => {
		calls.push({ ns, request, signal });
		return [
			{ id: "m1", name: "Model One", contextWindow: 128000, maxTokens: 4096, inputModalities: ["text"] },
			{ id: "m2", name: "  Model Two  " },
			{ id: "m1", name: "duplicate ignored" },
			{ id: "m3" },
		];
	};
	const originalFetch = globalThis.fetch;
	let fetchCalls = 0;
	globalThis.fetch = async () => { fetchCalls += 1; throw new Error("network forbidden"); };
	try {
		await withHarness({
			rows: [deepseekRow(), piPrivateRow(), agentRow()],
			credentials: creds, llm: c4bLlm({ discoverModels: discover, includeCustom: true }),
		}, async ({ call, settings, profileDir }) => {
			const path = "/dsh-settings/dedicated/v1/models/catalog-candidates?providerId=opencode-go";
			const unauth = await call(path, { headers: { "x-mobile-token": "" } });
			assert.equal(unauth.status, 401);
			const badMethod = await call(path, { method: "POST", body: {} });
			assert.equal(badMethod.status, 405);
			const res = await call(path);
			assert.equal(res.status, 200, JSON.stringify(res.body));
			assert.equal(res.headers["cache-control"], "no-store");
			assert.deepEqual(res.body, {
				ok: true, protocol: 1, providerId: "opencode-go", mode: "catalog-inventory",
				candidates: [{ id: "m1", name: "Model One" }, { id: "m2", name: "Model Two" }, { id: "m3" }],
				truncated: false,
			});
			assert.equal(calls.length, 1);
			assert.equal(calls[0].ns, "llm-pi-ai");
			assert.deepEqual(Object.keys(calls[0].request), ["provider"]);
			assert.equal(calls[0].request.provider, "opencode-go");
			assert.equal(calls[0].signal instanceof AbortSignal, true);
			assert.equal(calls[0].signal.aborted, false);
			assert.equal(fetchCalls, 0, "不得触发网络 fetch");
			assert.equal(creds.describeCalls.length, 0, "不得读取凭据 describe");
			assert.equal(creds.calls.length, 0, "不得读写凭据");
			assert.equal(settings.mutateCalls.length, 0, "不得写配置");
			assert.equal((await readAudit(profileDir)).length, 0, "不得产生审计/写意图");
			for (const leak of ["baseURL", "apiKey", "apiKeyEnv", "contextWindow", "maxTokens", "secret-path", "MUST-NOT"]) {
				assert.equal(res.raw.includes(leak), false, `响应不得包含 ${leak}`);
			}
			const head = await call(path, { method: "HEAD" });
			assert.equal(head.status, 200);
			assert.equal(head.raw, "");
			assert.equal(head.headers["cache-control"], "no-store");
			// 旧路由/通用旁路继续拒绝；新端点不代理旧 probe
			assert.equal((await call("/llm-providers", { method: "POST", body: {} })).status, 409);
			assert.equal((await call("/llm-providers/probe", { method: "POST", body: {} })).status, 409);
			assert.equal((await call("/defaults", { method: "POST", body: {} })).status, 409);
			assert.notEqual((await call("/host-settings/v2/prepare", { body: { ns: "llm-deepseek" } })).status, 200);
			// 旧 GET 列表不出现候选字段
			const oldList = await call("/llm-providers");
			if (oldList.status === 200) assert.equal(oldList.raw.includes("catalog-inventory"), false);
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("C4b 离线候选负例：非法/不受信/自定义 declared/目录畸形/非数组/抛错/畸形项/超时/上限与响应体积", async () => {
	let mode = "ok";
	let discoverCalls = 0;
	const discover = async () => {
		discoverCalls += 1;
		if (mode === "throw") throw new Error("host secret error https://internal.example");
		if (mode === "non-array") return { models: [{ id: "x" }] };
		if (mode === "empty") return [];
		if (mode === "mixed-invalid") return [
			null,
			{ id: "~anthropic/claude-3" },
			{ id: "@cf/meta/llama-3" },
			{ id: "valid-1", name: " Valid One " },
			{ id: "valid-2", name: 123 },
			{ id: "valid-1", name: "duplicate ignored" },
		];
		if (mode === "all-invalid") return [{ id: "~a" }, { id: "@cf/b" }, { id: "bad id" }];
		if (mode === "many") return Array.from({ length: 205 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}` }));
		if (mode === "oversize") return Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, name: "汉".repeat(120) }));
		if (mode === "hang") return new Promise(() => {});
		return [{ id: "m1" }];
	};
	let signals = [];
	const spyDiscover = async (ns, request, signal) => { signals.push(signal); return discover(ns, request, signal); };
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], credentials: fakeCredentials(), llm: c4bLlm({ discoverModels: spyDiscover, includeCustom: true }) }, async ({ call, settings }) => {
		const base = "/dsh-settings/dedicated/v1/models/catalog-candidates";
		for (const query of ["", "?providerId=", `?providerId=${"a".repeat(150)}`, "?providerId=bad%20id", "?providerId=bad%2Fid", "?providerId=opencode-go&baseURL=https%3A%2F%2Fevil.example", "?providerId=opencode-go&apiKey=x"]) {
			const res = await call(base + query);
			assert.ok([400, 404].includes(res.status), `${query}: ${res.status} ${JSON.stringify(res.body)}`);
		}
		// 非法/缺失/providerId 非法字符/额外参数均不调用发现
		assert.equal(discoverCalls, 0);
		// declared:true 自定义、非 pi-ai 规则、未知 provider：404 不调用
		for (const id of ["custom-del", "deepseek-official", "does-not-exist"]) {
			const res = await call(`${base}?providerId=${id}`);
			assert.equal(res.status, 404, `${id}: ${JSON.stringify(res.body)}`);
			assert.equal(res.body.error, "catalog-provider-not-found");
		}
		assert.equal(discoverCalls, 0);
		// 宿主抛错/非数组（整包问题）：200 空候选 + 稳定 reason，不泄漏原始错误
		for (const [m, reason] of [["throw", "catalog-unavailable"], ["non-array", "catalog-unavailable"]]) {
			mode = m;
			const res = await call(`${base}?providerId=opencode-go`);
			assert.equal(res.status, 200, `${m}: ${JSON.stringify(res.body)}`);
			assert.deepEqual(res.body.candidates, [], m);
			assert.equal(res.body.truncated, false, m);
			assert.equal(res.body.reason, reason, m);
			assert.equal(res.raw.includes("internal.example"), false, m);
			assert.equal(res.raw.includes("host secret"), false, m);
		}
		// 真实目录混合形态（~ / @cf / null / 重复/非法 name 类型）：跳过非法项但保留合法项，truncated=true
		mode = "mixed-invalid";
		const mixed = await call(`${base}?providerId=opencode-go`);
		assert.equal(mixed.status, 200, JSON.stringify(mixed.body));
		assert.deepEqual(mixed.body.candidates, [
			{ id: "valid-1", name: "Valid One" },
			{ id: "valid-2" },
		]);
		assert.equal(mixed.body.truncated, true);
		assert.equal(mixed.body.reason, undefined);
		assert.equal(mixed.raw.includes("~anthropic"), false);
		assert.equal(mixed.raw.includes("@cf/"), false);
		// 全非法（Cloudflare/`~` 形态）：空候选 + truncated + catalog-unavailable，App 应显示暂未取得
		mode = "all-invalid";
		const allInvalid = await call(`${base}?providerId=opencode-go`);
		assert.equal(allInvalid.status, 200, JSON.stringify(allInvalid.body));
		assert.deepEqual(allInvalid.body.candidates, []);
		assert.equal(allInvalid.body.truncated, true);
		assert.equal(allInvalid.body.reason, "catalog-unavailable");
		assert.equal(allInvalid.raw.includes("~a"), false);
		assert.equal(allInvalid.raw.includes("@cf/b"), false);
		// 真正空数组（无 reason）：仍为 truncated:false 的目录暂无候选
		mode = "empty";
		const empty = await call(`${base}?providerId=opencode-go`);
		assert.equal(empty.status, 200, JSON.stringify(empty.body));
		assert.deepEqual(empty.body.candidates, []);
		assert.equal(empty.body.truncated, false);
		assert.equal(empty.body.reason, undefined);
		// 205 项 → 200 项 + truncated
		mode = "many";
		const many = await call(`${base}?providerId=opencode-go`);
		assert.equal(many.status, 200, JSON.stringify(many.body));
		assert.equal(many.body.candidates.length, 200);
		assert.equal(many.body.truncated, true);
		assert.equal(many.body.candidates[0].id, "m0");
		assert.equal(many.body.candidates[199].id, "m199");
		// 中文名使响应超过 64KiB → 截断保持字节上限
		mode = "oversize";
		const big = await call(`${base}?providerId=opencode-go`);
		assert.equal(big.status, 200);
		assert.equal(big.body.truncated, true);
		assert.ok(Buffer.byteLength(JSON.stringify(big.body), "utf8") <= 65536);
		assert.ok(big.body.candidates.length > 0);
		// 宿主挂起 → 3s 上限返回空候选 + catalog-unavailable，signal 被 abort
		mode = "hang";
		const started = Date.now();
		const hang = await call(`${base}?providerId=opencode-go`);
		const elapsed = Date.now() - started;
		assert.equal(hang.status, 200, JSON.stringify(hang.body));
		assert.deepEqual(hang.body.candidates, []);
		assert.equal(hang.body.reason, "catalog-unavailable");
		assert.ok(elapsed >= 2500 && elapsed < 6000, `timeout elapsed=${elapsed}`);
		assert.equal(signals.at(-1).aborted, true);
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 缺宿主 discoverModels → 200 空 + discovery-unavailable
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], credentials: fakeCredentials(), llm: c4bLlm({ includeCustom: true }) }, async ({ call }) => {
		const res = await call("/dsh-settings/dedicated/v1/models/catalog-candidates?providerId=opencode-go");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.deepEqual(res.body.candidates, []);
		assert.equal(res.body.reason, "discovery-unavailable");
		assert.equal(res.body.truncated, false);
	});
	// 目录缺失/畸形 → 503 capability-unavailable，不调用发现
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], credentials: fakeCredentials(), llm: c4bLlm({ discoverModels: spyDiscover, failDirectory: true }) }, async ({ call }) => {
		const before = discoverCalls;
		const res = await call("/dsh-settings/dedicated/v1/models/catalog-candidates?providerId=opencode-go");
		assert.equal(res.status, 503, JSON.stringify(res.body));
		assert.equal(res.body.error, "capability-unavailable");
		assert.equal(discoverCalls, before);
	});
});

test("C4b GET /models 元数据：kind/discovery（catalog-inventory/custom desktop-only/unsupported/unavailable）且不泄露/不改写能力", async () => {
	const discover = async () => [{ id: "m1" }];
	const llm = c4bLlm({ discoverModels: discover, includeCustom: true, unmatchedDeclared: true });
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], credentials: fakeCredentials(), llm }, async ({ call, settings }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		assert.equal(res.status, 200, JSON.stringify(res.body));
		const byId = Object.fromEntries(res.body.targets.map((t) => [t.providerId, t]));
		assert.equal(byId["opencode-go"].kind, "catalog");
		assert.deepEqual(byId["opencode-go"].discovery, { mode: "catalog-inventory" });
		assert.equal(byId["deepseek-official"].kind, "catalog");
		assert.equal(byId["deepseek-official"].discovery.mode, "unavailable");
		assert.equal(byId["custom-del"].kind, "custom");
		assert.deepEqual(byId["custom-del"].discovery, { mode: "desktop-only", reason: "network-discovery-unproven" });
		assert.equal(byId["unmatched-declared"].kind, "custom", "未匹配可信规则的 declared:true 仍按 custom 只读");
		assert.deepEqual(byId["unmatched-declared"].discovery, { mode: "desktop-only", reason: "network-discovery-unproven" });
		const customAdd = res.body.addTargets.find((t) => t.kind === "custom");
		assert.deepEqual(customAdd.discovery, { mode: "desktop-only", reason: "network-discovery-unproven" });
		const catalogAdd = res.body.addTargets.find((t) => t.kind === "catalog" && t.providerId === "catalog-openai");
		assert.deepEqual(catalogAdd.discovery, { mode: "catalog-inventory" });
		// 元数据不改变动作/targetId/revision 语义，不泄露 baseURL path/ref
		assert.ok(byId["opencode-go"].actions.includes("editModels"));
		assert.equal(typeof byId["opencode-go"].targetId, "string");
		assert.equal(res.raw.includes("secret-path"), false);
		assert.equal(res.raw.includes("apiKeyEnv"), false);
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 宿主缺 discoverModels → catalog 显示 unavailable；custom 仍 desktop-only
	const llmNo = c4bLlm({ includeCustom: true });
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], credentials: fakeCredentials(), llm: llmNo }, async ({ call }) => {
		const res = await call("/dsh-settings/dedicated/v1/models");
		const byId = Object.fromEntries(res.body.targets.map((t) => [t.providerId, t]));
		assert.equal(byId["opencode-go"].discovery.mode, "unavailable");
		assert.equal(byId["custom-del"].discovery.mode, "desktop-only");
		const catalogAdd = res.body.addTargets.find((t) => t.kind === "catalog" && t.providerId === "catalog-openai");
		assert.equal(catalogAdd.discovery.mode, "unavailable");
	});
});

test("C4b 目录离线候选只读限流：连续读取到上限返回 429，不发起额外发现写/网络", async () => {
	let calls = 0;
	const discover = async () => { calls += 1; return [{ id: "m1" }]; };
	await withHarness({ rows: [deepseekRow(), piPrivateRow(), agentRow()], credentials: fakeCredentials(), llm: c4bLlm({ discoverModels: discover, includeCustom: true }) }, async ({ call, settings }) => {
		let limited = null;
		for (let i = 0; i < 130; i += 1) {
			const res = await call("/dsh-settings/dedicated/v1/models/catalog-candidates?providerId=opencode-go");
			if (res.status === 429) { limited = res; break; }
			assert.equal(res.status, 200, `request ${i}: ${JSON.stringify(res.body)}`);
		}
		assert.ok(limited, "必须触发只读限流 429");
		assert.equal(limited.body.error, "rate-limited");
		assert.equal(limited.headers["retry-after"], "60");
		assert.equal(settings.mutateCalls.length, 0);
	});
});
