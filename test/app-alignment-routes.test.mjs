// 对齐状态的**端点契约**：bootstrap 必须随连接一并下发两端对齐状态，
// diagnostics 必须把它作为 PC 端的失配提示入口；两者都不得破坏既有字段。
// 真实服务/重启相关的部分不在自动门禁内（见 AGENT-RULES）。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { once } from "node:events";
import { test } from "node:test";

let apply;
let testHome;
// #35 起口令必须显式配置或由宿主自动生成；契约用例用固定口令并默认带上 token。
const AUTH_TOKEN = "fixture-alignment-token";

class MockResponse extends Writable {
	constructor() {
		super();
		this.statusCode = 200;
		this.headers = {};
		this.chunks = [];
	}

	writeHead(status, headers = {}) {
		this.statusCode = status;
		this.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
		return this;
	}

	_write(chunk, encoding, callback) {
		this.chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, encoding));
		callback();
	}

	body() {
		return Buffer.concat(this.chunks);
	}
}

function config(over = {}) {
	return {
		path: "/m",
		// #35 起"空口令 ≠ 关闭认证"：宿主会自动生成口令并 fail-closed。
		// 对齐状态与鉴权无关，这里用固定口令 + request() 默认带上 token，只测响应契约。
		authToken: AUTH_TOKEN,
		cookieName: "dsh_mobile_token",
		trustedHosts: [],
		sessionTtlMs: 60_000,
		rechargeUrl: "",
		updateDir: "",
		maxConnections: 16,
		pushUrls: [],
		pushCooldownMs: 60_000,
		doneGraceMs: 1_000,
		pushContent: "minimal",
		rateLimit: { maxFailures: 10, windowMs: 60_000, blockMs: 60_000 },
		lanBridge: { enabled: false, host: "127.0.0.1", port: 3080 },
		...over,
	};
}

function createContext() {
	const routes = [];
	const logs = [];
	let effectCleanup;
	const logger = {
		warn: (m) => logs.push({ level: "warn", message: String(m) }),
		info: (m) => logs.push({ level: "info", message: String(m) }),
	};
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 3080,
			register(route) {
				routes.push(route);
				return () => {};
			},
		},
		logger,
		provide() {},
		get(name) {
			if (name === "agents") return { list: () => [], roots: () => [], get: () => undefined };
			if (name === "sessions") return { list: () => [], get: () => undefined };
			return undefined;
		},
		on() {
			return () => {};
		},
		inject() {},
		effect(fn) {
			effectCleanup = fn();
			return effectCleanup;
		},
	};
	return {
		ctx,
		routes,
		logs,
		dispose() {
			effectCleanup?.();
		},
	};
}

function apiRouteOf(routes) {
	return routes.find((route) => route.kind === "prefix" && route.path === "/m/api");
}

function request(route, { url, headers = {}, method = "GET", rawBody }) {
	const listeners = new Map();
	const req = {
		method,
		url,
		headers: { host: "127.0.0.1:3080", "x-mobile-token": AUTH_TOKEN, ...headers },
		socket: { remoteAddress: "127.0.0.1" },
		on(event, handler) {
			listeners.set(event, handler);
			return this;
		},
	};
	const res = new MockResponse();
	const finished = once(res, "finish");
	route.handler(req, res);
	if (rawBody !== undefined) {
		setImmediate(() => {
			listeners.get("data")?.(Buffer.from(rawBody));
			listeners.get("end")?.();
		});
	}
	return finished.then(() => ({
		status: res.statusCode,
		json: () => JSON.parse(res.body().toString("utf8")),
	}));
}

async function withHarness(callback, over = {}, runtime = {}) {
	const harness = createContext();
	apply(harness.ctx, config(over), runtime);
	try {
		return await callback({ ...harness, api: apiRouteOf(harness.routes) });
	} finally {
		harness.dispose();
	}
}

test.before(async () => {
	testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-alignment-home-"));
	process.env.HOME = testHome;
	({ apply } = await import("../lib/index.js"));
});

