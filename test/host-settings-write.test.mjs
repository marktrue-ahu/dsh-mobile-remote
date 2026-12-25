// #231 / #246（T8）：宿主设置 v2 标量写入、CAS、策略、prepare 票据与审计写入。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdtemp, rm, writeFile, readFile, stat, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import {
	createHostSettingsAuditStore,
	SETTINGS_AUDIT_RETENTION,
	settingsAuditPath,
} from "../lib/settings/host-settings-audit.js";
import { HOST_SETTINGS_V2_POLICY_VERSION } from "../lib/settings/host-settings-v2.js";
import {
	KNOWN_DSH_SETTINGS_FORMS_FINGERPRINTS,
	HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY,
	matchTrustedWritePolicy,
	unwrapCordisOriginal,
	verifySettingsCasContract,
	verifySettingsCasMethodShape,
} from "../lib/settings/host-settings-write.js";

const DSH_FORMS_FIXTURE = JSON.parse(await readFile(
	new URL("./fixtures/dsh-settings-forms-runtime.json", import.meta.url),
	"utf8",
));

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

class SettingsConflictError extends Error {
	constructor(ns, expected, actual) {
		super(`settings conflict for ${ns}: expected ${expected}, actual ${actual}`);
		this.name = "SettingsConflictError";
		this.code = "SETTINGS_CONFLICT";
		this.expected = expected;
		this.actual = actual;
	}
}

class SettingsForms {
	constructor(rows, { writable = true } = {}) {
		this.rows = structuredClone(rows);
		this._writable = writable;
		this.mutateCalls = [];
		this.describeCount = 0;
		this.beforeMutate = null;
		this.afterMutate = null;
		this.describeHooks = [];
		this.ownerContext = {
			configEditor: {
				edit: async (_entry, callback) => callback(),
			},
		};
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
		await this.write(ns, (current, base) => {
			const next = structuredClone(current);
			for (const op of ops) {
				if (op.op === "set") {
					pathSet(next, op.path, op.value);
					pathSet(row.user, op.path, op.value);
				} else {
					pathDelete(row.user, op.path);
					const inherited = pathGet(base, op.path);
					if (inherited.exists) pathSet(next, op.path, inherited.value);
					else pathDelete(next, op.path);
				}
			}
			return next;
		}, expectedRevision, ops.map((op) => op.path));
	}
	async write(ns, change, expected, paths = []) {
		const row = this.rows.find((item) => item.ns === ns);
		if (!row) throw new Error(`missing entry ${ns}`);
		const self = this;
		await this.ownerContext.configEditor.edit(null, async () => {
			const descriptor = { get revision() { return self._conflictRevision ?? row.revision; } };
			if (expected !== void 0 && descriptor.revision !== expected) throw new SettingsConflictError(ns, expected, descriptor.revision);
			const next = change(structuredClone(row.value), structuredClone(row.base), null);
			row.value = next;
			row.revision += 1;
			if (this.afterMutate) await this.afterMutate(this, { ns, paths, expected });
		});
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
	const effectDisposers = [];
	provided.set("settings", settings);
	if (options.profileContext !== false) {
		provided.set("profileContext", {
			name: "web",
			dir: profileDir,
			...(Array.isArray(options.startedBundles) ? { startedBundles: options.startedBundles } : {}),
		});
	}
	if (options.llm === null) {
		// 显式声明 llm 缺失（写路径应 fail-closed）
	} else if (options.llm !== undefined) {
		provided.set("llm", options.llm);
	} else {
		provided.set("llm", { async listConfigurableProviders() { return []; } });
	}
	if (options.configEditor !== undefined) provided.set("configEditor", options.configEditor);
	if (options.credentials !== undefined) provided.set("credentials", options.credentials);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43130, register(spec) { routes.push(spec); return () => {}; } },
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
	const runtime = { ...(options.runtime ?? {}) };
	if (options.attestation !== false && runtime.settingsWriteAttestation === undefined) {
		// 注意：仅测试夹具默认显式注入可信 attestation；真实宿主必须匹配已知 SettingsForms 指纹
		// 或由宿主在核验已安装契约后显式注入。attestation:false 用于验证未 attestation 的只读/指纹路径。
		runtime.settingsWriteAttestation = "dsh-settings-cas-v1";
	}
	apply(ctx, options.config ?? CONFIG, runtime);
	const dispose = () => {
		for (const disposer of effectDisposers.splice(0).reverse()) {
			try { disposer(); } catch { /* ignore */ }
		}
	};
	const route = routes.find((r) => r.path === "/m/api").handler;
	const call = async (path, { method = "POST", headers = {}, body, rawBody } = {}) => {
		const req = new FakeRequest(`/m/api${path}`, method, { "content-type": "application/json", ...headers });
		if (options.remoteAddress !== undefined) req.socket.remoteAddress = options.remoteAddress;
		if (options.tls === true) req.socket.encrypted = true;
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
		if (options.manageDispose !== false) {
			try { dispose?.(); } catch { /* ignore */ }
		}
		if (!options.keepProfile && options.profileDir === undefined) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
	}
}

const requestId = (n = 1) => `123e4567-e89b-42d3-a456-${String(426614174000 + (Number(n) % 1000)).padStart(12, "0")}`;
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
		assert.equal(caps.features.structuredWrite, true, "T9：structuredWrite 与实际结构化写能力同步");
		assert.equal(caps.features.secretWrite, true, "T10：loopback 安全传输下 secretWrite 可用");
		assert.equal(caps.features.credentialWrite, false, "无 credentials 服务时 credentialWrite 保持 false");
		assert.equal(caps.features.auditRead, true, "T11：审计存储可用时 auditRead 独立为 true");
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
	await withHarness({ attestation: false, settings: { describe: () => [thirdPartyRow()], writable: true, mutate(ns, ops) { return Promise.resolve(); } } }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false, "无 expectedRevision 的 mutate 不得开启写");
		assert.equal(caps.reasons.scalarWrite, "mutate-cas-unverified");
	});
	await withHarness({ attestation: false, settings: { describe: () => [thirdPartyRow()], writable: true, async mutate(ns, ops, expectedRevision) { return [ns, ops, expectedRevision]; } } }, async ({ call }) => {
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
		assert.equal(fieldOf(view, "webSearch").writable, true, "T9 安全子树 object 容器可整体结构化写");
		assert.deepEqual(fieldOf(view, "webSearch").allowedOps, ["set"], "容器只允许 set，不允许 unset");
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
		assert.equal(model.writable, true, "T9：安全字段不因同 namespace 无关 hidden/secret/business 字段连坐");
		assert.deepEqual(model.allowedOps, ["set", "unset"]);
		const body = prepareBody({ epoch: caps.epoch, ns: "secret-plugin", expectedRevision: 1, ops: [{ op: "set", fieldId: model.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const mutRes = await call("/host-settings/v2/mutate", {
			body: { ...body, ops: [{ op: "set", fieldId: model.fieldId, value: "m-new" }], ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(mutRes.status, 200, JSON.stringify(mutRes.body));
		assert.equal(fieldOf(mutRes.body.view, "model").value, "m-new");
		assert.equal(settings.mutateCalls.length, 1);
		assert.deepEqual(settings.mutateCalls[0].ops, [{ op: "set", path: ["model"], value: "m-new" }]);
	});
});

test("策略与插件身份：仅显式可信来源/包/entry/路径/动作映射可降为 normal；同名包前缀与未知第三方默认 sensitive/strong；unset 不走可信映射", async () => {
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
		// 仅 options.name 前缀/同 id 不足以证明：无显式映射 → 仍 sensitive/strong
		assert.equal(model.risk, "sensitive");
		assert.equal(model.requiresConfirmation, "strong");
		assert.ok(model.riskReasons.includes("writeIdentityUnproven"));
		const body = prepareBody({ epoch: caps.epoch, ns: "opencode-go", expectedRevision: 3, ops: [{ op: "set", fieldId: model.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body });
		assert.equal(prep.status, 200);
		assert.equal(prep.body.requiredConfirmation, "strong");
	});
	// 显式映射需要同时匹配 source bundle、具体包、entry、路径模板、动作；缺一不可。
	const rule = HOST_SETTINGS_V2_TRUSTED_WRITE_POLICY.entries.find((item) => item.entryId === "web-search-deepseek");
	assert.ok(rule);
	const baseEntries = [{ options: { id: "web-search-deepseek", name: "@deepseek-ai/dsh-web-search-deepseek" } }];
	const bundlePatch = { insert: [{ id: "web-search-deepseek", name: "@deepseek-ai/dsh-web-search-deepseek" }] };
	const loaded = {
		profile: { layers: [{ packageName: "@deepseek-ai/dsh-base", patches: [bundlePatch] }] },
		index: { entry: (id) => id === "web-search-deepseek" ? { type: "embedded", index: 0, key: "insert" } : { type: "file" } },
	};
	const baseMatch = { ns: "web-search-deepseek", path: ["model"], action: "set", entries: baseEntries, startedBundles: ["@deepseek-ai/dsh-base"], loaded };
	assert.ok(matchTrustedWritePolicy(baseMatch));
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, startedBundles: [] }), null, "缺可信来源 bundle");
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, entries: [{ options: { id: "web-search-deepseek", name: "@deepseek-ai/dsh-fake" } }] }), null, "包名不符");
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, path: ["apiKeyEnv"] }), null, "路径模板不符");
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, action: "unset" }), null, "unset/恢复继承永远不走可信映射");
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, startedBundles: ["@marktrue/evil-bundle"] }), null);
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, loaded: null }), null, "无 entry 来源证明不得可信");
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, loaded: { profile: loaded.profile } }), null, "缺 PatchIndex 归属不得回退扫描 insert");
	assert.equal(matchTrustedWritePolicy({
		...baseMatch,
		loaded: { ...loaded, index: { entry: () => null } },
	}), null, "index.entry 为空归属不得可信");
	assert.equal(matchTrustedWritePolicy({
		...baseMatch,
		loaded: { ...loaded, index: { entry: () => ({ type: "patch", index: 0 }) } },
	}), null, "非 embedded insert 归属不得可信");
	const metadataOnly = {
		profile: { layers: [{ packageName: "@deepseek-ai/dsh-base", patches: [{ metadata: { insert: [{ id: "web-search-deepseek", name: "@deepseek-ai/dsh-web-search-deepseek" }] } }] }] },
		index: { entry: () => ({ type: "embedded", index: 0, key: "insert" }) },
	};
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, loaded: metadataOnly }), null, "metadata.insert 不是真实 insert 语法");
	const nonSemanticInsert = {
		profile: { layers: [{ packageName: "@deepseek-ai/dsh-base", patches: [{ insert: ["not-a-row", { id: "other", name: "x" }] }] }] },
		index: { entry: () => ({ type: "embedded", index: 0, key: "insert" }) },
	};
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, loaded: nonSemanticInsert }), null, "非语义 insert 行不得可信");
	const overriddenByOtherLayer = {
		profile: {
			layers: [
				{ packageName: "@deepseek-ai/dsh-base", patches: [{ insert: [{ id: "web-search-deepseek", name: "@deepseek-ai/dsh-web-search-deepseek" }] }] },
				{ packageName: "@other/bundle", patches: [{ insert: [{ id: "web-search-deepseek", name: "@deepseek-ai/dsh-web-search-deepseek" }] }] },
			],
		},
		index: { entry: () => ({ type: "embedded", index: 1, key: "insert" }) },
	};
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, loaded: overriddenByOtherLayer }), null, "同名覆盖后归属层不符不得可信");
	// 仅出现在 startedBundles、但该 bundle patch 并未 insert 该 entry → 不可信
	const otherBundle = {
		profile: { layers: [{ packageName: "@deepseek-ai/dsh-base", patches: [{ insert: [{ id: "other", name: "@deepseek-ai/dsh-other" }] }] }] },
		index: { entry: () => ({ type: "file" }) },
	};
	assert.equal(matchTrustedWritePolicy({ ...baseMatch, loaded: otherBundle }), null, "无法证明 entry 由该 bundle 提供");
	// 普通第三方敏感类别仍强化确认
	await withHarness({}, async ({ call }) => {
		const r = await capsAndView(call, "aten-notes");
		const search = fieldOf(r.view, "search");
		assert.ok(search.riskReasons.includes("networkProxy"));
		assert.equal(search.requiresConfirmation, "strong");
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
			// 模拟宿主错误携带的 actual(8) 与随后读回 view.revision(9) 不同：
			// 冲突响应必须让 latestRevision 与最新脱敏 view.revision 同源。
			svc._conflictRevision = 8;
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
		const tamperHead = prep3.body.ticket.startsWith("x") ? "y" : "x";
		const tampered = await call("/host-settings/v2/mutate", { body: { ...newReq, ticket: `${tamperHead}${prep3.body.ticket.slice(1)}`, confirmation: "strong" } });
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
			last = await call("/host-settings/v2/prepare", { body: { epoch: "not-current", policyVersion: HOST_SETTINGS_V2_POLICY_VERSION, requestId: requestId(100 + i), ns: "aten-notes", expectedRevision: 7, channel: "mutate", ops: [{ op: "set", fieldId: "f_000000000000000000000000" }] } });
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

const fixtureMethod = (source, name) => new Function(`return ({ ${source} }).${name}`)();

const installSettingsFormsFixtureGlobals = () => {
	const saved = new Map();
	const put = (name, value) => {
		if (!saved.has(name)) saved.set(name, Object.hasOwn(globalThis, name)
			? { had: true, value: globalThis[name] }
			: { had: false });
		globalThis[name] = value;
	};
	put("applyPathOp", (value, op) => {
		const next = structuredClone(value);
		if (op.op === "set") {
			let node = next;
			for (let index = 0; index < op.path.length - 1; index += 1) {
				if (!node || typeof node !== "object") throw new Error("bad path");
				node = node[op.path[index]];
			}
			if (node && typeof node === "object") node[op.path[op.path.length - 1]] = op.value;
		}
		return next;
	});
	put("member", (node, key) => node?.[key]);
	put("volatileForm", (schema) => schema?.form);
	put("isVolatilePath", (_schema, path) => Array.isArray(path) && path.length > 0);
	put("projectForm", (_form, value) => value);
	put("cloneJsonShaped", (value) => structuredClone(value));
	put("isPlainObject", (value) => value !== null && typeof value === "object" && !Array.isArray(value));
	put("mergeLayers", (a, b) => ({ ...a, ...b }));
	put("SettingsConflictError", class SettingsConflictError extends Error {
		constructor(ns, expected, actual) {
			super(`conflict ${ns}`);
			this.name = "SettingsConflictError";
			this.code = "SETTINGS_CONFLICT";
			this.expected = expected;
			this.actual = actual;
		}
	});
	return () => {
		for (const [name, original] of saved.entries()) {
			if (original.had) globalThis[name] = original.value;
			else delete globalThis[name];
		}
	};
};

test("P0/B1 Cordis 代理 + 真实已安装 DSH SettingsForms 形状夹具：真实指纹可用、代理 toString native code 解包后能力握手 scalarWrite=true", async () => {
	assert.equal(DSH_FORMS_FIXTURE.capturedFrom, "@deepseek-ai/dsh-settings@0.3.0-rc.4");
	assert.equal(DSH_FORMS_FIXTURE.mutateSha256, KNOWN_DSH_SETTINGS_FORMS_FINGERPRINTS[0].mutateSha256);
	assert.equal(DSH_FORMS_FIXTURE.writeSha256, KNOWN_DSH_SETTINGS_FORMS_FINGERPRINTS[0].writeSha256);
	assert.equal(verifySettingsCasMethodShape({
		constructorName: DSH_FORMS_FIXTURE.constructorName,
		mutateSource: DSH_FORMS_FIXTURE.mutateSource,
		writeSource: DSH_FORMS_FIXTURE.writeSource,
		mutateLength: DSH_FORMS_FIXTURE.mutateLength,
		writeLength: DSH_FORMS_FIXTURE.writeLength,
	}), true, "真实已安装 DSH SettingsForms 打包产物的完整方法源码指纹必须匹配");
	class SettingsForms extends Service {
		constructor(ctx) {
			super(ctx, "settings");
			this.rows = [thirdPartyRow()];
			this.form = { dict: Object.fromEntries(Object.keys(this.rows[0].value).map((key) => [key, {}])) };
			const row = this.rows[0];
			this.ownerContext = {
				configEditor: {
					entries: () => [{ options: { id: "aten-notes", name: "@fixture/dsh-forms" }, row }],
					edit: async (entry, callback) => {
						const next = callback(structuredClone(entry.row.value), structuredClone(entry.row.base));
						entry.row.value = next;
						entry.row.user = next;
						entry.row.revision += 1;
					},
				},
			};
		}
		get writable() { return true; }
		schema() { return { form: this.form }; }
		describe() { return structuredClone(this.rows); }
	}
	Object.defineProperty(SettingsForms.prototype, "mutate", {
		value: fixtureMethod(DSH_FORMS_FIXTURE.mutateSource, "mutate"),
		writable: true, configurable: true,
	});
	Object.defineProperty(SettingsForms.prototype, "write", {
		value: fixtureMethod(DSH_FORMS_FIXTURE.writeSource, "write"),
		writable: true, configurable: true,
	});
	const root = new Context();
	const raw = new SettingsForms(root);
	const proxy = root.get("settings");
	assert.notEqual(proxy, raw);
	assert.ok(String(proxy.mutate).includes("[native code]"), "代理上的方法源码为 native code，不能直接哈希");
	assert.equal(unwrapCordisOriginal(proxy), raw);
	assert.equal(verifySettingsCasContract(proxy), true);
	const restoreGlobals = installSettingsFormsFixtureGlobals();
	try {
		await withHarness({ settings: proxy, attestation: false }, async ({ call, profileDir }) => {
			const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
			assert.equal(caps.features.scalarWrite, true, JSON.stringify(caps.reasons));
			const view = (await call("/host-settings/v2/describe?ns=aten-notes", { method: "GET" })).body.view;
			const title = fieldOf(view, "title");
			assert.equal(title.writable, true);
			const body = prepareBody({ epoch: caps.epoch, requestId: requestId(801), ops: [{ op: "set", fieldId: title.fieldId, value: "fixture-title" }] });
			const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(res.status, 200, JSON.stringify(res.body));
			assert.equal(fieldOf(res.body.view, "title").value, "fixture-title");
			const records = await auditRecords(profileDir);
			assert.equal(records.at(-1).result, "applied");
			assert.equal(records.at(-1).reasonCode, undefined);
		});
	} finally {
		restoreGlobals();
	}
});

test("B1 CAS 指纹 fail-closed 与 attestation 正向：未知实现/打包格式变化只读；显式 attestation 可完成 prepare→mutate 集成", async () => {
	// 1) 打包输出格式变化（仅空白变化）→ 指纹变化 → fail-closed 只读
	const reformattedMutate = DSH_FORMS_FIXTURE.mutateSource.replace(/\n/g, "\n  ");
	class SettingsForms extends Service {
		constructor(ctx) {
			super(ctx, "settings");
			this.rows = [thirdPartyRow()];
		}
		get writable() { return true; }
		describe() { return structuredClone(this.rows); }
	}
	Object.defineProperty(SettingsForms.prototype, "mutate", {
		value: fixtureMethod(reformattedMutate, "mutate"),
		writable: true, configurable: true,
	});
	Object.defineProperty(SettingsForms.prototype, "write", {
		value: fixtureMethod(DSH_FORMS_FIXTURE.writeSource, "write"),
		writable: true, configurable: true,
	});
	const root = new Context();
	const raw = new SettingsForms(root);
	const proxy = root.get("settings");
	assert.equal(verifySettingsCasContract(proxy), false, "打包输出格式变化必须 fail-closed");
	await withHarness({ settings: proxy, attestation: false }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false);
		assert.equal(caps.reasons.scalarWrite, "mutate-cas-unverified");
	});
	// 2) 关键字/签名伪造实现（未 attestation）只读
	class FakeForms {
		get writable() { return true; }
		describe() { return [thirdPartyRow()]; }
		async mutate(ns, ops, expectedRevision) { this.write(ns, ops, expectedRevision); }
		async write(ns, ops, expected) { return [ns, ops, expected]; }
	}
	await withHarness({ settings: new FakeForms(), attestation: false }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false);
		assert.equal(caps.reasons.scalarWrite, "mutate-cas-unverified");
	});
	// 3) 显式可信 attestation（宿主核验安装包后注入）→ 正向完整 prepare→mutate 集成
	const rows = [thirdPartyRow()];
	const plain = {
		get writable() { return true; },
		describe() { return structuredClone(rows); },
		async mutate(ns, ops, expectedRevision) {
			const target = rows.find((item) => item.ns === ns);
			if (!target) throw Object.assign(new Error("missing"), { code: "NO_ENTRY" });
			if (target.revision !== expectedRevision) throw Object.assign(new Error("conflict"), { name: "SettingsConflictError", code: "SETTINGS_CONFLICT", actual: target.revision });
			for (const op of ops) {
				if (op.op === "set") {
					pathSet(target.value, op.path, op.value);
					pathSet(target.user, op.path, op.value);
				}
			}
			target.revision += 1;
		},
	};
	await withHarness({ settings: plain, attestation: true }, async ({ call, profileDir }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, true, JSON.stringify(caps.reasons));
		const view = (await call("/host-settings/v2/describe?ns=aten-notes", { method: "GET" })).body.view;
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(809), ops: [{ op: "set", fieldId: title.fieldId, value: "attested-title" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(fieldOf(res.body.view, "title").value, "attested-title");
		const records = await auditRecords(profileDir);
		assert.equal(records.at(-1).result, "applied");
	});
});

