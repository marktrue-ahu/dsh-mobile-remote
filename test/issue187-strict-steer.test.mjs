// issue #187：服务端 strictSteer 协议测试。
// 核心不变量：能力不可用/agent 非运行时，在任何副作用之前 4xx 失败；
// heldQueue、followup、steer、回执持久化均不得发生，避免客户端误判「未发送」后重复投递。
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

async function send(route, body) {
	const payload = { sessionId: "session-strict", text: "补充消息", ...body };
	const req = new FakeRequest("/m/api/send", "POST", payload);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	queueMicrotask(() => { req.emit("data", Buffer.from(JSON.stringify(payload))); req.emit("end"); });
	await finished;
	return { status: res.statusCode, body: JSON.parse(res.chunks.join("") || "{}") };
}

test("strictSteer：agent 运行中且能力可用 → 真插话，不入队、不降级", async () => {
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "running",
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
	} finally {
		h.clean();
	}
});

test("strictSteer：agent 空闲 → 409，无 followup/steer/入队副作用", async () => {
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "idle",
		steer: (message) => calls.push(["steer", message.id]),
		followup: (message) => calls.push(["followup", message.id]),
	};
	const h = harnessFor(agent);
	try {
		const { status, body } = await send(h.route, { mode: "strictSteer" });
		assert.equal(status, 409);
		assert.equal(body.error, "steer-unavailable");
		assert.deepEqual(calls, [], "空闲态绝不降级为 followup");
	} finally {
		h.clean();
	}
});

test("strictSteer：steer 能力缺失 → 409，无副作用", async () => {
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "running",
		followup: (message) => calls.push(["followup", message.id]),
	};
	const h = harnessFor(agent);
	try {
		const { status, body } = await send(h.route, { mode: "strictSteer" });
		assert.equal(status, 409);
		assert.equal(body.error, "steer-unavailable");
		assert.deepEqual(calls, []);
	} finally {
		h.clean();
	}
});

test("strictSteer：文本+图片在能力不可用时也不得产生任何副作用", async () => {
	const calls = [];
	const agent = {
		id: "session-strict",
		status: "idle",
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
		const receipt = await send(h.route, {
			mode: "strictSteer",
			text: "带图补充",
			requestId: "strict-img-1",
		});
		assert.equal(receipt.status, 409, "失败请求不得留下可命中的成功回执");
	} finally {
		h.clean();
	}
});
