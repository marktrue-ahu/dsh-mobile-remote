/**
 * GitLab #143：只读任务板端点契约。
 *
 * 数据来自宿主 `agentTeams` 服务（TeamTaskView）；移动端只暴露
 * id/subject/status/ownerId/ownerName/blockedBy/ready，过滤 deleted，不返回
 * description/writeScopes/revision，且不提供任何写操作。
 *
 * #180：同一端点额外声明创建顺序能力 `order`，见文件末尾的能力契约测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { apply, teamTaskOrderSelfCheckConfirmed, teamTasksOrderCapabilityOf } from "../lib/index.js";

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
		this.statusCode = 0;
		this.headers = {};
		this.chunks = [];
	}
	writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; }
	end(chunk = "") { if (chunk !== "") this.write(chunk); this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET") {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken };
		this.socket = { remoteAddress: "127.0.0.1" };
	}
}

/** `capabilities` 只在模拟“宿主将来声明”时注入；真实宿主没有这个服务（见 #180 能力测试）。 */
function createHarness({ session = null, team = null, capabilities = null } = {}) {
	const routes = [];
	const provided = new Map();
	if (capabilities) provided.set("capabilities", capabilities);
	if (session) {
		provided.set("agents", { get: (id) => id === session.id ? session : undefined });
		provided.set("sessions", { get: (id) => id === session.id ? session.session : undefined });
	}
	if (team) provided.set("agentTeams", team);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43120, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) { const disposer = callback?.(); return typeof disposer === "function" ? disposer : () => {}; },
		inject() {},
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	return {
		route: routes.find((route) => route.path === "/m/api").handler,
		clean() { dispose?.(); },
	};
}

async function call(route, { url, method = "GET" } = {}) {
	const req = new FakeRequest(url, method);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	await finished;
	const text = Buffer.concat(res.chunks).toString("utf8");
	let body;
	try { body = JSON.parse(text); } catch { body = text; }
	return { status: res.statusCode, body };
}

const liveSession = { id: "s1", session: { id: "s1", header: { cwd: "/work" } } };

const TASKS = [
	{ id: "task-1", revision: 1, subject: "调查 SSE 泄漏", description: "secret description", status: "completed", blockedBy: [], writeScopes: ["src/a.ts"], ownerId: "s1", ownerName: "lead", ready: false },
	{ id: "task-2", revision: 2, subject: "实现路径安全", description: "do not show", status: "in_progress", blockedBy: [], writeScopes: [], ownerId: "s2" },
	{ id: "task-3", revision: 3, subject: "等待依赖", description: "hidden", status: "pending", blockedBy: ["task-1", "task-2"], writeScopes: [], ready: false },
	{ id: "task-4", revision: 1, subject: "已删除的任务", description: "gone", status: "deleted", blockedBy: [], writeScopes: [] },
];

test("team/tasks：旧宿主没有 agentTeams → supported=false，不伪造空板", async () => {
	const h = createHarness({ session: liveSession });
	try {
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.equal(res.status, 200);
		assert.equal(res.body.ok, true);
		assert.equal(res.body.supported, false);
		assert.deepEqual(res.body.tasks, []);
		assert.deepEqual(res.body.order, { version: 1, creationOrder: "unconfirmed" });
	} finally { h.clean(); }
});

test("#180 创建顺序能力：真实宿主形状（只有 agentTeams 服务，无能力声明）→ 响应自核验", () => {
	// 已核验：安装版 DSH 0.2.2-rc.5 不提供 `capabilities`/`hostCapabilities` 服务，
	// 也不存在 creationOrder 字样；宿主只注册 `agentTeams` 服务
	// （@deepseek-ai/dsh-agent-team/lib/index.js:752 `super(ctx, "agentTeams")`）。
	const realHostCtx = {
		get(name) {
			if (name === "agentTeams") return { isEnabled: () => true, listTasks: () => [] };
			return undefined; // 没有 capabilities / hostCapabilities 服务
		},
	};
	// 空列表没有可核验证据 → 仍 fail-closed。
	assert.deepEqual(teamTasksOrderCapabilityOf(realHostCtx, []), {
		version: 1,
		creationOrder: "unconfirmed",
	});
	// 无声明 + 响应里 task-<n> 严格递增 → 自核验确认（依据宿主文档语义 + 响应形状）。
	assert.deepEqual(
		teamTasksOrderCapabilityOf(realHostCtx, [{ id: "task-1" }, { id: "task-2" }, { id: "task-10" }]),
		{ version: 1, creationOrder: "confirmed", direction: "ascending", source: "response-self-check" },
	);
});

