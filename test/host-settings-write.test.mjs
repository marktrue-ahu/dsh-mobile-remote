// #231 / #246（T8）：宿主设置 v2 标量写入、CAS、策略、prepare 票据与审计写入。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile, readFile, stat, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHostSettingsAuditStore,
	SETTINGS_AUDIT_RETENTION,
	settingsAuditPath,
} from "../lib/settings/host-settings-audit.js";
import { HOST_SETTINGS_V2_POLICY_VERSION } from "../lib/settings/host-settings-v2.js";

const envelope = (refs, rootUid) => ({ uid: rootUid, refs });
const scalarSchema = () => envelope({
	1: { type: "string", meta: { title: "标题", description: "显示标题" } },
	2: { type: "number", meta: { title: "数量", min: 0, max: 100, step: 1 } },
	3: { type: "boolean", meta: { title: "开关" } },
	4: { type: "string", meta: { title: "模型" } },
	5: { type: "const", meta: { title: "低" }, value: "low" },
	6: { type: "const", meta: { title: "高" }, value: "high" },
	7: { type: "union", meta: {}, list: [5, 6] },
	8: { type: "object", meta: {}, dict: {
		title: 1, count: 2, enabled: 3, model: 4, level: 7, search: 4,
	} },
}, 8);

const thirdPartyRow = () => ({
	ns: "aten-notes",
	autoGenerate: false,
	revision: 7,
	applies: "live",
	schema: scalarSchema(),
	value: { title: "old-title", count: 2, enabled: false, model: "m1", level: "low", search: "safe-query" },
	base: { title: "base-title", count: 1, enabled: false, model: "m1", level: "low" },
	user: {},
	secrets: [],
});

const builtinRow = (ns = "opencode-go") => ({
	ns,
	autoGenerate: false,
	revision: 3,
	applies: "live",
	schema: envelope({
		1: { type: "string", meta: {} },
		2: { type: "number", meta: { min: 0, max: 9, step: 1 } },
		3: { type: "object", meta: {}, dict: { model: 1, count: 2 } },
	}, 3),
	value: { model: "builtin-model", count: 1 },
	base: { model: "builtin-base", count: 0 },
	user: {},
	secrets: [],
});

const TOKEN = "1234567890123456";
const CONFIG = {
	path: "/m", authToken: TOKEN, cookieName: "dsh_mobile_token", trustedHosts: [],
	sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up", maxConnections: 4,
	warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: "minimal",
	rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" }, approvalMode: "mobile",
};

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
		this.headers = { host: "127.0.0.1", "x-mobile-token": TOKEN, ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
		this.complete = true; this.readable = true; this.destroyed = false;
	}
	pause() {}
}

const pathSet = (obj, path, value) => {
	let cur = obj;
	for (let i = 0; i < path.length - 1; i += 1) {
		if (cur[path[i]] === null || typeof cur[path[i]] !== "object") cur[path[i]] = {};
		cur = cur[path[i]];
	}
	cur[path[path.length - 1]] = structuredClone(value);
};
const pathGet = (obj, path) => {
	let cur = obj;
	for (const seg of path) {
		if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return { exists: false };
		cur = cur[seg];
	}
	return { exists: true, value: cur };
};
const pathDelete = (obj, path) => {
	let cur = obj;
	for (let i = 0; i < path.length - 1; i += 1) {
		if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, path[i])) return;
		cur = cur[path[i]];
	}
	if (cur && typeof cur === "object") delete cur[path[path.length - 1]];
};

class SettingsForms {
	constructor(rows, { writable = true } = {}) {
		this.rows = structuredClone(rows);
		this._writable = writable;
		this.mutateCalls = [];
		this.describeCount = 0;
		this.beforeMutate = null;
		this.afterMutate = null;
		this.describeHooks = [];
	}
	get writable() { return this._writable; }
	set writable(value) { this._writable = value; }
	describe(options) {
		this.lastDescribeOptions = options;
		this.describeCount += 1;
		const hook = this.describeHooks.shift();
		if (hook) hook(this);
		return structuredClone(this.rows);
	}
	async mutate(ns, ops, expectedRevision) {
		this.mutateCalls.push({ ns, ops: structuredClone(ops), expectedRevision });
		if (this.beforeMutate) await this.beforeMutate(this, { ns, ops, expectedRevision });
		const row = this.rows.find((item) => item.ns === ns);
		if (!row) throw Object.assign(new Error("missing"), { code: "NO_ENTRY" });
		if (row.revision !== expectedRevision) {
			const error = new Error("settings conflict");
			error.name = "SettingsConflictError";
			error.code = "SETTINGS_CONFLICT";
			error.expected = expectedRevision;
			error.actual = row.revision;
			throw error;
		}
		for (const op of ops) {
			if (op.op === "set") {
				pathSet(row.value, op.path, op.value);
				pathSet(row.user, op.path, op.value);
			} else if (op.op === "unset") {
				pathDelete(row.user, op.path);
				const inherited = pathGet(row.base, op.path);
				if (inherited.exists) pathSet(row.value, op.path, inherited.value);
				else pathDelete(row.value, op.path);
			}
		}
		row.revision += 1;
		if (this.afterMutate) await this.afterMutate(this, { ns, ops, expectedRevision });
	}
}

let apply;
let baseHome;
test.before(async () => {
	baseHome = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-write-home-"));
	process.env.HOME = baseHome;
	({ apply } = await import("../lib/index.js"));
});
test.after(async () => { await rm(baseHome, { recursive: true, force: true }); });

