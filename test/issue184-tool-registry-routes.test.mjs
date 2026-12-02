// issue #184 路由级证据：受限工具变更投影在 **历史回放（/history）** 与 **实时（SSE）**
// 两条链路上必须同源一致，且 `/event-detail` 对 developer/message fail-closed。
//
// 测试通过插件真实的 `apply(ctx, CONFIG)` 取得 `/m/api` 处理器（与 turn-tail-routes.test.mjs
// 同一 seam，无需起真实服务器）；实时路径直接驱动 `apply` 注册的 `session/event` 钩子，
// 读 SSE 连接上真实写出的帧，不复制生产投影代码。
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
};

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.headersSent = false;
		this.statusCode = 0;
		this.headers = {};
		this.chunks = [];
		this.writableEnded = false;
	}
	writeHead(statusCode, headers = {}) {
		this.statusCode = statusCode;
		this.headers = headers;
		this.headersSent = true;
	}
	write(chunk) {
		this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		return true;
	}
	end(chunk = "") {
		if (chunk !== "") this.write(chunk);
		this.writableEnded = true;
		this.emit("finish");
	}
	destroy() {
		this.destroyed = true;
		this.emit("close");
	}
}

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
	}
}

const toolRegistryEvent = (seq) => ({
	seq,
	type: "developer/message",
	time: 1730000000000 + seq,
	data: {
		turn: 1,
		step: seq === 4 ? 2 : 1,
		headerSeq: 7, // request/header 序号：不得下发给移动端
		message: {
			id: `dev-${seq}`,
			role: "developer",
			source: { kind: "tool-registry" },
			content: [
				{ type: "tool-addition", toolName: "read_file" },
				{ type: "tool-removal", toolName: "old_tool" },
			],
		},
	},
});

const opaqueDeveloperEvent = (seq) => ({
	seq,
	type: "developer/message",
	time: 1730000000000 + seq,
	data: {
		turn: 1,
		step: 1,
		message: {
			id: `dev-opaque-${seq}`,
			role: "developer",
			source: { kind: "system-prompt" },
			content: [{ type: "text", text: "SECRET-SYSTEM-PROMPT" }],
		},
	},
});

function makeFixture() {
	const events = [
		{ seq: 1, type: "turn/start", time: 1730000000001, data: { turn: 1 } },
		{ seq: 2, type: "user/message", time: 1730000000002, data: { messageId: "u-1", text: "开始" } },
		opaqueDeveloperEvent(3),
		toolRegistryEvent(4),
		toolRegistryEvent(5),
		{ seq: 6, type: "turn/end", time: 1730000000006, data: { turn: 1, reason: { kind: "completed" } } },
	];
	const live = {
		id: "s1",
		header: { createdAt: 1, cwd: "/tmp" },
		events,
		snapshotEvents() {
			return this.events;
		},
	};
	const sessions = { get: (id) => (id === "s1" ? live : undefined), list: () => [live] };
	return { events, live, sessions };
}

function createHarness({ sessions } = {}) {
	const routes = [];
	const hooks = new Map();
	const provided = new Map();
	provided.set("sessions", sessions ?? { get: () => undefined });
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43120, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {}, debug() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on(event, fn) { hooks.set(event, fn); return () => hooks.delete(event); },
		effect(callback) {
			const disposer = callback?.();
			return typeof disposer === "function" ? disposer : () => {};
		},
		inject() {},
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	return {
		route: routes.find((route) => route.path === "/m/api").handler,
		hooks,
		clean() { dispose?.(); },
	};
}

async function call(route, { url, method = "GET", headers = {} } = {}) {
	const req = new FakeRequest(url, method, headers);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	await finished;
	const text = Buffer.concat(res.chunks).toString("utf8");
	let body;
	try { body = JSON.parse(text); } catch { body = text; }
	return { status: res.statusCode, headers: res.headers, body, text };
}

/** 打开 SSE 连接（handler 保持挂起），返回帧解析器与关闭函数。 */
function openSse(route) {
	const req = new FakeRequest("/m/api/events");
	const res = new FakeResponse();
	route(req, res);
	const readFrames = () => Buffer.concat(res.chunks)
		.toString("utf8")
		.split("\n\n")
		.filter((chunk) => chunk.startsWith("data:"))
		.map((chunk) => JSON.parse(chunk.slice("data:".length).trim()));
	return { res, readFrames, close: () => res.destroy() };
}