test("#180 响应自核验：编号严格递增才确认（数字序，不是字符串序）", () => {
	const selfCheck = (ids) => teamTaskOrderSelfCheckConfirmed(ids.map((id) => ({ id })));
	// 1 < 2 < 10 数字递增 → 确认；字符串排序会得到 1 < 10 < 2，这里按数字比较。
	assert.equal(selfCheck(["task-1", "task-2", "task-10"]), true);
	// 乱序 / 字符串升序但数字乱序 → 不确认。
	assert.equal(selfCheck(["task-10", "task-2", "task-1"]), false);
	assert.equal(selfCheck(["task-1", "task-10", "task-2"]), false);
	// 非标准 ID / 混合 → 不确认（不按格式猜创建时间）。
	assert.equal(selfCheck(["1", "2"]), false);
	assert.equal(selfCheck(["task-1", "custom-2"]), false);
	assert.equal(selfCheck(["task-a", "task-b"]), false);
	// 重复编号（严格递增被破坏）→ 不确认。
	assert.equal(selfCheck(["task-2", "task-2"]), false);
	assert.equal(selfCheck(["task-1", "task-1", "task-2"]), false);
	// 空列表 → 不确认。
	assert.equal(selfCheck([]), false);
	assert.equal(teamTaskOrderSelfCheckConfirmed(undefined), false);
	// 删除留下的空洞不影响（任务仍按创建升序）。
	assert.equal(selfCheck(["task-1", "task-3", "task-9"]), true);
	// 大序号仍按 Number 比较且安全整数校验。
	assert.equal(selfCheck(["task-9", "task-10"]), true);
	assert.equal(selfCheck(["task-9007199254740993", "task-5"]), false);
});

test("#180 创建顺序能力：宿主显式声明优先，非法声明回落到响应自核验", () => {
	const ctxWith = (creationOrder) => ({
		get: (name) => name === "capabilities" ? { agentTeams: { taskBoard: { creationOrder } } } : undefined,
	});
	const ascendingTasks = [{ id: "task-1" }, { id: "task-2" }];
	assert.deepEqual(teamTasksOrderCapabilityOf(ctxWith({ version: 1, direction: "ascending" }), []), {
		version: 1, creationOrder: "confirmed", direction: "ascending", source: "declared",
	});
	assert.deepEqual(teamTasksOrderCapabilityOf(ctxWith({ version: 1, direction: "descending" }), ascendingTasks), {
		version: 1, creationOrder: "confirmed", direction: "descending", source: "declared",
	});
	// 非法声明本身不构成顺序证据；但响应里有可核验证据时仍可自核验确认。
	for (const illegal of [
		{ version: 999, direction: "ascending" },
		{ direction: "ascending" },
		{ version: 1 },
		{ version: 1, direction: "sideways" },
		true,
		{ confirmed: true },
	]) {
		assert.deepEqual(
			teamTasksOrderCapabilityOf(ctxWith(illegal), ascendingTasks),
			{ version: 1, creationOrder: "confirmed", direction: "ascending", source: "response-self-check" },
			`非法声明应回落自核验：${JSON.stringify(illegal)}`,
		);
		assert.deepEqual(
			teamTasksOrderCapabilityOf(ctxWith(illegal), []),
			{ version: 1, creationOrder: "unconfirmed" },
			`非法声明 + 无可核验证据 → unconfirmed：${JSON.stringify(illegal)}`,
		);
	}
	// 读取能力对象抛错 → 不崩，走自核验/未确认。
	const throwing = { get() { throw new Error("boom"); } };
	assert.deepEqual(teamTasksOrderCapabilityOf(throwing, ascendingTasks), {
		version: 1, creationOrder: "confirmed", direction: "ascending", source: "response-self-check",
	});
	assert.deepEqual(teamTasksOrderCapabilityOf(throwing, []), {
		version: 1, creationOrder: "unconfirmed",
	});
});