async function withHarness(options, fn) {
	const profileDir = options.profileDir ?? await mkdtemp(join(tmpdir(), "dsh-mobile-settings-profile-"));
	const settings = options.settings ?? new SettingsForms(options.rows ?? [thirdPartyRow()], { writable: options.writable ?? true });
	const routes = [];
	const provided = new Map();
	provided.set("settings", settings);
	if (options.profileContext !== false) provided.set("profileContext", { name: "web", dir: profileDir });
	if (options.llm !== undefined) provided.set("llm", options.llm);
	if (options.configEditor !== undefined) provided.set("configEditor", options.configEditor);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43130, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {}, debug() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) { const d = callback?.(); return typeof d === "function" ? d : () => {}; },
		inject() {},
	};
	const runtime = { ...(options.runtime ?? {}) };
	if (options.auditProfileDir !== undefined) runtime.settingsAuditProfileDir = options.auditProfileDir;
	const dispose = apply(ctx, CONFIG, runtime);
	const route = routes.find((r) => r.path === "/m/api").handler;
	const call = async (path, { method = "POST", headers = {}, body, rawBody } = {}) => {
		const req = new FakeRequest(`/m/api${path}`, method, { "content-type": "application/json", ...headers });
		const res = new FakeResponse();
		const finished = new Promise((resolve) => res.once("finish", resolve));
		route(req, res);
		if (method === "POST" || rawBody !== undefined) {
			setTimeout(() => {
				const payload = rawBody !== undefined
					? Buffer.from(rawBody)
					: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
				if (payload.length > 0) req.emit("data", payload);
				req.emit("end");
			}, 0);
		}
		await finished;
		let parsed;
		try { parsed = JSON.parse(res.chunks.join("")); } catch { parsed = res.chunks.join(""); }
		return { status: res.statusCode, headers: res.headers ?? {}, body: parsed, raw: res.chunks.join("") };
	};
	try {
		return await fn({ call, settings, profileDir, routes, dispose, ctx });
	} finally {
		try { dispose?.(); } catch { /* ignore */ }
		if (!options.keepProfile && options.profileDir === undefined) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
	}
}

const requestId = (n = 1) => `123e4567-e89b-42d3-a456-426614174${String(n).padStart(3, "0")}`;
const prepareBody = (overrides = {}) => ({
	epoch: "PLACEHOLDER",
	policyVersion: HOST_SETTINGS_V2_POLICY_VERSION,
	requestId: requestId(1),
	ns: "aten-notes",
	expectedRevision: 7,
	channel: "mutate",
	ops: [{ op: "set", fieldId: "PLACEHOLDER" }],
	...overrides,
});
const auditRecords = async (profileDir) => {
	try {
		const parsed = JSON.parse(await readFile(settingsAuditPath(profileDir), "utf8"));
		return parsed.records ?? [];
	} catch { return []; }
};
const capsAndView = async (call, ns) => {
	const caps = await call("/host-settings/v2/capabilities", { method: "GET" });
	const desc = await call(`/host-settings/v2/describe?ns=${encodeURIComponent(ns)}`, { method: "GET" });
	return { caps: caps.body, view: desc.body.view };
};
const fieldOf = (view, pathText) => {
	const visit = (fields) => {
		for (const field of fields ?? []) {
			if ((field.path ?? []).join(".") === pathText) return field;
			const nested = visit(field.children);
			if (nested) return nested;
		}
		return undefined;
	};
	return visit(view?.fields);
};

test("能力握手：CAS+writable+策略+审计齐备才开 scalarWrite；缺任一 fail-closed（不退回无 revision update）", async () => {
	await withHarness({}, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		assert.equal(caps.ok, true);
		assert.equal(caps.contractVersion, 2);
		assert.equal(caps.policyVersion, HOST_SETTINGS_V2_POLICY_VERSION);
		assert.equal(caps.features.dynamicRead, true);
		assert.equal(caps.features.scalarWrite, true);
		assert.equal(caps.features.structuredWrite, false);
		assert.equal(caps.features.secretWrite, false);
		assert.equal(caps.features.credentialWrite, false);
		assert.equal(caps.features.auditRead, false);
		assert.equal(view.complete, true);
		const title = fieldOf(view, "title");
		assert.equal(title.risk, "sensitive");
		assert.ok(title.riskReasons.includes("thirdPartyUnclassified"));
		assert.equal(title.requiresConfirmation, "strong");
		assert.equal(title.writable, true);
		assert.deepEqual(title.allowedOps, ["set", "unset"]);
	});
	await withHarness({ writable: false }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false);
		assert.equal(caps.reasons.scalarWrite, "settings-not-writable");
	});
	await withHarness({ settings: { describe: () => [thirdPartyRow()], writable: true, mutate(ns, ops) { return Promise.resolve(); } } }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false, "无 expectedRevision 的 mutate 不得开启写");
		assert.equal(caps.reasons.scalarWrite, "mutate-cas-unverified");
	});
	await withHarness({ settings: { describe: () => [thirdPartyRow()], writable: true, async mutate(ns, ops, expectedRevision) { return [ns, ops, expectedRevision]; } } }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false, "仅参数个数/同名但无 CAS 实现的 mutate 仍不可信");
	});
	await withHarness({ profileContext: false }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false);
		assert.equal(caps.reasons.scalarWrite, "audit-unavailable");
		const desc = (await call("/host-settings/v2/describe?ns=aten-notes", { method: "GET" })).body.view;
		assert.equal(fieldOf(desc, "title").writable, false);
		assert.deepEqual(fieldOf(desc, "title").allowedOps, []);
	});
});