test("历史回放：受限投影只有 toolChanges，原始 developer/header 不外泄", async () => {
	const f = makeFixture();
	const { route, clean } = createHarness({ sessions: f.sessions });
	try {
		const res = await call(route, { url: "/m/api/history?sessionId=s1&limit=100" });
		assert.equal(res.status, 200);
		const changes = res.body.events.filter((event) => event.type === "developer/message" && event.data);
		assert.equal(changes.length, 2, "两条 tool-registry 事件各自投影一次，不合并去重");
		for (const event of changes) {
			assert.deepEqual(event.data, { toolChanges: { added: ["read_file"], removed: ["old_tool"] } });
			assert.equal(event.time, 1730000000000 + event.seq, "保留事件时间");
		}
		// opaque 开发者消息（system-prompt）仍在时间线上，但没有任何 data。
		const opaque = res.body.events.find((event) => event.seq === 3);
		assert.deepEqual(opaque, { seq: 3, type: "developer/message", time: 1730000000003 });
		// 顺序与事件日志一致（历史从旧到新）。
		assert.deepEqual(res.body.events.map((event) => event.seq), [1, 2, 3, 4, 5, 6]);
		// 隐私：投影事件里不得出现原始载荷 / headerSeq / turn / step / 内部 id。
		for (const event of changes) {
			const serialized = JSON.stringify(event);
			for (const forbidden of ["SECRET-SYSTEM-PROMPT", "headerSeq", "dev-4", "dev-5", "\"turn\":", "\"step\":", "\"source\"", "\"content\""]) {
				assert.equal(serialized.includes(forbidden), false, `历史投影泄露了 ${forbidden}: ${serialized}`);
			}
		}
		assert.equal(res.text.includes("SECRET-SYSTEM-PROMPT"), false, "opaque 开发者消息的正文不得下发");
	} finally {
		clean();
	}
});

test("实时 SSE 与历史回放同源：同一事件投影逐字段一致", async () => {
	const f = makeFixture();
	const { route, hooks, clean } = createHarness({ sessions: f.sessions });
	const sse = openSse(route);
	try {
		const emit = hooks.get("session/event");
		assert.equal(typeof emit, "function", "apply 必须注册 session/event 钩子");
		const event = toolRegistryEvent(4);
		emit(f.live, event);
		const frames = sse.readFrames();
		const liveFrame = frames.find((frame) => frame.type === "session/event" && frame.event?.seq === 4);
		assert.ok(liveFrame, `实时流应收到投影事件，实际帧：${frames.map((f) => f.type).join(",")}`);
		const historySummary = (await call(route, { url: "/m/api/history?sessionId=s1&limit=100" }))
			.body.events.find((entry) => entry.seq === 4);
		assert.deepEqual(liveFrame.event, historySummary, "同一事件的实时帧与历史摘要必须逐字段一致");
		assert.deepEqual(liveFrame.event.data, { toolChanges: { added: ["read_file"], removed: ["old_tool"] } });
		assert.equal(JSON.stringify(liveFrame).includes("headerSeq"), false);
		assert.equal(JSON.stringify(liveFrame).includes("dev-4"), false);
	} finally {
		sse.close();
		clean();
	}
});

test("实时 SSE：opaque 开发者消息不带 data（不会被谎称成工具变更）", async () => {
	const f = makeFixture();
	const { route, hooks, clean } = createHarness({ sessions: f.sessions });
	const sse = openSse(route);
	try {
		hooks.get("session/event")(f.live, opaqueDeveloperEvent(11));
		const frame = sse.readFrames().find((f) => f.type === "session/event" && f.event?.seq === 11);
		assert.ok(frame);
		assert.equal(frame.event.data, undefined);
		assert.equal(JSON.stringify(frame).includes("SECRET-SYSTEM-PROMPT"), false);
	} finally {
		sse.close();
		clean();
	}
});

test("event-detail fail-closed：developer/message 取不到原始 developer/header，白名单类型不受影响", async () => {
	const f = makeFixture();
	const { route, clean } = createHarness({ sessions: f.sessions });
	try {
		for (const seq of [3, 4]) {
			const res = await call(route, { url: `/m/api/event-detail?sessionId=s1&seq=${seq}` });
			assert.equal(res.status, 404, `seq=${seq} 的 developer/message 不在详情 allow-list`);
			assert.equal(res.body.error, "event-not-found");
			assert.equal(JSON.stringify(res.body).includes("SECRET-SYSTEM-PROMPT"), false);
			assert.equal(JSON.stringify(res.body).includes("headerSeq"), false);
		}
		// 边界：允许类型（user/message）仍可正常取详情——收紧 #184 没有误伤既有详情面。
		const allowed = await call(route, { url: "/m/api/event-detail?sessionId=s1&seq=2" });
		assert.equal(allowed.status, 200);
		assert.equal(allowed.body.event.type, "user/message");
	} finally {
		clean();
	}
});

test("历史回放：旧宿主无投影时维持 opaque 事件（不猜内容、不改类型）", async () => {
	const events = [{ seq: 1, type: "developer/message", time: 1730000000001, data: { message: { source: { kind: "tool-registry" } } } }];
	const live = { id: "s1", header: { createdAt: 1, cwd: "/tmp" }, events, snapshotEvents() { return this.events; } };
	const { route, clean } = createHarness({ sessions: { get: (id) => (id === "s1" ? live : undefined), list: () => [live] } });
	try {
		const res = await call(route, { url: "/m/api/history?sessionId=s1&limit=100" });
		assert.equal(res.status, 200);
		assert.deepEqual(res.body.events, [{ seq: 1, type: "developer/message", time: 1730000000001 }]);
	} finally {
		clean();
	}
});
