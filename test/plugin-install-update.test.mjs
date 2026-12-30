// issue #146：配置渠道安装/升级 + 宿主事务/自动回滚投影。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let apply;
let testHome;
test.before(async () => {
	testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-plugin-install-"));
	process.env.HOME = testHome;
	({ apply } = await import("../lib/index.js"));
});
test.after(async () => { await rm(testHome, { recursive: true, force: true }); });

const CONFIG = {
	path: "/m", authToken: "1234567890123456", cookieName: "dsh_mobile_token", trustedHosts: [],
	sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up", maxConnections: 4,
	warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: "minimal",
	rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" }, approvalMode: "mobile",
};

class FakeResponse extends EventEmitter {
	constructor() { super(); this.headersSent = false; this.chunks = []; }
	writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); return true; }
	end(chunk = "") { if (chunk !== "") this.chunks.push(String(chunk)); this.writableEnded = true; this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}
class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", body, headers = null) {
		super(); this.url = url; this.method = method; this.body = body;
		this.headers = headers === null
			? {
				host: "127.0.0.1",
				"x-mobile-token": CONFIG.authToken,
				"content-type": "application/json",
				...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(JSON.stringify(body))) }),
			}
			: { ...headers };
		this.socket = { remoteAddress: "127.0.0.1" }; this.complete = true; this.readable = true; this.destroyed = false;
	}
	on(event, handler) {
		if (event === "data" && this.body !== undefined) setImmediate(() => handler(Buffer.from(JSON.stringify(this.body))));
		if (event === "end") setImmediate(() => handler());
		return this;
	}
	pause() {}
}

async function createHarness({ pluginManager, pluginInventory, runtime } = {}) {
	const routes = [];
	const handlers = [];
	// #183：每个用例独立 profile，避免共享同一宿主 lease（真实环境中这正是期望的全局互斥）。
	const profileDir = await mkdtemp(join(testHome, "profile-"));
	await writeFile(join(profileDir, "package.json"), "{}");
	const provided = new Map([
		["sessions", { get: () => undefined, list: () => [] }],
		["profileContext", { dir: profileDir, name: "fixture" }],
	]);
	if (pluginManager !== undefined) provided.set("pluginManager", pluginManager);
	if (pluginInventory !== undefined) provided.set("pluginInventory", pluginInventory);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43140, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on(event, handler) { handlers.push([event, handler]); return () => {}; },
		effect(callback) { const d = callback?.(); return typeof d === "function" ? d : () => {}; },
		inject() {},
	};
	const dispose = apply(ctx, CONFIG, runtime);
	return {
		route: routes.find((r) => r.path === "/m/api").handler,
		handlers,
		profileDir,
		clean() { dispose?.(); },
	};
}

async function call(route, url, { method = "GET", body, headers = null } = {}) {
	const req = new FakeRequest(url, method, body, headers);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	await finished;
	const raw = res.chunks.join("");
	let parsed;
	try { parsed = JSON.parse(raw); } catch { parsed = raw; }
	return { status: res.statusCode, body: parsed };
}

const bundle = (name, overrides = {}) => ({
	name, version: "1.0.0", enabled: true, official: false, availability: "profile",
	installed: true, optional: false, removable: true, rows: [], overrides: [], ...overrides,
});
const catalog = (name, version = "1.0.0") => bundle(name, {
	installed: false, availability: "missing", version, installTarget: { spec: `${name}@${version}`, version },
});

const inventory = (pluginManager) => createHarness({
	pluginManager,
	pluginInventory: { async list() { return { entries: [] }; } },
});

async function waitOp(route, opId) {
	for (let i = 0; i < 100; i++) {
		const res = await call(route, `/m/api/plugin-inventory/op?opId=${encodeURIComponent(opId)}`);
		if (res.body?.operation?.status !== "running") return res.body.operation;
		await new Promise((r) => setTimeout(r, 5));
	}
	throw new Error("operation did not settle");
}

const installable = async (route) => (await call(route, "/m/api/plugin-inventory")).body.installable;

test("清单扩展：安装候选来自宿主 installTarget；已安装 bundle 标记 canUpdate", async () => {
	const h = await inventory({ async listBundles() { return [bundle("dsh-installed", { update: "registry" }), catalog("dsh-new", "2.0.0")]; } });
	try {
		const { body } = await call(h.route, "/m/api/plugin-inventory");
		assert.equal(body.installable.length, 1);
		assert.equal(body.installable[0].name, "dsh-new");
		assert.equal(body.installable[0].version, "2.0.0");
		const installed = body.plugins.find((p) => p.packageName === "dsh-installed");
		assert.equal(installed.management.canUpdate, true);
		assert.equal(installed.updateKind, "registry");
	} finally { h.clean(); }
});

