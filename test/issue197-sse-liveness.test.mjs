// issue #197（上游同步 F6 / 59ca22a）：SSE 半开连接判活 + 503 响应兜底。
//
// 修复前：`/events` 的「手机在线」判据是 `connections.size > 0`。App 进程被杀或静默
// 断网时服务端这条 TCP 仍半开着（`res.write` 写进内核缓冲照样"成功"），连接被永久
// 占位，于是审批按「手机在线」等满 1 小时（PENDING_TIMEOUT_MS）才回退桌面。
// 修复后：判据改成 `livePhoneConnections()`（只数 socket 未销毁的连接）；SSE 建链
// 开 TCP keepalive，心跳先摘 `socket.destroyed` 的僵尸连接；503 分支补 `guardRes`。
//
// 本测试用假 response 显式控制 `res.socket.destroyed`，锁三条语义：
//  1) 连接还在 `connections` 里、但 socket 已销毁 → 判「手机离线」，审批走离线接管（#202：不设超时）；
//  2) socket 未销毁 → 仍判「手机在线」（防止修复退化成「永远离线」）；
//  3) 503 响应先挂 error 守卫：客户端在 503 写出前后断开不再抛未捕获异常。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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
	offlineHoldMs: 300_000,
	offlineAlsoDesktop: true,
};

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, "content-type": "application/json", ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
		this.complete = true;
	}
}

class FakeResponse extends EventEmitter {
	constructor({ socketDestroyed = false } = {}) {
		super();
		this.headersSent = false;
		this.chunks = [];
		// 真实 http.ServerResponse 的 socket 由 node 创建；这里显式建模 `destroyed`，
		// 是 F6 判活的唯一依据。方法存在与否也要与真实 socket 兼容（可选链兜底）。
		this.socket = {
			destroyed: socketDestroyed,
			setKeepAlive() {},
			setNoDelay() {},
		};
	}
	writeHead(statusCode) {
		this.statusCode = statusCode;
		this.headersSent = true;
	}
	write(chunk) {
		this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
		return true;
	}
	end(chunk = "") {
		if (chunk !== "") this.chunks.push(String(chunk));
		this.emit("finish");
	}
	destroy() {
		this.socket.destroyed = true;
		this.destroyed = true;
		this.emit("close");
	}
}

/** 假宿主 ctx：捕获 `on()` 注册的处理器，模拟 0.2.x 的四参 gateway。 */
function createHarness(overrides = {}) {
	const routes = [];
	const provided = new Map();
	const handlers = new Map();
	const logs = { info: [], warn: [] };
	let dispose;

	const ctx = {
		webServer: { host: "127.0.0.1", port: 43120, register(spec) { routes.push(spec); return () => {}; } },
		logger: { info: (m) => logs.info.push(String(m)), warn: (m) => logs.warn.push(String(m)) },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		effect(callback) { callback?.(); return () => {}; },
		inject() {},
		waterfall: async () => "unavailable",
	};

	// 0.2.x 形态：四个形参；`$events` 不可用 → eventsCapable() 为 false，走本地 hold 路径。
	provided.set("typertGateway", {
		async invokeRpc() { return { ok: true, value: {} }; },
		async dispatchRpc() { return { ok: true, value: undefined }; },
		async openWireStream() { throw new Error("$events 在 0.2.x 上不可用（本夹具模拟降级路径）"); },
	});
	provided.set("connection", {
		createPeer() {
			return {
				signal: new AbortController().signal,
				principal: { kind: "owner" },
				interactions: "answer",
				dispose() {},
			};
		},
	});

	dispose = apply(ctx, { ...CONFIG, ...(overrides.config ?? {}) });

	return {
		route: (path) => routes.find((r) => r.path === path)?.handler,
		approval: () => handlers.get("approval/request")?.[0],
		logs,
		clean() { dispose?.(); },
	};
}