test("B1 attestation 绑定具体实例：服务热替换后重新验证失败只读（不沿用旧实例 attestation）", async () => {
	const rows1 = [thirdPartyRow()];
	const rows2 = [thirdPartyRow()];
	const service1 = {
		get writable() { return true; },
		describe() { return structuredClone(rows1); },
		async mutate(ns, ops, expectedRevision) { rows1[0].revision = expectedRevision + 1; },
	};
	const service2 = {
		get writable() { return true; },
		describe() { return structuredClone(rows2); },
		async mutate(ns, ops, expectedRevision) { rows2[0].revision = expectedRevision + 1; },
	};
	const boundAttestation = { contract: "dsh-settings-cas-v1", service: service1 };
	await withHarness({
		settings: service1,
		attestation: false,
		runtime: { settingsWriteAttestation: boundAttestation },
	}, async ({ call, ctx }) => {
		const before = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(before.features.scalarWrite, true, JSON.stringify(before.reasons));
		ctx.provide("settings", service2);
		const after = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(after.features.scalarWrite, false, "服务热替换后旧 attestation 不得继续放行");
		assert.equal(after.reasons.scalarWrite, "mutate-cas-unverified");
	});
});

test("P1 性能：10 字段 describe 每请求仅 1 次 editor.load/entries；prepare/mutate 各自最多 1 次；不跨请求缓存；模拟真实 profile 加载耗时的性能断言", async () => {
	const keys = ["title", "displayName", "label", "name", "value", "text", "note", "mode", "level", "language"];
	const perfRow = () => ({
		ns: "scale-plugin",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "object", meta: {}, dict: Object.fromEntries(keys.map((key) => [key, 1])) },
		}, 2),
		value: Object.fromEntries(keys.map((key) => [key, "ok"])),
		base: {},
		user: {},
		secrets: [],
	});
	let entriesCalls = 0;
	let loadCalls = 0;
	const slowLoad = () => {
		loadCalls += 1;
		// 模拟实测 150ms 级真实 profile 全量磁盘重载；10 字段若逐字段加载将 ≥1.5s。
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
		return null;
	};
	const configEditor = {
		entries: () => {
			entriesCalls += 1;
			return [{ options: { id: "scale-plugin", name: "@test/scale" } }];
		},
		load: slowLoad,
	};
	await withHarness({ rows: [perfRow()], configEditor }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, true);
		const startedAt = Date.now();
		const describe1 = await call("/host-settings/v2/describe?ns=scale-plugin", { method: "GET" });
		const elapsed = Date.now() - startedAt;
		assert.equal(describe1.status, 200);
		assert.equal(describe1.body.view.fields.length, 10);
		assert.equal(loadCalls, 1, "10 字段 describe 只能加载一次 editor.load()");
		assert.equal(entriesCalls, 1, "10 字段 describe 只能读取一次 editor.entries()");
		assert.ok(elapsed < 1000, `单次请求应仅一次 150ms 级加载，实际 ${elapsed}ms`);
		// 下一次请求重新采样（不跨请求持久缓存）
		const describe2 = await call("/host-settings/v2/describe?ns=scale-plugin", { method: "GET" });
		assert.equal(describe2.status, 200);
		assert.equal(loadCalls, 2);
		assert.equal(entriesCalls, 2);
		const view = describe2.body.view;
		const title = fieldOf(view, "title");
		const reqBody = prepareBody({
			epoch: caps.epoch,
			requestId: requestId(860),
			ns: "scale-plugin",
			expectedRevision: 1,
			ops: [{ op: "set", fieldId: title.fieldId, value: "next" }],
		});
		const prep = await call("/host-settings/v2/prepare", { body: { ...reqBody, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.equal(loadCalls, 3, "prepare 与 describe 各自每请求最多 1 次加载");
		assert.equal(entriesCalls, 3);
		const res = await call("/host-settings/v2/mutate", {
			body: { ...reqBody, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(loadCalls, 4, "mutate 在锁内与回读共用同一快照（仅 1 次加载）");
		assert.equal(entriesCalls, 4);
	});
});

test("P1 写入校验与读擦除同源：sk-/长令牌/连接串等 422 invalid-value 整批零写；合法字符串写入后 complete 且后续仍可写", async () => {
	await withHarness({}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const badValues = [
			{ value: "sk-live-1234567890abcdef", code: "invalid-value" },
			{ value: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", code: "invalid-value" },
			{ value: "A".repeat(40), code: "invalid-value" },
			{ value: "Server=db;Password=secret;", code: "invalid-value" },
			{ value: "https://evil.example/x", code: "invalid-value" },
			{ value: "/etc/passwd", code: "invalid-value" },
			{ value: "API_KEY_ENV", code: "invalid-value" },
			{ value: "bad\u0000value", code: "invalid-value" },
			{ value: "line1\nline2", code: "invalid-value" },
			{ value: "ab ".repeat(170) + "abc", code: "too-long" },
			{ value: "  " + "ab ".repeat(170) + "abc  ", code: "too-long" },
		];
		for (const [index, item] of badValues.entries()) {
			const body = prepareBody({
				epoch: caps.epoch,
				requestId: requestId(500 + index),
				ops: [{ op: "set", fieldId: title.fieldId, value: item.value }],
			});
			const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
			assert.equal(prep.status, 200);
			const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(res.status, 422, `${item.value}: ${JSON.stringify(res.body)}`);
			assert.equal(res.body.error, "validation");
			assert.ok(res.body.fieldErrors.some((error) => error.fieldId === title.fieldId && error.code === item.code), JSON.stringify(res.body));
		}
		assert.equal(settings.mutateCalls.length, 0, "与读擦除不同源的写入必须整批零写");
		const refused = await auditRecords(profileDir);
		assert.equal(refused.every((record) => record.result === "validation-failed"), true);
		assert.equal(JSON.stringify(refused).includes("sk-live"), false);
		assert.equal(JSON.stringify(refused).includes("Password=secret"), false);
		// 合法普通字符串：trim 规范化后写入，describe 仍 complete 且字段仍可写
		const goodBody = prepareBody({
			epoch: caps.epoch,
			requestId: requestId(520),
			ops: [{ op: "set", fieldId: title.fieldId, value: "  hello world  " }],
		});
		const prepGood = await call("/host-settings/v2/prepare", { body: { ...goodBody, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prepGood.status, 200);
		const good = await call("/host-settings/v2/mutate", { body: { ...goodBody, ticket: prepGood.body.ticket, confirmation: "strong" } });
		assert.equal(good.status, 200, JSON.stringify(good.body));
		assert.equal(good.body.view.complete, true);
		assert.equal(fieldOf(good.body.view, "title").value, "hello world");
		assert.equal(fieldOf(good.body.view, "title").writable, true);
		// 回读后继续第二次写入，证明 namespace 没被锁死
		const count = fieldOf(good.body.view, "count");
		const secondBody = prepareBody({
			epoch: caps.epoch,
			requestId: requestId(521),
			expectedRevision: good.body.view.revision,
			ops: [{ op: "set", fieldId: count.fieldId, value: 5 }],
		});
		const prep2 = await call("/host-settings/v2/prepare", { body: { ...secondBody, ops: [{ op: "set", fieldId: count.fieldId }] } });
		assert.equal(prep2.status, 200);
		const second = await call("/host-settings/v2/mutate", { body: { ...secondBody, ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(second.status, 200, JSON.stringify(second.body));
		assert.equal(fieldOf(second.body.view, "count").value, 5);
		// 512 字符边界（trim 后 UTF-16 长度）合法；513 已在上面被拒
		const maxString = "ab ".repeat(170) + "ab";
		assert.equal(maxString.length, 512);
		const maxBody = prepareBody({
			epoch: caps.epoch,
			requestId: requestId(530),
			expectedRevision: second.body.view.revision,
			ops: [{ op: "set", fieldId: fieldOf(second.body.view, "title").fieldId, value: `  ${maxString}  ` }],
		});
		const prepMax = await call("/host-settings/v2/prepare", { body: { ...maxBody, ops: [{ op: "set", fieldId: fieldOf(second.body.view, "title").fieldId }] } });
		assert.equal(prepMax.status, 200, JSON.stringify(prepMax.body));
		const maxRes = await call("/host-settings/v2/mutate", { body: { ...maxBody, ticket: prepMax.body.ticket, confirmation: "strong" } });
		assert.equal(maxRes.status, 200, JSON.stringify(maxRes.body));
		assert.equal(fieldOf(maxRes.body.view, "title").value.length, 512);
		assert.equal(maxRes.body.view.complete, true);
		assert.equal(settings.mutateCalls.length, 3);
	});
});

test("P2-1 prepare 拒绝不写审计（含 malformed/415/413/400）；mutate 拒绝写占位元数据；严格 JSON Content-Type 与 UUID requestId", async () => {
	await withHarness({}, async ({ call, profileDir }) => {
		const zero = async () => assert.equal((await auditRecords(profileDir)).length, 0);
		// prepare 各拒绝路径：无审计
		const p415 = await call("/host-settings/v2/prepare", { method: "POST", headers: { "content-type": "text/plain" }, rawBody: "{}" });
		assert.equal(p415.status, 415);
		await zero();
		const noCt = await call("/host-settings/v2/prepare", { method: "POST", headers: { "content-type": undefined }, rawBody: "{}" });
		assert.equal(noCt.status, 415);
		await zero();
		const pBadJson = await call("/host-settings/v2/prepare", { method: "POST", rawBody: "{not-json" });
		assert.equal(pBadJson.status, 400);
		await zero();
		const pTooBig = await call("/host-settings/v2/prepare", { method: "POST", rawBody: JSON.stringify({ pad: "x".repeat(70000) }) });
		assert.equal(pTooBig.status, 413);
		await zero();
		const pMalformed = await call("/host-settings/v2/prepare", { method: "POST", body: { malformed: true } });
		assert.equal(pMalformed.status, 400);
		await zero();
		const badReq = await call("/host-settings/v2/prepare", { method: "POST", body: prepareBody({ requestId: "req-12345678" }) });
		assert.equal(badReq.status, 400, "非 UUID requestId 应拒绝");
		await zero();
		const pGate = await call("/host-settings/v2/prepare", { method: "POST", body: prepareBody({ requestId: requestId(600) }) });
		assert.equal(pGate.status, 409); // epoch mismatch
		await zero();
		// 严格 content-type：application/json-patch+json 不是 application/json
		const patchCt = await call("/host-settings/v2/prepare", { method: "POST", headers: { "content-type": "application/json-patch+json" }, rawBody: "{}" });
		assert.equal(patchCt.status, 415);
		await zero();
		// mutate 拒绝写审计，ns 使用占位 unknown；错误体/审计不包含原始值
		const m415 = await call("/host-settings/v2/mutate", { method: "POST", headers: { "content-type": "text/plain" }, rawBody: "{}" });
		assert.equal(m415.status, 415);
		let records = await auditRecords(profileDir);
		assert.equal(records.length, 1);
		assert.equal(records[0].result, "rejected");
		assert.equal(records[0].reasonCode, "not-json");
		assert.equal(records[0].ns, "unknown");
		const mBad = await call("/host-settings/v2/mutate", { method: "POST", rawBody: "{bad" });
		assert.equal(mBad.status, 400);
		records = await auditRecords(profileDir);
		assert.equal(records.at(-1).reasonCode, "malformed");
		assert.equal(records.at(-1).ns, "unknown");
		const mBig = await call("/host-settings/v2/mutate", { method: "POST", rawBody: JSON.stringify({ pad: "x".repeat(70000), secret: "NO-AUDIT-VALUE" }) });
		assert.equal(mBig.status, 413);
		records = await auditRecords(profileDir);
		assert.equal(records.at(-1).reasonCode, "too-large");
		assert.equal(JSON.stringify(records).includes("NO-AUDIT-VALUE"), false);
		const mMalformed = await call("/host-settings/v2/mutate", { method: "POST", body: { ns: "aten-notes", value: "NO-AUDIT-VALUE", requestId: "invalid" } });
		assert.equal(mMalformed.status, 400);
		records = await auditRecords(profileDir);
		assert.equal(records.at(-1).reasonCode, "malformed");
		assert.equal(records.at(-1).ns, "unknown");
		assert.equal(JSON.stringify(records).includes("NO-AUDIT-VALUE"), false);
	});
});

test("锁内票据过期：同 ns 排队超过 60s 的第二个提交在锁内重新取时被拒，不调用宿主写", async () => {
	let clock = Date.parse("2026-12-23T01:00:00.000Z");
	await withHarness({
		runtime: { settingsWriteNow: () => clock, settingsAuditNow: () => new Date(clock) },
	}, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const count = fieldOf(view, "count");
		const mk = (n, field, value) => {
			const body = prepareBody({ epoch: caps.epoch, requestId: requestId(700 + n), ops: [{ op: "set", fieldId: field.fieldId, value }] });
			return { body, prepBody: { ...body, ops: [{ op: "set", fieldId: field.fieldId }] } };
		};
		const first = mk(0, title, "first-value");
		const second = mk(1, count, 6);
		const prep1 = await call("/host-settings/v2/prepare", { body: first.prepBody });
		const prep2 = await call("/host-settings/v2/prepare", { body: second.prepBody });
		assert.equal(prep1.status, 200);
		assert.equal(prep2.status, 200);
		let enteredResolve;
		const entered = new Promise((resolve) => { enteredResolve = resolve; });
		let gateResolve;
		const gate = new Promise((resolve) => { gateResolve = resolve; });
		// 第一个提交占锁等待后宿主失败（不改变 revision），第二个排队票据在锁内重新取时已过期。
		settings.beforeMutate = async () => { enteredResolve(); await gate; throw new Error("host-fail"); };
		const p1 = call("/host-settings/v2/mutate", { body: { ...first.body, ticket: prep1.body.ticket, confirmation: "strong" } });
		await entered;
		const p2 = call("/host-settings/v2/mutate", { body: { ...second.body, ticket: prep2.body.ticket, confirmation: "strong" } });
		// 第二个请求已排队在 ns 锁上；时间前进 61s 后放行第一个
		await new Promise((resolve) => setTimeout(resolve, 20));
		clock += 61_000;
		gateResolve();
		const r1 = await p1;
		const r2 = await p2;
		assert.equal(r1.status, 503, JSON.stringify(r1.body));
		assert.equal(r2.status, 403, JSON.stringify(r2.body));
		assert.equal(r2.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 1, "锁内过期票据不得调用宿主写");
	});
});

test("策略身份与锁内复核：包/entry 身份变化必须重新 prepare；动态专用页集合在锁内复核拒绝写；unset 强制 sensitive", async () => {
	// 身份变化 → 旧票据 403，重新 prepare 可成功
	let packageName = "pkg-alpha";
	const configEditor = { entries: () => [{ options: { id: "aten-notes", name: packageName } }] };
	await withHarness({ configEditor }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(760), ops: [{ op: "set", fieldId: title.fieldId, value: "identity-value" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		assert.equal(prep.body.requiredConfirmation, "strong");
		assert.ok(prep.body.riskReasons.includes("writeIdentityUnproven"));
		packageName = "pkg-beta";
		const stale = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(stale.status, 403, JSON.stringify(stale.body));
		assert.equal(stale.body.error, "confirmation-required");
		assert.equal(settings.mutateCalls.length, 0);
		const prep2 = await call("/host-settings/v2/prepare", { body: { ...body, requestId: requestId(761), ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep2.status, 200);
		const ok = await call("/host-settings/v2/mutate", { body: { ...body, requestId: requestId(761), ticket: prep2.body.ticket, confirmation: "strong" } });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
	});
	// 动态专用页：prepare 后目录变为 dedicated → 锁内 fresh view 拒绝
	let providers = [];
	await withHarness({ llm: { async listConfigurableProviders() { return providers; } } }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(765), ops: [{ op: "set", fieldId: title.fieldId, value: "dedicated-race" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		providers = [{ provider: "custom", settingsNs: "aten-notes" }];
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 403, JSON.stringify(res.body));
		assert.equal(res.body.error, "policy-denied");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// unset：即使普通/可信字段也必须按 sensitive/strong（riskReasons 含 unsetOverride）
	await withHarness({}, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const unsetBody = prepareBody({ epoch: caps.epoch, requestId: requestId(770), ops: [{ op: "unset", fieldId: title.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body: unsetBody });
		assert.equal(prep.status, 200);
		assert.equal(prep.body.requiredConfirmation, "strong");
		assert.ok(prep.body.riskReasons.includes("unsetOverride"));
	});
});

test("审计并发/持久化 fail-closed：另一实例 pending 不被改 unknown；文件消失不当空存储；保留不淘汰 pending；死 pid 锁可恢复；cleanup 清理 90 天", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-audit-concurrency-"));
	try {
		const profile = join(root, "profile");
		await mkdir(profile, { recursive: true });
		const file = settingsAuditPath(profile);
		let clock = Date.parse("2026-12-23T02:00:00.000Z");
		const storeA = createHostSettingsAuditStore({ profileDir: profile, now: () => clock });
		assert.equal(storeA.status().available, true);
		const pendingA = storeA.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(780), source: "mobile" });
		// 同进程另一实例：A 仍在执行（owner 活跃），不得把 A 的 pending 改 unknown
		const storeB = createHostSettingsAuditStore({ profileDir: profile, now: () => clock });
		assert.equal(storeB.status().available, true);
		let parsed = JSON.parse(await readFile(file, "utf8"));
		assert.equal(parsed.records.find((r) => r.id === pendingA.id).result, "pending");
		// 补齐更多终态记录触发留存：pending 不得被 500 条上限淘汰
		for (let i = 0; i < 501; i += 1) storeA.record({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], result: "applied", requestId: requestId(i) });
		parsed = JSON.parse(await readFile(file, "utf8"));
		assert.equal(parsed.records.some((r) => r.id === pendingA.id && r.result === "pending"), true, "pending 不得被留存淘汰");
		assert.ok(parsed.records.length <= SETTINGS_AUDIT_RETENTION.maxRecords);
		// 死 pid 锁恢复：崩溃遗留锁可安全清理并继续写
		await writeFile(`${file}.lock`, JSON.stringify({ pid: 99999999, token: "dead-lock-token", at: Date.now() }), "utf8");
		const done = storeA.record({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], result: "applied", requestId: requestId(790) });
		assert.ok(done.id);
		assert.equal(await stat(`${file}.lock`).then(() => true, () => false), false, "死锁已清理");
		// 每日 cleanup：90 天前记录清理，pending 保留
		const pending2 = storeA.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(791), source: "mobile" });
		clock += 91 * 24 * 60 * 60 * 1000;
		const cleanupStart = Date.now();
		storeA.cleanup();
		assert.ok(Date.now() - cleanupStart >= 0);
		parsed = JSON.parse(await readFile(file, "utf8"));
		assert.equal(parsed.records.some((r) => r.id === done.id), false, "90 天前终态被清理");
		assert.equal(parsed.records.some((r) => r.id === pending2.id && r.result === "pending"), true, "pending 在 90 天后仍保留");
		// 文件消失 → 不能当空存储重建，直接关闭写
		storeA.finish(pending2.id, { result: "applied" });
		const beforeStatus = storeA.status().available;
		assert.equal(beforeStatus, true);
		await rm(file, { force: true });
		assert.throws(() => storeA.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(792), source: "mobile" }));
		assert.equal(storeA.status().available, false);
	} finally {
		await rm(root, { recursive: true, force: true }).catch(() => {});
	}
});

test("B2 可信映射正向：bundle insert 证明 action-cards→@deepseek-ai/dsh-web-app，set 为 normal/review 成功，unset 强制 strong；无 insert 证明仍 strong", async () => {
	const actionCardsRow = () => ({
		ns: "action-cards",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: envelope({
			1: { type: "boolean", meta: { title: "启用" } },
			2: { type: "object", meta: {}, dict: { enabled: 1 } },
		}, 2),
		value: { enabled: true },
		base: { enabled: true },
		user: {},
		secrets: [],
	});
	const bundlePatch = { insert: [{ id: "action-cards", name: "@deepseek-ai/dsh-action-cards" }] };
	const loadedWithInsert = {
		profile: { layers: [{ packageName: "@deepseek-ai/dsh-web-app", patches: [bundlePatch] }] },
		index: { entry: (id) => id === "action-cards" ? { type: "embedded", index: 0, key: "insert" } : { type: "file" } },
	};
	await withHarness({
		rows: [actionCardsRow()],
		configEditor: {
			entries: () => [{ options: { id: "action-cards", name: "@deepseek-ai/dsh-action-cards" } }],
			load: () => loadedWithInsert,
		},
		startedBundles: ["@deepseek-ai/dsh-web-app"],
	}, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "action-cards");
		const enabled = fieldOf(view, "enabled");
		assert.equal(enabled.risk, "normal");
		assert.equal(enabled.requiresConfirmation, "normal");
		assert.ok(!enabled.riskReasons.includes("writeIdentityUnproven"));
		const body = prepareBody({
			epoch: caps.epoch,
			ns: "action-cards",
			expectedRevision: 1,
			requestId: requestId(820),
			ops: [{ op: "set", fieldId: enabled.fieldId, value: false }],
		});
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: enabled.fieldId }] } });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.equal(prep.body.requiredConfirmation, "review");
		const res = await call("/host-settings/v2/mutate", {
			body: { ...body, ticket: prep.body.ticket, confirmation: "review" },
		});
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(fieldOf(res.body.view, "enabled").value, false);
		const records = await auditRecords(profileDir);
		assert.equal(records.at(-1).result, "applied");
		// unset/恢复继承：即使可信映射字段也强制 strong + unsetOverride
		const enabledAfter = fieldOf(res.body.view, "enabled");
		const unsetBody = prepareBody({
			epoch: caps.epoch,
			ns: "action-cards",
			expectedRevision: 2,
			requestId: requestId(821),
			ops: [{ op: "unset", fieldId: enabledAfter.fieldId }],
		});
		const prepUnset = await call("/host-settings/v2/prepare", { body: unsetBody });
		assert.equal(prepUnset.status, 200, JSON.stringify(prepUnset.body));
		assert.equal(prepUnset.body.requiredConfirmation, "strong");
		assert.ok(prepUnset.body.riskReasons.includes("unsetOverride"));
		const unsetRes = await call("/host-settings/v2/mutate", {
			body: { ...unsetBody, ticket: prepUnset.body.ticket, confirmation: "strong" },
		});
		assert.equal(unsetRes.status, 200, JSON.stringify(unsetRes.body));
		assert.equal(fieldOf(unsetRes.body.view, "enabled").value, true);
		assert.equal(settings.mutateCalls.length, 2);
	});
	// 仅 startedBundles 有 web-app 但该 bundle patch 未 insert entry → 不可信
	const loadedSpoof = {
		profile: { layers: [{ packageName: "@deepseek-ai/dsh-web-app", patches: [{ insert: [{ id: "other", name: "@deepseek-ai/dsh-other" }] }] }] },
		index: { entry: () => ({ type: "file" }) },
	};
	await withHarness({
		rows: [actionCardsRow()],
		configEditor: {
			entries: () => [{ options: { id: "action-cards", name: "@deepseek-ai/dsh-action-cards" } }],
			load: () => loadedSpoof,
		},
		startedBundles: ["@deepseek-ai/dsh-web-app"],
	}, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "action-cards");
		const enabled = fieldOf(view, "enabled");
		assert.equal(enabled.risk, "sensitive");
		assert.equal(enabled.requiresConfirmation, "strong");
		assert.ok(enabled.riskReasons.includes("writeIdentityUnproven"));
		const body = prepareBody({ epoch: caps.epoch, ns: "action-cards", expectedRevision: 1, ops: [{ op: "set", fieldId: enabled.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body });
		assert.equal(prep.status, 200);
		assert.equal(prep.body.requiredConfirmation, "strong");
	});
});