test.after(async () => {
	await rm(testHome, { recursive: true, force: true });
});

test("bootstrap：未上报版本头 → alignment 为 unknown，且 PC 端日志给出提示（自举）", async () => {
	await withHarness(async ({ api, logs }) => {
		const r = await request(api, { url: "/m/api/bootstrap" });
		assert.equal(r.status, 200);
		const body = r.json();
		assert.equal(body.alignment.state, "unknown");
		assert.equal(body.alignment.reason, "app-version-header-missing");
		assert.equal(body.alignment.appVersion, null);
		assert.ok(body.alignment.pluginVersion.length > 0);
		const hint = logs.find((l) => l.message.includes("未上报版本"));
		assert.ok(hint, `未见到提示日志：${JSON.stringify(logs)}`);
		assert.equal(hint.level, "info");
	});
});

test("bootstrap：两端语义版本一致 → ok，且不产生失配提示", async () => {
	await withHarness(async ({ api, logs }) => {
		const pluginVersion = (await request(api, { url: "/m/api/bootstrap" })).json().plugin.version;
		const r = await request(api, {
			url: "/m/api/bootstrap",
			headers: { "x-mobile-app-version": `${pluginVersion}+44` },
		});
		const body = r.json();
		assert.equal(body.alignment.state, "ok");
		assert.equal(body.alignment.appVersion, `${pluginVersion}+44`);
		assert.equal(logs.filter((l) => l.message.includes("落后")).length, 0);
	});
});

test("bootstrap：App 落后 → app-outdated，并给出去更新 App 的提示", async () => {
	await withHarness(async ({ api, logs }) => {
		const r = await request(api, { url: "/m/api/bootstrap", headers: { "x-mobile-app-version": "3.1.5" } });
		const body = r.json();
		assert.equal(body.alignment.state, "app-outdated");
		assert.equal(body.alignment.reason, "app-older-than-plugin");
		const hint = logs.find((l) => l.message.includes("落后于本机插件"));
		assert.ok(hint);
		assert.equal(hint.level, "warn");
	});
});

test("bootstrap：同一结论反复出现时提示只记一次（刷新/重连不会刷屏）", async () => {
	await withHarness(async ({ api, logs }) => {
		for (let i = 0; i < 3; i++) {
			await request(api, { url: "/m/api/bootstrap", headers: { "x-mobile-app-version": "3.1.5" } });
		}
		assert.equal(logs.filter((l) => l.message.includes("落后于本机插件")).length, 1);
	});
});

test("bootstrap：新增 alignment 不破坏既有字段（增量契约）", async () => {
	await withHarness(async ({ api }) => {
		const body = (await request(api, { url: "/m/api/bootstrap" })).json();
		assert.equal(body.ok, true);
		assert.ok(body.plugin && typeof body.plugin.version === "string");
		assert.ok(body.capabilities && typeof body.capabilities.eventTimeline === "object");
		assert.equal(Array.isArray(body.agents), true);
		assert.equal(Array.isArray(body.sessions), true);
		assert.equal(typeof body.alignment, "object");
	});
});

test("diagnostics：checks.appAlignment 是 PC 端的失配提示入口", async () => {
	await withHarness(async ({ api }) => {
		const missing = (await request(api, { url: "/m/api/diagnostics" })).json();
		assert.equal(missing.checks.appAlignment.state, "unknown");
		assert.equal(missing.checks.appAlignment.reason, "app-version-header-missing");

		const outdated = (
			await request(api, { url: "/m/api/diagnostics", headers: { "x-mobile-app-version": "3.0.0" } })
		).json();
		assert.equal(outdated.checks.appAlignment.state, "app-outdated");

		const aligned = (
			await request(api, {
				url: "/m/api/diagnostics",
				headers: { "x-mobile-app-version": missing.plugin.version },
			})
		).json();
		assert.equal(aligned.checks.appAlignment.state, "ok");
	});
});