test("prepare：仅预检意图（不含值、不写配置/不写审计），票据绑定上下文/revision/有序字段与动作", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const count = fieldOf(view, "count");
		const body = prepareBody({
			epoch: caps.epoch,
			ops: [{ op: "set", fieldId: title.fieldId }, { op: "unset", fieldId: count.fieldId }],
		});
		const prepared = await call("/host-settings/v2/prepare", { body });
		assert.equal(prepared.status, 200);
		assert.equal(prepared.body.ok, true);
		assert.equal(prepared.body.contractVersion, 2);
		assert.equal(typeof prepared.body.ticket, "string");
		assert.ok(prepared.body.ticket.length >= 32);
		assert.equal(prepared.body.requiredConfirmation, "strong");
		assert.equal(prepared.body.revision, 7);
		assert.ok(Array.isArray(prepared.body.riskReasons));
		assert.ok(prepared.body.riskReasons.includes("thirdPartyUnclassified"));
		assert.ok(Date.parse(prepared.body.expiresAt) > Date.now());
		assert.equal(settings.mutateCalls.length, 0, "prepare 不调用 mutate");
		assert.deepEqual(await auditRecords(profileDir), [], "prepare 不算变更，不写审计");
		// prepare 不得携带值（严格信封：set 仅 op+fieldId）
		const withValue = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId, value: "x" }] } });
		assert.equal(withValue.status, 400);
		assert.equal(withValue.body.error, "malformed");
		assert.equal(JSON.stringify(prepared.body).includes("old-title"), false);
	});
});

test("mutate 成功：单次 settings.mutate(ns, ops, expectedRevision)，写前 pending 审计、更新值并返回脱敏 view", async () => {
	const seenAtMutate = [];
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const count = fieldOf(view, "count");
		const before = await auditRecords(profileDir);
		settings.beforeMutate = async () => {
			const records = await auditRecords(profileDir);
			seenAtMutate.push(...records);
		};
		const reqBody = prepareBody({
			epoch: caps.epoch,
			ops: [{ op: "set", fieldId: title.fieldId, value: "new-title" }, { op: "set", fieldId: count.fieldId, value: 77 }],
		});
		const prepared = await call("/host-settings/v2/prepare", { body: { ...reqBody, ops: reqBody.ops.map(({ value, ...rest }) => rest) } });
		assert.equal(prepared.status, 200);
		const result = await call("/host-settings/v2/mutate", {
			body: { ...reqBody, ticket: prepared.body.ticket, confirmation: "strong" },
		});
		assert.equal(result.status, 200, JSON.stringify(result.body));
		assert.equal(result.body.ok, true);
		assert.equal(result.body.result, "applied");
		assert.equal(result.body.requestId, reqBody.requestId);
		assert.equal(result.body.revision, 8);
		assert.equal(result.body.view.revision, 8);
		assert.equal(fieldOf(result.body.view, "title").value, "new-title");
		assert.equal(fieldOf(result.body.view, "title").source, "user");
		assert.equal(fieldOf(result.body.view, "count").value, 77);
		assert.equal(settings.mutateCalls.length, 1);
		assert.equal(settings.mutateCalls[0].ns, "aten-notes");
		assert.equal(settings.mutateCalls[0].expectedRevision, 7);
		assert.deepEqual(settings.mutateCalls[0].ops, [
			{ op: "set", path: ["title"], value: "new-title" },
			{ op: "set", path: ["count"], value: 77 },
		]);
		assert.equal(before.length, 0);
		assert.equal(seenAtMutate.length, 1, "调用宿主前必须已持久化 pending 记录");
		assert.equal(seenAtMutate[0].result, "pending");
		assert.deepEqual(seenAtMutate[0].fields, [
			{ pathTemplate: "title", action: "set" },
			{ pathTemplate: "count", action: "set" },
		]);
		assert.equal(seenAtMutate[0].revisionBefore, 7);
		const after = await auditRecords(profileDir);
		assert.equal(after.length, 1);
		assert.equal(after[0].id, seenAtMutate[0].id);
		assert.equal(after[0].result, "applied");
		assert.equal(after[0].revisionAfter, 8);
		assert.equal(after[0].ns, "aten-notes");
		assert.equal(after[0].source, "mobile");
		assert.equal(after[0].requestId, reqBody.requestId);
		const rawAudit = JSON.stringify(after);
		for (const leaked of ["new-title", "old-title", "draft-secret-value", "draft"]) assert.equal(rawAudit.includes(leaked), false, `audit leaked ${leaked}`);
	});
});

