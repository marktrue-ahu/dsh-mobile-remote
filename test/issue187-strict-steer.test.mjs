// issue #187：服务端 strictSteer 协议测试（真实 HTTP handler，非 MockClient）。
//
// 核心不变量：能力不可用/目标非 running 时，在**任何副作用之前** 4xx 失败。
// 用隔离 HOME 的真实文件 + 真实 /queue、/send-receipt 路由断言：
// heldQueue 未追加、followup/steer 未被调用、无持存文件、无成功回执。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	approvalMode: "mobile",
};

class FakeResponse extends EventEmitter {
	writeHead(statusCode) { this.statusCode = statusCode; this.headersSent = true; }
	write(chunk) { (this.chunks ??= []).push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); return true; }
	end(chunk = "") { if (chunk !== "") this.write(chunk); this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}

class FakeRequest extends EventEmitter {
	constructor(url, method, body) {
		super();
		this.url = url;
		this.method = method;
		this.body = body;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, "content-type": "application/json" };
		this.socket = { remoteAddress: "127.0.0.1" };
	}
}

function harnessFor(agent) {
	const routes = [];
	const agents = {
		get: (id) => (id === agent.id ? agent : undefined),
		roots: () => [agent],
	};
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43120, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {} },
		get(name) {
			if (name === "agents") return agents;
			if (name === "sessions") return { get: () => undefined };
			return undefined;
		},
		provide() {},
		on() { return () => {}; },
		effect(cb) { const d = cb?.(); return typeof d === "function" ? d : () => {}; },
		inject() {},
	};
	const dispose = apply(ctx, CONFIG);
	const route = routes.find((r) => r.path === "/m/api")?.handler;
	assert.ok(route, "必须注册 /m/api 路由");
	return { route, clean: () => dispose?.() };
}

/** 隔离 HOME：strictSteer 失败时若错误地 persistHeld/写回执，会在该目录留下文件。 */
function isolatedHome() {
	const home = mkdtempSync(join(tmpdir(), "issue187-home-"));
	const previous = process.env.HOME;
	process.env.HOME = home;
	const stateDir = join(home, ".dsh", "mobile-remote");
	return {
		heldFile: join(stateDir, "held-queue.json"),
		receiptFile: join(stateDir, "send-receipts.json"),
		restore() {
			if (previous === undefined) delete process.env.HOME;
			else process.env.HOME = previous;
			rmSync(home, { recursive: true, force: true });
		},
	};
}

async function request(route, { method = "POST", url = "/m/api/send", body } = {}) {
	const req = new FakeRequest(url, method, body);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	queueMicrotask(() => {
		if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
		req.emit("end");
	});
	await finished;
	return { status: res.statusCode, body: JSON.parse(res.chunks.join("") || "{}") };
}

const send = (route, body) => request(route, { body: { sessionId: "session-strict", text: "补充消息", ...body } });
const queueOf = (route) => request(route, { method: "GET", url: "/m/api/queue?sessionId=session-strict" });
const receiptOf = (route, requestId) =>
	request(route, { method: "GET", url: `/m/api/send-receipt?sessionId=session-strict&requestId=${requestId}` });

test("strictSteer：running 且能力可用 → 真插话，不入队、不降级、不写持存文件", async () => {
	const home = isolatedHome();
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "running",
		inbox: { nextTurn: [], nextStep: [] },
		steer: (message) => calls.push(["steer", message.id]),
		followup: (message) => calls.push(["followup", message.id]),
	};
	const h = harnessFor(agent);
	try {
		const { status, body } = await send(h.route, { mode: "strictSteer" });
		assert.equal(status, 200);
		assert.equal(body.mode, "steer");
		assert.equal(body.note, undefined, "严格插话成功后不得带降级 note");
		assert.deepEqual(calls, [["steer", body.messageId]]);

		const queue = await queueOf(h.route);
		assert.equal(queue.status, 200);
		assert.deepEqual(queue.body.queue, [], "真插话不得出现在排队视图");
		assert.equal(existsSync(home.heldFile), false, "真插话不得写 held-queue.json");
	} finally {
		h.clean();
		home.restore();
	}
});