test("#272 bootstrap/diagnostics：pluginUpdate 固定只读标记，updateTarget 恒 null", async () => {
	await withHarness(async ({ api }) => {
		const boot = (await request(api, { url: "/m/api/bootstrap" })).json();
		assert.deepEqual(boot.pluginUpdate, {
			state: "disabled",
			reason: "plugin-update-removed",
			canSelfUpdate: false,
		});
		assert.equal(boot.updateTarget, null);
		const diag = (await request(api, { url: "/m/api/diagnostics" })).json();
		assert.deepEqual(diag.checks.pluginUpdate, {
			state: "disabled",
			reason: "plugin-update-removed",
			canSelfUpdate: false,
		});
		assert.equal(diag.checks.updateTarget, "none");
		assert.equal(diag.updateTarget, null);
	});
});

test("#272 自更新路由兼容：GET/POST check、prepare、log、POST 均按方法返回 410", async () => {
	await withHarness(async ({ api }) => {
		const cases = [
			{ url: "/m/api/plugin-update/check", method: "GET" },
			{ url: "/m/api/plugin-update/check", method: "POST" },
			{ url: "/m/api/plugin-update/check?checkId=old-check", method: "GET" },
			{ url: "/m/api/plugin-update/prepare", method: "POST" },
			{ url: "/m/api/plugin-update/log?opId=op-1&afterSeq=0", method: "GET" },
			{ url: "/m/api/plugin-update", method: "POST" },
		];
		for (const c of cases) {
			const r = await request(api, c);
			assert.equal(r.status, 410, `${c.method} ${c.url}`);
			assert.equal(r.json().error, "plugin-update-removed");
			assert.equal(typeof r.json().detail, "string");
		}
	});
});

test("#272 自更新路由：未认证仍 401；非法方法仍 405", async () => {
	await withHarness(async ({ api }) => {
		const unauth = await request(api, { url: "/m/api/plugin-update/check", headers: { "x-mobile-token": "" } });
		assert.equal(unauth.status, 401);
		assert.equal(unauth.json().error, "auth-required");
		const wrongMethod = await request(api, { url: "/m/api/plugin-update", method: "GET" });
		assert.equal(wrongMethod.status, 405);
		const wrongMethodLog = await request(api, { url: "/m/api/plugin-update/log", method: "POST" });
		assert.equal(wrongMethodLog.status, 405);
	});
});

test("#272 自更新路由 410 不写事务/锁/文件（读 body 前即返回）", async () => {
	await withHarness(async ({ api }) => {
		const r = await request(api, { url: "/m/api/plugin-update", method: "POST" });
		assert.equal(r.status, 410);
		const { existsSync } = await import("node:fs");
		assert.equal(existsSync(join(testHome, ".dsh", "mobile-remote", "plugin-update-transaction.json")), false);
		assert.equal(existsSync(join(testHome, ".dsh", "mobile-remote", "plugin-update.lock.d")), false);
	});
});

test("#272 自更新路由收到畸形/非 JSON body 仍 410，不进入 400 解析", async () => {
	await withHarness(async ({ api }) => {
		for (const url of [
			"/m/api/plugin-update/check",
			"/m/api/plugin-update/prepare",
			"/m/api/plugin-update",
		]) {
			const r = await request(api, { url, method: "POST", rawBody: "{not-json" });
			assert.equal(r.status, 410, `${url} malformed body`);
			assert.equal(r.json().error, "plugin-update-removed");
		}
	});
});

test("#272 bootstrap 不再触发插件自更新检查（无出网）", async () => {
	const originalFetch = globalThis.fetch;
	let fetches = 0;
	globalThis.fetch = async () => {
		fetches += 1;
		throw new Error("bootstrap/diagnostics must not fetch plugin updates");
	};
	try {
		await withHarness(async ({ api }) => {
			assert.equal((await request(api, { url: "/m/api/bootstrap" })).status, 200);
			assert.equal((await request(api, { url: "/m/api/diagnostics" })).status, 200);
			assert.equal(fetches, 0, "bootstrap/diagnostics 不得访问网络/更新检查");
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});