async function call(route, { url, method = "GET", body } = {}) {
	const req = new FakeRequest(url, method);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	if (body !== undefined) {
		queueMicrotask(() => {
			req.emit("data", Buffer.from(JSON.stringify(body), "utf8"));
			req.emit("end");
		});
	}
	await finished;
	return { status: res.statusCode, body: JSON.parse(res.chunks.join("") || "{}") };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const approvalRequest = (sessionId = "session-A") => ({
	agent: { session: { id: sessionId } },
	toolName: "write",
	callId: "call-1",
	reason: "needs approval",
});

/** 打开一条 `/events` SSE 连接；socketDestroyed 模拟半开（App 被杀/断网）。 */
function openSse(harness, { socketDestroyed = false } = {}) {
	const res = new FakeResponse({ socketDestroyed });
	harness.route("/m/api")(new FakeRequest("/m/api/events"), res);
	return res;
}

const infoLogs = (harness) => harness.logs.info.join("\n");
const warnLogs = (harness) => harness.logs.warn.join("\n");

test("半开连接（socket 已销毁）不再被判「手机在线」：审批按离线 hold", async () => {
	const harness = createHarness();
	try {
		const res = openSse(harness, { socketDestroyed: true });

		// 半开连接仍占着 `connections`（配额/诊断口径未变），这正是旧判定失真的来源。
		const diag = (await call(harness.route("/m/api"), { url: "/m/api/diagnostics" })).body;
		assert.equal(diag.runtime.metrics.mobileOnline, 1, "半开连接仍计入连接数（配额口径不变）");
		harness.logs.info.length = 0;

		const pending = harness.approval()(approvalRequest(), async () => "unavailable");
		await sleep(20);

		const text = infoLogs(harness);
		// GitLab #202 方案 A：离线接管不再按 offlineHoldMs（旧默认 300s）超时。
		assert.match(text, /手机接管（session-A tool=write，离线：不设超时，等待结算\/容量逐出）/, "必须按离线接管，而不是等满在线超时");
		assert.doesNotMatch(text, /最多等待 300s/, "离线不得再声称按 5 分钟超时");
		assert.match(text, /双端呈现（手机离线，桌面兜底）/, "离线时启用桌面兜底（offlineAlsoDesktop）");
		assert.doesNotMatch(text, /手机在线/, "半开连接不能被当作手机在线");

		res.destroy();
		pending.catch(() => void 0);
	} finally {
		harness.clean();
	}
});

test("socket 未销毁仍判「手机在线」（防修复退化成永远离线）", async () => {
	const harness = createHarness();
	try {
		const res = openSse(harness, { socketDestroyed: false });
		harness.logs.info.length = 0;

		const pending = harness.approval()(approvalRequest(), async () => "unavailable");
		await sleep(20);

		const text = infoLogs(harness);
		assert.match(text, /手机接管（session-A tool=write）/);
		assert.match(text, /双端呈现（手机在线）/, "活连接必须仍走在线判据");
		assert.doesNotMatch(text, /手机离线/);

		res.destroy();
		pending.catch(() => void 0);
	} finally {
		harness.clean();
	}
});

test("503 分支已挂 error 守卫：客户端断开不抛未捕获异常", async () => {
	const harness = createHarness({ config: { maxConnections: 1 } });
	try {
		openSse(harness); // 占满唯一名额（年轻连接不会被驱逐）

		const rejected = new FakeResponse();
		harness.route("/m/api")(new FakeRequest("/m/api/events"), rejected);

		assert.equal(rejected.statusCode, 503, "满额且无陈旧候选时应 503");
		const body = JSON.parse(rejected.chunks.join(""));
		assert.equal(body.error, "too-many-connections");

		assert.ok(rejected.listenerCount("error") >= 1, "503 写出前必须先挂 error 守卫");
		assert.doesNotThrow(
			() => rejected.emit("error", new Error("client aborted")),
			"客户端在 503 前后断开不能变成未捕获异常",
		);
	} finally {
		harness.clean();
	}
});