test("P2-1 动态专用页目录 fail-closed：llm 缺失/抛错/非数组→503；prepare 后锁内目录抛错/新增 ns 不得沿用锁外集合适用写入", async () => {
	const validBody = () => prepareBody({
		requestId: requestId(830),
		expectedRevision: 7,
		ops: [{ op: "set", fieldId: "f_placeholder" }],
	});
	// llm 缺失
	await withHarness({ llm: null }, async ({ call, settings, profileDir }) => {
		const prep = await call("/host-settings/v2/prepare", { body: validBody() });
		assert.equal(prep.status, 503, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "capability-unavailable");
		assert.equal((await auditRecords(profileDir)).length, 0, "prepare 目录不可用不写审计");
		const mut = await call("/host-settings/v2/mutate", {
			body: {
				...validBody(),
				ops: [{ op: "set", fieldId: "f_placeholder", value: "x" }],
				ticket: "ticket-x",
				confirmation: "strong",
			},
		});
		assert.equal(mut.status, 503, JSON.stringify(mut.body));
		assert.equal(mut.body.error, "capability-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
		const rec = (await auditRecords(profileDir)).at(-1);
		assert.equal(rec.result, "rejected");
		assert.equal(rec.ns, "unknown");
	});
	// llm 抛错 / 非数组
	const mutateBodyWith = (requestIdValue) => ({
		...validBody(),
		requestId: requestIdValue,
		ops: [{ op: "set", fieldId: "f_placeholder", value: "x" }],
		ticket: "ticket-x",
		confirmation: "strong",
	});
	await withHarness({ llm: { async listConfigurableProviders() { throw new Error("llm dir down"); } } }, async ({ call, settings }) => {
		const prep = await call("/host-settings/v2/prepare", { body: validBody() });
		assert.equal(prep.status, 503);
		assert.equal(prep.body.error, "capability-unavailable");
		const mut = await call("/host-settings/v2/mutate", { body: mutateBodyWith(requestId(833)) });
		assert.equal(mut.status, 503, JSON.stringify(mut.body));
		assert.equal(mut.body.error, "capability-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	await withHarness({ llm: { async listConfigurableProviders() { return { not: "array" }; } } }, async ({ call, settings }) => {
		const prep = await call("/host-settings/v2/prepare", { body: validBody() });
		assert.equal(prep.status, 503);
		const mut = await call("/host-settings/v2/mutate", { body: mutateBodyWith(requestId(834)) });
		assert.equal(mut.status, 503, JSON.stringify(mut.body));
		assert.equal(mut.body.error, "capability-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
	// prepare 时目录 ok([])，mutate 路由第一次 ok([])、锁内第二次抛错 → 503，不能沿用旧空集合
	let prepared = false;
	let mutateResolveCalls = 0;
	await withHarness({
		llm: {
			async listConfigurableProviders() {
				if (!prepared) return [];
				mutateResolveCalls += 1;
				if (mutateResolveCalls === 1) return [];
				throw new Error("lock resolve failed");
			},
		},
	}, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(831), ops: [{ op: "set", fieldId: title.fieldId, value: "must-not-write" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		prepared = true;
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 503, JSON.stringify(res.body));
		assert.equal(res.body.error, "capability-unavailable");
		assert.equal(settings.mutateCalls.length, 0, "锁内专用页目录不可用不得写");
	});
	// prepare 后目录正常解析且新增专用 ns → 锁内 view 拒写 403
	let providers = [];
	await withHarness({ llm: { async listConfigurableProviders() { return providers; } } }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: caps.epoch, requestId: requestId(832), ops: [{ op: "set", fieldId: title.fieldId, value: "dedicated-race" }] });
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
		assert.equal(prep.status, 200);
		providers = [{ provider: "custom", settingsNs: "aten-notes" }];
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 403, JSON.stringify(res.body));
		assert.equal(res.body.error, "policy-denied");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("审计 P2-2/P2-3：A/B 交替写入接受原子替换不误判 inode；close 后旧 pending 可被新实例标 unknown；外来活锁不删除", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-audit-ownership-"));
	try {
		const profile = join(root, "profile");
		await mkdir(profile, { recursive: true });
		let clock = Date.parse("2026-12-23T03:00:00.000Z");
		const storeA = createHostSettingsAuditStore({ profileDir: profile, now: () => clock });
		const storeB = createHostSettingsAuditStore({ profileDir: profile, now: () => clock });
		assert.equal(storeA.status().available, true);
		assert.equal(storeB.status().available, true);
		// A insert pending → B 以新 inode 终态替换 → A 再写 → B 再 begin → A finish：交替不误判 identity-changed
		const aPending = storeA.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(840), source: "mobile" });
		const bDone = storeB.record({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], result: "applied", requestId: requestId(841) });
		const aFinish = storeB.finish(aPending.id, { result: "applied" });
		assert.equal(aFinish.result, "applied");
		const aRecord = storeA.record({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], result: "applied", requestId: requestId(842) });
		const bPending = storeB.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(843), source: "mobile" });
		const bFinish = storeA.finish(bPending.id, { result: "applied" });
		assert.equal(bFinish.result, "applied");
		assert.ok(aRecord.id && bDone.id);
		assert.equal(storeA.status().available, true);
		assert.equal(storeB.status().available, true);
		// close 移除活跃实例：A 遗留 pending 在同 pid 新实例 init 时应标 unknown(process-restart)
		const closedPending = storeB.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(844), source: "mobile" });
		storeB.close();
		assert.equal(storeB.status().available, false);
		assert.throws(() => storeB.begin({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(845), source: "mobile" }));
		const storeC = createHostSettingsAuditStore({ profileDir: profile, now: () => clock });
		assert.equal(storeC.status().available, true);
		const parsed = JSON.parse(await readFile(settingsAuditPath(profile), "utf8"));
		const recovered = parsed.records.find((record) => record.id === closedPending.id);
		assert.equal(recovered.result, "unknown");
		assert.equal(recovered.reasonCode, "process-restart");
		// 外来活锁：超时失败关闭写，但绝不删除他人的锁
		const foreignLock = `${settingsAuditPath(profile)}.lock`;
		await writeFile(foreignLock, JSON.stringify({ pid: process.pid, token: "foreign-token-alive", at: Date.now() }), "utf8");
		const storeD = createHostSettingsAuditStore({ profileDir: profile, now: () => clock, lockWaitMs: 80 });
		assert.throws(() => storeD.record({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], result: "applied", requestId: requestId(846) }));
		assert.equal(await readFile(foreignLock, "utf8").then((text) => JSON.parse(text).token), "foreign-token-alive");
		assert.equal(storeD.status().available, false);
		storeA.close();
		storeC.close();
		await rm(foreignLock, { force: true });
	} finally {
		await rm(root, { recursive: true, force: true }).catch(() => {});
	}
});

test("B3 审计身份/fsync/锁回收：权限变化、目录 dev/ino 变化、目录 fsync 失败均关闭写；stale rename 发现非原锁时恢复且绝不删除他人锁", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-audit-b3-"));
	const entry = (n) => ({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(850 + n), source: "mobile" });
	try {
		// 1) 文件权限变化 → 关闭写
		const p1 = join(root, "p1");
		await mkdir(p1, { recursive: true });
		const s1 = createHostSettingsAuditStore({ profileDir: p1 });
		assert.equal(s1.status().available, true);
		const f1 = settingsAuditPath(p1);
		await chmod(f1, 0o644);
		assert.throws(() => s1.record({ ...entry(1), result: "applied" }));
		assert.equal(s1.status().available, false);
		// 2) 目录被替换（dev/ino 变化）→ 关闭写
		const p2 = join(root, "p2");
		await mkdir(p2, { recursive: true });
		const s2 = createHostSettingsAuditStore({ profileDir: p2 });
		assert.equal(s2.status().available, true);
		const base2 = join(p2, "mobile-remote", "settings-audit");
		fs.renameSync(base2, `${base2}.old`);
		fs.mkdirSync(base2, { mode: 0o700 });
		assert.throws(() => s2.record({ ...entry(2), result: "applied" }));
		assert.equal(s2.status().available, false);
		// 3) 目录 fsync 失败 → 写失败并关闭写
		const p3 = join(root, "p3");
		await mkdir(p3, { recursive: true });
		const s3 = createHostSettingsAuditStore({ profileDir: p3 });
		assert.equal(s3.status().available, true);
		const base3 = join(p3, "mobile-remote", "settings-audit");
		const originalOpen = fs.openSync;
		const originalFsync = fs.fsyncSync;
		let dirFd = null;
		fs.openSync = function patchedOpen(path, flags, ...rest) {
			const fd = originalOpen.call(this, path, flags, ...rest);
			if (String(path) === base3 && flags === "r") dirFd = fd;
			return fd;
		};
		fs.fsyncSync = function patchedFsync(fd) {
			if (dirFd !== null && fd === dirFd) throw new Error("directory fsync failed");
			return originalFsync.call(this, fd);
		};
		try {
			assert.throws(() => s3.begin(entry(3)));
			assert.equal(s3.status().available, false);
		} finally {
			fs.openSync = originalOpen;
			fs.fsyncSync = originalFsync;
		}
		// 4) stale 锁 rename 竞争：发现移走的不是观察到的死锁时恢复，不删除他人的活锁
		const p4 = join(root, "p4");
		await mkdir(p4, { recursive: true });
		const s4 = createHostSettingsAuditStore({ profileDir: p4, lockWaitMs: 80 });
		assert.equal(s4.status().available, true);
		const lockPath = `${settingsAuditPath(p4)}.lock`;
		await writeFile(lockPath, JSON.stringify({ pid: 99999999, token: "dead-owner", at: Date.now() }), "utf8");
		const originalRename = fs.renameSync;
		let injected = false;
		fs.renameSync = function patchedRename(from, to) {
			if (!injected && from === lockPath && String(to).includes(".stale.")) {
				injected = true;
				// 模拟在我们观察到旧锁后、rename 前，别人刚建立了新锁并写入同一路径
				fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "new-live-owner", at: Date.now() }), "utf8");
			}
			return originalRename.call(this, from, to);
		};
		try {
			assert.throws(() => s4.record({ ...entry(4), result: "applied" }));
		} finally {
			fs.renameSync = originalRename;
		}
		assert.equal(injected, true);
		const liveLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
		assert.equal(liveLock.token, "new-live-owner", "发现不是原锁时必须恢复，不得删除他人新锁");
		assert.equal(s4.status().available, false);
		await rm(lockPath, { force: true });
		// 5) 恢复窗口内出现**新 inode 新锁**：linkSync 恢复必须 EEXIST 失败且绝不覆盖/删除新锁
		const p5 = join(root, "p5");
		await mkdir(p5, { recursive: true });
		const s5 = createHostSettingsAuditStore({ profileDir: p5, lockWaitMs: 100 });
		assert.equal(s5.status().available, true);
		const lock5 = `${settingsAuditPath(p5)}.lock`;
		await writeFile(lock5, JSON.stringify({ pid: 99999999, token: "dead-owner-5", at: Date.now() }), "utf8");
		const originalRename5 = fs.renameSync;
		let injected5 = false;
		let staleOut = null;
		fs.renameSync = function patchedRename5(from, to) {
			if (!injected5 && from === lock5 && String(to).includes(".stale.")) {
				injected5 = true;
				staleOut = to;
				const b1Tmp = `${lock5}.b1tmp`;
				fs.writeFileSync(b1Tmp, JSON.stringify({ pid: process.pid, token: "owner-b1", at: Date.now() }), "utf8");
				originalRename5.call(this, b1Tmp, lock5);
				originalRename5.call(this, lock5, to); // 移走的是被替换的 B1（非观察到死锁）
				const b2Tmp = `${lock5}.b2tmp`;
				fs.writeFileSync(b2Tmp, JSON.stringify({ pid: process.pid, token: "owner-b2", at: Date.now() }), "utf8");
				originalRename5.call(this, b2Tmp, lock5); // 恢复窗口内出现新 inode 新锁 B2
				return;
			}
			return originalRename5.call(this, from, to);
		};
		let newLockIdentity;
		try {
			assert.throws(() => s5.record({ ...entry(5), result: "applied" }));
			newLockIdentity = fs.lstatSync(lock5);
		} finally {
			fs.renameSync = originalRename5;
		}
		assert.equal(injected5, true);
		assert.ok(staleOut);
		const currentLock = JSON.parse(fs.readFileSync(lock5, "utf8"));
		const currentStat = fs.lstatSync(lock5);
		assert.equal(currentLock.token, "owner-b2", "恢复窗口内创建的新锁内容不得被覆盖");
		assert.equal(currentStat.dev, newLockIdentity.dev);
		assert.equal(currentStat.ino, newLockIdentity.ino, "新锁 inode 必须保持不变");
		assert.equal(fs.existsSync(staleOut), true, "错移的锁保留隔离，不得删除");
		await rm(lock5, { force: true });
		await rm(staleOut, { force: true });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("B3 锁创建失败安全清理、释放所有权校验、slice(-0) pending 留存边界与 dispose 后新实例恢复 pending", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-audit-lock-extra-"));
	const entry = (n) => ({ ns: "aten-notes", fields: [{ path: "title", action: "set" }], requestId: requestId(900 + n), source: "mobile" });
	try {
		// 1) 创建锁写入/fsync 失败：清理自己刚创建的锁
		const p1 = join(root, "p1");
		await mkdir(p1, { recursive: true });
		const s1 = createHostSettingsAuditStore({ profileDir: p1 });
		assert.equal(s1.status().available, true);
		const lock1 = `${settingsAuditPath(p1)}.lock`;
		const originalOpen = fs.openSync;
		const originalFsync = fs.fsyncSync;
		let createdLockFd = null;
		fs.openSync = function patchedOpen(path, flags, ...rest) {
			const fd = originalOpen.call(this, path, flags, ...rest);
			if (String(path) === lock1 && flags === "wx") createdLockFd = fd;
			return fd;
		};
		fs.fsyncSync = function patchedFsync(fd) {
			if (createdLockFd !== null && fd === createdLockFd) throw new Error("lock fsync failed");
			return originalFsync.call(this, fd);
		};
		try {
			assert.throws(() => s1.record({ ...entry(1), result: "applied" }));
		} finally {
			fs.openSync = originalOpen;
			fs.fsyncSync = originalFsync;
		}
		assert.equal(fs.existsSync(lock1), false, "创建锁写入/fsync 失败必须清理自己刚创建的锁");
		assert.equal(s1.status().available, false);
		// 2) 释放所有权：操作期间锁被他人替换（新 inode/token）→ release 不得删除他人锁
		const p2 = join(root, "p2");
		await mkdir(p2, { recursive: true });
		const s2 = createHostSettingsAuditStore({ profileDir: p2 });
		const file2 = settingsAuditPath(p2);
		const lock2 = `${file2}.lock`;
		assert.equal(fs.existsSync(lock2), false);
		const originalRename = fs.renameSync;
		let injected = false;
		fs.renameSync = function patchedRename(from, to) {
			if (!injected && to === file2) {
				injected = true;
				const foreignTmp = `${lock2}.foreign`;
				fs.writeFileSync(foreignTmp, JSON.stringify({ pid: process.pid, token: "foreign-release-owner", at: Date.now() }), "utf8");
				originalRename.call(this, foreignTmp, lock2);
			}
			return originalRename.call(this, from, to);
		};
		try {
			const rec = s2.record({ ...entry(2), result: "applied" });
			assert.ok(rec.id);
		} finally {
			fs.renameSync = originalRename;
		}
		assert.equal(injected, true);
		assert.equal(fs.existsSync(lock2), true, "释放时发现锁不属于自己不得删除");
		assert.equal(JSON.parse(fs.readFileSync(lock2, "utf8")).token, "foreign-release-owner");
		s2.close();
		await rm(lock2, { force: true });
		// 正常释放会删除自己的锁
		const p3 = join(root, "p3");
		await mkdir(p3, { recursive: true });
		const s3 = createHostSettingsAuditStore({ profileDir: p3 });
		s3.record({ ...entry(3), result: "applied" });
		assert.equal(fs.existsSync(`${settingsAuditPath(p3)}.lock`), false);
		s3.close();
		// 3) slice(-0)：500 pending 已满时不得保留全部终态记录
		const p4 = join(root, "p4");
		await mkdir(p4, { recursive: true });
		const s4 = createHostSettingsAuditStore({ profileDir: p4 });
		for (let i = 0; i < 500; i += 1) s4.begin(entry(i));
		s4.record({ ...entry(501), result: "applied" });
		const parsed4 = JSON.parse(await readFile(settingsAuditPath(p4), "utf8"));
		assert.equal(parsed4.records.length, 500, "pending 满 500 时总留存不得超过 500");
		assert.equal(parsed4.records.every((record) => record.result === "pending"), true);
		assert.equal(parsed4.records.some((record) => record.result === "applied"), false, "slice(-0) 不得保留全部终态");
		s4.close();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
	// 4) 插件 dispose 接线：dispose 关闭审计实例；新插件实例 init 将旧 pending 标 unknown(process-restart)
	const shared = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-dispose-"));
	try {
		await withHarness({ profileDir: shared, keepProfile: true, manageDispose: false }, async ({ call, settings, dispose }) => {
			const { caps, view } = await capsAndView(call, "aten-notes");
			const title = fieldOf(view, "title");
			let enteredResolve;
			const entered = new Promise((resolve) => { enteredResolve = resolve; });
			let gateResolve;
			const gate = new Promise((resolve) => { gateResolve = resolve; });
			settings.beforeMutate = async () => { enteredResolve(); await gate; };
			const body = prepareBody({ epoch: caps.epoch, requestId: requestId(990), ops: [{ op: "set", fieldId: title.fieldId, value: "pending-dispose" }] });
			const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId }] } });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const pendingCall = call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
			await entered;
			dispose();
			gateResolve();
			const res = await pendingCall;
			assert.equal(res.status, 503, JSON.stringify(res.body));
			assert.equal(res.body.error, "audit-unavailable");
			assert.equal(res.body.result, "applied");
			const records = await auditRecords(shared);
			assert.equal(records.some((record) => record.result === "pending" && record.requestId === requestId(990)), true);
		});
		await withHarness({ profileDir: shared, keepProfile: true }, async ({ profileDir }) => {
			const records = await auditRecords(profileDir);
			const recovered = records.find((record) => record.requestId === requestId(990));
			assert.ok(recovered);
			assert.equal(recovered.result, "unknown", "dispose 后新实例 init 必须恢复旧 pending");
			assert.equal(recovered.reasonCode, "process-restart");
		});
	} finally {
		fs.rmSync(shared, { recursive: true, force: true });
	}
});