test("安装成功：只用宿主 spec，进度事件可见，成功后版本刷新", async () => {
	let calls = 0;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const manager = {
		async listBundles() { return [catalog("dsh-new", "2.0.0")]; },
		async installBundle(spec, options) {
			calls += 1;
			assert.equal(spec, "dsh-new@2.0.0", "spec 必须来自宿主 installTarget");
			assert.equal(options.expected.version, "2.0.0");
			assert.equal(typeof options.requestId, "string");
			const state = h.handlers.find(([event]) => event === "plugin-manager/install-state")?.[1];
			state?.({ requestId: options.requestId, phase: "installing" });
			await gate;
			state?.({ requestId: options.requestId, phase: "applying" });
			return { application: "applied", changed: true, version: "2.0.0", stage: "install", target: spec };
		},
	};
	const h = await inventory(manager);
	try {
		// #175 P2：name 与 spec 互斥；本用例验证 name 路径只用宿主 installTarget 的 spec。
		// （原测试刻意传入 spec: "evil-package" 验证被忽略；P2 后该组合改为 400，故此处只传 name。）
		const started = await call(h.route, "/m/api/plugin-inventory/install", { method: "POST", body: { name: "dsh-new" } });
		assert.equal(started.status, 200);
		assert.equal(started.body.operation.status, "running");
		const opId = started.body.operation.opId;
		const mid = await call(h.route, `/m/api/plugin-inventory/op?opId=${opId}`);
		assert.equal(mid.body.operation.steps.find((s) => s.key === "install").state, "running");
		release();
		const done = await waitOp(h.route, opId);
		assert.equal(done.status, "succeeded");
		assert.equal(done.version, "2.0.0");
		assert.equal(calls, 1);
		assert.equal(done.steps.every((s) => s.state === "done"), true);
	} finally { h.clean(); }
});

test("安装失败：宿主自动回滚在结果中可见；异常逃逸标记结果未知", async () => {
	const h = await inventory({
		async listBundles() { return [catalog("dsh-bad")]; },
		async installBundle() {
			return { application: "failed", changed: false, error: { code: "incompatible-version" }, stage: "install", target: "dsh-bad@1.0.0" };
		},
	});
	try {
		const started = await call(h.route, "/m/api/plugin-inventory/install", { method: "POST", body: { name: "dsh-bad" } });
		const done = await waitOp(h.route, started.body.operation.opId);
		assert.equal(done.status, "failed");
		assert.equal(done.errorCode, "incompatible-version");
		assert.equal(done.rolledBack, true);
		assert.equal(done.outcomeUnknown, false);
	} finally { h.clean(); }

	const h2 = await inventory({
		async listBundles() { return [catalog("dsh-boom")]; },
		async installBundle() { throw new Error("/home/secret stack"); },
	});
	try {
		const started = await call(h2.route, "/m/api/plugin-inventory/install", { method: "POST", body: { name: "dsh-boom" } });
		const done = await waitOp(h2.route, started.body.operation.opId);
		assert.equal(done.status, "failed");
		assert.equal(done.outcomeUnknown, true);
		assert.equal(JSON.stringify(done).includes("/home/secret"), false);
	} finally { h2.clean(); }
});

test("升级成功/需重启：宿主事务结果透传，不需手工 npm", async () => {
	let received;
	const h = await inventory({
		async listBundles() { return [bundle("dsh-up", { update: "registry" })]; },
		async updateBundle(name, version, options) {
			received = { name, version, options };
			return { from: "1.0.0", to: "1.1.0", step: "install", result: { application: "restart-required", changed: true, version: "1.1.0", stage: "install", target: `${name}@${version}` } };
		},
	});
	try {
		const started = await call(h.route, "/m/api/plugin-inventory/update", { method: "POST", body: { name: "dsh-up", version: "1.1.0", spec: "evil" } });
		assert.equal(started.status, 200);
		const done = await waitOp(h.route, started.body.operation.opId);
		assert.equal(done.status, "succeeded");
		assert.equal(done.version, "1.1.0");
		assert.equal(done.restartRequired, true);
		assert.deepEqual({ name: received.name, version: received.version }, { name: "dsh-up", version: "1.1.0" });
		assert.equal(typeof received.options.requestId, "string");
		assert.equal("spec" in received.options, false, "registry 升级不接受 App 传 Git spec");
  } finally { h.clean(); }
});