test("#180 team/tasks：宿主未声明能力 → order=unconfirmed，且不重排宿主数组", async () => {
	const unordered = [
		{ id: "task-10", subject: "十", status: "pending", blockedBy: [] },
		{ id: "task-2", subject: "二", status: "pending", blockedBy: [] },
		{ id: "task-1", subject: "一", status: "pending", blockedBy: [] },
	];
	const snapshot = JSON.parse(JSON.stringify(unordered));
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => true, listTasks: () => unordered },
	});
	try {
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.deepEqual(res.body.order, { version: 1, creationOrder: "unconfirmed" });
		assert.deepEqual(
			res.body.tasks.map((task) => task.id),
			["task-10", "task-2", "task-1"],
			"服务端不得按 ID 把宿主顺序改成表面上像创建顺序的次序",
		);
		assert.deepEqual(unordered, snapshot, "端点不得改写宿主数组或其元素");
	} finally { h.clean(); }
});

test("#180 team/tasks：宿主声明契约时透出方向，但服务端仍不重排", async () => {
	const ordered = [
		{ id: "task-1", subject: "一", status: "pending", blockedBy: [] },
		{ id: "task-2", subject: "二", status: "pending", blockedBy: [] },
	];
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => true, listTasks: () => ordered },
		capabilities: { agentTeams: { taskBoard: { creationOrder: { version: 1, direction: "ascending" } } } },
	});
	try {
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.deepEqual(res.body.order, {
			version: 1,
			creationOrder: "confirmed",
			direction: "ascending",
			source: "declared",
		});
		assert.deepEqual(res.body.tasks.map((task) => task.id), ["task-1", "task-2"]);
	} finally { h.clean(); }
});

test("team/tasks：团队未启用 → enabled=false + 空任务，不读任务", async () => {
	let listed = false;
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => false, listTasks: () => { listed = true; return TASKS; } },
	});
	try {
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.equal(res.status, 200);
		assert.equal(res.body.supported, true);
		assert.equal(res.body.enabled, false);
		assert.deepEqual(res.body.tasks, []);
		assert.equal(listed, false, "未启用团队时不应触碰任务读取");
	} finally { h.clean(); }
});

test("team/tasks：只读字段白名单、deleted 过滤、ready 派生", async () => {
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => true, listTasks: () => TASKS },
	});
	try {
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.equal(res.status, 200);
		assert.equal(res.body.enabled, true);
		assert.equal(res.body.tasks.length, 3, "deleted 不得下发");
		const byId = new Map(res.body.tasks.map((task) => [task.id, task]));
		assert.equal(byId.has("task-4"), false);
		for (const task of res.body.tasks) {
			assert.deepEqual(Object.keys(task).sort(), ["blockedBy", "id", "ownerId", "ownerName", "ready", "status", "subject"].filter((key) => task[key] !== undefined).sort());
			assert.equal("description" in task, false);
			assert.equal("writeScopes" in task, false);
			assert.equal("revision" in task, false);
			assert.equal(Array.isArray(task.blockedBy), true);
		}
		assert.equal(byId.get("task-3").ready, false);
		assert.equal(byId.get("task-1").ready, false);
		assert.equal(byId.get("task-2").ready, false, "只有 pending 任务可能 ready");
	} finally { h.clean(); }
});

test("team/tasks：投影失败 → 200 + failure，保留 supported/enabled 事实", async () => {
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => true, listTasks: () => { throw new Error("投影损坏：bad checkpoint"); } },
	});
	try {
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.equal(res.status, 200);
		assert.equal(res.body.supported, true);
		assert.equal(res.body.enabled, true);
		assert.match(res.body.failure, /投影损坏/);
		assert.deepEqual(res.body.tasks, []);
		assert.deepEqual(res.body.order, { version: 1, creationOrder: "unconfirmed" });
	} finally { h.clean(); }
});