test("T9 结构化写入：object/array（含嵌套数组与对象数组）完整安全子树可整体 set、增删列表与递归校验；容器 unset/形状错误/越界/额外键整批零写", async () => {
	const schema = envelope({
		1: { type: "string", meta: { title: "标题" } },
		2: { type: "string", meta: { title: "模型" } },
		3: { type: "number", meta: { min: 0, max: 1000, step: 1, title: "字符上限" } },
		4: { type: "boolean", meta: { title: "启用" } },
		5: { type: "object", meta: { title: "搜索" }, dict: { maxContentChars: 3, enabled: 4 } },
		6: { type: "array", meta: { title: "标签" }, inner: 1 },
		7: { type: "object", meta: { title: "条目" }, dict: { title: 1, enabled: 4 } },
		8: { type: "array", meta: { title: "条目列表" }, inner: 7 },
		9: { type: "array", meta: { title: "嵌套" }, inner: 6 },
		10: { type: "object", meta: { title: "根" }, dict: {
			webSearch: 5, tags: 6, entries: 8, model: 2, nested: 9,
		} },
	}, 10);
	const complexRow = () => ({
		ns: "third-party-structured",
		revision: 2,
		autoGenerate: false,
		applies: "live",
		schema,
		value: {
			webSearch: { maxContentChars: 100, enabled: true },
			tags: ["a", "b"],
			entries: [{ title: "one", enabled: true }],
			model: "m1",
			nested: [["x", "y"], ["z"]],
		},
		base: {
			webSearch: { maxContentChars: 50, enabled: false },
			tags: ["a"],
			entries: [],
			model: "base-model",
			nested: [],
		},
		user: {},
		secrets: [],
	});
	let reqSeq = 0;
	const setField = async (call, caps, view, pathText, value) => {
		const field = fieldOf(view, pathText);
		assert.ok(field, `missing field ${pathText}`);
		reqSeq += 1;
		const reqBody = prepareBody({
			epoch: caps.epoch,
			ns: "third-party-structured",
			expectedRevision: view.revision,
			requestId: requestId(300 + reqSeq),
			ops: [{ op: "set", fieldId: field.fieldId, value }],
		});
		const prep = await call("/host-settings/v2/prepare", { body: { ...reqBody, ops: [{ op: "set", fieldId: field.fieldId }] } });
		if (prep.status !== 200) return { prep };
		const res = await call("/host-settings/v2/mutate", { body: { ...reqBody, ticket: prep.body.ticket, confirmation: "strong" } });
		return { prep, res };
	};
	await withHarness({ rows: [complexRow()] }, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-structured");
		assert.equal(view.complete, true);
		const webSearch = fieldOf(view, "webSearch");
		const tags = fieldOf(view, "tags");
		const entries = fieldOf(view, "entries");
		const nested = fieldOf(view, "nested");
		for (const container of [webSearch, tags, entries, nested]) {
			assert.equal(container.writable, true, `${container.path.join(".")} 安全子树可整体写`);
			assert.deepEqual(container.allowedOps, ["set"], "容器只允许 set");
			assert.equal(container.requiresConfirmation, "strong");
		}
		assert.equal(tags.item.kind, "string");
		assert.equal(entries.item.kind, "object");
		assert.equal(nested.item.kind, "array");
		assert.equal(nested.item.item.kind, "string");
		assert.equal(fieldOf(view, "webSearch.maxContentChars").writable, true);
		assert.equal(fieldOf(view, "webSearch.enabled").writable, true);
		// 1) object 整体 set（完整键集合）
		const objRes = await setField(call, caps, view, "webSearch", { maxContentChars: 250, enabled: false });
		assert.equal(objRes.res.status, 200, JSON.stringify(objRes.res.body));
		const afterObj = objRes.res.body.view;
		assert.equal(fieldOf(afterObj, "webSearch.maxContentChars").value, 250);
		assert.equal(fieldOf(afterObj, "webSearch.enabled").value, false);
		assert.deepEqual(settings.mutateCalls.at(-1).ops, [
			{ op: "set", path: ["webSearch"], value: { maxContentChars: 250, enabled: false } },
		]);
		// 2) array 列表增删（完整列表一次 set）
		const arrRes = await setField(call, caps, afterObj, "tags", ["c", "a"]);
		assert.equal(arrRes.res.status, 200, JSON.stringify(arrRes.res.body));
		const afterArr = arrRes.res.body.view;
		assert.deepEqual(fieldOf(afterArr, "tags").children.map((child) => child.value), ["c", "a"]);
		assert.deepEqual(settings.mutateCalls.at(-1).ops, [{ op: "set", path: ["tags"], value: ["c", "a"] }]);
		// 3) 对象数组（元素对象递归）新增/删除/修改
		const entriesRes = await setField(call, caps, afterArr, "entries", [
			{ title: "two", enabled: false },
			{ title: "three", enabled: true },
		]);
		assert.equal(entriesRes.res.status, 200, JSON.stringify(entriesRes.res.body));
		const afterEntries = entriesRes.res.body.view;
		assert.equal(fieldOf(afterEntries, "entries.1.title").value, "three");
		assert.equal(fieldOf(afterEntries, "entries.0.enabled").value, false);
		// 4) 嵌套数组递归模板校验
		const nestedRes = await setField(call, caps, afterEntries, "nested", [["x", "y", "z"], []]);
		assert.equal(nestedRes.res.status, 200, JSON.stringify(nestedRes.res.body));
		const afterNested = nestedRes.res.body.view;
		assert.deepEqual(fieldOf(afterNested, "nested.0").children.map((child) => child.value), ["x", "y", "z"]);
		// 5) 标量叶子仍可写（T8 回归）
		const leafRes = await setField(call, caps, afterNested, "model", "m2");
		assert.equal(leafRes.res.status, 200, JSON.stringify(leafRes.res.body));
		let currentView = leafRes.res.body.view;
		assert.equal(fieldOf(currentView, "model").value, "m2");
		// 6) 校验负例：整批零写，不调用宿主 mutate
		const callsBeforeBad = settings.mutateCalls.length;
		const auditBeforeBad = (await auditRecords(profileDir)).length;
		const badCases = [
			["webSearch", { maxContentChars: 10 }, "invalid-value", "object 缺键"],
			["webSearch", { maxContentChars: 10, enabled: true, extra: 1 }, "invalid-value", "object 额外键"],
			["webSearch", { maxContentChars: 9999, enabled: true }, "out-of-range", "嵌套数值越界"],
			["tags", ["a", 1], "invalid-type", "数组元素类型错"],
			["tags", Array.from({ length: 51 }, () => "a"), "too-long", "数组超限"],
			["tags", ["sk-live-1234567890abcdef"], "invalid-value", "数组元素与读擦除同源"],
			["entries", [{ title: "ok" }], "invalid-value", "对象数组元素缺键"],
			["entries", [{ title: "ok", enabled: true, extra: 1 }], "invalid-value", "对象数组元素额外键"],
			["nested", [["ok"], ["bad", 2]], "invalid-type", "嵌套数组元素类型错"],
			["webSearch", "not-object", "invalid-type", "object 类型错"],
			["tags", { a: 1 }, "invalid-type", "array 类型错"],
		];
		for (const [pathText, value, expectedCode, label] of badCases) {
			const bad = await setField(call, caps, currentView, pathText, value);
			assert.equal(bad.res.status, 422, `${label}: ${JSON.stringify(bad.res.body)}`);
			assert.equal(bad.res.body.error, "validation", label);
			assert.ok(bad.res.body.fieldErrors.some((error) => error.code === expectedCode), `${label}: ${JSON.stringify(bad.res.body.fieldErrors)}`);
		}
		assert.equal(settings.mutateCalls.length, callsBeforeBad, "结构化校验失败整批零写");
		const allAudit = await auditRecords(profileDir);
		assert.equal(allAudit.length, auditBeforeBad + badCases.length);
		assert.equal(allAudit.slice(auditBeforeBad).every((record) => record.result === "validation-failed"), true);
		assert.equal(JSON.stringify(allAudit).includes("sk-live"), false);
		assert.equal(JSON.stringify(allAudit).includes("extra"), false);
		// 7) 容器禁止 unset；父容器与子字段同批祖孙重叠拒绝
		const webField = fieldOf(currentView, "webSearch");
		const unsetReq = prepareBody({
			epoch: caps.epoch,
			ns: "third-party-structured",
			expectedRevision: currentView.revision,
			requestId: requestId(350),
			ops: [{ op: "unset", fieldId: webField.fieldId }],
		});
		const unsetPrep = await call("/host-settings/v2/prepare", { body: unsetReq });
		assert.equal(unsetPrep.status, 403, JSON.stringify(unsetPrep.body));
		assert.equal(unsetPrep.body.error, "policy-denied");
		const overlapReq = prepareBody({
			epoch: caps.epoch,
			ns: "third-party-structured",
			expectedRevision: currentView.revision,
			requestId: requestId(351),
			ops: [
				{ op: "set", fieldId: webField.fieldId, value: { maxContentChars: 1, enabled: true } },
				{ op: "set", fieldId: fieldOf(currentView, "webSearch.maxContentChars").fieldId, value: 2 },
			],
		});
		const overlapPrep = await call("/host-settings/v2/prepare", { body: { ...overlapReq, ops: overlapReq.ops.map(({ value, ...rest }) => rest) } });
		assert.equal(overlapPrep.status, 400, JSON.stringify(overlapPrep.body));
	});
});

test("T9 子树安全fail-closed：hidden/secret/额外键/模板不安全时父容器不可整体写；额外键与隐藏值不外泄", async () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "string", meta: { hidden: true } },
		3: { type: "string", meta: { role: "secret" } },
		4: { type: "object", meta: {}, dict: { title: 1, note: 2, value: 3 } },
		5: { type: "array", meta: {}, inner: 4 },
		6: { type: "object", meta: {}, dict: { title: 1, label: 1 } },
		7: { type: "object", meta: {}, dict: { text: 4, entries: 5, items: 6, model: 1, note: 1 } },
	}, 7);
	const unsafeRow = () => ({
		ns: "third-party-structured-unsafe",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema,
		value: {
			text: { title: "safe-title", note: "HIDDEN-LEAK", value: "SECRET-LEAK" },
			entries: [{ title: "ok", note: "HIDDEN-LIST-LEAK", value: "SECRET-LIST-LEAK" }],
			items: { title: "extra-title", unknownExtra: "EXTRA-KEY-LEAK" },
			model: "m",
			note: "leaf",
		},
		base: {},
		user: {},
		secrets: [{ path: ["text", "value"], set: true }],
	});
	await withHarness({ rows: [unsafeRow()] }, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-structured-unsafe");
		assert.equal(view.complete, false, "含 hidden/secret/额外键的命名空间不完整");
		const textObj = fieldOf(view, "text");
		const hiddenList = fieldOf(view, "entries");
		const extraObj = fieldOf(view, "items");
		assert.equal(textObj.writable, false, "含 hidden/secret 子字段的对象不得整体写");
		assert.deepEqual(textObj.allowedOps, []);
		assert.equal(hiddenList.writable, false, "对象数组 item 模板含 hidden/secret 不得整体写");
		assert.equal(extraObj.writable, false, "存在额外键的对象不得整体写");
		assert.equal(extraObj.readable, false);
		assert.equal(extraObj.readOnlyReason, "extra-keys");
		const raw = JSON.stringify(view);
		for (const leak of ["HIDDEN-LEAK", "SECRET-LEAK", "HIDDEN-LIST-LEAK", "SECRET-LIST-LEAK", "EXTRA-KEY-LEAK", "unknownExtra"]) {
			assert.equal(raw.includes(leak), false, `不得泄漏 ${leak}`);
		}
		// prepare 结构化整树 set 被策略拒绝，不调用宿主写
		const reqBody = prepareBody({
			epoch: caps.epoch,
			ns: "third-party-structured-unsafe",
			expectedRevision: 1,
			requestId: requestId(360),
			ops: [{ op: "set", fieldId: textObj.fieldId, value: { title: "overwrite", note: "x", value: "y" } }],
		});
		const prep = await call("/host-settings/v2/prepare", { body: { ...reqBody, ops: [{ op: "set", fieldId: textObj.fieldId }] } });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "policy-denied");
		assert.equal(settings.mutateCalls.length, 0);
		assert.equal((await auditRecords(profileDir)).length, 0, "prepare 拒绝不写审计");
	});
});

test("T9 P1 真实复杂字段：namespace 含 blocked/secret siblings（complete=false）时 WorkBuddy webSearch / Better Sidebar explorerExclude 仍可结构化保存", async () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "boolean", meta: {} },
		3: { type: "number", meta: { min: 0, max: 1000, step: 1 } },
		4: { type: "object", meta: { title: "Web 搜索" }, dict: { maxContentChars: 3, enabled: 2 } },
		5: { type: "array", meta: { title: "浏览排除" }, inner: 1 },
		6: { type: "string", meta: { role: "secret" } },
		7: { type: "string", meta: { hidden: true } },
		8: { type: "array", meta: {}, inner: 10 },
		9: { type: "dict", meta: {}, inner: 1 },
		10: { type: "object", meta: {}, dict: { title: 1 } },
		11: { type: "object", meta: {}, dict: {
			webSearch: 4, explorerExclude: 5, apiKey: 6, hiddenField: 7, accounts: 8, env: 9, model: 1,
		} },
	}, 11);
	const realShapeRow = () => ({
		ns: "third-party-real-complex",
		revision: 3,
		autoGenerate: false,
		applies: "live",
		schema,
		value: {
			webSearch: { maxContentChars: 300, enabled: true },
			explorerExclude: ["node_modules", ".git"],
			apiKey: "SECRET-LEAK",
			hiddenField: "HIDDEN-LEAK",
			accounts: [{ title: "ACCOUNT-LEAK" }],
			env: { PRIVATE_VAR: "ENV-LEAK" },
			model: "m1",
		},
		base: { webSearch: { maxContentChars: 100, enabled: false }, explorerExclude: [], model: "base" },
		user: {},
		secrets: [{ path: ["apiKey"], set: true }],
	});
	await withHarness({ rows: [realShapeRow()] }, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-real-complex");
		assert.equal(view.complete, false, "namespace 含 blocked/secret 字段仍为不完整诊断");
		const webSearch = fieldOf(view, "webSearch");
		const explorerExclude = fieldOf(view, "explorerExclude");
		assert.equal(webSearch.writable, true, "安全子树 complex 字段不因无关 blocked siblings 被连带封死");
		assert.equal(explorerExclude.writable, true, "Better Sidebar explorerExclude 风格数组可写");
		assert.deepEqual(webSearch.allowedOps, ["set"]);
		assert.deepEqual(explorerExclude.allowedOps, ["set"]);
		const raw = JSON.stringify(view);
		for (const leak of ["SECRET-LEAK", "HIDDEN-LEAK", "ACCOUNT-LEAK", "ENV-LEAK", "PRIVATE_VAR"]) {
			assert.equal(raw.includes(leak), false, `不得泄漏 ${leak}`);
		}
		const reqBody = prepareBody({
			epoch: caps.epoch,
			ns: "third-party-real-complex",
			expectedRevision: 3,
			requestId: requestId(870),
			ops: [
				{ op: "set", fieldId: webSearch.fieldId, value: { maxContentChars: 500, enabled: false } },
				{ op: "set", fieldId: explorerExclude.fieldId, value: ["dist", "node_modules"] },
			],
		});
		const prep = await call("/host-settings/v2/prepare", {
			body: { ...reqBody, ops: reqBody.ops.map(({ value, ...rest }) => rest) },
		});
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const res = await call("/host-settings/v2/mutate", {
			body: { ...reqBody, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(fieldOf(res.body.view, "webSearch.maxContentChars").value, 500);
		assert.equal(fieldOf(res.body.view, "webSearch.enabled").value, false);
		assert.deepEqual(fieldOf(res.body.view, "explorerExclude").children.map((child) => child.value), ["dist", "node_modules"]);
		assert.equal(fieldOf(res.body.view, "model").value, "m1");
		assert.equal(settings.mutateCalls.length, 1);
		assert.deepEqual(settings.mutateCalls[0].ops, [
			{ op: "set", path: ["webSearch"], value: { maxContentChars: 500, enabled: false } },
			{ op: "set", path: ["explorerExclude"], value: ["dist", "node_modules"] },
		]);
		const records = await auditRecords(profileDir);
		assert.equal(records.at(-1).result, "applied");
		assert.equal(JSON.stringify(records).includes("node_modules"), false, "审计不得包含数组值");
	});
});

test("T9 B1/B2/B3/B4：数组内成员不可独立写/含秘密兄弟拒绝；嵌套模板约束保留；有效数组长度与成员存在位；写前投影/模板预算 422 零写", async () => {
	// 1) 数组内成员独立 set/unset 拒绝（含秘密兄弟数组成员）
	const memberSchema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "string", meta: {} },
		3: { type: "string", meta: { role: "secret" } },
		4: { type: "object", meta: {}, dict: { title: 1, secretValue: 3 } },
		5: { type: "array", meta: {}, inner: 4 },
		6: { type: "array", meta: {}, inner: 1 },
		7: { type: "object", meta: {}, dict: { entries: 5, tags: 6 } },
	}, 7);
	const memberRow = () => ({
		ns: "third-party-array-members",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: memberSchema,
		value: { entries: [{ title: "one", secretValue: "ARRAY-SECRET-LEAK" }], tags: ["a"] },
		base: {},
		user: {},
		secrets: [{ path: ["entries", "0", "secretValue"], set: true }],
	});
	await withHarness({ rows: [memberRow()] }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "third-party-array-members");
		const entryTitle = fieldOf(view, "entries.0.title");
		const tagItem = fieldOf(view, "tags.0");
		assert.ok(entryTitle && tagItem);
		assert.equal(entryTitle.writable, false, "数组内对象成员不可独立写");
		assert.equal(tagItem.writable, false, "数组内标量成员不可独立写");
		assert.deepEqual(entryTitle.allowedOps, []);
		assert.equal(fieldOf(view, "entries").writable, false, "含 secret 成员的数组不可整体写");
		assert.equal(fieldOf(view, "tags").writable, true, "安全数组整体可写");
		for (const [field, op] of [[tagItem, "set"], [entryTitle, "unset"]]) {
			const body = prepareBody({
				epoch: caps.epoch,
				ns: "third-party-array-members",
				expectedRevision: 1,
				requestId: requestId(880 + (op === "set" ? 0 : 1)),
				ops: [{ op, fieldId: field.fieldId, ...(op === "set" ? { value: "hack" } : {}) }],
			});
			const prepBody = { ...body, ops: body.ops.map(({ value, ...rest }) => rest) };
			const prep = await call("/host-settings/v2/prepare", { body: prepBody });
			assert.equal(prep.status, 403, `${op} ${JSON.stringify(prep.body)}`);
			assert.equal(prep.body.error, "policy-denied");
		}
		assert.equal(settings.mutateCalls.length, 0);
	});
	// 2) 嵌套数组/对象模板保留 min/max 约束并递归校验
	const nestedConstraintSchema = envelope({
		1: { type: "string", meta: { max: 3 } },
		2: { type: "array", meta: { min: 1, max: 2 }, inner: 1 },
		3: { type: "array", meta: {}, inner: 2 },
		4: { type: "object", meta: {}, dict: { title: 1 } },
		5: { type: "array", meta: {}, inner: 4 },
		6: { type: "object", meta: {}, dict: { nested: 3, items: 5 } },
	}, 6);
	const constraintRow = () => ({
		ns: "third-party-nested-constraints",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: nestedConstraintSchema,
		value: { nested: [["a"]], items: [{ title: "ok" }] },
		base: {},
		user: {},
		secrets: [],
	});
	await withHarness({ rows: [constraintRow()] }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "third-party-nested-constraints");
		assert.deepEqual(fieldOf(view, "nested").item.constraints, { minItems: 1, maxItems: 2 });
		assert.equal(fieldOf(view, "nested").item.item.constraints.maxLength, 3);
		const setVal = async (pathText, value, id) => {
			const field = fieldOf(view, pathText);
			const body = prepareBody({
				epoch: caps.epoch, ns: "third-party-nested-constraints", expectedRevision: 1,
				requestId: requestId(id), ops: [{ op: "set", fieldId: field.fieldId, value }],
			});
			const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: field.fieldId }] } });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			return call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		};
		for (const [value, code, id] of [
			[[[]], "too-short", 890],
			[[["a", "b", "c"]], "too-long", 891],
			[[["abcd"]], "too-long", 892],
		]) {
			const res = await setVal("nested", value, id);
			assert.equal(res.status, 422, JSON.stringify(res.body));
			assert.ok(res.body.fieldErrors.some((error) => error.code === code), JSON.stringify(res.body));
		}
		const badObj = await setVal("items", [{ title: "abcd" }], 893);
		assert.equal(badObj.status, 422, JSON.stringify(badObj.body));
		assert.ok(badObj.body.fieldErrors.some((error) => error.code === "too-long"));
		assert.equal(settings.mutateCalls.length, 0, "嵌套约束失败整批零写");
		const ok = await setVal("nested", [["a", "b"], ["c"]], 894);
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.equal(settings.mutateCalls.length, 1);
	});
	// 3) 有效数组长度/成员存在位：只投影 value 有效层，不掺入 base/user 更长层的已删除项
	const layerSchema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "array", meta: {}, inner: 1 },
		3: { type: "object", meta: {}, dict: { tags: 2 } },
	}, 3);
	const layerRow = () => ({
		ns: "third-party-array-layers",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: layerSchema,
		value: { tags: ["a"] },
		base: { tags: ["base-x", "base-y", "base-z"] },
		user: { tags: ["a"] },
		secrets: [],
	});
	await withHarness({ rows: [layerRow()] }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "third-party-array-layers");
		const tags = fieldOf(view, "tags");
		assert.equal(tags.length, 1, "有效长度取 value 层");
		assert.equal(tags.children.length, 1);
		assert.equal(tags.children[0].value, "a");
		assert.equal(tags.children[0].present, true);
		assert.equal(JSON.stringify(view).includes("base-y"), false);
		assert.equal(tags.hasUserOverride, true);
		assert.equal(tags.source, "user");
		const body = prepareBody({
			epoch: caps.epoch, ns: "third-party-array-layers", expectedRevision: 1,
			requestId: requestId(900), ops: [{ op: "set", fieldId: tags.fieldId, value: ["a", "b"] }],
		});
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: tags.fieldId }] } });
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		const after = fieldOf(res.body.view, "tags");
		assert.equal(after.length, 2);
		assert.deepEqual(after.children.map((child) => child.value), ["a", "b"]);
		assert.equal(JSON.stringify(res.body).includes("base-z"), false, "超出有效长度的已删除继承项不得出现在视图");
		assert.deepEqual(settings.mutateCalls[0].ops, [{ op: "set", path: ["tags"], value: ["a", "b"] }]);
	});
	// 4) 写前投影/模板预算：50 项四字段对象超过 namespace 200 字段预算 → 422 零写；39 项边界可写且 describe 不报 too-many-fields
	const budgetSchema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "object", meta: {}, dict: { title: 1, label: 1, value: 1, text: 1 } },
		3: { type: "array", meta: {}, inner: 2 },
		4: { type: "object", meta: {}, dict: { entries: 3, title: 1 } },
	}, 4);
	const budgetRow = () => ({
		ns: "third-party-budget",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: budgetSchema,
		value: { entries: [], title: "t" },
		base: {},
		user: {},
		secrets: [],
	});
	const makeItems = (count) => Array.from({ length: count }, (_, index) => ({
		title: `t${index}`, label: "l", value: "v", text: "x",
	}));
	await withHarness({ rows: [budgetRow()] }, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-budget");
		const entries = fieldOf(view, "entries");
		const reqBody = prepareBody({
			epoch: caps.epoch, ns: "third-party-budget", expectedRevision: 1,
			requestId: requestId(910), ops: [{ op: "set", fieldId: entries.fieldId, value: makeItems(50) }],
		});
		const prep = await call("/host-settings/v2/prepare", { body: { ...reqBody, ops: [{ op: "set", fieldId: entries.fieldId }] } });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const tooMany = await call("/host-settings/v2/mutate", { body: { ...reqBody, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(tooMany.status, 422, JSON.stringify(tooMany.body));
		assert.ok(tooMany.body.fieldErrors.some((error) => error.code === "too-many-fields"), JSON.stringify(tooMany.body));
		assert.equal(settings.mutateCalls.length, 0, "预算超限写前拒绝");
		const auditAfterReject = await auditRecords(profileDir);
		assert.equal(auditAfterReject.at(-1).result, "validation-failed");
		const stillReadable = await call("/host-settings/v2/describe?ns=third-party-budget", { method: "GET" });
		assert.equal(stillReadable.status, 200, "预算拒绝不得污染配置导致 too-many-fields");
		// 40 项四字段对象同样超 200 节点预算
		const fortyBody = prepareBody({
			epoch: caps.epoch, ns: "third-party-budget", expectedRevision: 1,
			requestId: requestId(911), ops: [{ op: "set", fieldId: entries.fieldId, value: makeItems(40) }],
		});
		const prep40 = await call("/host-settings/v2/prepare", { body: { ...fortyBody, ops: [{ op: "set", fieldId: entries.fieldId }] } });
		const tooMany40 = await call("/host-settings/v2/mutate", { body: { ...fortyBody, ticket: prep40.body.ticket, confirmation: "strong" } });
		assert.equal(tooMany40.status, 422, JSON.stringify(tooMany40.body));
		// 39 项四字段对象 = 197 节点 ≤200：可保存且 describe 正常
		const okBody = prepareBody({
			epoch: caps.epoch, ns: "third-party-budget", expectedRevision: 1,
			requestId: requestId(912), ops: [{ op: "set", fieldId: entries.fieldId, value: makeItems(39) }],
		});
		const prep39 = await call("/host-settings/v2/prepare", { body: { ...okBody, ops: [{ op: "set", fieldId: entries.fieldId }] } });
		const ok = await call("/host-settings/v2/mutate", { body: { ...okBody, ticket: prep39.body.ticket, confirmation: "strong" } });
		assert.equal(ok.status, 200, JSON.stringify(ok.body));
		assert.equal(fieldOf(ok.body.view, "entries").children.length, 39);
		const after = await call("/host-settings/v2/describe?ns=third-party-budget", { method: "GET" });
		assert.equal(after.status, 200);
	});
});