test("#279 当前连接插件可升级：清单 canUpdate:true，POST 更新取锁并调用 manager.updateBundle", async () => {
	const currentName = "@marktrue/dsh-mobile-remote";
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	let received;
	const h = await inventory({
		async listBundles() {
			return [
				bundle(currentName, { version: "3.3.0", update: "registry" }),
				bundle("dsh-other", { version: "1.0.0", update: "registry" }),
				bundle("dsh-git", { version: "1.0.0", update: "git" }),
			];
		},
		async updateBundle(name, version, options) {
			received = { name, version, options };
			await gate;
			return { from: "3.3.0", to: version, step: "install", result: { application: "applied", changed: true, version, stage: "install", target: `${name}@${version}` } };
		},
	});
	try {
		const inventoryBody = (await call(h.route, "/m/api/plugin-inventory")).body;
		const current = inventoryBody.plugins.find((p) => p.packageName === currentName);
		assert.equal(current.current, true);
		assert.equal(current.updateKind, "registry", "updateKind 仍如实反映宿主能力");
		assert.equal(current.management.canUpdate, true, "当前连接插件 registry 恢复可升级");
		const other = inventoryBody.plugins.find((p) => p.packageName === "dsh-other");
		assert.equal(other.management.canUpdate, true);
		assert.equal(inventoryBody.plugins.find((p) => p.packageName === "dsh-git").management.canUpdate, false);

		const started = await call(h.route, "/m/api/plugin-inventory/update", {
			method: "POST",
			body: { name: currentName, version: "3.4.0" },
		});
		assert.equal(started.status, 200, JSON.stringify(started.body));
		assert.equal(started.body.operation.action, "update");
		assert.equal(started.body.operation.name, currentName);
		assert.equal(started.body.operation.targetVersion, "3.4.0");
		// updateBundle 已进入（被 gate 挂起）：共享 mutation 锁已持有。
		for (let i = 0; i < 100 && received === undefined; i++) await new Promise((r) => setTimeout(r, 5));
		assert.ok(received, "必须调用宿主 manager.updateBundle");
		assert.equal(received.name, currentName);
		assert.equal(received.version, "3.4.0");
		assert.equal(typeof received.options.requestId, "string");
		assert.equal(received.options.requestId, started.body.operation.opId);
		assert.equal("spec" in received.options, false, "升级不接受 App 传 spec");
		assert.equal(existsSync(join(h.profileDir, "package.json.mobile-mutation.lock")), true, "更新进行中必须持有共享 mutation 锁");

		// 锁被占用期间，另一个 mutation（另一插件/current）稳定 409 busy。
		const busy = await call(h.route, "/m/api/plugin-inventory/update", { method: "POST", body: { name: "dsh-other", version: "2.0.0" } });
		assert.equal(busy.status, 409);
		assert.equal(busy.body.error, "plugin-mutation-busy");

		release();
		const done = await waitOp(h.route, started.body.operation.opId);
		assert.equal(done.status, "succeeded");
		assert.equal(done.action, "update");
		assert.equal(existsSync(join(h.profileDir, "package.json.mobile-mutation.lock")), false, "settle 后必须释放锁");
		// 旧 opId 不会持久化到新插件实例：新 harness 查不到（404）。
		const h2 = await inventory({ async listBundles() { return []; } });
		try {
			const gone = await call(h2.route, `/m/api/plugin-inventory/op?opId=${encodeURIComponent(started.body.operation.opId)}`);
			assert.equal(gone.status, 404);
			assert.equal(gone.body.error, "plugin-operation-not-found");
		} finally { h2.clean(); }
	} finally { h.clean(); }
});

test("#279 当前插件更新：未认证仍 401；install/inspect 的 current 保护仍 409", async () => {
	const currentName = "@marktrue/dsh-mobile-remote";
	const h = await inventory({
		async listBundles() { return [bundle(currentName, { version: "3.3.0", update: "registry" })]; },
		async updateBundle() { throw new Error("must not run"); },
		async inspect() { return { status: "refused", problem: "already-installed", reason: `${currentName} is already installed` }; },
	});
	try {
		const unauth = await call(h.route, "/m/api/plugin-inventory/update", {
			method: "POST",
			body: { name: currentName, version: "3.4.0" },
			headers: { host: "127.0.0.1", "content-type": "application/json" },
		});
		assert.equal(unauth.status, 401);
		assert.equal(unauth.body.error, "auth-required");
		const installByName = await call(h.route, "/m/api/plugin-inventory/install", { method: "POST", body: { name: currentName } });
		assert.equal(installByName.status, 409);
		assert.equal(installByName.body.error, "current-plugin-update-desktop-required");
		const inspect = await call(h.route, "/m/api/plugin-inventory/inspect", { method: "POST", body: { spec: `${currentName}@3.4.0` } });
		assert.equal(inspect.status, 409);
		assert.deepEqual(inspect.body, { ok: false, error: "current-plugin-update-desktop-required" });
		const installBySpec = await call(h.route, "/m/api/plugin-inventory/install", { method: "POST", body: { spec: `${currentName}@3.4.0` } });
		assert.equal(installBySpec.status, 409);
		assert.deepEqual(installBySpec.body, { ok: false, error: "current-plugin-update-desktop-required" });
	} finally { h.clean(); }
});

