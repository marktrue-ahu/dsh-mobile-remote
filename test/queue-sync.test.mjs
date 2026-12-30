// issue #283：内核队列真实变化 → mobile/queue 快照；错误码归一。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
	constructor() {
		super();
		this.headersSent = false;
		this.chunks = [];
	}
	writeHead(statusCode, headers) {
		this.statusCode = statusCode;
		this.headers = headers;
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
		this.destroyed = true;
		this.emit("close");
	}
}

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", body) {
		super();
		this.url = url;
		this.method = method;
		this.body = body;
		this.headers = {
			host: "127.0.0.1",
			"x-mobile-token": CONFIG.authToken,
			"content-type": "application/json",
		};
		this.socket = { remoteAddress: "127.0.0.1" };
		this.complete = true;
	}
}

const tick = async () => {
	await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
};

function createHarness(agent, { gateway = null } = {}) {
	const routes = [];
	const provided = new Map();
	const handlers = new Map();
	const logs = { info: [], warn: [] };
	provided.set("agents", {
		get: (id) => (id === agent.id ? agent : undefined),
		list: () => [agent],
		roots: () => [agent],
	});
	provided.set("sessions", {
		get: (id) => (id === agent.id ? { id: agent.id, header: {} } : undefined),
		list: () => [{ id: agent.id, header: {} }],
	});
	if (gateway) provided.set("typertGateway", gateway);
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 43123,
			register(spec) {
				routes.push(spec);
				return () => {};
			},
		},
		logger: {
			info: (m) => logs.info.push(String(m)),
			warn: (m) => logs.warn.push(String(m)),
			debug: () => {},
		},
		get(name) {
			return provided.get(name);
		},
		provide(name, value) {
			provided.set(name, value);
		},
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		effect(callback) {
			const dispose = callback?.();
			return typeof dispose === "function" ? dispose : () => {};
		},
		inject() {},
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	const route = routes.find((r) => r.path === "/m/api")?.handler;
	assert.ok(route, "必须注册 /m/api 路由");
	return {
		route,
		handlers,
		logs,
		emitSession(event) {
			for (const handler of handlers.get("session/event") ?? []) {
				handler({ id: agent.id, header: {} }, event);
			}
		},
		emitIdle() {
			for (const handler of handlers.get("agent/status") ?? []) {
				handler({
					agent: { id: agent.id, session: { id: agent.id, header: {} }, status: "idle" },
					status: "idle",
				});
			}
		},
		clean() {
			dispose?.();
		},
	};
}

async function request(route, { url, method = "GET", body } = {}) {
	const req = new FakeRequest(url, method, body);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	queueMicrotask(() => {
		if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body), "utf8"));
		req.emit("end");
	});
	await finished;
	return {
		status: res.statusCode,
		body: JSON.parse(res.chunks.join("") || "{}"),
	};
}

function openSse(harness) {
	const res = new FakeResponse();
	harness.route(new FakeRequest("/m/api/events", "GET"), res);
	return res;
}

function queueFrames(res) {
	const raw = res.chunks.join("");
	const frames = [];
	for (const block of raw.split("\n\n")) {
		const line = block.split("\n").find((l) => l.startsWith("data: "));
		if (!line) continue;
		try {
			const frame = JSON.parse(line.slice(6));
			if (frame?.type === "mobile/queue") frames.push(frame);
		} catch {
			// 忽略非 JSON 行
		}
	}
	return frames;
}

function isolatedHome() {
	const home = mkdtempSync(join(tmpdir(), "issue283-home-"));
	const previous = process.env.HOME;
	process.env.HOME = home;
	return {
		heldFile: join(home, ".dsh", "mobile-remote", "held-queue.json"),
		restore() {
			if (previous === undefined) delete process.env.HOME;
			else process.env.HOME = previous;
			rmSync(home, { recursive: true, force: true });
		},
	};
}

function makeAgent(sessionId, emitSession) {
	const inbox = { nextTurn: [], nextStep: [] };
	const agent = {
		id: sessionId,
		session: { id: sessionId, header: {} },
		status: "running",
		inbox,
		followupCalls: [],
		steerCalls: [],
		followup(message) {
			agent.followupCalls.push(message);
			inbox.nextTurn.push(message);
			emitSession({
				type: "agent/inbox/spliced",
				data: { target: "next-turn", start: inbox.nextTurn.length - 1, inserted: [message] },
			});
		},
		steer(message) {
			agent.steerCalls.push(message);
			inbox.nextStep.push(message);
			emitSession({
				type: "agent/inbox/spliced",
				data: { target: "next-step", start: inbox.nextStep.length - 1, inserted: [message] },
			});
		},
	};
	return agent;
}

const userMessage = (id, text) => ({
	id,
	content: [{ type: "text", text }],
	source: { kind: "user" },
});