test("T9 二轮 B1/B4/源聚合：实际成员脱敏/非法枚举/嵌套不可读使父数组只读；预算按整批最终态顺序无关；容器 source 不靠证据不足猜 inherited；隐藏/密钥/业务对象父容器拒绝", async () => {
	// 1) 模板安全但实际成员不安全 → 父数组只读 403
	const actualSchema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "const", meta: {}, value: "low" },
		3: { type: "const", meta: {}, value: "high" },
		4: { type: "union", meta: {}, list: [2, 3] },
		5: { type: "array", meta: {}, inner: 1 },
		6: { type: "array", meta: {}, inner: 4 },
		7: { type: "object", meta: {}, dict: { title: 1 } },
		8: { type: "array", meta: {}, inner: 7 },
		9: { type: "object", meta: {}, dict: { tags: 5, entries: 6, items: 8, model: 1 } },
	}, 9);
	const actualRow = () => ({
		ns: "third-party-actual-members",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: actualSchema,
		value: {
			tags: ["sk-live-1234567890abcdef"],
			entries: ["bogus-enum-value"],
			items: [{ title: "https://evil.example/secret" }],
			model: "ok",
		},
		base: {},
		user: {},
		secrets: [],
	});
	await withHarness({ rows: [actualRow()] }, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-actual-members");
		assert.equal(view.complete, false);
		for (const pathText of ["tags", "entries", "items"]) {
			const field = fieldOf(view, pathText);
			assert.equal(field.writable, false, `${pathText} 实际成员不安全时父数组必须只读`);
			assert.deepEqual(field.allowedOps, []);
			const body = prepareBody({
				epoch: caps.epoch, ns: "third-party-actual-members", expectedRevision: 1,
				requestId: requestId(920 + pathText.length), ops: [{ op: "set", fieldId: field.fieldId, value: ["x"] }],
			});
			const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: field.fieldId }] } });
			assert.equal(prep.status, 403, `${pathText}: ${JSON.stringify(prep.body)}`);
		}
		assert.equal(fieldOf(view, "model").writable, true, "同 namespace 安全标量仍可写");
		const raw = JSON.stringify(view);
		for (const leak of ["sk-live", "evil.example/secret", "bogus-enum-value"]) {
			assert.equal(raw.includes(leak), false, `不得泄漏 ${leak}`);
		}
		assert.equal(settings.mutateCalls.length, 0);
		assert.equal((await auditRecords(profileDir)).length, 0, "prepare 拒绝不写审计");
	});
	// 2) 预算最终态：A +5/B -5 与 B -5/A +5 结果一致（初始 198 → 最终 198）
	const orderSchema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "object", meta: {}, dict: { title: 1, label: 1, value: 1, text: 1 } },
		3: { type: "array", meta: {}, inner: 2 },
		4: { type: "object", meta: {}, dict: { entries: 3, items: 3, title: 1 } },
	}, 4);
	const makeItems = (count) => Array.from({ length: count }, (_, i) => ({ title: `t${i}`, label: "l", value: "v", text: "x" }));
	const orderRow = () => ({
		ns: "third-party-budget-order",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: orderSchema,
		value: { entries: makeItems(38), items: makeItems(1), title: "t" },
		base: {},
		user: {},
		secrets: [],
	});
	const runOrder = async (call, settings, first) => {
		const { caps, view } = await capsAndView(call, "third-party-budget-order");
		const entries = fieldOf(view, "entries");
		const items = fieldOf(view, "items");
		const opsByKey = {
			entries: { fieldId: entries.fieldId, value: makeItems(39) },
			items: { fieldId: items.fieldId, value: [] },
		};
		const orderedKeys = first === "add" ? ["entries", "items"] : ["items", "entries"];
		const reqBody = prepareBody({
			epoch: caps.epoch, ns: "third-party-budget-order", expectedRevision: 1,
			requestId: requestId(first === "add" ? 931 : 932),
			ops: orderedKeys.map((key) => ({ op: "set", ...opsByKey[key] })),
		});
		const prep = await call("/host-settings/v2/prepare", {
			body: { ...reqBody, ops: orderedKeys.map((key) => ({ op: "set", fieldId: opsByKey[key].fieldId })) },
		});
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		return call("/host-settings/v2/mutate", { body: { ...reqBody, ticket: prep.body.ticket, confirmation: "strong" } });
	};
	for (const first of ["add", "remove"]) {
		await withHarness({ rows: [orderRow()] }, async ({ call, settings }) => {
			const res = await runOrder(call, settings, first);
			assert.equal(res.status, 200, `${first}: ${JSON.stringify(res.body)}`);
			assert.equal(fieldOf(res.body.view, "entries").children.length, 39);
			assert.equal(fieldOf(res.body.view, "items").children.length, 0);
			assert.equal(settings.mutateCalls.length, 1);
		});
	}
	// 3) 容器 source：value-only object/array → unknown；base 路径存在/child inherited → inherited；child user → user
	const sourceSchema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "object", meta: {}, dict: { title: 1 } },
		3: { type: "array", meta: {}, inner: 1 },
		4: { type: "object", meta: {}, dict: { nested: 2, tags: 3 } },
	}, 4);
	await withHarness({ rows: [{
		ns: "third-party-source-value-only",
		revision: 1, autoGenerate: false, applies: "live", schema: sourceSchema,
		value: { nested: { title: "v" }, tags: ["a"] }, base: {}, user: {}, secrets: [],
	}] }, async ({ call }) => {
		const { view } = await capsAndView(call, "third-party-source-value-only");
		for (const pathText of ["nested", "tags"]) {
			const field = fieldOf(view, pathText);
			assert.equal(field.source, "unknown", `${pathText} value-only 不得猜 inherited`);
			assert.equal(field.hasUserOverride, false);
		}
	});
	await withHarness({ rows: [{
		ns: "third-party-source-inherited",
		revision: 1, autoGenerate: false, applies: "live", schema: sourceSchema,
		value: { nested: { title: "v" }, tags: ["a"] }, base: { nested: { title: "b" }, tags: ["a"] }, user: {}, secrets: [],
	}] }, async ({ call }) => {
		const { view } = await capsAndView(call, "third-party-source-inherited");
		assert.equal(fieldOf(view, "nested").source, "inherited");
		assert.equal(fieldOf(view, "tags").source, "inherited");
	});
	await withHarness({ rows: [{
		ns: "third-party-source-child-user",
		revision: 1, autoGenerate: false, applies: "live", schema: sourceSchema,
		value: { nested: { title: "v" }, tags: ["a"] }, base: { nested: { title: "b" }, tags: ["a"] }, user: { nested: { title: "u" } }, secrets: [],
	}] }, async ({ call }) => {
		const { view } = await capsAndView(call, "third-party-source-child-user");
		const obj = fieldOf(view, "nested");
		assert.equal(obj.source, "user");
		assert.equal(obj.hasUserOverride, true);
		assert.equal(fieldOf(view, "nested.title").source, "user");
	});
	// 4) 含隐藏字段/密钥字段/业务对象子树的父容器整体写拒绝（nested children: hidden note / secret value / business accounts）
	const blockedSchema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "string", meta: { hidden: true } },
		3: { type: "string", meta: { role: "secret" } },
		4: { type: "array", meta: {}, inner: 5 },
		5: { type: "object", meta: {}, dict: { title: 1 } },
		6: { type: "object", meta: {}, dict: { title: 1, note: 2, value: 3, accounts: 4 } },
		7: { type: "object", meta: {}, dict: { nested: 6, model: 1 } },
	}, 7);
	const blockedRow = () => ({
		ns: "third-party-parent-blocked",
		revision: 1, autoGenerate: false, applies: "live", schema: blockedSchema,
		value: { nested: { title: "t", note: "HIDDEN-PARENT-LEAK", value: "SECRET-PARENT-LEAK", accounts: [{ title: "BIZ-LEAK" }] }, model: "m" },
		base: {}, user: {},
		secrets: [{ path: ["nested", "value"], set: true }],
	});
	await withHarness({ rows: [blockedRow()] }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "third-party-parent-blocked");
		const nested = fieldOf(view, "nested");
		assert.equal(nested.writable, false, "含 hidden/secret/业务对象子树的父容器只读");
		assert.deepEqual(nested.allowedOps, []);
		const body = prepareBody({
			epoch: caps.epoch, ns: "third-party-parent-blocked", expectedRevision: 1,
			requestId: requestId(940), ops: [{ op: "set", fieldId: nested.fieldId, value: { title: "hack", note: "x", value: "y", accounts: [] } }],
		});
		const prep = await call("/host-settings/v2/prepare", { body: { ...body, ops: [{ op: "set", fieldId: nested.fieldId }] } });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(settings.mutateCalls.length, 0);
		const raw = JSON.stringify(view);
		for (const leak of ["HIDDEN-PARENT-LEAK", "SECRET-PARENT-LEAK", "BIZ-LEAK"]) {
			assert.equal(raw.includes(leak), false);
		}
	});
	// 5) 50 项限制按有效 value 长度：base 更长（51 项）不导致 limit-exceeded
	await withHarness({ rows: [{
		ns: "third-party-limit-effective",
		revision: 1, autoGenerate: false, applies: "live",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "array", meta: {}, inner: 1 },
			3: { type: "object", meta: {}, dict: { tags: 2 } },
		}, 3),
		value: { tags: ["a"] },
		base: { tags: Array.from({ length: 51 }, (_, i) => `b${i}`) },
		user: {}, secrets: [],
	}] }, async ({ call }) => {
		const { view } = await capsAndView(call, "third-party-limit-effective");
		const tags = fieldOf(view, "tags");
		assert.equal(tags.readable, true);
		assert.equal(tags.readOnlyReason === "limit-exceeded", false);
		assert.equal(tags.length, 1);
	});
});

// ── T10 secret / credential-ref 只写替换与清除 ──────────────────────────────

function fakeCredentials({ refs = {}, onSet = null } = {}) {
	const store = new Map(Object.entries(refs).map(([key, value]) => [key, { ...value }]));
	const calls = [];
	const describeCalls = [];
	const service = {
		calls,
		describeCalls,
		store,
		onSet,
		async describe(ref) {
			const key = String(ref);
			describeCalls.push(key);
			const record = store.get(key);
			if (!record) return { configured: false, writable: true };
			return {
				configured: record.configured !== false,
				...(record.source ? { source: record.source } : {}),
				writable: record.writable !== false,
				...(record.masked ? { masked: record.masked } : {}),
			};
		},
		async set(ref, value) {
			const key = String(ref);
			calls.push({ op: "set", ref: key });
			if (typeof value !== "string" || value.length === 0) throw new Error("empty");
			store.set(key, { configured: true, source: "file", writable: true });
			if (typeof service.onSet === "function") await service.onSet(key, value);
		},
		async unset(ref) {
			const key = String(ref);
			calls.push({ op: "unset", ref: key });
			const record = store.get(key);
			if (record && record.source === "file") store.delete(key);
		},
	};
	return service;
}

const secretSchema = () => envelope({
	1: { type: "string", meta: {} },
	2: { type: "string", meta: { role: "secret" } },
	3: { type: "object", meta: {}, dict: { model: 1, apiKey: 2 } },
}, 3);

const secretRow = ({ ns = "third-party-secret", apiKey = "OLD-SECRET-SENTINEL-1", secrets = [{ path: ["apiKey"], set: true }], user } = {}) => ({
	ns,
	revision: 1,
	autoGenerate: false,
	applies: "live",
	schema: secretSchema(),
	value: { model: "m", apiKey },
	base: {},
	user: user ?? { apiKey },
	secrets,
});

const credentialSchema = () => envelope({
	1: { type: "string", meta: {} },
	2: { type: "string", meta: { role: "credential-ref" } },
	3: { type: "string", meta: { role: "credential-ref" } },
	4: { type: "object", meta: {}, dict: { model: 1, searchApiKeyEnv: 2, fetchApiKeyEnv: 3 } },
}, 4);

const credentialRow = ({ ns = "web-deepseek-api", search = "DEEPSEEK_SEARCH_API_KEY", fetch = "DEEPSEEK_FETCH_API_KEY" } = {}) => ({
	ns,
	revision: 1,
	autoGenerate: false,
	applies: "live",
	schema: credentialSchema(),
	value: { model: "m", searchApiKeyEnv: search, fetchApiKeyEnv: fetch },
	base: {},
	user: {},
	// 真实 DSH 0.3.0-rc.4 形状：secrets 侧车不含 credential-ref，状态必须由 credentials.describe 提供。
	secrets: [],
});

const credentialTrustOptions = () => {
	const packageName = "@deepseek-ai/dsh-web-deepseek-api";
	const source = "@deepseek-ai/dsh-base";
	const loaded = {
		profile: { layers: [{ packageName: source, patches: [{ insert: [{ id: "web-deepseek-api", name: packageName }] }] }] },
		index: {
			entry: (id) => id === "web-deepseek-api"
				? { type: "embedded", index: 0, key: "insert" }
				: { type: "file" },
		},
	};
	return {
		startedBundles: [source],
		configEditor: {
			entries: () => [{ options: { id: "web-deepseek-api", name: packageName } }],
			load: () => loaded,
		},
	};
};

const secretHarnessOptions = ({ row = secretRow(), ...extra } = {}) => ({
	rows: [row],
	configEditor: {
		// 真实真实形状：entries() 只返回带 options 的 Loader Entry，不含 row；用户层来自 configuration().override。
		entries: () => [{ options: { id: row.ns, name: "@fixture/dsh-mobile-remote-secret" } }],
		load: () => ({}),
		configuration: () => [{
			entry: { options: { id: row.ns, name: "@fixture/dsh-mobile-remote-secret" } },
			inherited: {},
			override: row.user ?? {},
			inserted: false,
		}],
	},
	...extra,
});

const t10Body = (overrides = {}) => ({
	epoch: "PLACEHOLDER",
	policyVersion: HOST_SETTINGS_V2_POLICY_VERSION,
	requestId: requestId(1001),
	ns: "third-party-secret",
	expectedRevision: 1,
	channel: "secret",
	slot: { op: "set", fieldId: "PLACEHOLDER" },
	...overrides,
});

test("T10 capabilities/transport：默认 loopback 安全通道开启 secretWrite；LAN 明文默认关闭需显式 opt-in，暴露 optedIn/secureTransport/reasons", async () => {
	await withHarness(secretHarnessOptions({ remoteAddress: "192.168.50.20" }), async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.secretWrite, false, "LAN 明文默认关闭 secretWrite");
		assert.equal(caps.features.credentialWrite, false);
		assert.equal(caps.reasons.secretWrite, "insecure-transport");
		assert.equal(caps.reasons.credentialWrite, "insecure-transport");
		assert.deepEqual(caps.secretWrite, { enabled: false, optedIn: false, secureTransport: false, transport: "insecure" });
		const view = (await call("/host-settings/v2/describe?ns=third-party-secret", { method: "GET" })).body.view;
		const apiKey = fieldOf(view, "apiKey");
		assert.equal(apiKey.writable, false);
		assert.deepEqual(apiKey.allowedOps, []);
	});
	await withHarness(secretHarnessOptions({
		remoteAddress: "192.168.50.20",
		runtime: { allowInsecureSecretWrites: true },
	}), async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.secretWrite, true, "显式 opt-in 后 LAN 明文开启 secretWrite");
		assert.equal(caps.secretWrite.optedIn, true);
		assert.equal(caps.secretWrite.secureTransport, false);
		assert.equal(caps.secretWrite.transport, "insecure-opt-in");
		assert.equal(caps.reasons.secretWrite, undefined);
	});
	await withHarness(secretHarnessOptions(), async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.secretWrite, true, "loopback 直接安全通道默认可用");
		assert.deepEqual(caps.secretWrite, { enabled: true, optedIn: false, secureTransport: true, transport: "loopback" });
	});
	await withHarness(secretHarnessOptions({ tls: true }), async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.secretWrite, true);
		assert.equal(caps.secretWrite.secureTransport, true);
		assert.equal(caps.secretWrite.transport, "https");
	});
});