test("#279 当前插件更新锁：成功/失败/restart-required settle 后释放，后续 mutation 可进入", async () => {
	const currentName = "@marktrue/dsh-mobile-remote";
	for (const mode of ["success", "failed", "restart-required"]) {
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const calls = [];
		const h = await inventory({
			async listBundles() { return [bundle(currentName, { version: "3.3.0", update: "registry" }), bundle("dsh-other", { version: "1.0.0", update: "registry" })]; },
			async updateBundle(name, version) {
				calls.push({ name, version });
				if (calls.length === 1) await gate;
				if (mode === "failed") {
					return { from: "3.3.0", to: version, step: "install", result: { application: "failed", changed: false, error: { code: "operation-error" }, stage: "install", target: `${name}@${version}` } };
				}
				return { from: "3.3.0", to: version, step: "install", result: { application: mode === "restart-required" ? "restart-required" : "applied", changed: true, version, stage: "install", target: `${name}@${version}` } };
			},
		});
		try {
			const started = await call(h.route, "/m/api/plugin-inventory/update", { method: "POST", body: { name: currentName, version: "3.4.0" } });
			assert.equal(started.status, 200, mode);
			release();
			const done = await waitOp(h.route, started.body.operation.opId);
			if (mode === "failed") {
				assert.equal(done.status, "failed", mode);
			} else {
				assert.equal(done.status, "succeeded", mode);
				assert.equal(done.restartRequired, mode === "restart-required", mode);
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(existsSync(join(h.profileDir, "package.json.mobile-mutation.lock")), false, `${mode}: 锁必须释放`);
			const next = await call(h.route, "/m/api/plugin-inventory/update", { method: "POST", body: { name: "dsh-other", version: "2.0.0" } });
			assert.equal(next.status, 200, `${mode}: settle 后后续 mutation 可进入`);
			await waitOp(h.route, next.body.operation.opId);
		} finally { h.clean(); }
	}
});

test("升级失败：已恢复到旧版本 / 恢复失败分别可见；不伪造成功", async () => {
	let restoreMode = "ok";
	const h = await inventory({
		async listBundles() { return [bundle("dsh-up", { update: "registry" })]; },
		async updateBundle() {
			return {
				from: "1.0.0", to: "1.1.0", step: "install",
				result: { application: "failed", changed: false, error: { code: "operation-error" }, stage: "install", target: "dsh-up@1.1.0" },
				restore: restoreMode === "ok"
					? { application: "applied", changed: true, version: "1.0.0", stage: "install", target: "dsh-up@1.0.0" }
					: { application: "failed", changed: false, error: { code: "operation-error" }, stage: "install", target: "dsh-up@1.0.0" },
			};
		},
	});
	try {
		const started = await call(h.route, "/m/api/plugin-inventory/update", { method: "POST", body: { name: "dsh-up", version: "1.1.0" } });
		const rolled = await waitOp(h.route, started.body.operation.opId);
		assert.equal(rolled.status, "failed");
		assert.equal(rolled.rolledBack, true);
		assert.equal(rolled.rollbackFailed, false);
		restoreMode = "failed";
		const started2 = await call(h.route, "/m/api/plugin-inventory/update", { method: "POST", body: { name: "dsh-up", version: "1.1.0" } });
		const broken = await waitOp(h.route, started2.body.operation.opId);
		assert.equal(broken.status, "failed");
		assert.equal(broken.rollbackFailed, true);
	} finally { h.clean(); }
});

test("版本检查：只对 registry 可升级 bundle；返回 newer 列表/拒绝原因", async () => {
	const h = await inventory({
		async listBundles() { return [bundle("dsh-up", { update: "registry" }), bundle("dsh-git", { update: "git" }), bundle("dsh-fixed")]; },
		async listVersions(name) {
			assert.equal(name, "dsh-up");
			return { status: "listed", installed: "1.0.0", registry: "https://registry.test", attempts: [], omitted: 0, versions: [
				{ version: "1.2.0", tags: ["latest"], prerelease: false, bundle: true },
				{ version: "1.1.0", tags: [], prerelease: false, bundle: true, incompatible: { name, version: "1.1.0", runtimeVersion: "0.2.2", requirements: { "engines.dsh": ">=0.3.0" } } },
			] };
		},
	});
	try {
		const ok = await call(h.route, "/m/api/plugin-inventory/versions?name=dsh-up");
		assert.equal(ok.status, 200);
		assert.equal(ok.body.versions[0].version, "1.2.0");
		assert.match(ok.body.versions[1].incompatible.requirements, /engines\.dsh/);
		assert.equal((await call(h.route, "/m/api/plugin-inventory/versions?name=dsh-git")).status, 409);
		assert.equal((await call(h.route, "/m/api/plugin-inventory/versions?name=nope")).status, 404);
	} finally { h.clean(); }

	const refused = await inventory({
		async listBundles() { return [bundle("dsh-up", { update: "registry" })]; },
		async listVersions() { return { status: "refused", problem: "network", reason: "offline", attempts: [] }; },
	});
	try {
		const res = await call(refused.route, "/m/api/plugin-inventory/versions?name=dsh-up");
		assert.equal(res.status, 200);
		assert.equal(res.body.status, "refused");
		assert.equal(res.body.problem, "network");
	} finally { refused.clean(); }
});

test("安装/升级约束与取消：不可安装、非 registry、重复操作、取消链路", async () => {
	let releaseInstall;
	const installGate = new Promise((resolve) => { releaseInstall = resolve; });
	let cancelled = 0;
	const h = await inventory({
		async listBundles() { return [catalog("dsh-new"), bundle("dsh-git", { update: "git" })]; },
		async installBundle() { await installGate; return { application: "cancelled", changed: false, stage: "install", target: "dsh-new@1.0.0" }; },
		async cancelInstall(requestId) { cancelled += 1; assert.equal(typeof requestId, "string"); return { status: "cancelled" }; },
	});
	try {
		assert.equal((await call(h.route, "/m/api/plugin-inventory/install", { method: "POST", body: { name: "dsh-nope" } })).status, 400);
		assert.equal((await call(h.route, "/m/api/plugin-inventory/update", { method: "POST", body: { name: "dsh-git", version: "1.1.0" } })).status, 409);
		const started = await call(h.route, "/m/api/plugin-inventory/install", { method: "POST", body: { name: "dsh-new" } });
		assert.equal(started.status, 200);
		const duplicate = await call(h.route, "/m/api/plugin-inventory/install", { method: "POST", body: { name: "dsh-new" } });
		assert.equal(duplicate.status, 409);
		assert.equal(duplicate.body.error, "plugin-mutation-busy");
		assert.equal(duplicate.body.operation.action, "install");
		const cancel = await call(h.route, "/m/api/plugin-inventory/op/cancel", { method: "POST", body: { opId: started.body.operation.opId } });
		assert.equal(cancel.status, 200);
		assert.equal(cancel.body.cancel, "cancelled");
		assert.equal(cancelled, 1);
		releaseInstall();
		const done = await waitOp(h.route, started.body.operation.opId);
		assert.equal(done.status, "cancelled");
		assert.equal(done.cancelled, true);
		// 方法约束
		assert.equal((await call(h.route, "/m/api/plugin-inventory/install")).status, 405);
	} finally { h.clean(); }
});

test("卸载：宿主 removeBundle 结果透传；失败标记结果未知；取消不适用", async () => {
	let removed = 0;
	const h = await inventory({
		async listBundles() { return [bundle("dsh-remove", { removable: true })]; },
		async removeBundle(name) { removed += 1; assert.equal(name, "dsh-remove"); return { application: "applied", changed: true, stage: "remove", target: name }; },
	});
	try {
		const started = await call(h.route, "/m/api/plugin-inventory/uninstall", { method: "POST", body: { name: "dsh-remove" } });
		assert.equal(started.status, 200);
		const done = await waitOp(h.route, started.body.operation.opId);
		assert.equal(done.action, "uninstall");
		assert.equal(done.status, "succeeded");
		assert.equal(removed, 1);
		assert.equal(done.outcomeUnknown, false);

		const cancel = await call(h.route, "/m/api/plugin-inventory/op/cancel", { method: "POST", body: { opId: done.opId } });
		assert.equal(cancel.status, 200);
		assert.equal(cancel.body.cancel, "not-running");
	} finally { h.clean(); }

	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const h2 = await inventory({
		async listBundles() { return [bundle("dsh-remove", { removable: true })]; },
		async removeBundle() { await gate; return { application: "failed", changed: false, error: { code: "operation-error" }, stage: "remove", target: "dsh-remove" }; },
	});
	try {
		const started = await call(h2.route, "/m/api/plugin-inventory/uninstall", { method: "POST", body: { name: "dsh-remove" } });
		const cancel = await call(h2.route, "/m/api/plugin-inventory/op/cancel", { method: "POST", body: { opId: started.body.operation.opId } });
		assert.equal(cancel.status, 409, "卸载不可取消，必须明确拒绝");
		release();
		const done = await waitOp(h2.route, started.body.operation.opId);
		assert.equal(done.status, "failed");
		assert.equal(done.outcomeUnknown, true, "卸载失败不能断言已完全回滚");
	} finally { h2.clean(); }
});

test("启停：宿主 setBundleEnabled；重启需求透传；readOnly/未安装被拒绝", async () => {
	const calls = [];
	const manager = {
		async listBundles() { return [bundle("dsh-toggle", { update: "registry" }), bundle("dsh-locked", { readOnlyReason: "management-required" })]; },
		async setBundleEnabled(name, enabled) { calls.push({ name, enabled }); return { application: "restart-required", changed: true, stage: "enable", target: name, enabled }; },
	};
	const h = await inventory(manager);
	try {
		const disable = await call(h.route, "/m/api/plugin-inventory/toggle", { method: "POST", body: { name: "dsh-toggle", enabled: false } });
		assert.equal(disable.status, 200);
		const done = await waitOp(h.route, disable.body.operation.opId);
		assert.equal(done.action, "toggle");
		assert.equal(done.status, "succeeded");
		assert.equal(done.restartRequired, true);
		assert.deepEqual(calls[0], { name: "dsh-toggle", enabled: false });
		const locked = await call(h.route, "/m/api/plugin-inventory/toggle", { method: "POST", body: { name: "dsh-locked", enabled: true } });
		assert.equal(locked.status, 409);
		assert.equal(locked.body.error, "management-required");
		const missing = await call(h.route, "/m/api/plugin-inventory/toggle", { method: "POST", body: { name: "nope", enabled: true } });
		assert.equal(missing.status, 404);
	} finally { h.clean(); }
});

test("重启：必须显式 confirm，调用宿主重启执行器，绝不自动重启", async () => {
	const restarts = [];
	const h = await createHarness({
		pluginManager: { async listBundles() { return []; } },
		pluginInventory: { async list() { return { entries: [] }; } },
		runtime: {
			pluginUpdates: { restartForm: () => "web-foreground" },
			pluginManagement: { restart: ({ plan, pid }) => { restarts.push({ plan, pid }); return { ok: true, pid: 123 }; } },
		},
	});
	try {
		const noConfirm = await call(h.route, "/m/api/plugin-inventory/restart", { method: "POST", body: {} });
		assert.equal(noConfirm.status, 400);
		assert.equal(noConfirm.body.error, "restart-confirmation-required");
		assert.equal(restarts.length, 0, "未确认不得触发重启");
		const ok = await call(h.route, "/m/api/plugin-inventory/restart", { method: "POST", body: { confirm: true } });
		assert.equal(ok.status, 200);
		assert.equal(ok.body.accepted, true);
		assert.equal(restarts.length, 1);
		assert.equal(restarts[0].pid, process.pid);
		assert.equal(restarts[0].plan.mode, "respawn");
		assert.equal(JSON.stringify(ok.body).includes("bash"), false);
	} finally { h.clean(); }
});

test("卸载/启停的客户端权限原因与半卸载：清单 management 字段来自宿主事实", async () => {
	const h = await createHarness({
		pluginManager: {
			async listBundles() {
				return [
					bundle("dsh-removable", { removable: true }),
					bundle("dsh-protected", { removable: false }),
					bundle("dsh-locked", { readOnlyReason: "management-required" }),
				];
			},
		},
		pluginInventory: { async list() { return { entries: [] }; } },
	});
	try {
		const { body } = await call(h.route, "/m/api/plugin-inventory");
		const removable = body.plugins.find((p) => p.packageName === "dsh-removable");
		assert.equal(removable.management.canUninstall, true);
		assert.equal(removable.management.canToggle, true);
		const protectedRow = body.plugins.find((p) => p.packageName === "dsh-protected");
		assert.equal(protectedRow.management.canUninstall, false);
		assert.equal(protectedRow.management.toggleReasonCode, "not-removable");
		const locked = body.plugins.find((p) => p.packageName === "dsh-locked");
		assert.equal(locked.management.canUninstall, false);
		assert.equal(locked.management.canToggle, false);
		assert.equal(locked.management.toggleReasonCode, "management-required");
	} finally { h.clean(); }
});

test("entry 级启停：GET/POST 同一授权条件、严格请求/确认/期望状态/在途拒绝；overridden/未知枚举不报成功（含 bundle toggle）", async () => {
	const calls = [];
	const runtimeEntries = [
		{ entryId: "entry-a", moduleName: "dsh-a", enabled: true, fiberPhase: "active" },
		{ entryId: "entry-locked", moduleName: "dsh-locked-entry", enabled: true, fiberPhase: "active" },
		{ entryId: "entry-own", moduleName: "@marktrue/dsh-mobile-remote", enabled: true, fiberPhase: "active" },
		{ entryId: "entry-mismatch", moduleName: "dsh-runtime-name", enabled: true, fiberPhase: "active" },
		{ entryId: "entry-drift", moduleName: "dsh-drift", enabled: true, fiberPhase: "active" },
		{ entryId: "entry-nopatch", moduleName: "dsh-nopatch", enabled: true, fiberPhase: "active" },
	];
	const pluginRows = [
		{ entryId: "entry-a", moduleName: "dsh-a", enabled: true, patchId: "patch-a" },
		{ entryId: "entry-locked", moduleName: "dsh-locked-entry", enabled: true, patchId: "patch-l", readOnlyReason: "management-required" },
		{ entryId: "entry-own", moduleName: "@marktrue/dsh-mobile-remote", enabled: true, patchId: "patch-o", readOnlyReason: "management-required" },
		{ entryId: "entry-mismatch", moduleName: "dsh-manager-name", enabled: true, patchId: "patch-m" },
		{ entryId: "entry-drift", moduleName: "dsh-drift", enabled: false, patchId: "patch-d" },
		{ entryId: "entry-nopatch", moduleName: "dsh-nopatch", enabled: true },
	];
	let bundles = [];
	let application = "restart-required";
	let hold = null;
	const manager = {
		async listBundles() { return bundles; },
		async listPlugins() { return pluginRows.map((row) => ({ ...row })); },
		async setPluginEnabled(entryId, enabled) {
			calls.push({ entryId, enabled });
			if (hold) await hold;
			const runtime = runtimeEntries.find((entry) => entry.entryId === entryId);
			const row = pluginRows.find((entry) => entry.entryId === entryId);
			if (runtime) runtime.enabled = enabled;
			if (row) row.enabled = enabled;
			if (application === "failed") return { application: "failed", changed: false, error: { code: "operation-error" }, stage: "enable", target: entryId, enabled };
			if (application === "cancelled") return { application: "cancelled", changed: false, stage: "enable", target: entryId, enabled };
			return { application, changed: true, stage: "enable", target: entryId, enabled };
		},
	};
	const h = await createHarness({ pluginManager: manager, pluginInventory: { async list() { return { entries: runtimeEntries }; } } });
	const postEntry = (body) => call(h.route, "/m/api/plugin-inventory/entry-toggle", { method: "POST", body });
	try {
		const listed = await call(h.route, "/m/api/plugin-inventory");
		const byId = Object.fromEntries(listed.body.plugins.map((p) => [p.id, p]));
		assert.equal(byId["entry-a"].independent, true);
		assert.equal(byId["entry-a"].management.readOnly, false);
		assert.equal(byId["entry-a"].management.canToggle, true);
		assert.equal(byId["entry-a"].management.toggleReasonCode, "");
		assert.equal(byId["entry-locked"].management.canToggle, false);
		assert.equal(byId["entry-locked"].management.toggleReasonCode, "management-required");
		assert.equal(byId["entry-own"].management.canToggle, false);
		assert.equal(byId["entry-own"].management.toggleReasonCode, "management-required");
		assert.equal(byId["entry-mismatch"].management.canToggle, false);
		assert.equal(byId["entry-mismatch"].management.toggleReasonCode, "entry-identity-mismatch");
		assert.equal(byId["entry-drift"].management.canToggle, false);
		assert.equal(byId["entry-drift"].management.toggleReasonCode, "entry-state-mismatch");
		assert.equal(byId["entry-nopatch"].management.canToggle, false);
		assert.equal(byId["entry-nopatch"].management.toggleReasonCode, "entry-toggle-unavailable");
		// 严格请求体：缺确认/未知键/非法类型均 400 零调用
		const noConfirm = await postEntry({ entryId: "entry-a", enabled: false });
		assert.equal(noConfirm.status, 400);
		assert.equal(noConfirm.body.error, "confirmation-required");
		const unknownKey = await postEntry({ entryId: "entry-a", enabled: false, confirm: true, extra: 1 });
		assert.equal(unknownKey.status, 400);
		assert.equal(unknownKey.body.error, "unknown-field");
		const badExpected = await postEntry({ entryId: "entry-a", enabled: false, confirm: true, expectedEnabled: "true" });
		assert.equal(badExpected.status, 400);
		assert.equal(badExpected.body.error, "invalid-expected-enabled");
		const badConfirm = await postEntry({ entryId: "entry-a", enabled: false, confirm: "yes" });
		assert.equal(badConfirm.status, 400);
		assert.equal(badConfirm.body.error, "invalid-confirm");
		const badId = await postEntry({ entryId: "../evil", enabled: true, confirm: true });
		assert.equal(badId.status, 400);
		assert.equal(badId.body.error, "invalid-entry-id");
		const badEnabled = await postEntry({ entryId: "entry-a", enabled: "yes", confirm: true });
		assert.equal(badEnabled.status, 400);
		assert.equal(badEnabled.body.error, "invalid-entry-enabled");
		// 期望状态漂移/同态/只读/身份/缺 patch 均拒绝零调用
		const drift = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		assert.equal(drift.status, 409);
		assert.equal(drift.body.error, "entry-state-changed");
		const unchanged = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: true, confirm: true });
		assert.equal(unchanged.status, 409);
		assert.equal(unchanged.body.error, "entry-state-unchanged");
		for (const [entryId, code] of [
			["entry-locked", "management-required"],
			["entry-own", "management-required"],
			["entry-mismatch", "entry-identity-mismatch"],
			["entry-drift", "entry-state-mismatch"],
			["entry-nopatch", "entry-toggle-unavailable"],
		]) {
			const res = await postEntry({ entryId, enabled: false, confirm: true });
			assert.equal(res.status, 409, entryId);
			assert.equal(res.body.error, code, entryId);
		}
		const missing = await postEntry({ entryId: "no-such-entry", enabled: true, confirm: true });
		assert.equal(missing.status, 404);
		assert.equal(missing.body.error, "plugin-entry-not-found");
		assert.equal(calls.length, 0);
		// 正常停用（显式确认 + expectedEnabled）
		const disable = await postEntry({ entryId: "entry-a", enabled: false, expectedEnabled: true, confirm: true });
		assert.equal(disable.status, 200, JSON.stringify(disable.body));
		const done = await waitOp(h.route, disable.body.operation.opId);
		assert.equal(done.action, "toggle");
		assert.equal(done.status, "succeeded");
		assert.equal(done.restartRequired, true);
		assert.deepEqual(calls, [{ entryId: "entry-a", enabled: false }]);
		// 被 bundle 覆盖 → 拒绝（不因 runtime 仍存在而放行）
		bundles = [{ name: "bundle-x", rows: [{ entryId: "entry-a", moduleName: "dsh-a" }] }];
		const covered = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		assert.equal(covered.status, 409);
		assert.equal(covered.body.error, "entry-bundle-managed");
		bundles = [];
		// 歧义（manager 重复 row / runtime 重复 entryId）：GET 只读原因与 POST 拒绝一致
		pluginRows.push({ entryId: "entry-a", moduleName: "dsh-a", enabled: false, patchId: "patch-a2" });
		const listedDupManager = await call(h.route, "/m/api/plugin-inventory");
		const dupManagerRow = listedDupManager.body.plugins.find((p) => p.id === "entry-a");
		assert.equal(dupManagerRow.management.canToggle, false);
		assert.equal(dupManagerRow.management.toggleReasonCode, "entry-ambiguous");
		const ambiguous = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		assert.equal(ambiguous.status, 409);
		assert.equal(ambiguous.body.error, "entry-ambiguous");
		pluginRows.pop();
		runtimeEntries.push({ entryId: "entry-a", moduleName: "dsh-a", enabled: false, fiberPhase: "active" });
		const listedDupRuntime = await call(h.route, "/m/api/plugin-inventory");
		for (const row of listedDupRuntime.body.plugins.filter((p) => p.id === "entry-a")) {
			assert.equal(row.management.canToggle, false, "runtime 重复 entryId 不得签发可写");
			assert.equal(row.management.toggleReasonCode, "entry-ambiguous");
		}
		const ambiguousRuntime = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		assert.equal(ambiguousRuntime.status, 409);
		assert.equal(ambiguousRuntime.body.error, "entry-ambiguous");
		runtimeEntries.pop();
		// 运行态与 manager 状态漂移 → 拒绝
		runtimeEntries[0].enabled = true;
		const runtimeDrift = await postEntry({ entryId: "entry-a", enabled: false, expectedEnabled: true, confirm: true });
		assert.equal(runtimeDrift.status, 409);
		assert.equal(runtimeDrift.body.error, "entry-state-mismatch");
		runtimeEntries[0].enabled = false;
		// 同 entry 在途拒绝
		let release;
		hold = new Promise((resolve) => { release = resolve; });
		const first = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		assert.equal(first.status, 200, JSON.stringify(first.body));
		const second = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		assert.equal(second.status, 409);
		assert.equal(second.body.error, "entry-toggle-in-progress");
		release();
		hold = null;
		const firstDone = await waitOp(h.route, first.body.operation.opId);
		assert.equal(firstDone.status, "succeeded");
		// 宿主 overridden：不得报成功/无需重启；未知枚举不得默认成功
		application = "overridden";
		const overriddenReq = await postEntry({ entryId: "entry-a", enabled: false, expectedEnabled: true, confirm: true });
		assert.equal(overriddenReq.status, 200);
		const overridden = await waitOp(h.route, overriddenReq.body.operation.opId);
		assert.equal(overridden.status, "overridden");
		assert.notEqual(overridden.status, "succeeded");
		assert.equal(overridden.restartRequired, false);
		assert.equal(overridden.outcomeUnknown, false);
		const overriddenAgain = await postEntry({ entryId: "entry-a", enabled: false, expectedEnabled: false, confirm: true });
		assert.equal(overriddenAgain.status, 409, "overridden 不改运行态");
		application = "weird-future";
		const unknownReq = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		assert.equal(unknownReq.status, 200);
		const unknown = await waitOp(h.route, unknownReq.body.operation.opId);
		assert.equal(unknown.status, "failed");
		assert.notEqual(unknown.status, "succeeded");
		assert.equal(unknown.errorCode, "unknown-application");
		assert.equal(unknown.outcomeUnknown, true);
		application = "cancelled";
		const cancelledReq = await postEntry({ entryId: "entry-a", enabled: false, expectedEnabled: true, confirm: true });
		const cancelled = await waitOp(h.route, cancelledReq.body.operation.opId);
		assert.equal(cancelled.status, "cancelled");
		assert.equal(cancelled.cancelled, true);
		application = "failed";
		const failedReq = await postEntry({ entryId: "entry-a", enabled: true, expectedEnabled: false, confirm: true });
		const failed = await waitOp(h.route, failedReq.body.operation.opId);
		assert.equal(failed.status, "failed");
		assert.equal(failed.unchanged, true);
		const get = await call(h.route, "/m/api/plugin-inventory/entry-toggle");
		assert.equal(get.status, 405);
	} finally { h.clean(); }
	// bundle toggle 同样区分 overridden / 未知枚举
	const bundleApps = [];
	const bundleHarness = await createHarness({
		pluginManager: {
			async listBundles() { return [bundle("dsh-toggle")]; },
			async setBundleEnabled(name, enabled) {
				return { application: bundleApps.shift(), changed: true, stage: "enable", target: name, enabled };
			},
		},
		pluginInventory: { async list() { return { entries: [] }; } },
	});
	try {
		for (const [applicationName, expectedStatus] of [["overridden", "overridden"], ["weird-future", "failed"], ["applied", "succeeded"]]) {
			bundleApps.push(applicationName);
			const res = await call(bundleHarness.route, "/m/api/plugin-inventory/toggle", { method: "POST", body: { name: "dsh-toggle", enabled: false } });
			assert.equal(res.status, 200);
			const op = await waitOp(bundleHarness.route, res.body.operation.opId);
			assert.equal(op.status, expectedStatus, applicationName);
			assert.equal(op.restartRequired, false, applicationName);
		}
	} finally { bundleHarness.clean(); }
	// 旧宿主无 setPluginEnabled/listPlugins：独立 entry 保持只读说明，路由 409
	const hOld = await createHarness({
		pluginManager: { async listBundles() { return []; } },
		pluginInventory: { async list() { return { entries: [{ entryId: "entry-a", moduleName: "dsh-a", enabled: true, fiberPhase: "active" }] }; } },
	});
	try {
		const listed = await call(hOld.route, "/m/api/plugin-inventory");
		const a = listed.body.plugins.find((p) => p.id === "entry-a");
		assert.equal(a.management.canToggle, false);
		assert.equal(a.management.readOnly, true);
		assert.equal(a.management.toggleReasonCode, "entry-managed-desktop");
		const res = await call(hOld.route, "/m/api/plugin-inventory/entry-toggle", { method: "POST", body: { entryId: "entry-a", enabled: false, confirm: true } });
		assert.equal(res.status, 409);
		assert.equal(res.body.error, "plugin-manager-unavailable");
	} finally { hOld.clean(); }
});