test("#283 内核 inbox 插入/认领/清空均广播 mobile/queue，最终空快照", async () => {
	const home = isolatedHome();
	const agent = makeAgent("session-q", () => {});
	const harness = createHarness(agent);
	// 注入 fake 的 splice 通知器（makeAgent 创建时 harness 尚未存在）。
	agent.followup = (message) => {
		agent.followupCalls.push(message);
		agent.inbox.nextTurn.push(message);
		harness.emitSession({
			type: "agent/inbox/spliced",
			data: { target: "next-turn", start: agent.inbox.nextTurn.length - 1, inserted: [message] },
		});
	};
	const sse = openSse(harness);
	try {
		await tick();
		const msg = userMessage("inbox-1", "内核插入消息");
		agent.inbox.nextTurn.push(msg);
		harness.emitSession({
			type: "agent/inbox/spliced",
			data: { target: "next-turn", start: 0, inserted: [msg] },
		});
		await tick();
		let frames = queueFrames(sse);
		assert.ok(frames.length >= 1, "插入应广播 mobile/queue");
		assert.deepEqual(frames.at(-1).rows, [
			{ id: "inbox-1", text: "内核插入消息", placement: "queued" },
		]);

		// 同一 tick 内再插入一条：合并为一次快照（含两条），不产生重复中间帧。
		const before = frames.length;
		const msg2 = userMessage("inbox-2", "第二条");
		agent.inbox.nextTurn.push(msg2);
		harness.emitSession({ type: "agent/inbox/spliced", data: { target: "next-turn", start: 1, inserted: [msg2] } });
		await tick();
		frames = queueFrames(sse);
		assert.equal(frames.length, before + 1, "同一 tick 多次 splice 合并为一次广播");
		assert.deepEqual(
			frames.at(-1).rows.map((r) => r.id),
			["inbox-1", "inbox-2"],
		);

		// 重复事件但状态未变：去重后不应新增相同快照。
		harness.emitSession({ type: "agent/inbox/spliced", data: { target: "next-turn", start: 0, removedCount: 0, inserted: [] } });
		await tick();
		assert.equal(queueFrames(sse).length, frames.length, "相同快照不得重复广播");

		// 认领：纯删除 splice → 空队列广播清 dock。
		agent.inbox.nextTurn = [];
		harness.emitSession({
			type: "agent/inbox/spliced",
			data: { target: "next-turn", start: 0, removedCount: 2, inserted: [] },
		});
		await tick();
		assert.deepEqual(queueFrames(sse).at(-1).rows, [], "认领清空必须广播空快照");
		const queue = await request(harness.route, {
			url: "/m/api/queue?sessionId=session-q",
		});
		assert.equal(queue.status, 200);
		assert.deepEqual(queue.body.queue, []);
	} finally {
		harness.clean();
		home.restore();
	}
});

test("#283 held → idle 释放 → inbox → 认领：迁移不残留，且无重复帧", async () => {
	const home = isolatedHome();
	const agent = makeAgent("session-held", () => {});
	const harness = createHarness(agent);
	agent.followup = (message) => {
		agent.followupCalls.push(message);
		agent.inbox.nextTurn.push(message);
		harness.emitSession({
			type: "agent/inbox/spliced",
			data: { target: "next-turn", start: agent.inbox.nextTurn.length - 1, inserted: [message] },
		});
	};
	const sse = openSse(harness);
	try {
		await tick();
		const sent = await request(harness.route, {
			url: "/m/api/send",
			method: "POST",
			body: { sessionId: "session-held", text: "记录issue，已发送" },
		});
		assert.equal(sent.status, 200);
		assert.equal(sent.body.mode, "queued");
		assert.equal(sent.body.note, "held-until-idle");
		const messageId = sent.body.messageId;
		await tick();
		let frames = queueFrames(sse);
		assert.deepEqual(frames.at(-1).rows, [
			{ id: messageId, text: "记录issue，已发送", placement: "queued" },
		]);

		// 任务结束：agent idle → releaseHeld followup；消息从 held 迁入 inbox，行仍在（同一快照不重复发）。
		agent.status = "idle";
		harness.emitIdle();
		await tick();
		frames = queueFrames(sse);
		assert.equal(agent.followupCalls.length, 1, "releaseHeld 必须 followup 一次");
		assert.equal(existsSync(home.heldFile), true, "插件持存文件应存在");
		const heldDoc = JSON.parse(readFileSync(home.heldFile, "utf8"));
		assert.deepEqual(heldDoc.held["session-held"] ?? [], [], "释放后 held 队列应为空");
		assert.equal(frames.filter((f) => JSON.stringify(f.rows) === JSON.stringify(frames.at(-1).rows)).length, 1,
			"held→inbox 迁移后不得重复发送相同快照");

		// 内核认领：inbox 清空 → 必须发出空快照；随后 /queue 也为空。
		agent.inbox.nextTurn = [];
		harness.emitSession({
			type: "agent/inbox/spliced",
			data: { target: "next-turn", start: 0, removedCount: 1, inserted: [] },
		});
		await tick();
		assert.deepEqual(queueFrames(sse).at(-1).rows, [], "认领后最终快照必须为空");
		const queue = await request(harness.route, { url: "/m/api/queue?sessionId=session-held" });
		assert.deepEqual(queue.body.queue, []);
	} finally {
		harness.clean();
		home.restore();
	}
});

test("#283 rpcError 将 session/queue-item-not-found 归一为 queue-item-not-found", async () => {
	const agent = makeAgent("session-rpc", () => {});
	const gateway = {
		async invokeRpc() {
			return {
				ok: false,
				error: { code: "session/queue-item-not-found", message: "queued item is no longer pending" },
			};
		},
	};
	const harness = createHarness(agent, { gateway });
	try {
		const res = await request(harness.route, {
			url: "/m/api/messages",
			method: "POST",
			body: { sessionId: "session-rpc", itemId: "gone-item", action: { kind: "remove" } },
		});
		assert.equal(res.status, 400);
		assert.deepEqual(res.body, {
			error: "queue-item-not-found",
			detail: "queued item is no longer pending",
		});
	} finally {
		harness.clean();
	}
});