test("T10 config secret：只写 set/unset（CAS mutate 用户层）、空串不代表清除、强确认/独立清除、哨兵不进响应/审计、重复 ID 拒绝、通用 mutate 拒绝", async () => {
	const newSecret = "NEW-SECRET-SENTINEL-9f3a";
	await withHarness(secretHarnessOptions(), async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		assert.equal(view.complete, true);
		const apiKey = fieldOf(view, "apiKey");
		assert.equal(apiKey.role, "secret");
		assert.equal(apiKey.writable, true);
		assert.deepEqual(apiKey.allowedOps, ["set", "unset"]);
		assert.equal(apiKey.risk, "sensitive");
		assert.equal(apiKey.requiresConfirmation, "strong");
		assert.equal(JSON.stringify(view).includes("OLD-SECRET-SENTINEL-1"), false);
		settings.afterMutate = (self, { ns, paths }) => {
			const row = self.rows.find((item) => item.ns === ns);
			if (!row || !paths.some((p) => p.join(".") === "apiKey")) return;
			row.secrets = [{ path: ["apiKey"], set: row.user && Object.hasOwn(row.user, "apiKey") }];
		};
		// 通用 prepare/mutate 不得绕过独立秘密端点
		const genericBody = prepareBody({ epoch: caps.epoch, ns: "third-party-secret", expectedRevision: 1, ops: [{ op: "set", fieldId: apiKey.fieldId }] });
		const generic = await call("/host-settings/v2/prepare", { body: genericBody });
		assert.equal(generic.status, 403, JSON.stringify(generic.body));
		assert.equal(generic.body.error, "policy-denied");
		// 预检 + 强确认替换
		const prepareRequest = t10Body({ requestId: requestId(1004), epoch: caps.epoch, slot: { op: "set", fieldId: apiKey.fieldId } });
		const prep = await call("/host-settings/v2/secret", { body: prepareRequest });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.equal(prep.body.requiredConfirmation, "strong");
		assert.equal(JSON.stringify(prep.body).includes(newSecret), false);
		assert.equal(JSON.stringify(prep.body).includes("OLD-SECRET-SENTINEL-1"), false);
		assert.equal((await auditRecords(profileDir)).length, 0, "prepare 不写审计");
		const reviewAttempt = await call("/host-settings/v2/secret", {
			body: { ...prepareRequest, slot: { op: "set", fieldId: apiKey.fieldId, value: newSecret }, ticket: prep.body.ticket, confirmation: "review" },
		});
		assert.equal(reviewAttempt.status, 403, JSON.stringify(reviewAttempt.body));
		assert.equal(reviewAttempt.body.error, "confirmation-required");
		// review 失败不消费票据，强确认仍可成功
		const setRes = await call("/host-settings/v2/secret", {
			body: { ...prepareRequest, slot: { op: "set", fieldId: apiKey.fieldId, value: newSecret }, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
		assert.equal(setRes.body.result, "applied");
		assert.equal(setRes.body.fieldId, apiKey.fieldId);
		assert.equal(setRes.body.configured, true);
		assert.equal(setRes.body.effect, "replaced");
		assert.equal(setRes.body.revision, 2);
		assert.equal(setRes.raw.includes(newSecret), false, "响应不得回显新密钥");
		assert.equal(setRes.raw.includes("OLD-SECRET-SENTINEL-1"), false, "响应不得回显旧密钥");
		assert.equal(settings.mutateCalls.length, 1);
		assert.deepEqual(settings.mutateCalls[0].ops, [{ op: "set", path: ["apiKey"], value: newSecret }]);
		// 同 requestId 重放直接拒绝（不保存秘密摘要）
		const replay = await call("/host-settings/v2/secret", {
			body: { ...prepareRequest, slot: { op: "set", fieldId: apiKey.fieldId, value: newSecret }, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(replay.status, 409, JSON.stringify(replay.body));
		assert.equal(replay.body.error, "request-reused");
		assert.equal(settings.mutateCalls.length, 1);
		const records = await auditRecords(profileDir);
		const rawAudit = JSON.stringify(records);
		for (const secret of [newSecret, "OLD-SECRET-SENTINEL-1"]) assert.equal(rawAudit.includes(secret), false);
		assert.ok(records.some((record) => record.result === "applied" && record.ns === "third-party-secret"));
		assert.equal(records.some((record) => Array.isArray(record.fields) && record.fields.some((field) => field.action === "set")), true, "审计仅记录动作/路径模板等元数据");
	});
	// 独立确认清除（unset），回落继承；配置状态回读
	await withHarness(secretHarnessOptions(), async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		settings.afterMutate = (self, { ns, paths }) => {
			const row = self.rows.find((item) => item.ns === ns);
			if (!row || !paths.some((p) => p.join(".") === "apiKey")) return;
			row.secrets = [{ path: ["apiKey"], set: row.user && Object.hasOwn(row.user, "apiKey") }];
		};
		const unsetReq = t10Body({ requestId: requestId(1005), epoch: caps.epoch, slot: { op: "unset", fieldId: apiKey.fieldId } });
		const unsetPrep = await call("/host-settings/v2/secret", { body: unsetReq });
		assert.equal(unsetPrep.status, 200, JSON.stringify(unsetPrep.body));
		assert.ok(unsetPrep.body.riskReasons.includes("unsetOverride"));
		const unsetRes = await call("/host-settings/v2/secret", {
			body: { ...unsetReq, ticket: unsetPrep.body.ticket, confirmation: "strong" },
		});
		assert.equal(unsetRes.status, 200, JSON.stringify(unsetRes.body));
		assert.equal(unsetRes.body.effect, "overrideRemoved");
		assert.equal(unsetRes.body.configured, false);
		assert.equal(unsetRes.raw.includes("OLD-SECRET-SENTINEL-1"), false);
		assert.deepEqual(settings.mutateCalls[0].ops, [{ op: "unset", path: ["apiKey"] }]);
		const records = await auditRecords(profileDir);
		assert.ok(records.some((record) => record.result === "applied" && record.fields.some((field) => field.action === "unset")));
		assert.equal(records.at(-1).result, "applied");
	});
	// 空串/空白不得代表清除或写入；无法确认是否已设置（secrets 缺失）→ 禁清
	await withHarness(secretHarnessOptions(), async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		for (const [bad, id] of [["", 1002], ["   ", 1003]]) {
			const body = t10Body({ requestId: requestId(id), epoch: caps.epoch, slot: { op: "set", fieldId: apiKey.fieldId } });
			const prep = await call("/host-settings/v2/secret", { body });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const res = await call("/host-settings/v2/secret", {
				body: { ...body, slot: { op: "set", fieldId: apiKey.fieldId, value: bad }, ticket: prep.body.ticket, confirmation: "strong" },
			});
			assert.equal(res.status, 422, JSON.stringify(res.body));
			assert.equal(res.body.error, "validation");
			assert.equal(res.raw.includes("OLD-SECRET-SENTINEL-1"), false);
		}
		assert.equal(settings.mutateCalls.length, 0);
		const records = await auditRecords(profileDir);
		assert.equal(records.filter((record) => record.result === "validation-failed").length, 2);
		assert.equal(JSON.stringify(records).includes("OLD-SECRET-SENTINEL-1"), false);
	});
	await withHarness(secretHarnessOptions({ row: secretRow({ secrets: [] }) }), async ({ call }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		assert.equal(apiKey.configured, null);
		const body = t10Body({ epoch: caps.epoch, requestId: requestId(1006), slot: { op: "unset", fieldId: apiKey.fieldId } });
		const prep = await call("/host-settings/v2/secret", { body });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "policy-denied");
	});
});

test("T10 credential-ref：显式可信映射、只写替换/清除、受管 file 才可删、env/未知来源/共享引用/任意 ref 拒绝、无 CAS 不改 revision", async () => {
	const newKey = "CRED-NEW-SENTINEL-77aa";
	const credentials = fakeCredentials({ refs: {
		DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true, masked: "****" },
		DEEPSEEK_FETCH_API_KEY: { configured: true, source: "env", writable: true },
	} });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials }, async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		assert.equal(caps.features.secretWrite, true);
		assert.equal(caps.features.credentialWrite, true);
		assert.equal(caps.credentialWrite.enabled, true);
		assert.equal(caps.credentialWrite.transport, "loopback");
		assert.equal(settings.mutateCalls.length, 0);
		const search = fieldOf(view, "searchApiKeyEnv");
		const fetch = fieldOf(view, "fetchApiKeyEnv");
		assert.equal(settings.rows[0].secrets.some((item) => item.path.join(".").includes("apiKeyEnv")), false, "真实 DSH 形状：secrets 不含 credential-ref");
		assert.equal(search.configured, true, "credential-ref configured 来自 credentials.describe");
		assert.equal(fetch.configured, true);
		assert.equal(search.role, "credential-ref");
		assert.equal(search.writable, true);
		assert.deepEqual(search.allowedOps, ["set", "unset"]);
		assert.equal(fetch.writable, true);
		const rawView = JSON.stringify(view);
		for (const leak of ["DEEPSEEK_SEARCH_API_KEY", "DEEPSEEK_FETCH_API_KEY", "****"]) assert.equal(rawView.includes(leak), false, `view 不泄漏 ref/掩码 ${leak}`);
		// set：宿主内部按字段映射到固定 ref，客户端只传 fieldId/新密钥
		const prepareRequest = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1011), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body: prepareRequest });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		assert.equal(JSON.stringify(prep.body).includes("DEEPSEEK_SEARCH_API_KEY"), false);
		const setRes = await call("/host-settings/v2/credential", {
			body: { ...prepareRequest, slot: { op: "set", fieldId: search.fieldId, value: newKey }, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
		assert.equal(setRes.body.result, "applied");
		assert.equal(setRes.body.configured, true);
		assert.equal(setRes.body.effect, "replaced");
		assert.equal(setRes.body.revision, 1, "credentials 无 CAS，不伪造配置 revision 递增");
		assert.equal(setRes.raw.includes(newKey), false);
		assert.equal(setRes.raw.includes("DEEPSEEK_SEARCH_API_KEY"), false);
		assert.deepEqual(credentials.calls.at(-1), { op: "set", ref: "DEEPSEEK_SEARCH_API_KEY" });
		assert.equal(settings.mutateCalls.length, 0, "credential 写不调用 settings.mutate");
		// unset 受管 file 值
		const unsetReq = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1012), slot: { op: "unset", fieldId: search.fieldId } });
		const unsetPrep = await call("/host-settings/v2/credential", { body: unsetReq });
		assert.equal(unsetPrep.status, 200, JSON.stringify(unsetPrep.body));
		const unsetRes = await call("/host-settings/v2/credential", { body: { ...unsetReq, ticket: unsetPrep.body.ticket, confirmation: "strong" } });
		assert.equal(unsetRes.status, 200, JSON.stringify(unsetRes.body));
		assert.equal(unsetRes.body.effect, "managedRemoved");
		assert.equal(unsetRes.body.configured, false);
		assert.equal(unsetRes.raw.includes("DEEPSEEK_SEARCH_API_KEY"), false);
		assert.deepEqual(credentials.calls.at(-1), { op: "unset", ref: "DEEPSEEK_SEARCH_API_KEY" });
		const afterUnsetView = (await call("/host-settings/v2/describe?ns=web-deepseek-api", { method: "GET" })).body.view;
		assert.equal(fieldOf(afterUnsetView, "searchApiKeyEnv").configured, false, "清除后回读 describe 状态来自 credentials.describe");
		// env 来源不可删（不是受管 file）
		const envUnsetReq = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1013), slot: { op: "unset", fieldId: fetch.fieldId } });
		const envUnset = await call("/host-settings/v2/credential", { body: envUnsetReq });
		assert.equal(envUnset.status, 403, JSON.stringify(envUnset.body));
		assert.equal(envUnset.body.error, "policy-denied");
		assert.equal(JSON.stringify(envUnset.body).includes("DEEPSEEK_FETCH_API_KEY"), false);
		const records = await auditRecords(profileDir);
		const rawAudit = JSON.stringify(records);
		for (const leak of ["DEEPSEEK_SEARCH_API_KEY", "DEEPSEEK_FETCH_API_KEY", newKey, "****"]) {
			assert.equal(rawAudit.includes(leak), false, `审计不得含 ${leak}`);
		}
		assert.ok(records.some((record) => record.result === "applied" && record.ns === "web-deepseek-api"));
	});
	// env 来源 set 可覆盖并标记 overriddenAmbient，仍不回显密钥/ref
	const envCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true }, DEEPSEEK_FETCH_API_KEY: { configured: true, source: "env", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: envCreds }, async ({ call, profileDir }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const fetch = fieldOf(view, "fetchApiKeyEnv");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1014), slot: { op: "set", fieldId: fetch.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const res = await call("/host-settings/v2/credential", { body: { ...body, slot: { op: "set", fieldId: fetch.fieldId, value: "ENV-OVERRIDE-NEW" }, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.overriddenAmbient, true, "覆盖 ambient 来源需明确说明");
		assert.equal(res.raw.includes("ENV-OVERRIDE-NEW"), false);
		assert.equal(res.raw.includes("DEEPSEEK_FETCH_API_KEY"), false);
		const rawAudit = JSON.stringify(await auditRecords(profileDir));
		assert.equal(rawAudit.includes("ENV-OVERRIDE-NEW"), false);
		assert.equal(rawAudit.includes("DEEPSEEK_FETCH_API_KEY"), false);
	});
	// 共享引用拒绝
	const sharedCreds = fakeCredentials({ refs: { DEEPSEEK_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow({ search: "DEEPSEEK_API_KEY", fetch: "DEEPSEEK_API_KEY" })], credentials: sharedCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1020), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "policy-denied");
		assert.equal(sharedCreds.calls.length, 0);
	});
	// 未知来源拒绝
	const unknownCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "vault", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: unknownCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1021), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(unknownCreds.calls.length, 0);
	});
	// credentials 服务缺失：能力关闭、端点 503
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()] }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.credentialWrite, false);
		assert.equal(caps.reasons.credentialWrite, "credentials-unavailable");
		assert.equal(caps.credentialWrite.enabled, false);
		const { view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, false);
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1022), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 503, JSON.stringify(prep.body));
	});
	// 未登记映射（第三方自定义 credential-ref）只读，不能成为任意 env 写入口
	const unmappedRow = () => {
		const row = credentialRow();
		row.ns = "third-party-unmapped";
		return row;
	};
	await withHarness({ rows: [unmappedRow()], credentials: fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } }) }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "third-party-unmapped");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, false);
		assert.equal(search.readOnlyReason, "credential-policy-denied");
		const body = t10Body({ epoch: caps.epoch, ns: "third-party-unmapped", channel: "credential", requestId: requestId(1023), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
	});
	// 映射变化：不对新目标补写，只提示核对
	const rotateCreds = fakeCredentials({
		refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } },
	});
	let rotateRow;
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: rotateCreds }, async ({ call, settings }) => {
		rotateRow = settings.rows[0];
		rotateCreds.calls.length = 0;
		rotateCreds.onSet = () => { rotateRow.value.searchApiKeyEnv = "DEEPSEEK_SEARCH_API_KEY_ALT"; };
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1024), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		const res = await call("/host-settings/v2/credential", { body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "ROTATE-SECRET" }, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.mappingChanged, true);
		assert.equal(res.body.refreshRequired, true);
		assert.equal(rotateCreds.calls.length, 1, "映射变化后不得再向新目标补写");
		assert.equal(rotateCreds.calls[0].ref, "DEEPSEEK_SEARCH_API_KEY");
		assert.equal(res.raw.includes("ROTATE-SECRET"), false);
	});
});

test("T10 路由/限流/体积/鉴权：独立端点 POST-only、显式 token、严格 JSON 体积限制与秘密写入单独限流", async () => {
	await withHarness(secretHarnessOptions(), async ({ call, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		assert.equal((await call("/host-settings/v2/secret", { method: "GET" })).status, 405);
		assert.equal((await call("/host-settings/v2/credential", { method: "GET" })).status, 405);
		const noAuth = await call("/host-settings/v2/secret", { body: t10Body({ epoch: caps.epoch, slot: { op: "set", fieldId: apiKey.fieldId } }), headers: { "x-mobile-token": "bad" } });
		assert.equal(noAuth.status, 401);
		const wrongType = await call("/host-settings/v2/secret", { rawBody: "{}", headers: { "content-type": "text/plain" } });
		assert.equal(wrongType.status, 415);
		const badJson = await call("/host-settings/v2/secret", { rawBody: "{" });
		assert.equal(badJson.status, 400);
		const tooLarge = await call("/host-settings/v2/secret", { rawBody: JSON.stringify({ ...t10Body({ epoch: caps.epoch, slot: { op: "set", fieldId: apiKey.fieldId } }), padding: "x".repeat(70000) }) });
		assert.equal(tooLarge.status, 413);
		// 任意 ref 参数不得被 credential 端点接收
		const extraRef = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1010), slot: { op: "set", fieldId: "f_placeholder" } });
		const malformed = await call("/host-settings/v2/credential", { body: { ...extraRef, slot: { ...extraRef.slot, ref: "DEEPSEEK_SEARCH_API_KEY" } } });
		assert.equal(malformed.status, 400, JSON.stringify(malformed.body));
		assert.equal(malformed.raw.includes("DEEPSEEK_SEARCH_API_KEY"), false);
		// 预检不得携带 value（即使无 ticket）
		const preflightValue = await call("/host-settings/v2/secret", {
			body: t10Body({ epoch: caps.epoch, requestId: requestId(1011), slot: { op: "set", fieldId: apiKey.fieldId, value: "PREFLIGHT-LEAK" } }),
		});
		assert.equal(preflightValue.status, 400, JSON.stringify(preflightValue.body));
		assert.equal(preflightValue.raw.includes("PREFLIGHT-LEAK"), false);
		const preflightCredValue = await call("/host-settings/v2/credential", {
			body: t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1012), slot: { op: "set", fieldId: "f_placeholder", value: "PREFLIGHT-CRED" } }),
		});
		assert.equal(preflightCredValue.status, 400, JSON.stringify(preflightCredValue.body));
		assert.equal(preflightCredValue.raw.includes("PREFLIGHT-CRED"), false);
		// 无 ticket 的畸形请求（含预检带值）不写审计；与本文件 P2-1 prepare 契约一致
		assert.deepEqual(await auditRecords(profileDir), [], "无 ticket/畸形预检不写审计");
	});
	// 每来源 5 次/分钟：第 6 次 429
	await withHarness(secretHarnessOptions(), async ({ call }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		const statuses = [];
		for (let index = 0; index < 6; index += 1) {
			const res = await call("/host-settings/v2/secret", {
				body: t10Body({ epoch: caps.epoch, requestId: requestId(1030 + index), slot: { op: "set", fieldId: apiKey.fieldId } }),
			});
			statuses.push(res.status);
		}
		assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
		assert.equal(statuses[5], 429);
	});
});

test("T10 负例：credential 身份漂移/映射缺失/ref 越界/base-only 不回退猜测；继承-only secret 禁清；不完整投影/非法目录共享引用 fail-closed", async () => {
	// 身份漂移：entry 包名不符 → 字段只读 + 端点 403，不调用 credentials
	const driftCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	const wrongPkg = credentialTrustOptions();
	wrongPkg.configEditor = {
		entries: () => [{ options: { id: "web-deepseek-api", name: "@evil/dsh-web-deepseek-api" } }],
		load: wrongPkg.configEditor.load,
	};
	await withHarness({ ...wrongPkg, rows: [credentialRow()], credentials: driftCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, false);
		assert.equal(search.readOnlyReason, "credential-identity-unproven");
		assert.equal(search.configured, null, "身份漂移时 configured 保持 null");
		assert.equal(driftCreds.describeCalls.length, 0, "身份漂移不得调用 credentials.describe");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1101), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(driftCreds.calls.length, 0);
	});
	// 缺失身份/来源证明（无 configEditor/loaded patch）→ 不可写、configured 保持 null、不调用 credentials.describe
	const missingIdentityCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ rows: [credentialRow()], credentials: missingIdentityCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, false);
		assert.equal(search.readOnlyReason, "credential-identity-unproven");
		assert.equal(search.configured, null);
		assert.equal(missingIdentityCreds.describeCalls.length, 0);
		const prep = await call("/host-settings/v2/credential", { body: t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1102), slot: { op: "set", fieldId: search.fieldId } }) });
		assert.equal(prep.status, 403);
	});
	// 映射声明存在但身份归属 patch 仅 metadata/非 embedded insert → 不可信；configured=null 且 describe 零调用
	const metadataCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	const metadataOnly = credentialTrustOptions();
	metadataOnly.configEditor = {
		entries: metadataOnly.configEditor.entries,
		load: () => ({
			profile: { layers: [{ packageName: "@deepseek-ai/dsh-base", patches: [{ metadata: { insert: [{ id: "web-deepseek-api", name: "@deepseek-ai/dsh-web-deepseek-api" }] } }] }] },
			index: { entry: () => ({ type: "patch", index: 0, key: "insert" }) },
		}),
	};
	await withHarness({ ...metadataOnly, rows: [credentialRow()], credentials: metadataCreds }, async ({ call }) => {
		const { view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, false);
		assert.equal(search.readOnlyReason, "credential-identity-unproven");
		assert.equal(search.configured, null);
		assert.equal(metadataCreds.describeCalls.length, 0);
	});
	// 允许 ref 范围之外 → 只读 + 403
	const scopeCreds = fakeCredentials({ refs: { EVIL_SCOPE_REF: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow({ search: "EVIL_SCOPE_REF" })], credentials: scopeCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, false);
		assert.equal(search.readOnlyReason, "credential-ref-out-of-scope");
		const prep = await call("/host-settings/v2/credential", { body: t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1103), slot: { op: "set", fieldId: search.fieldId } }) });
		assert.equal(prep.status, 403);
		assert.equal(scopeCreds.calls.length, 0);
	});
	// base-only ref 不得回退猜测 → 拒绝
	const baseOnlyRow = credentialRow();
	delete baseOnlyRow.value.searchApiKeyEnv;
	baseOnlyRow.base = { searchApiKeyEnv: "DEEPSEEK_SEARCH_API_KEY" };
	const baseCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [baseOnlyRow], credentials: baseCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, false);
		assert.equal(search.readOnlyReason, "credential-ref-unresolved");
		const prep = await call("/host-settings/v2/credential", { body: t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1104), slot: { op: "set", fieldId: search.fieldId } }) });
		assert.equal(prep.status, 403);
		assert.equal(baseCreds.calls.length, 0);
	});
	// 继承-only secret：configured=true 但用户层无覆盖 → 禁止 unset
	await withHarness(secretHarnessOptions({ row: (() => {
		const row = secretRow({ secrets: [{ path: ["apiKey"], set: true }], user: {} });
		row.base = { apiKey: "BASE-SECRET-LEAK" };
		row.value = { model: "m", apiKey: "BASE-SECRET-LEAK" };
		return row;
	})() }), async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		assert.equal(apiKey.configured, true);
		assert.equal(apiKey.writable, true);
		const body = t10Body({ epoch: caps.epoch, requestId: requestId(1110), slot: { op: "unset", fieldId: apiKey.fieldId } });
		const prep = await call("/host-settings/v2/secret", { body });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "policy-denied");
		assert.ok(prep.body.fieldErrors.some((item) => item.code === "override-unproven"), JSON.stringify(prep.body));
		assert.equal(settings.mutateCalls.length, 0);
		assert.deepEqual(await auditRecords(profileDir), [], "预检拒绝不写审计");
	});
	// 共享引用扫描：其他 namespace 不完整（hidden → complete=false）→ fail-closed 403
	const brokenRow = {
		ns: "broken-hidden-plugin",
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "string", meta: { hidden: true } },
			3: { type: "object", meta: {}, dict: { model: 1, hiddenThing: 2 } },
		}, 3),
		value: { model: "m", hiddenThing: "h" },
		base: {},
		user: {},
		secrets: [],
	};
	const incompleteCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow(), brokenRow], credentials: incompleteCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		assert.equal(search.writable, true);
		const prep = await call("/host-settings/v2/credential", { body: t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1120), slot: { op: "set", fieldId: search.fieldId } }) });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "policy-denied");
		assert.ok(prep.body.fieldErrors.some((item) => item.code === "credential-shared-unconfirmed"), JSON.stringify(prep.body));
		assert.equal(incompleteCreds.calls.length, 0);
	});
	// 非法目录项（非对象/非法 ns）→ 无法确认共享引用 fail-closed
	const invalidDirCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow(), { bogus: true }], credentials: invalidDirCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const prep = await call("/host-settings/v2/credential", { body: t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1121), slot: { op: "set", fieldId: search.fieldId } }) });
		assert.equal(prep.status, 403, JSON.stringify(prep.body));
		assert.equal(invalidDirCreds.calls.length, 0);
	});
});