test("#180 team/tasks：任务更新后仍按宿主顺序返回，声明只随响应证据变化", async () => {
	let tasks = [
		{ id: "task-1", subject: "一", status: "pending", blockedBy: [], ready: true },
		{ id: "task-2", subject: "二", status: "pending", blockedBy: [], ready: true },
	];
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => true, listTasks: () => tasks },
	});
	try {
		const before = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.deepEqual(before.body.tasks.map((task) => task.id), ["task-1", "task-2"]);
		// task-1/2 严格递增 → 自核验确认（声明来源是响应，不是宿主能力位）。
		assert.deepEqual(before.body.order, {
			version: 1,
			creationOrder: "confirmed",
			direction: "ascending",
			source: "response-self-check",
		});
		// 模拟团队更新：第二个任务变为进行中、并新增一个任务；顺序仍完全由宿主决定。
		tasks = [
			{ ...tasks[0], status: "in_progress" },
			{ ...tasks[1], status: "completed" },
			{ id: "task-3", subject: "三", status: "pending", blockedBy: [], ready: true },
		];
		const after = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.deepEqual(after.body.tasks.map((task) => task.id), ["task-1", "task-2", "task-3"]);
		assert.deepEqual(
			after.body.tasks.map((task) => task.status),
			["in_progress", "completed", "pending"],
		);
		assert.deepEqual(after.body.order, {
			version: 1,
			creationOrder: "confirmed",
			direction: "ascending",
			source: "response-self-check",
		});
	} finally { h.clean(); }
});

test("#180 team/tasks：删除任务后仍保持宿主顺序，deleted 不下发", async () => {
	let tasks = [
		{ id: "task-1", subject: "一", status: "completed", blockedBy: [] },
		{ id: "task-2", subject: "二", status: "completed", blockedBy: [] },
		{ id: "task-3", subject: "三", status: "pending", blockedBy: [] },
	];
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => true, listTasks: () => tasks },
	});
	try {
		await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		// 中间任务被删除：宿主仍按创建升序返回剩余项，服务端不得重排或补位。
		tasks = [
			{ id: "task-1", subject: "一", status: "completed", blockedBy: [] },
			{ id: "task-3", subject: "三", status: "pending", blockedBy: [] },
		];
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		assert.deepEqual(res.body.tasks.map((task) => task.id), ["task-1", "task-3"]);
		assert.equal(res.body.tasks.length, 2);
		// 删除留下空洞（1→3）不影响严格递增判定。
		assert.deepEqual(res.body.order, {
			version: 1,
			creationOrder: "confirmed",
			direction: "ascending",
			source: "response-self-check",
		});
	} finally { h.clean(); }
});

test("team/tasks：旧客户端兼容——原有字段与形状保持不变", async () => {
	const h = createHarness({
		session: liveSession,
		team: { isEnabled: () => true, listTasks: () => TASKS },
	});
	try {
		const res = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1" });
		// 旧 App（#143）只读 ok/supported/enabled/tasks/failure/unavailable，忽略未知的 order。
		for (const key of ["ok", "supported", "enabled", "tasks"]) {
			assert.equal(key in res.body, true, `缺少旧字段 ${key}`);
		}
		assert.equal(res.body.ok, true);
		assert.equal(res.body.supported, true);
		assert.equal(res.body.enabled, true);
		assert.equal(Array.isArray(res.body.tasks), true);
		assert.equal(res.body.tasks.length, 3);
		// 新增的 order 是附加字段，不改变任务记录本身；旧客户端忽略未知字段。
		assert.equal(res.body.order.version, 1);
		assert.equal(res.body.order.creationOrder, "confirmed");
		assert.equal("direction" in res.body.order, true);
		assert.equal("source" in res.body.order, true);
	} finally { h.clean(); }
});

test("team/tasks：缺 sessionId → 400；未知会话 → 404；只读（POST 405）", async () => {
	const h = createHarness({ session: liveSession, team: { isEnabled: () => true, listTasks: () => [] } });
	try {
		const missing = await call(h.route, { url: "/m/api/team/tasks" });
		assert.equal(missing.status, 400);
		assert.equal(missing.body.error, "bad-request");
		const unknown = await call(h.route, { url: "/m/api/team/tasks?sessionId=nope" });
		assert.equal(unknown.status, 404);
		assert.equal(unknown.body.error, "session-not-found");
		const post = await call(h.route, { url: "/m/api/team/tasks?sessionId=s1", method: "POST" });
		assert.equal(post.status, 405);
		assert.equal(post.body.error, "method-not-allowed");
	} finally { h.clean(); }
});