test("strictSteer：idle 目标 → 409，队列/调用/回执零副作用（真实 /queue 与文件断言）", async () => {
	const home = isolatedHome();
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "idle",
		inbox: { nextTurn: [], nextStep: [] },
		steer: (message) => calls.push(["steer", message.id]),
		followup: (message) => calls.push(["followup", message.id]),
	};
	const h = harnessFor(agent);
	const requestId = "strict-idle-1";
	try {
		const { status, body } = await send(h.route, { mode: "strictSteer", requestId });
		assert.equal(status, 409);
		assert.equal(body.error, "steer-unavailable");
		assert.deepEqual(calls, [], "空闲态绝不降级为 followup，也不调用 steer");

		const queue = await queueOf(h.route);
		assert.deepEqual(queue.body.queue, [], "失败请求不得进入真实排队视图");
		assert.equal(existsSync(home.heldFile), false, "失败请求不得写 held-queue.json");
		assert.equal(existsSync(home.receiptFile), false, "失败请求不得写回执文件");

		const receipt = await receiptOf(h.route, requestId);
		assert.equal(receipt.status, 404, "失败请求不得留下可命中的成功回执");
		assert.equal(receipt.body.error, "receipt-not-found");
	} finally {
		h.clean();
		home.restore();
	}
});

test("strictSteer：followup 能力存在但 steer 缺失 → 409，队列零新增、followup 零新增", async () => {
	const home = isolatedHome();
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "running",
		inbox: { nextTurn: [], nextStep: [] },
		followup: (message) => calls.push(["followup", message.id]),
	};
	const h = harnessFor(agent);
	try {
		// 正向对照：先制造一条真实排队消息，证明 /queue 与 held 文件断言不是空跑。
		const queued = await send(h.route, { text: "真实排队消息" });
		assert.equal(queued.status, 200);
		assert.equal(queued.body.mode, "queued");
		const before = await queueOf(h.route);
		assert.equal(before.body.queue.length, 1, "对照队列必须真实存在一行持存消息");

		const failed = await send(h.route, { mode: "strictSteer", requestId: "strict-cap-1" });
		assert.equal(failed.status, 409);
		assert.equal(failed.body.error, "steer-unavailable");

		const after = await queueOf(h.route);
		assert.deepEqual(
			after.body.queue.map((row) => row.id),
			before.body.queue.map((row) => row.id),
			"严格插话失败不得追加/替换任何排队行",
		);
		assert.deepEqual(calls, [], "running 排队走插件持存，不应调用 followup/steer；严格插话失败也不得新增调用");
		assert.equal(existsSync(home.receiptFile), false, "strictSteer 失败不得留下回执");
	} finally {
		h.clean();
		home.restore();
	}
});

test("strictSteer：文本+图片在能力不可用时同样零副作用", async () => {
	const home = isolatedHome();
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "idle",
		inbox: { nextTurn: [], nextStep: [] },
		steer: () => calls.push("steer"),
		followup: () => calls.push("followup"),
	};
	const h = harnessFor(agent);
	const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
	try {
		const { status, body } = await send(h.route, {
			mode: "strictSteer",
			text: "带图补充",
			images: [{ mediaType: "image/png", data: png }],
			requestId: "strict-img-1",
		});
		assert.equal(status, 409);
		assert.equal(body.error, "steer-unavailable");
		assert.deepEqual(calls, [], "文本+图片同样零副作用");
		const queue = await queueOf(h.route);
		assert.deepEqual(queue.body.queue, []);
		assert.equal(existsSync(home.heldFile), false);
		const receipt = await receiptOf(h.route, "strict-img-1");
		assert.equal(receipt.status, 404, "失败请求不得留下可命中的成功回执");
	} finally {
		h.clean();
		home.restore();
	}
});

test("非 strictSteer 路径不受影响：idle + followup 仍按原协议发送", async () => {
	const home = isolatedHome();
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "idle",
		inbox: { nextTurn: [], nextStep: [] },
		steer: () => calls.push("steer"),
		followup: (message) => calls.push(["followup", message.id]),
	};
	const h = harnessFor(agent);
	try {
		const { status, body } = await send(h.route, { text: "普通发送" });
		assert.equal(status, 200);
		assert.equal(body.mode, "followup");
		assert.deepEqual(calls, [["followup", body.messageId]]);
	} finally {
		h.clean();
		home.restore();
	}
});