test("T10 并发幂等/审计语义：双票据同 requestId 仅一次写；credential 异常只记一条 unknown；审计终态失败 applied+refreshRequired", async () => {
	// 并发双票据 secret
	await withHarness(secretHarnessOptions(), async ({ call, settings, profileDir }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		const rid = requestId(1201);
		const prepBody = t10Body({ epoch: caps.epoch, requestId: rid, slot: { op: "set", fieldId: apiKey.fieldId } });
		const prep1 = await call("/host-settings/v2/secret", { body: prepBody });
		const prep2 = await call("/host-settings/v2/secret", { body: prepBody });
		assert.equal(prep1.status, 200);
		assert.equal(prep2.status, 200);
		assert.notEqual(prep1.body.ticket, prep2.body.ticket);
		const execBody = (ticket) => ({
			...prepBody,
			slot: { op: "set", fieldId: apiKey.fieldId, value: "CONCURRENT-SECRET" },
			ticket,
			confirmation: "strong",
		});
		const [res1, res2] = await Promise.all([
			call("/host-settings/v2/secret", { body: execBody(prep1.body.ticket) }),
			call("/host-settings/v2/secret", { body: execBody(prep2.body.ticket) }),
		]);
		assert.deepEqual([res1.status, res2.status].sort(), [200, 409]);
		assert.equal(settings.mutateCalls.length, 1, "同 requestId 并发双票据只能写一次");
		assert.equal((await auditRecords(profileDir)).filter((r) => r.result === "applied").length, 1);
	});
	// 并发双票据 credential：只调用一次 credentials.set
	const creds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: creds }, async ({ call, profileDir }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const rid = requestId(1202);
		const prepBody = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: rid, slot: { op: "set", fieldId: search.fieldId } });
		const prep1 = await call("/host-settings/v2/credential", { body: prepBody });
		const prep2 = await call("/host-settings/v2/credential", { body: prepBody });
		assert.equal(prep1.status, 200);
		assert.equal(prep2.status, 200);
		const execBody = (ticket) => ({
			...prepBody,
			slot: { op: "set", fieldId: search.fieldId, value: "CONCURRENT-CRED" },
			ticket,
			confirmation: "strong",
		});
		const [res1, res2] = await Promise.all([
			call("/host-settings/v2/credential", { body: execBody(prep1.body.ticket) }),
			call("/host-settings/v2/credential", { body: execBody(prep2.body.ticket) }),
		]);
		assert.deepEqual([res1.status, res2.status].sort(), [200, 409]);
		assert.equal(creds.calls.filter((c) => c.op === "set").length, 1);
		assert.equal((await auditRecords(profileDir)).filter((r) => r.result === "applied").length, 1);
	});
	// credential 写调用异常：只写一条 unknown 审计
	const throwCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	throwCreds.set = async () => { throw new Error("boom"); };
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: throwCreds }, async ({ call, profileDir }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1203), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		const res = await call("/host-settings/v2/credential", { body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "THROW-SECRET" }, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 503);
		assert.equal(res.body.error, "outcome-unknown");
		assert.equal(res.body.result, "unknown");
		const records = (await auditRecords(profileDir)).filter((r) => r.ns === "web-deepseek-api" && r.result === "unknown");
		assert.equal(records.length, 1, "credential 异常不得写两条 unknown 审计");
		assert.equal(JSON.stringify(records).includes("THROW-SECRET"), false);
	});
	// credential 已生效但审计终态落盘失败：503 audit-unavailable + result:applied + refreshRequired
	const keepProfile = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-t10-audit-terminal-"));
	try {
		const terminalCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
		await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: terminalCreds, profileDir: keepProfile, keepProfile: true }, async ({ call, profileDir }) => {
			terminalCreds.onSet = async () => {
				await writeFile(`${settingsAuditPath(profileDir)}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
			};
			const { caps, view } = await capsAndView(call, "web-deepseek-api");
			const search = fieldOf(view, "searchApiKeyEnv");
			const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1204), slot: { op: "set", fieldId: search.fieldId } });
			const prep = await call("/host-settings/v2/credential", { body });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const res = await call("/host-settings/v2/credential", { body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "TERMINAL-AUDIT-SECRET" }, ticket: prep.body.ticket, confirmation: "strong" } });
			assert.equal(res.status, 503, JSON.stringify(res.body));
			assert.equal(res.body.error, "audit-unavailable");
			assert.equal(res.body.result, "applied");
			assert.equal(res.body.refreshRequired, true);
			assert.equal(res.raw.includes("TERMINAL-AUDIT-SECRET"), false);
			assert.equal(terminalCreds.calls.filter((c) => c.op === "set").length, 1);
			const raw = JSON.parse(await readFile(settingsAuditPath(profileDir), "utf8"));
			assert.equal(raw.records.some((r) => r.result === "pending"), true, "审计终态失败保留 pending");
			assert.equal(raw.records.some((r) => r.result === "applied"), false);
			await rm(`${settingsAuditPath(profileDir)}.lock`, { force: true });
		});
	} finally {
		await rm(keepProfile, { recursive: true, force: true }).catch(() => {});
	}
});

test("T10 真实脱敏 secret 形状：configuration().override witness 可清除；无 witness/异常时禁用 unset 且不误报；继承-only 不误清除", async () => {
	const ns = "third-party-secret";
	const rawSecret = "RAW-USER-SECRET-SENTINEL";
	const rawRow = {
		ns,
		revision: 1,
		autoGenerate: false,
		applies: "live",
		schema: secretSchema(),
		value: { model: "m", apiKey: rawSecret },
		base: {},
		user: { apiKey: rawSecret },
		secrets: [{ path: ["apiKey"], set: true }],
	};
	let revision = 1;
	const mutateCalls = [];
	const settings = {
		writable: true,
		describe() {
			// 真实 DSH 0.3.0-rc.4：role=secret 值从 value/base/user 三层全部剥离，仅 secrets 侧车给 set。
			return [{
				ns,
				revision,
				autoGenerate: false,
				applies: "live",
				schema: rawRow.schema,
				value: { model: "m" },
				base: {},
				user: {},
				secrets: [{ path: ["apiKey"], set: Object.hasOwn(rawRow.user, "apiKey") }],
			}];
		},
		async mutate(nsArg, ops, expectedRevision) {
			mutateCalls.push({ ns: nsArg, ops: structuredClone(ops), expectedRevision });
			if (expectedRevision !== revision) throw Object.assign(new Error("conflict"), { code: "SETTINGS_CONFLICT" });
			const next = structuredClone(rawRow.value);
			for (const op of ops) {
				if (op.op === "set") {
					pathSet(next, op.path, op.value);
					pathSet(rawRow.user, op.path, op.value);
				} else {
					pathDelete(next, op.path);
					pathDelete(rawRow.user, op.path);
				}
			}
			rawRow.value = next;
			revision += 1;
			rawRow.revision = revision;
		},
	};
	const configEditor = {
		entries: () => [{ options: { id: ns, name: "@fixture/dsh-mobile-remote-secret" } }],
		load: () => ({}),
		configuration: () => [{
			entry: { options: { id: ns, name: "@fixture/dsh-mobile-remote-secret" } },
			inherited: {},
			override: rawRow.user,
			inserted: false,
		}],
	};
	await withHarness({ rows: [], settings, configEditor }, async ({ call, profileDir }) => {
		const { caps, view } = await capsAndView(call, ns);
		const apiKey = fieldOf(view, "apiKey");
		assert.equal(apiKey.configured, true);
		assert.equal(apiKey.writable, true);
		assert.deepEqual(apiKey.allowedOps, ["set", "unset"], "原始 user 层 own-property witness 证明可清除");
		assert.equal(JSON.stringify(view).includes(rawSecret), false);
		const body = t10Body({ epoch: caps.epoch, ns, requestId: requestId(1301), slot: { op: "unset", fieldId: apiKey.fieldId } });
		const prep = await call("/host-settings/v2/secret", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const res = await call("/host-settings/v2/secret", { body: { ...body, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.effect, "overrideRemoved");
		assert.equal(res.body.configured, false);
		assert.equal(res.raw.includes(rawSecret), false);
		assert.deepEqual(mutateCalls[0].ops, [{ op: "unset", path: ["apiKey"] }]);
		const auditRaw = JSON.stringify(await auditRecords(profileDir));
		assert.equal(auditRaw.includes(rawSecret), false);
	});
	// 无原始 user witness：只允许 set，unset 禁用（不保留 App 可见却必失败的清除入口）
	const noWitnessRow = secretRow();
	await withHarness({ rows: [noWitnessRow] }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		assert.equal(apiKey.writable, true);
		assert.deepEqual(apiKey.allowedOps, ["set"], "缺原始 user witness 时 unset 不可用");
		const unsetPrep = await call("/host-settings/v2/secret", { body: t10Body({ epoch: caps.epoch, requestId: requestId(1302), slot: { op: "unset", fieldId: apiKey.fieldId } }) });
		assert.equal(unsetPrep.status, 403, JSON.stringify(unsetPrep.body));
		assert.ok(unsetPrep.body.fieldErrors.some((item) => item.code === "override-unproven"));
		const setBody = t10Body({ epoch: caps.epoch, requestId: requestId(1303), slot: { op: "set", fieldId: apiKey.fieldId } });
		const setPrep = await call("/host-settings/v2/secret", { body: setBody });
		assert.equal(setPrep.status, 200, "set 不需要 user 覆盖证明");
	});
	// configuration() 缺失 / 抛错 → witness 不可证明：allowedOps 仅 set
	for (const [label, configEditor] of [
		["missing", { entries: () => [{ options: { id: "third-party-secret", name: "@fixture/secret" } }], load: () => ({}) }],
		["throwing", { entries: () => [{ options: { id: "third-party-secret", name: "@fixture/secret" } }], load: () => ({}), configuration: () => { throw new Error("boom"); } }],
	]) {
		const row = secretRow();
		await withHarness({ rows: [row], configEditor }, async ({ call }) => {
			const { view } = await capsAndView(call, "third-party-secret");
			const apiKey = fieldOf(view, "apiKey");
			assert.deepEqual(apiKey.allowedOps, ["set"], `${label} configuration 不可证明 user witness`);
		});
	}
});

test("T10 契约/回读/映射交错：Config 类型校验与 LAN opt-in；带票据畸形审计；describe/配置回读失败 refreshRequired；锁内映射漂移交错拒绝", async () => {
	const { Config } = await import("../lib/index.js");
	const baseParsed = { path: "/m", authToken: TOKEN, warmUpOnStart: false, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" } };
	const defaultConfig = Config(baseParsed);
	assert.equal(defaultConfig.allowInsecureSecretWrites, false, "Config 默认 false");
	const optedConfig = Config({ ...baseParsed, allowInsecureSecretWrites: true });
	assert.equal(optedConfig.allowInsecureSecretWrites, true);
	assert.throws(() => Config({ ...baseParsed, allowInsecureSecretWrites: "yes" }), "非布尔值必须被 Config schema 拒绝");
	await withHarness({ config: defaultConfig, rows: [secretRow()], remoteAddress: "192.168.50.20" }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.secretWrite, false);
		assert.equal(caps.reasons.secretWrite, "insecure-transport");
	});
	await withHarness({ config: optedConfig, rows: [secretRow()], remoteAddress: "192.168.50.20" }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.secretWrite, true);
		assert.equal(caps.secretWrite.optedIn, true);
		assert.equal(caps.secretWrite.transport, "insecure-opt-in");
	});
	// 带票据解析后畸形 → rejected 审计（无 ticket 畸形不写审计已在路由测试覆盖）
	await withHarness(secretHarnessOptions(), async ({ call, profileDir }) => {
		const res = await call("/host-settings/v2/secret", {
			body: { requestId: requestId(1310), ticket: "ticket-x", confirmation: "strong", ns: "third-party-secret" },
		});
		assert.equal(res.status, 400, JSON.stringify(res.body));
		const records = await auditRecords(profileDir);
		assert.equal(records.length, 1);
		assert.equal(records[0].result, "rejected");
		assert.equal(records[0].reasonCode, "malformed");
	});
	// 凭据回读抛错 → applied + configured:null + refreshRequired
	const readFailCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: readFailCreds }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const originalDescribe = readFailCreds.describe.bind(readFailCreds);
		let failReadback = false;
		readFailCreds.describe = async (ref) => {
			if (failReadback) throw new Error("describe-failed");
			return originalDescribe(ref);
		};
		readFailCreds.onSet = () => { failReadback = true; };
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1311), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		const res = await call("/host-settings/v2/credential", { body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "READBACK-FAIL-SECRET" }, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.result, "applied");
		assert.equal(res.body.configured, null);
		assert.equal(res.body.refreshRequired, true);
		assert.equal(res.raw.includes("READBACK-FAIL-SECRET"), false);
	});
	// 凭据描述非法/缺 configured → 回读按无效处理，applied + configured:null + refreshRequired
	const invalidDescCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: invalidDescCreds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const originalDescribe = invalidDescCreds.describe.bind(invalidDescCreds);
		let invalid = false;
		invalidDescCreds.describe = async (ref) => invalid ? { writable: true } : originalDescribe(ref);
		invalidDescCreds.onSet = () => { invalid = true; };
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1312), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		const res = await call("/host-settings/v2/credential", { body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "INVALID-DESC-SECRET" }, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.configured, null);
		assert.equal(res.body.refreshRequired, true);
	});
	// 写后配置映射回读失败 → applied + refreshRequired
	const readFailSettingsCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: readFailSettingsCreds }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const originalDescribeSettings = settings.describe.bind(settings);
		let failConfigReadback = false;
		settings.describe = (options) => {
			if (failConfigReadback) throw new Error("config-readback-failed");
			return originalDescribeSettings(options);
		};
		readFailSettingsCreds.onSet = () => { failConfigReadback = true; };
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1313), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		const res = await call("/host-settings/v2/credential", { body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "CONFIG-READBACK-FAIL" }, ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		assert.equal(res.body.configured, true);
		assert.equal(res.body.refreshRequired, true);
	});
	// 锁内最终映射 ref 与取得锁时不一致（读取/锁间漂移）→ 409 schema-changed + credential-mapping-changed，不调用 set/unset（prepare 路径）
	const driftPrepareCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true }, DEEPSEEK_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: driftPrepareCreds }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const originalDescribe = driftPrepareCreds.describe.bind(driftPrepareCreds);
		let mutated = false;
		driftPrepareCreds.describe = async (ref) => {
			const result = await originalDescribe(ref);
			if (!mutated) {
				mutated = true;
				settings.rows[0].value.searchApiKeyEnv = "DEEPSEEK_API_KEY";
			}
			return result;
		};
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1314), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 409, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "schema-changed");
		assert.ok(prep.body.fieldErrors.some((item) => item.code === "credential-mapping-changed"), JSON.stringify(prep.body));
		assert.equal(driftPrepareCreds.calls.filter((c) => c.op === "set" || c.op === "unset").length, 0, "锁内映射漂移不得写入");
	});
	// execute + ticket 路径（set 与 unset）：prepare 成功后在 execute 锁内发生映射漂移 → 409 且既无 set 也无 unset
	for (const op of ["set", "unset"]) {
		const driftCreds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true }, DEEPSEEK_API_KEY: { configured: true, source: "file", writable: true } } });
		await withHarness({ ...credentialTrustOptions(), rows: [credentialRow()], credentials: driftCreds }, async ({ call, settings }) => {
			const { caps, view } = await capsAndView(call, "web-deepseek-api");
			const search = fieldOf(view, "searchApiKeyEnv");
			const body = t10Body({
				epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential",
				requestId: requestId(op === "set" ? 1315 : 1316),
				slot: { op, fieldId: search.fieldId },
			});
			const prep = await call("/host-settings/v2/credential", { body });
			assert.equal(prep.status, 200, JSON.stringify(prep.body));
			const originalDescribe = driftCreds.describe.bind(driftCreds);
			let mutated = false;
			driftCreds.describe = async (ref) => {
				const result = await originalDescribe(ref);
				if (!mutated) {
					mutated = true;
					settings.rows[0].value.searchApiKeyEnv = "DEEPSEEK_API_KEY";
				}
				return result;
			};
			const res = await call("/host-settings/v2/credential", {
				body: {
					...body,
					slot: { op, fieldId: search.fieldId, ...(op === "set" ? { value: "DRIFT-EXEC-SECRET" } : {}) },
					ticket: prep.body.ticket,
					confirmation: "strong",
				},
			});
			assert.equal(res.status, 409, JSON.stringify(res.body));
			assert.equal(res.body.error, "schema-changed");
			assert.ok(res.body.fieldErrors.some((item) => item.code === "credential-mapping-changed"), JSON.stringify(res.body));
			assert.equal(driftCreds.calls.filter((c) => c.op === "set" || c.op === "unset").length, 0, `${op} execute 锁内映射漂移不得写入`);
		});
	}
});

test("T11 审计查询路由：鉴权/方法/no-store/筛选/分页/非法参数/429/503；auditRead 独立于写能力与传输；六态+旧 failed DTO 白名单", async () => {
	// 1) 真实写入产生 applied/pending 后查询；auditRead 独立于写能力/安全传输
	await withHarness({ remoteAddress: "192.168.50.20" }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.secretWrite, false, "LAN 明文默认关写");
		assert.equal(caps.features.scalarWrite, true, "标量写仍可用（演示审计独立于传输）");
		assert.equal(caps.features.auditRead, true, "审计可读不依赖写/传输");
		const { caps: c2, view } = await capsAndView(call, "aten-notes");
		const title = fieldOf(view, "title");
		const body = prepareBody({ epoch: c2.epoch, requestId: requestId(1501), ops: [{ op: "set", fieldId: title.fieldId }] });
		const prep = await call("/host-settings/v2/prepare", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		const res = await call("/host-settings/v2/mutate", { body: { ...body, ops: [{ op: "set", fieldId: title.fieldId, value: "AUDIT-ROUTE-VALUE" }], ticket: prep.body.ticket, confirmation: "strong" } });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		const audit = await call("/host-settings/v2/audit?limit=10", { method: "GET" });
		assert.equal(audit.status, 200, JSON.stringify(audit.body));
		assert.equal(audit.headers["cache-control"], "no-store");
		assert.equal(audit.body.ok, true);
		assert.equal(audit.body.contractVersion, 2);
		assert.equal(audit.body.items.length, 1);
		assert.deepEqual(audit.body.retention, { maxRecords: 500, maxDays: 90 });
		assert.equal(audit.body.nextCursor, null);
		assert.equal(audit.body.items[0].result, "applied");
		assert.equal(audit.body.items[0].source, "mobile");
		assert.equal(audit.body.items[0].ns, "aten-notes");
		assert.equal(audit.body.items[0].requestId, requestId(1501));
		assert.equal(audit.raw.includes("AUDIT-ROUTE-VALUE"), false, "审计查询不得回显值");
		// AND 过滤
		assert.equal((await call(`/host-settings/v2/audit?ns=aten-notes&requestId=${requestId(1501)}`, { method: "GET" })).body.items.length, 1);
		assert.equal((await call(`/host-settings/v2/audit?ns=other-ns&requestId=${requestId(1501)}`, { method: "GET" })).body.items.length, 0);
		// HEAD 同状态无 body
		const head = await call("/host-settings/v2/audit", { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.raw, "");
		// 方法/参数/鉴权
		assert.equal((await call("/host-settings/v2/audit", { method: "POST", body: {} })).status, 405);
		assert.equal((await call("/host-settings/v2/audit", { method: "GET", headers: { "x-mobile-token": "bad" } })).status, 401);
		for (const bad of ["?limit=0", "?limit=101", "?limit=abc", "?limit=1&limit=2", "?ns=", "?ns=bad%20ns", "?requestId=not-uuid", "?foo=1", "?cursor=x"]) {
			const resBad = await call(`/host-settings/v2/audit${bad}`, { method: "GET" });
			assert.equal(resBad.status, 400, `${bad} → ${resBad.status} ${resBad.raw}`);
		}
	});
	// 2) 写能力关闭时 auditRead 仍为 true；旧 profile 缺失审计不可用 → auditRead false + 503 不伪装空列表
	await withHarness({ writable: false }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false);
		assert.equal(caps.features.auditRead, true);
		assert.equal((await call("/host-settings/v2/audit", { method: "GET" })).status, 200);
	});
	await withHarness({ profileContext: false }, async ({ call }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.auditRead, false);
		const res = await call("/host-settings/v2/audit", { method: "GET" });
		assert.equal(res.status, 503);
		assert.equal(res.body.error, "audit-unavailable");
	});
	// 3) 预置审计文件：六态+旧 failed 白名单输出、无敏感字段、分页
	const profileDir = await mkdtemp(join(tmpdir(), "dsh-mobile-t11-audit-profile-"));
	try {
		const auditDir = join(profileDir, "mobile-remote", "settings-audit");
		await mkdir(auditDir, { recursive: true, mode: 0o700 });
		const now = Date.now();
		const statuses = ["applied", "conflict", "validation-failed", "rejected", "failed", "unknown"];
		const records = statuses.map((result, index) => ({
			id: `11111111-1111-4111-8111-${String(111111111111 + index)}`,
			at: new Date(now - (statuses.length - index) * 1000).toISOString(),
			source: index === 0 ? "mobileDedicated" : "mobile",
			ns: index === 1 ? "other-ns" : "aten-notes",
			fields: [{ pathTemplate: "title", action: "set", value: "RAW-SENTINEL" }],
			result,
			requestId: requestId(1600 + index),
			reasonCode: result === "rejected" ? "policy-denied" : "unknown-reason",
			revisionBefore: 1,
			revisionAfter: result === "applied" ? 2 : undefined,
			value: "RAW-SENTINEL",
			secret: "RAW-SECRET-SENTINEL",
			ref: "DEEPSEEK_API_KEY",
			ip: "192.168.50.77",
			owner: { pid: 42 },
			ticket: "ticket-raw",
			error: "RAW-ERROR",
		}));
		await writeFile(settingsAuditPath(profileDir), JSON.stringify({ version: 1, records, owners: {} }), { mode: 0o600 });
		await chmod(settingsAuditPath(profileDir), 0o600);
		// 活跃 pending 由另一活跃实例持有（不能靠预置无 owner 的 pending：startup 会按遗留记录标 unknown）
		const liveAudit = createHostSettingsAuditStore({ profileDir, now: () => new Date() });
		const pendingRecord = liveAudit.begin({ ns: "aten-notes", fields: [{ pathTemplate: "count", action: "unset" }], requestId: requestId(1699), source: "mobile" });
		await withHarness({ profileDir }, async ({ call }) => {
			const first = await call("/host-settings/v2/audit?limit=3", { method: "GET" });
			assert.equal(first.status, 200, JSON.stringify(first.body));
			assert.deepEqual(first.body.items.map((x) => x.result), ["pending", "unknown", "failed"]);
			assert.equal(first.body.items[0].id, pendingRecord.id);
			for (const item of first.body.items) {
				assert.deepEqual(Object.keys(item).filter((k) => !["id", "at", "source", "ns", "fields", "result", "requestId", "reasonCode", "revisionBefore", "revisionAfter"].includes(k)), []);
			}
			assert.equal(first.body.items[0].source, "mobile");
			assert.equal(first.raw.includes("RAW-SENTINEL"), false);
			assert.equal(first.raw.includes("RAW-SECRET-SENTINEL"), false);
			assert.equal(first.raw.includes("DEEPSEEK_API_KEY"), false);
			assert.equal(first.raw.includes("192.168.50.77"), false);
			assert.equal(first.raw.includes("unknown-reason"), false);
			assert.ok(first.body.nextCursor);
			const second = await call(`/host-settings/v2/audit?limit=3&cursor=${encodeURIComponent(first.body.nextCursor)}`, { method: "GET" });
			assert.equal(second.status, 200, JSON.stringify(second.body));
			assert.deepEqual(second.body.items.map((x) => x.result), ["rejected", "validation-failed", "conflict"]);
			assert.equal(second.body.items[0].reasonCode, "policy-denied");
			const third = await call(`/host-settings/v2/audit?limit=3&cursor=${encodeURIComponent(second.body.nextCursor)}`, { method: "GET" });
			assert.deepEqual(third.body.items.map((x) => x.result), ["applied"]);
			assert.equal(third.body.items[0].source, "mobileDedicated");
			assert.equal(third.body.nextCursor, null);
			// 错筛选/错调用方游标 -> 400；旧/坏游标
			assert.equal((await call(`/host-settings/v2/audit?limit=3&cursor=${encodeURIComponent(first.body.nextCursor)}&ns=aten-notes`, { method: "GET" })).status, 400);
		});
		liveAudit.close();
	} finally {
		await rm(profileDir, { recursive: true, force: true }).catch(() => {});
	}
	// 4) 审计查询独立限流：每来源 20 次/分钟 → 第 21 次 429
	await withHarness({}, async ({ call }) => {
		for (let i = 0; i < 20; i += 1) {
			assert.equal((await call("/host-settings/v2/audit?limit=1", { method: "GET" })).status, 200);
		}
		const limited = await call("/host-settings/v2/audit?limit=1", { method: "GET" });
		assert.equal(limited.status, 429);
		assert.equal(limited.body.error, "rate-limited");
	});
});

test("T11 单一入口安全收口：旧专用写/探测路由 409；通用 prepare/mutate/secret/credential 拒绝静态+动态专页 ns；目录失败不模糊回退", async () => {
	const provider = {
		id: "deepseek-official",
		provider: "deepseek-official",
		name: "DeepSeek",
		displayName: "DeepSeek",
		settingsNs: "llm-deepseek",
		settingsPath: ["providers", "deepseek"],
	};
	let providerWrites = 0;
	let discoverCalls = 0;
	const llm = {
		async listProviders() { return [provider]; },
		async listConfigurableProviders() { return [provider]; },
		async discoverModels() { discoverCalls += 1; return []; },
	};
	const creds = fakeCredentials({ refs: {} });
	await withHarness({ llm, credentials: creds, rows: [thirdPartyRow()] }, async ({ call, settings }) => {
		// 旧 llm-providers 写/探测关闭（即使 body 合法，零副作用）
		const providerWrite = await call("/llm-providers", { method: "POST", body: { provider: "deepseek-official", settingsNs: "llm-deepseek", baseURL: "https://example.test", apiKey: "T11-KEY-SENTINEL" } });
		assert.equal(providerWrite.status, 409);
		assert.equal(providerWrite.body.error, "dedicated-write-disabled");
		assert.equal(providerWrite.raw.includes("T11-KEY-SENTINEL"), false);
		const probe = await call("/llm-providers/probe", { method: "POST", body: { settingsNs: "llm-deepseek", baseURL: "https://example.test", apiKey: "T11-PROBE-KEY" } });
		assert.equal(probe.status, 409);
		assert.equal(probe.body.error, "dedicated-write-disabled");
		assert.equal(discoverCalls, 0);
		assert.equal(creds.calls.length, 0, "旧模型写路径不得触碰 credentials");
		assert.equal(settings.mutateCalls.length, 0, "旧模型写路径不得调用 settings.mutate");
		// 旧 defaults 写关闭
		const defaults = await call("/defaults", { method: "POST", body: { permissionPreset: "workspace-write", agentPreset: "standard" } });
		assert.equal(defaults.status, 409);
		assert.equal(defaults.body.error, "dedicated-write-disabled");
		// 动态目录中 llm-deepseek 仍标记 dedicated，通用字段不可写
		const { caps, view } = await capsAndView(call, "aten-notes");
		assert.equal(view.ns, "aten-notes");
		const list = (await call("/host-settings/v2/namespaces", { method: "GET" })).body.items;
		assert.equal(list.some((item) => item.ns === "llm-deepseek" && item.editor === "dedicated"), false, "示例行未注册 llm-deepseek 时目录不伪造条目");
		// 通用 prepare 对静态专页 ns（plugin-market）拒绝；不调用宿主 mutate
		await withHarness({ rows: [secretRow({ ns: "plugin-market" })] }, async ({ call: c2, settings: s2 }) => {
			const cv = await capsAndView(c2, "plugin-market");
			const field = fieldOf(cv.view, "model");
			assert.equal(cv.view.editor, "dedicated");
			assert.equal(cv.view.readOnlyReason, "dedicated-page");
			assert.equal(field.writable, false);
			assert.deepEqual(field.allowedOps, []);
			const prep = await c2("/host-settings/v2/prepare", { body: prepareBody({ epoch: cv.caps.epoch, ns: "plugin-market", expectedRevision: 1, channel: "mutate", ops: [{ op: "set", fieldId: field.fieldId }], requestId: requestId(1701) }) });
			assert.equal(prep.status, 403, JSON.stringify(prep.body));
			assert.equal(prep.body.error, "policy-denied");
			const mut = await c2("/host-settings/v2/mutate", { body: { epoch: cv.caps.epoch, policyVersion: HOST_SETTINGS_V2_POLICY_VERSION, requestId: requestId(1702), ns: "plugin-market", expectedRevision: 1, channel: "mutate", ops: [{ op: "set", fieldId: field.fieldId, value: "x" }] } });
			assert.ok([400, 403].includes(mut.status), JSON.stringify(mut.body));
			const sec = await c2("/host-settings/v2/secret", { body: { epoch: cv.caps.epoch, policyVersion: HOST_SETTINGS_V2_POLICY_VERSION, requestId: requestId(1703), ns: "plugin-market", expectedRevision: 1, channel: "secret", slot: { op: "set", fieldId: field.fieldId, value: "SECRET" } } });
			assert.ok([400, 403].includes(sec.status), JSON.stringify(sec.body));
			assert.equal(s2.mutateCalls.length, 0);
		});
	});
	// 静态专页 permission / agent-presets / agent-preset-registry 同样排除通用写（即使目录为空）
	for (const ns of ["permission", "agent-presets", "agent-preset-registry", "llm-deepseek", "llm-pi-ai", "plugin-market"]) {
		await withHarness({ rows: [secretRow({ ns })] }, async ({ call, settings }) => {
			const { caps, view } = await capsAndView(call, ns);
			const field = fieldOf(view, "model");
			assert.equal(view.editor, "dedicated", ns);
			assert.equal(view.readOnlyReason, "dedicated-page", ns);
			assert.equal(field.writable, false, ns);
			const prep = await call("/host-settings/v2/prepare", { body: prepareBody({ epoch: caps.epoch, ns, expectedRevision: 1, channel: "mutate", ops: [{ op: "set", fieldId: field.fieldId }], requestId: requestId(1710) }) });
			assert.equal(prep.status, 403, `${ns}: ${JSON.stringify(prep.body)}`);
			assert.equal(settings.mutateCalls.length, 0, ns);
		});
	}
	// 动态目录失败：不得把专页当空集合/继续通用写；静态专页仍拒绝，通用 prepare/mutate 503 capability-unavailable
	await withHarness({ rows: [secretRow({ ns: "llm-custom" }), secretRow({ ns: "aten-notes" })], llm: { async listConfigurableProviders() { throw new Error("dir-down"); } } }, async ({ call, settings }) => {
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.dynamicRead, true);
		const desc = await call("/host-settings/v2/describe?ns=llm-custom", { method: "GET" });
		assert.equal(desc.status, 200);
		const field = fieldOf(desc.body.view, "model");
		assert.equal(field.writable, false);
		const prep = await call("/host-settings/v2/prepare", { body: prepareBody({ epoch: caps.epoch, ns: "aten-notes", expectedRevision: 1, ops: [{ op: "set", fieldId: "f_placeholder" }] }) });
		assert.equal(prep.status, 503, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "capability-unavailable");
		const mut = await call("/host-settings/v2/mutate", { body: { ...prepareBody({ epoch: caps.epoch, ns: "aten-notes", expectedRevision: 1, ops: [{ op: "set", fieldId: "f_placeholder", value: "x" }] }), ticket: "placeholder-ticket", confirmation: "strong" } });
		assert.equal(mut.status, 503, JSON.stringify(mut.body));
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("T11 目录严格校验与 llm-providers：GET 不返回 apiKeyRef；目录畸形/失败 fail-closed（503/只读）", async () => {
	const refSentinel = "REF_SENTINEL_T11_APIKEY";
	const profileSettings = {
		describe: () => [
			{ ns: "llm-custom", value: { providers: { deepseek: { baseURL: "https://api.deepseek.com", apiKeyEnv: refSentinel } } } },
		],
	};
	const llm = {
		async listProviders() { return [{ id: "deepseek-official", name: "DeepSeek" }]; },
		async listConfigurableProviders() {
			return [{ provider: "deepseek-official", displayName: "DeepSeek", settingsNs: "llm-custom", settingsPath: ["providers", "deepseek"] }];
		},
	};
	const creds = fakeCredentials({ refs: { [refSentinel]: { configured: true, source: "file", writable: true } } });
	await withHarness({ settings: profileSettings, llm, credentials: creds }, async ({ call }) => {
		const res = await call("/llm-providers", { method: "GET" });
		assert.equal(res.status, 200, res.raw);
		const row = res.body.providers.find((item) => item.id === "deepseek-official");
		assert.equal(row.keyConfigured, true);
		assert.equal(row.keyStatus, "configured");
		// #263 A1 只读：keyWritable 不得由 credentials.info.writable 推导为 true；内部 settings 路径不进 DTO。
		assert.equal(row.keyWritable, false);
		assert.equal(Object.hasOwn(row, "settingsNs"), false, "GET 不得返回内部 settingsNs");
		assert.equal(Object.hasOwn(row, "settingsPath"), false, "GET 不得返回内部 settingsPath");
		assert.equal(row.baseURL, "https://api.deepseek.com/");
		assert.equal(Object.hasOwn(row, "apiKeyRef"), false, "GET 不得返回引用名");
		for (const item of res.body.providers) assert.equal(Object.hasOwn(item, "apiKeyRef"), false);
		assert.equal(res.raw.includes(refSentinel), false, "响应不得含 ref 哨兵");
		assert.equal(res.raw.includes("apiKeyRef"), false);
		assert.ok(creds.describeCalls.some((ref) => String(ref).includes(refSentinel)), "宿主内部仍可用 ref 查询 configured/writable");
	});
	// 目录含畸形项：不得静默过滤成功；capabilities/describe/namespaces 只读，写通道 503 零副作用
	const malformedLlm = {
		async listProviders() { return []; },
		async listConfigurableProviders() { return [{ provider: "custom", settingsNs: "llm-custom" }, { bad: true }]; },
	};
	await withHarness({ rows: [secretRow({ ns: "aten-notes" })], llm: malformedLlm }, async ({ call, settings }) => {
		const providers = await call("/llm-providers", { method: "GET" });
		assert.equal(providers.status, 503, JSON.stringify(providers.body));
		assert.equal(providers.body.error, "llm-providers-unavailable");
		const caps = (await call("/host-settings/v2/capabilities", { method: "GET" })).body;
		assert.equal(caps.features.scalarWrite, false);
		assert.equal(caps.reasons.scalarWrite, "dedicated-directory-unavailable");
		assert.equal(caps.features.structuredWrite, false);
		assert.equal(caps.features.secretWrite, false);
		assert.equal(caps.reasons.secretWrite, "dedicated-directory-unavailable");
		assert.equal(caps.features.credentialWrite, false);
		assert.equal(caps.features.auditRead, true, "目录畸形仍不依赖审计可读");
		const desc = (await call("/host-settings/v2/describe?ns=aten-notes", { method: "GET" })).body.view;
		assert.equal(desc.readOnlyReason, "dedicated-directory-unavailable");
		assert.equal(desc.fields.every((field) => field.writable === false), true);
		const nsList = (await call("/host-settings/v2/namespaces", { method: "GET" })).body.items;
		assert.equal(nsList.find((item) => item.ns === "aten-notes").readOnlyReason, "dedicated-directory-unavailable");
		const prep = await call("/host-settings/v2/prepare", { body: prepareBody({ epoch: caps.epoch, ns: "aten-notes", expectedRevision: 1, ops: [{ op: "set", fieldId: "f_placeholder" }] }) });
		assert.equal(prep.status, 503, JSON.stringify(prep.body));
		assert.equal(prep.body.error, "capability-unavailable");
		const sec = await call("/host-settings/v2/secret", { body: { epoch: caps.epoch, policyVersion: HOST_SETTINGS_V2_POLICY_VERSION, requestId: requestId(1850), ns: "aten-notes", expectedRevision: 1, channel: "secret", slot: { op: "set", fieldId: "f_placeholder" } } });
		assert.equal(sec.status, 503, JSON.stringify(sec.body));
		assert.equal(sec.body.error, "capability-unavailable");
		assert.equal(settings.mutateCalls.length, 0);
	});
});

test("T11 T10 凭据/密钥写锁内重解析动态专页目录：execute 锁内新增专页拒绝、目录失败 503，零 credentials/settings 写", async () => {
	// credential：prepare 前目录空；execute 路由读一次空目录，锁内重解析出现目标 ns → 403 零写
	let phase = "before";
	let execDirCalls = 0;
	const llm = {
		async listConfigurableProviders() {
			if (phase === "before") return [];
			execDirCalls += 1;
			return execDirCalls === 1 ? [] : [{ provider: "custom", settingsNs: "web-deepseek-api" }];
		},
	};
	const creds = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), llm, rows: [credentialRow()], credentials: creds }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1860), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		phase = "exec";
		const res = await call("/host-settings/v2/credential", {
			body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "LOCK-DEDICATED-SECRET" }, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(res.status, 403, JSON.stringify(res.body));
		assert.equal(creds.calls.filter((c) => c.op === "set").length, 0);
		assert.ok(execDirCalls >= 2, "锁内必须再次解析目录，不沿用锁前集合/路由集合");
	});
	// credential：execute 锁内目录抛错 → 503 capability-unavailable 零写
	let phaseFail = "before";
	let failDirCalls = 0;
	const llmFail = {
		async listConfigurableProviders() {
			if (phaseFail === "before") return [];
			failDirCalls += 1;
			if (failDirCalls === 1) return [];
			throw new Error("directory-down-in-lock");
		},
	};
	const credsFail = fakeCredentials({ refs: { DEEPSEEK_SEARCH_API_KEY: { configured: true, source: "file", writable: true } } });
	await withHarness({ ...credentialTrustOptions(), llm: llmFail, rows: [credentialRow()], credentials: credsFail }, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "web-deepseek-api");
		const search = fieldOf(view, "searchApiKeyEnv");
		const body = t10Body({ epoch: caps.epoch, ns: "web-deepseek-api", channel: "credential", requestId: requestId(1861), slot: { op: "set", fieldId: search.fieldId } });
		const prep = await call("/host-settings/v2/credential", { body });
		assert.equal(prep.status, 200);
		phaseFail = "exec";
		const res = await call("/host-settings/v2/credential", {
			body: { ...body, slot: { op: "set", fieldId: search.fieldId, value: "LOCK-FAIL" }, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(res.status, 503, JSON.stringify(res.body));
		assert.equal(res.body.error, "capability-unavailable");
		assert.equal(credsFail.calls.filter((c) => c.op === "set").length, 0);
		assert.ok(failDirCalls >= 2);
	});
	// config secret：execute 锁内新增专页目录 → 403 零 settings.mutate
	let phaseSecret = "before";
	let secretDirCalls = 0;
	const llmSecret = {
		async listConfigurableProviders() {
			if (phaseSecret === "before") return [];
			secretDirCalls += 1;
			return secretDirCalls === 1 ? [] : [{ provider: "custom", settingsNs: "third-party-secret" }];
		},
	};
	const row = secretRow();
	await withHarness({ ...secretHarnessOptions({ row }), llm: llmSecret }, async ({ call, settings }) => {
		const { caps, view } = await capsAndView(call, "third-party-secret");
		const apiKey = fieldOf(view, "apiKey");
		const body = t10Body({ epoch: caps.epoch, requestId: requestId(1862), slot: { op: "set", fieldId: apiKey.fieldId } });
		const prep = await call("/host-settings/v2/secret", { body });
		assert.equal(prep.status, 200, JSON.stringify(prep.body));
		phaseSecret = "exec";
		const res = await call("/host-settings/v2/secret", {
			body: { ...body, slot: { op: "set", fieldId: apiKey.fieldId, value: "LOCK-SECRET" }, ticket: prep.body.ticket, confirmation: "strong" },
		});
		assert.equal(res.status, 403, JSON.stringify(res.body));
		assert.equal(settings.mutateCalls.length, 0);
		assert.ok(secretDirCalls >= 2, "secret 锁内必须重新解析动态目录");
	});
});

test("T12 列表投影：namespace writable/pluginId 与 describe pluginId（宿主能提供时显示，缺失安全省略）", async () => {
	await withHarness({
		rows: [thirdPartyRow()],
		configEditor: {
			entries: () => [{ options: { id: "aten-notes", name: "@fixture/dsh-aten-notes" } }],
			load: () => ({}),
		},
	}, async ({ call }) => {
		const { caps, view } = await capsAndView(call, "aten-notes");
		assert.equal(caps.features.scalarWrite, true);
		const list = (await call("/host-settings/v2/namespaces", { method: "GET" })).body.items;
		const item = list.find((entry) => entry.ns === "aten-notes");
		assert.equal(item.writable, true, "有可写字段的目录项标记 writable");
		assert.equal(item.pluginId, "@fixture/dsh-aten-notes", "宿主 configEditor 唯一 entry 提供插件归属");
		assert.equal(view.pluginId, "@fixture/dsh-aten-notes");
		// 专用页目录项不可写；即便条目带插件的 configEditor 归属也不得误标可修改
		const dedicated = await withHarness({ rows: [secretRow({ ns: "plugin-market" })], configEditor: { entries: () => [{ options: { id: "plugin-market", name: "@fixture/dsh-market" } }], load: () => ({}) } }, async ({ call: c2 }) => {
			const items = (await c2("/host-settings/v2/namespaces", { method: "GET" })).body.items;
			return items.find((entry) => entry.ns === "plugin-market");
		});
		assert.equal(dedicated.writable, false);
		assert.equal(dedicated.pluginId, "@fixture/dsh-market");
	});
	// 缺 configEditor 归属：不伪造 pluginId
	await withHarness({ rows: [thirdPartyRow()] }, async ({ call }) => {
		const items = (await call("/host-settings/v2/namespaces", { method: "GET" })).body.items;
		const item = items.find((entry) => entry.ns === "aten-notes");
		assert.equal(Object.hasOwn(item, "pluginId"), false);
		assert.equal(item.writable, true);
	});
});

test("T12 复核 pluginId 收紧为 npm 包名白名单：file/C:/../多斜杠/冒号/.. 等一律省略", async () => {
	for (const bad of ["file:/etc/passwd", "C:\\evil", "../evil", "@scope/a/b", "@scope//x", "pkg..name", "pkg:tag", "UPPER/pkg"]) {
		await withHarness({
			rows: [thirdPartyRow()],
			configEditor: {
				entries: () => [{ options: { id: "aten-notes", name: bad } }],
				load: () => ({}),
			},
		}, async ({ call }) => {
			const list = await call("/host-settings/v2/namespaces", { method: "GET" });
			const item = list.body.items.find((entry) => entry.ns === "aten-notes");
			assert.equal(Object.hasOwn(item, "pluginId"), false, `非法插件名必须省略: ${bad}`);
			const desc = await call("/host-settings/v2/describe?ns=aten-notes", { method: "GET" });
			assert.equal(desc.status, 200);
			assert.equal(Object.hasOwn(desc.body.view, "pluginId"), false, `describe 非法插件名必须省略: ${bad}`);
		});
	}
	await withHarness({
		rows: [thirdPartyRow()],
		configEditor: {
			entries: () => [{ options: { id: "aten-notes", name: "@sample/dsh-notes" } }],
			load: () => ({}),
		},
	}, async ({ call }) => {
		const list = await call("/host-settings/v2/namespaces", { method: "GET" });
		const item = list.body.items.find((entry) => entry.ns === "aten-notes");
		assert.equal(item.pluginId, "@sample/dsh-notes");
	});
});
