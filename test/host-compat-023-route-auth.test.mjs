/**
 * issue #216：DSH 0.2.3 起 `webServer.register()` 的 `auth` 默认值是 `required`。
 *
 * 手机端没有、也不该有 DSH 浏览器登录 Cookie；两条 HTTP 路由只要有一条没声明
 * `auth: "anonymous"`，请求就会在**宿主准入层**被纯文本 401 拦下，根本到不了插件
 * 自己的口令 / loopback 校验（`/m/qr.png` 漏掉则表现为二维码渲染失败）。
 *
 * 这里用假 `webServer` 捕获 `register` 的入参——断言的是插件**交给宿主的东西**，
 * 不依赖宿主实现，也不需要真实 HTTP 栈。夹具提供的 `ctx` 是最小形状：插件对
 * 缺失服务一律降级，apply() 只用来驱动注册。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

const CONFIG = {
	path: "/m",
	authToken: "1234567890123456",
	cookieName: "dsh_mobile_token",
	trustedHosts: [],
	sessionTtlMs: 60_000,
	rechargeUrl: "https://example.test/top-up",
	maxConnections: 4,
	pushUrls: [],
	pushCooldownMs: 1,
	doneGraceMs: 1,
	pushContent: "minimal",
	rateLimit: {},
	lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" },
	approvalMode: "both",
};

/** 捕获 apply() 期间交给 `webServer.register()` 的每一条路由规格。 */
function captureRegisteredRoutes() {
	const routes = [];
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 43120,
			register(spec) {
				routes.push(spec);
				return () => {};
			},
		},
		logger: { warn() {}, info() {} },
		get() {
			return undefined;
		},
		provide() {},
		on() {
			return () => {};
		},
		effect(callback) {
			const disposer = callback?.();
			return typeof disposer === "function" ? disposer : () => {};
		},
		inject() {},
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	return { routes, dispose };
}

/** 两条路由都必须显式匿名；返回捕获到的规格便于负向对照。 */
function assertAnonymousAdmission(routes) {
	const api = routes.find((route) => route.kind === "prefix" && route.path === "/m/api");
	const qr = routes.find((route) => route.kind === "exact" && route.path === "/m/qr.png");
	assert.ok(api, "未注册 /m/api 前缀路由");
	assert.ok(qr, "未注册 /m/qr.png 精确路由");
	assert.equal(api.auth, "anonymous", "/m/api 必须显式声明 auth:anonymous（DSH >=0.2.3 默认 required）");
	assert.equal(qr.auth, "anonymous", "/m/qr.png 必须显式声明 auth:anonymous（否则二维码渲染失败）");
	return { api, qr };
}

test("issue #216：两条 HTTP 路由都声明 DSH 匿名准入（否则 0.2.3 在宿主层 401）", () => {
	const { routes, dispose } = captureRegisteredRoutes();
	try {
		assertAnonymousAdmission(routes);
	} finally {
		dispose?.();
	}
});

test("issue #216 对照：移除 auth 字段（或只漏 qr.png）后同一断言必须失败", () => {
	const { routes, dispose } = captureRegisteredRoutes();
	try {
		const stripAuth = (route) => {
			const copy = { ...route };
			delete copy.auth;
			return copy;
		};
		// 对照 1：两条路由都退回「未声明 auth」→ 断言必须咬人
		assert.throws(() => assertAnonymousAdmission(routes.map(stripAuth)), /必须显式声明 auth:anonymous/);
		// 对照 2：只漏 qr.png → 二维码这条也必须独立被抓到（防止只测 /m/api）
		assert.throws(
			() => assertAnonymousAdmission(routes.map((route) => (route.path === "/m/qr.png" ? stripAuth(route) : route))),
			/二维码渲染失败/,
		);
	} finally {
		dispose?.();
	}
});