test("mutate：unset 恢复继承；嵌套 object 下标量叶可写；非标量/密钥/隐藏/业务对象/专用页拒绝", async () => {
	await withHarness({}, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const unsetBody = prepareBody({ epoch: caps.epoch, ops: [{ op: "unset", fieldId: title.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body: unsetBody });
		assert.equal(prep.status, 200);
		const res = await call("/host-settings/v2/mutate", { body: { ...unsetBody, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200);
		assert.equal(fieldOf(res.body.view, "title").value, "base-title");
		assert.equal(fieldOf(res.body.view, "title").source, "inherited");
		assert.deepEqual(settings.mutateCalls[0].ops, [{ op: "unset", path: ["title"] }]);
	});
	// 嵌套对象叶（webSearch.maxContentChars）
	const nestedRow = () => ({
		ns: "nested-plugin", revision: 2, autoGenerate: false, applies: "live",
		schema: envelope({
			1: { type: "object", meta: {}, dict: { webSearch: 2 } },
			2: { type: "object", meta: {}, dict: { maxContentChars: 3 } },
			3: { type: "number", meta: { min: 0, max: 1000, step: 1 } },
		}, 1),
		value: { webSearch: { maxContentChars: 100 } },
		base: { webSearch: { maxContentChars: 50 } },
		user: {}, secrets: [],
	});
	await withHarness({ rows: [nestedRow()] }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "nested-plugin");
		const max = fieldOf(view, "webSearch.maxContentChars");
		assert.equal(fieldOf(view, "webSearch").writable, false, "容器字段本身不可整体写（T9）");
		assert.equal(max.writable, true);
		assert.ok(max.riskReasons.includes("networkProxy"));
		const body = prepareBody({ epoch: caps.epoch, ns: "nested-plugin", expectedRevision: 2, ops: [{ op: "set", fieldId: max.fieldId, value: 250 }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: max.fieldId }] } });
		assert.equal(prep.status, 200);
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200);
		assert.equal(fieldOf(res.body.view, "webSearch.maxContentChars").value, 250);
	});
	// 专用页 / 桌面页 / 不可写字段
	const blockedRows = () => [
		{
			ns: "llm-custom", revision: 1, autoGenerate: false, applies: "live",
			schema: envelope({ 1: { type: "object", meta: {}, dict: { model: 2 } }, 2: { type: "string", meta: {} } }, 1),
			value: { model: "m" }, base: { model: "b" }, user: {}, secrets: [],
		},
		{
			ns: "web-search-deepseek", revision: 1, autoGenerate: false, applies: "live",
			schema: envelope({ 1: { type: "object", meta: {}, dict: { model: 2 } }, 2: { type: "string", meta: {} } }, 1),
			value: { model: "m" }, base: { model: "b" }, user: {}, secrets: [],
		},
		{
			ns: "secret-plugin", revision: 1, autoGenerate: false, applies: "live",
			schema: envelope({
				1: { type: "object", meta: {}, dict: { model: 2, apiKey: 3, hiddenField: 4, accounts: 5, mapping: 6 } },
				2: { type: "string", meta: {} },
				3: { type: "string", meta: { role: "secret" } },
				4: { type: "string", meta: { hidden: true } },
				5: { type: "object", meta: {}, dict: { x: 2 } },
				6: { type: "dict", meta: {}, inner: 2 },
			}, 1),
			value: { model: "m", apiKey: "sk-leak", hiddenField: "h", accounts: { x: "v" }, mapping: { a: "b" } },
			base: { model: "b", accounts: { x: "v" } }, user: {}, secrets: [{ path: ["apiKey"], set: true }],
		},
	];
	await withHarness({
		rows: blockedRows(),
		llm: { async listConfigurableProviders() { return [{ provider: "custom", settingsNs: "llm-custom" }]; } },
	}, async ({ call, settings }) => {
		for (const ns of ["llm-custom", "web-search-deepseek"]) {
			const { caps, view } = await capsAndView(call, ns);
			assert.equal(view.editor === "dedicated" || view.desktopUi === "known", true);
			for (const field of view.fields) assert.equal(field.writable, false, ns);
			const field = fieldOf(view, "model");
			const body = prepareBody({ epoch: caps.epoch, ns, expectedRevision: 1, ops: [{ op: "set", fieldId: field.fieldId }] });
			const prep = await call("/host-settings/v2/prepare", { body });
			assert.equal(prep.status, 403, JSON.stringify(prep.body));
			assert.equal(prep.body.error, "policy-denied");
		}
		const { caps, view } = await capsAndView(call, "secret-plugin");
		assert.equal(view.complete, false, "含 hidden/business/secret 的命名空间不完整");
		const model = fieldOf(view, "model");
		assert.equal(model.writable, false, "不完整 namespace 禁写");
		const body = prepareBody({ epoch: caps.epoch, ns: "secret-plugin", expectedRevision: 1, ops: [{ op: "set", fieldId: model.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body });
		assert.equal(prep.status, 403);
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("策略与插件身份：已知内置名未证明包归属仍按敏感强化确认；可信内置安全键可 review；未知第三方默认 sensitive", async () => {
	const builtin = builtinRow("opencode-go");
	// 未提供 configEditor → 不能凭 ns 同名视为可信
	await withHarness({ rows: [builtin] }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "opencode-go");
		const model = fieldOf(view, "model");
		assert.equal(model.risk, "sensitive");
		assert.ok(model.riskReasons.includes("packageUnverified"));
		assert.equal(model.requiresConfirmation, "strong");
		assert.equal(model.writable, true);
		const body = prepareBody({ epoch: caps.epoch, ns: "opencode-go", expectedRevision: 3, ops: [{ op: "set", fieldId: model.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body });
		assert.equal(prep.status, 200);
		assert.equal(prep.body.requiredConfirmation, "strong");
	});
	await withHarness({
		rows: [builtin],
		configEditor: { entries: () => [{ options: { id: "opencode-go", name: "@deepseek-ai/dsh-base" } }] },
	}, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "opencode-go");
		const model = fieldOf(view, "model");
		assert.equal(model.risk, "normal");
		assert.equal(model.requiresConfirmation, "normal");
		const body = prepareBody({ epoch: caps.epoch, ns: "opencode-go", expectedRevision: 3, ops: [{ op: "set", fieldId: model.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body });
		assert.equal(prep.status, 200);
		assert.equal(prep.body.requiredConfirmation, "review");
		const res = await call("/host-settings/v2/mutate", { body: { ...body, value: undefined, ops: [{ op: "set", fieldId: model.fieldId, value: "changed" }], ticket: prep.body.ticket, confirmation: "review" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
	});
	// 可信包但字段属于敏感类别（search → networkProxy）仍强化确认
	await withHarness({
		rows: [builtin],
		configEditor: { entries: () => [{ options: { id: "opencode-go", name: "@deepseek-ai/dsh-base" } }] },
	}, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "opencode-go");
		// builtinRow 没有 search 字段；改用第三方 aten-notes 的 search 字段验证类别（已含）
		const third = await withHarness({}, async ({ call: c2 }) => {
			const r = await capsAndView(c2, "aten-notes");
			const search = fieldOf(r.view, "search");
			assert.ok(search.riskReasons.includes("networkProxy"));
			assert.equal(search.requiresConfirmation, "strong");
			return r;
		});
		assert.ok(third.view);
	});
});

test("校验失败整批零写：错类型/越界/step/枚举/字符串超长与非法值 → 422 fieldErrors，无 mutate、审计 validation-failed", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const count = fieldOf(view, "count");
		const enabled = fieldOf(view, "enabled");
		const level = fieldOf(view, "level");
		const cases = [
			{ field: count, value: "not-number", code: "invalid-type" },
			{ field: count, value: 101, code: "out-of-range" },
			{ field: count, value: 2.5, code: "invalid-type" },
			{ field: level, value: "medium", code: "not-in-enum" },
			{ field: enabled, value: "true", code: "invalid-type" },
			{ field: title, value: "a".repeat(600), code: "too-long" },
			{ field: title, value: "https://evil.example/x", code: "invalid-value" },
		];
		for (const [index, item] of cases.entries()) {
			const reqId = requestId(20 + index);
			const goodField = item.field.fieldId === title.fieldId ? count : title;
			const mutateOps = [
				{ op: "set", fieldId: goodField.fieldId, value: goodField.fieldId === title.fieldId ? "ok-value" : 4 },
				{ op: "set", fieldId: item.field.fieldId, value: item.value },
			];
			const requestBody = prepareBody({ epoch: caps.epoch, requestId: reqId, ops: mutateOps });
			const prep = await call("/host-settings/v2/prepare", { body: { ...requestBody, ops: mutateOps.map(({ value, ...rest }) => rest) } });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const res = await call("/host-settings/v2/mutate", { body: { ...requestBody, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(res.status, 422, JSON.stringify(res.body));
			assert.equal(res.body.error, "validation");
			assert.equal(res.body.ok, false);
			assert.ok(res.body.fieldErrors.some((e) => e.fieldId === item.field.fieldId && e.code === item.code), `${item.code}: ${JSON.stringify(res.body.fieldErrors)}`);
		}
		assert.equal(settings.mutateCalls.length, 0, "校验失败不得调用宿主写（整批零写）");
		const records = await auditRecords(profileDir);
		assert.equal(records.length, cases.length);
		assert.equal(records.every((r) => r.result === "validation-failed"), true);
		assert.equal(records.every((r) => r.reasonCode === "validation"), true);
		assert.equal(JSON.stringify(records).includes("not-number"), false);
	});
});

test("409 revision 冲突：预检前/宿主 CAS 均返回最新 revision+脱敏 view，不写旧 fieldId；审计 conflict", async () => {
	// 1) prepare 后外部改动 → mutate 预检 revision mismatch
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, ops: [{ op: "set", fieldId: title.fieldId, value: "stale-write" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		const row = settings.rows.find((r) => r.ns === "aten-notes");
		row.revision = 8;
		row.value.title = "external-edit";
		row.user = { title: "external-edit" };
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "revision-conflict");
		assert.equal(res.body.latestRevision, 8);
		assert.equal(res.body.view.revision, 8);
		assert.equal(fieldOf(res.body.view, "title").value, "external-edit");
		assert.equal(res.body.view.complete, true);
		assert.equal(settings.mutateCalls.length, 0);
		const rec = (await auditRecords(profileDir)).at(-1);
		assert.equal(rec.result, "conflict");
		assert.equal(rec.reasonCode, "revision-conflict");
		assert.equal(rec.revisionBefore, 7);
		assert.equal(rec.revisionAfter, 8);
		assert.equal(JSON.stringify(res.body).includes("stale-write"), false);
	});
	// 2) 锁内 fresh describe 通过但宿主 mutate 自身抛 CAS 冲突
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(2), ops: [{ op: "set", fieldId: title.fieldId, value: "race-write" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		settings.beforeMutate = async (svc) => {
			const row = svc.rows.find((r) => r.ns === "aten-notes");
			row.revision = 9;
			row.value.title = "race-value";
			row.user = { title: "race-value" };
		};
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 409, JSON.stringify(res.body));
		assert.equal(res.body.error, "revision-conflict");
		assert.equal(res.body.latestRevision, 9);
		assert.equal(fieldOf(res.body.view, "title").value, "race-value");
		assert.equal(settings.mutateCalls.length, 1);
		const rec = (await auditRecords(profileDir)).at(-1);
		assert.equal(rec.result, "conflict");
		assert.equal(rec.revisionAfter, 9);
	});
});

test("票据/确认/去重：过期/篡改/错误确认拒绝；同 requestId 同意图重放只回元数据，不同意图 request-reused，执行中 in-progress", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const baseBody = prepareBody({ epoch: caps.epoch, requestId: requestId(1), ops: [{ op: "set", fieldId: title.fieldId, value: "v1" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...baseBody, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		// 错误确认（强确认要求 strong；review 拒绝且不消费票据）
		const badConfirm = await call("/host-settings/v2/mutate", { body: { ...baseBody, ticket: prep.body.ticket, confirmation: "review" } });
		assert.equal(badConfirm.status, 403);
		assert.equal(badConfirm.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 0);
		// 改 requestId 与票据不匹配（新 ID 不得复用旧票据）
		const reused = await call("/host-settings/v2/mutate", { body: { ...baseBody, requestId: requestId(2), ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(reused.status, 403);
		assert.equal(reused.body.error, "confirmation-required");
		// 新 requestId 重新 prepare → 正确提交
		const req2 = prepareBody({ epoch: caps.epoch, requestId: requestId(3), ops: [{ op: "set", fieldId: title.fieldId, value: "v1" }] });
		const prep2 = await call("/host-settings/v2/prepare", { body: { ...req2, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep2.status, 200);
		const ok = await call("/host-settings/v2/mutate", { body: { ...req2, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.equal(settings.mutateCalls.length, 1);
		// 重复同一 requestId + 同意图：不重放旧值视图、不再写；refreshRequired:true
		const replay = await call("/host-settings/v2/mutate", { body: { ...req2, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(replay.status, 200, JSON.stringify(replay.body));
		assert.equal(replay.body.result, "applied");
		assert.equal(replay.body.refreshRequired, true);
		assert.equal(replay.body.view, undefined);
		assert.equal(replay.body.revision, 8);
		assert.equal(settings.mutateCalls.length, 1);
		// 同 requestId 不同意图 → 409 request-reused
		const different = await call("/host-settings/v2/mutate", { body: { ...req2, ops: [{ op: "set", fieldId: title.fieldId, value: "v2" }], ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(different.status, 409);
		assert.equal(different.body.error, "request-reused");
		// 已消费票据 + 新 requestId（修改值与字段后需要重新 prepare）
		const newField = fieldOf(ok.body.view, "title");
		const newReq = prepareBody({ epoch: caps.epoch, requestId: requestId(4), expectedRevision: 8, ops: [{ op: "set", fieldId: newField.fieldId, value: "v3" }] });
		const prep3 = await call("/host-settings/v2/prepare", { body: { ...newReq, ops: [{ op: "set", fieldId: newField.fieldId }] } });
		assert.equal(prep3.status, 200);
		const reuseTicket = await call("/host-settings/v2/mutate", { body: { ...newReq, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(reuseTicket.status, 403);
		assert.equal(reuseTicket.body.error, "confirmation-required");
		// 过期票据（篡改 ticket 随机值）
		const tampered = await call("/host-settings/v2/mutate", { body: { ...newReq, ticket: `x${prep3.body.ticket.slice(1)}`, confirmation: "strong" } });
		assert.equal(tampered.status, 403);
		assert.equal(tampered.body.error, "confirmation-required");
	});
	// 执行中 in-progress：延迟 mutate；并发同 requestId 第二次返回 409 in-progress
	await withHarness({}, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const reqBody = prepareBody({ epoch: caps.epoch, requestId: requestId(30), ops: [{ op: "set", fieldId: title.fieldId, value: "slow" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...reqBody, ops: [{ op: "set", fieldId: title.fieldId }] } });
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		let entered;
		const enteredPromise = new Promise((resolve) => { entered = resolve; });
		settings.beforeMutate = async () => { entered(); await gate; };
		const p1 = call("/host-settings/v2/mutate", { body: { ...reqBody, ticket: prep.body.ticket, confirmation: "strong" } });
		await enteredPromise;
		const p2 = await call("/host-settings/v2/mutate", { body: { ...reqBody, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(p2.status, 409);
		assert.equal(p2.body.error, "in-progress");
		release();
		const r1 = await p1;
		assert.equal(r1.status, 200, JSON.stringify(r1.body));
	});
});

test("确认错误不毒化同 requestId/票据：改正确 confirmation 后仍可提交且只执行一次", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(60), ops: [{ op: "set", fieldId: title.fieldId, value: "retry-confirm" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		const wrong = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "review" } });
		assert.equal(wrong.status, 403);
		assert.equal(wrong.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 0);
		const ok = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.equal(settings.mutateCalls.length, 1);
		const records = await auditRecords(profileDir);
		assert.equal(records.filter((record) => record.result === "rejected").length, 1);
		assert.equal(records.filter((record) => record.result === "applied").length, 1);
	});
});

test("票据 60 秒过期：过期后即使字段/确认正确也拒绝，不调用宿主写且审计 rejected", async () => {
	let clock = Date.parse("2026-12-23T00:00:00.000Z");
	await withHarness({
		runtime: {
			settingsWriteNow: () => clock,
			settingsAuditNow: () => new Date(clock),
		},
	}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(70), ops: [{ op: "set", fieldId: title.fieldId, value: "expired" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		assert.equal(prep.body.expiresAt, "2026-12-23T00:01:00.000Z");
		clock += 60_001;
		const expired = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(expired.status, 403);
		assert.equal(expired.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 0);
		const rec = (await auditRecords(profileDir)).at(-1);
		assert.equal(rec.result, "rejected");
		assert.equal(rec.reasonCode, "confirmation-required");
	});
});

test("策略/专用页/未知字段/结构错误：epoch/schema/root/duplicate/unknown field/policy 拒绝无写", async () => {
	await withHarness({}, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const prepBody = prepareBody({ epoch: caps.epoch, ops: [{ op: "set", fieldId: title.fieldId }] });
		// epoch 错误
		const badEpoch = await call("/host-settings/v2/prepare", { body: { ...prepBody, epoch: "other-epoch" } });
		assert.equal(badEpoch.status, 409);
		assert.equal(badEpoch.body.error, "epoch-changed");
		// policyVersion 错误
		const badPolicy = await call("/host-settings/v2/prepare", { body: { ...prepBody, policyVersion: HOST_SETTINGS_V2_POLICY_VERSION - 1 } });
		assert.equal(badPolicy.status, 409);
		assert.equal(badPolicy.body.error, "schema-changed");
		// 缺 revision / 空 ops / 重复 fieldId / 未知键 / 根覆盖 / 原型键
		const malformedCases = [
			{ ...prepBody, expectedRevision: undefined },
			{ ...prepBody, ops: [] },
			{ ...prepBody, ops: [prepBody.ops[0], prepBody.ops[0]] },
			{ ...prepBody, extra: 1 },
			{ ...prepBody, ops: [{ op: "set", fieldId: "../root" }] },
			{ ...prepBody, ops: [{ op: "set", fieldId: title.fieldId, path: [] }] },
			{ ...prepBody, ops: [{ op: "delete", fieldId: title.fieldId }] },
		];
		for (const body of malformedCases) {
			const res = await call("/host-settings/v2/prepare", { body });
			assert.equal(res.status, 400, JSON.stringify(body));
			assert.equal(res.body.error, "malformed");
		}
		// 未知 fieldId → 422 validation
		const unknown = await call("/host-settings/v2/prepare", { body: { ...prepBody, ops: [{ op: "set", fieldId: "f_deadbeefdeadbeefdeadbeef" }] } });
		assert.equal(unknown.status, 422);
		assert.equal(unknown.body.error, "validation");
		assert.equal(unknown.body.fieldErrors[0].code, "unknown-field");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("未知结果与回读失败：宿主异常 → 503 outcome-unknown(result unknown)，不自动重试；回读失败 → applied+refreshRequired", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(40), ops: [{ op: "set", fieldId: title.fieldId, value: "boom" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		settings.beforeMutate = async () => { throw new Error("host exploded secret-detail"); };
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 503);
		assert.equal(res.body.error, "outcome-unknown");
		assert.equal(res.body.result, "unknown");
		assert.equal(settings.mutateCalls.length, 1, "不得自动重试");
		assert.equal(JSON.stringify(res.body).includes("host exploded"), false);
		const rec = (await auditRecords(profileDir)).at(-1);
		assert.equal(rec.result, "unknown");
		assert.equal(rec.reasonCode, "host-error");
		assert.equal(JSON.stringify(rec).includes("boom"), false);
	});
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(41), ops: [{ op: "set", fieldId: title.fieldId, value: "ok-value" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		settings.afterMutate = async () => {
			// 写成功后的回读失败：下一次 describe（reader 回读）抛错
			settings.describeHooks.push(() => { throw new Error("readback failed"); });
		};
		// 说明：writer 在 mutate 后调用 reader.describe；describeHooks 在 describe 入口 shift 后执行，需确保挂在回读那次
		settings.afterMutate = null;
		let count = 0;
		settings.afterMutate = async () => {
			settings.describe = function describe(options) {
				count += 1;
				if (count === 1) throw new Error("readback failed");
				return structuredClone(this.rows);
			};
		};
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.ok, true);
		assert.equal(res.body.result, "applied");
		assert.equal(res.body.refreshRequired, true);
		assert.equal(res.body.view, undefined);
		const rec = (await auditRecords(profileDir)).at(-1);
		assert.equal(rec.result, "applied");
	});
});

test("审计：不可用关闭写；写前失败不调用 mutate；终态失败保留 pending 且不伪报未执行；已生效写不因回读一致才算成功", async () => {
	// 审计不可用（profileContext 缺失）→ prepare/mutate 503 audit-unavailable 且不调用 mutate
	await withHarness({ profileContext: false }, async ({ call, settings }) => {
		const res = await call("/host-settings/v2/prepare", { body: prepareBody({ epoch: "e", ops: [{ op: "set", fieldId: "f_000000000000000000000000" }] }) });
		assert.equal(res.status, 503);
		assert.equal(res.body.error, "audit-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 写入前审计损坏 → begin 失败，不调用 mutate，并关闭后续写
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(50), ops: [{ op: "set", fieldId: title.fieldId, value: "x" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		await writeFile(settingsAuditPath(profileDir), "{broken", "utf8");
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 503);
		assert.equal(res.body.error, "audit-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
		const caps2 = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps2.features.scalarWrite, false);
	});
	// 写入成功后审计终态落盘失败：保留 pending、关闭后续写、响应 result:applied 不伪报未执行
	const keepProfile = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-audit-terminal-"));
	try {
		await withHarness({ profileDir: keepProfile, keepProfile: true }, async ({ call, settings, profileDir }) => {
			const { caps, view } = await capsAndView(call, "aten-notes");
			const title = fieldOf(view, "title");
			const body = prepareBody({ epoch: caps.epoch, requestId: requestId(51), ops: [{ op: "set", fieldId: title.fieldId, value: "applied-despite-audit-fail" }] });
			const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
			settings.afterMutate = async () => {
				// 用锁文件制造终态落盘失败（保留 pending 文件内容）：在 finish 期间锁被占用
				await writeFile(`${settingsAuditPath(profileDir)}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
			};
			const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(res.status, 503, JSON.stringify(res.body));
			assert.equal(res.body.error, "audit-unavailable");
			assert.equal(res.body.result, "applied");
			assert.equal(settings.mutateCalls.length, 1);
			const pendingRaw = JSON.parse(await readFile(settingsAuditPath(profileDir), "utf8"));
			assert.equal(pendingRaw.records.some((r) => r.result === "pending"), true, "终态失败必须保留 pending");
			assert.equal(pendingRaw.records.some((r) => r.result === "applied"), false);
			const caps2 = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
			assert.equal(caps2.features.scalarWrite, false, "审计异常后关闭后续写");
			await rm(`${settingsAuditPath(profileDir)}.lock`, { force: true });
		});
	} finally {
		await rm(keepProfile, { recursive: true, force: true }).catch(() => {});
	}
});

test("路由传输/限流/鉴权：POST only、显式 token、Cookie-only 401、非 JSON 415、超限 413、20 次/分 429", async () => {
	await withHarness({}, async ({ call }) => {
		for (const path of ["/host-settings/v2/prepare", "/host-settings/v2/mutate"]) {
			const get = await call(path, { method: "GET" });
			assert.equal(get.status, 405);
			assert.equal(get.body.contractVersion, 2);
			assert.equal(get.body.error, "method-not-allowed");
			const cookieOnly = await call(path, { method: "POST", headers: { "x-mobile-token": "", cookie: `dsh_mobile_token=${TOKEN}` }, body: {} });
			assert.equal(cookieOnly.status, 401);
			assert.equal(cookieOnly.body.error, "auth-required");
			const notJson = await call(path, { method: "POST", headers: { "content-type": "text/plain" }, rawBody: "{}" });
			assert.equal(notJson.status, 415);
			assert.equal(notJson.body.error, "not-json");
			const badJson = await call(path, { method: "POST", rawBody: "{not-json" });
			assert.equal(badJson.status, 400);
			assert.equal(badJson.body.error, "malformed");
			const tooBig = await call(path, { method: "POST", rawBody: JSON.stringify({ pad: "x".repeat(70000) }) });
			assert.equal(tooBig.status, 413);
			assert.equal(tooBig.body.error, "too-large");
		}
		// 写频率桶：prepare 每来源 20/min（其余路径上不消耗 prepare 桶）
		let last;
		for (let i = 0; i < 21; i += 1) {
			last = await call("/host-settings/v2/prepare", { body: { epoch: "not-current", policyVersion: 4, requestId: requestId(100 + i), ns: "aten-notes", expectedRevision: 7, channel: "mutate", ops: [{ op: "set", fieldId: "f_000000000000000000000000" }] } });
		}
		assert.equal(last.status, 429);
		assert.equal(last.body.error, "rate-limited");
		assert.equal(last.headers["retry-after"], "60");
		const caps = await call("/host-settings/v2/capabilities", { method: "GET" });
		assert.equal(caps.status, 200);
	});
});

test("审计存储单元：留存 500/90 天、pending 重启标 unknown、文件权限 0700/0600、额外值不落盘", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-audit-unit-"));
	try {
		const profile = join(root, "profile");
		await mkdir(profile, { recursive: true });
		const dir = join(profile, "mobile-remote", "settings-audit");
		await mkdir(dir, { recursive: true });
		const file = settingsAuditPath(profile);
		const nowMs = Date.now();
		const records = [];
		for (let i = 0; i < 501; i += 1) {
			records.push({
				id: `id-${i}`, at: new Date(nowMs - (501 - i) * 1000).toISOString(), source: "mobile",
				ns: "aten-notes", fields: [{ pathTemplate: "title", action: "set" }], result: "applied", requestId: requestId(i + 1000),
			});
		}
		records.push({
			id: "old", at: new Date(nowMs - 91 * 24 * 60 * 60 * 1000).toISOString(), source: "mobile",
			ns: "aten-notes", fields: [{ pathTemplate: "title", action: "set" }], result: "applied", requestId: requestId(3000),
		});
		records.push({
			id: "pending-old", at: new Date(nowMs - 5 * 60 * 1000).toISOString(), source: "mobile",
			ns: "aten-notes", fields: [{ pathTemplate: "title", action: "set" }], result: "pending", requestId: requestId(3001),
		});
		await writeFile(file, JSON.stringify({ version: 1, records }), { encoding: "utf8", mode: 0o600 });
		const store = createHostSettingsAuditStore({ profileDir: profile, now: () => nowMs });
		assert.equal(store.status().available, true);
		const st = await stat(file);
		assert.equal(st.mode & 0o777, 0o600);
		const dirSt = await stat(dir);
		assert.equal(dirSt.mode & 0o777, 0o700);
		const parsed = JSON.parse(await readFile(file, "utf8"));
		assert.equal(parsed.records.length, SETTINGS_AUDIT_RETENTION.maxRecords);
		assert.equal(parsed.records.some((r) => r.id === "old"), false, "90 天前记录移除");
		assert.equal(parsed.records.some((r) => r.id === "id-0"), false, "超出 500 条的最旧记录移除");
		assert.equal(parsed.records.some((r) => r.id === "id-500"), true);
		const pending = parsed.records.find((r) => r.id === "pending-old");
		assert.equal(pending.result, "unknown");
		assert.equal(pending.reasonCode, "process-restart");
		// 额外 value/draft 字段不落盘；begin→finish 原子更新
		const begun = store.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], revisionBefore: 1, requestId: requestId(4000), source: "mobile" });
		const rec = store.finish(begun.id, { result: "applied", revisionAfter: 2, value: "SHOULD-NOT-STORE" });
		assert.equal(rec.result, "applied");
		const raw = await readFile(file, "utf8");
		assert.equal(raw.includes("SHOULD-NOT-STORE"), false);
		assert.equal(raw.includes('"value"'), false);
		assert.equal(raw.includes('"draft"'), false);
	} finally {
		await rm(root, { recursive: true, force: true }).catch(() => {});
	}
});
