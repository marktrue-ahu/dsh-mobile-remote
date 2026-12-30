/**
 * GitLab #233：会话文件浏览·关联检出（根发现 / 安全只读路由 / 旧路由回归）。
 *
 * 全部走真实临时 Git 仓库（主检出 + 仓库外链接工作树 + 嵌套 + 游离 + locked + prunable）
 * 与插件真实 `/m/api` 处理器（假 req/res 直接驱动，不起服务器）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants as fsConstants } from "node:fs";
import {
	chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import {
	checkoutRootsSupported,
	filesCapabilityObject,
	parseWorktreePorcelainZ,
	runTrustedGit,
	validateBrowseRelativePath,
} from "../lib/session/session-file-roots.js";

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

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC",
	"base64",
);

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.headersSent = false;
		this.statusCode = 0;
		this.headers = {};
		this.chunks = [];
		this.destroyed = false;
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

function createHarness({ sessions = new Map(), sessionQuery = null } = {}) {
	const routes = [];
	const provided = new Map();
	provided.set("sessions", { get: (id) => sessions.get(id), list: () => [] });
	provided.set("agents", { list: () => [], roots: () => [], get: () => undefined });
	if (sessionQuery) provided.set("sessionQuery", sessionQuery);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43120, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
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
		clean() { dispose?.(); },
	};
}

async function call(route, { url, method = "GET", headers = {}, body: requestBody } = {}) {
	const req = new FakeRequest(url, method, headers);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	if (requestBody !== undefined) {
		req.headers["content-type"] = req.headers["content-type"] ?? "application/json";
		process.nextTick(() => {
			req.emit("data", Buffer.from(typeof requestBody === "string" ? requestBody : JSON.stringify(requestBody)));
			req.emit("end");
		});
	}
	await finished;
	const text = Buffer.concat(res.chunks).toString("utf8");
	let body;
	try { body = JSON.parse(text); } catch { body = text; }
	return { status: res.statusCode, headers: res.headers, body, raw: Buffer.concat(res.chunks), text };
}

function git(args, cwd, extraEnv = {}) {
	return execFileSync("git", [
		"-c", "user.name=Test", "-c", "user.email=test@example.test",
		"-c", "core.hooksPath=/dev/null", ...args,
	], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function sessionFor(id, cwd) {
	return { id, header: { cwd } };
}

/**
 * 临时真实仓库：main-repo（主检出）+ 仓库外 linked-wt + 嵌套 .agents/worktrees/nested
 * + detached-wt（游离）+ locked-wt（locked）+ 已删除目录的 prunable-wt。
 */
function makeRepoFixture() {
	const base = mkdtempSync(join(tmpdir(), "issue233-"));
	const repo = join(base, "main-repo");
	mkdirSync(repo);
	git(["init", "-q", "--initial-branch=main"], repo);
	writeFileSync(join(repo, "hello.txt"), "main-hello\n");
	mkdirSync(join(repo, "src"));
	writeFileSync(join(repo, "src", "main.txt"), "main-src\n");
	writeFileSync(join(repo, ".secret"), "hidden-main\n");
	git(["add", "-A"], repo);
	git(["commit", "-qm", "init"], repo);

	const linked = join(base, "linked-wt");
	git(["worktree", "add", "-q", "-b", "feat/linked", linked], repo);
	writeFileSync(join(linked, "hello.txt"), "linked-hello\n");
	writeFileSync(join(linked, "only-linked.txt"), "linked-only\n");

	const detached = join(base, "detached-wt");
	git(["worktree", "add", "-q", "--detach", detached, "HEAD"], repo);

	const locked = join(base, "locked-wt");
	git(["worktree", "add", "-q", "-b", "feat/locked", locked], repo);
	git(["worktree", "lock", "--reason", "test lock", locked], repo);

	mkdirSync(join(repo, ".agents", "worktrees"), { recursive: true });
	const nested = join(repo, ".agents", "worktrees", "nested");
	git(["worktree", "add", "-q", "-b", "feat/nested", nested], repo);

	const prunable = join(base, "prunable-wt");
	git(["worktree", "add", "-q", "-b", "feat/prunable", prunable], repo);
	rmSync(prunable, { recursive: true, force: true });

	return { base, repo, linked, detached, locked, nested, prunable };
}

function cleanup(fixture) {
	try { rmSync(fixture.base, { recursive: true, force: true }); } catch {}
}

function rootsUrl(sessionId) {
	return `/m/api/file-roots?sessionId=${encodeURIComponent(sessionId)}`;
}
function dirsUrl({ sessionId, rootId, path, includeHidden = false }) {
	const q = [`sessionId=${encodeURIComponent(sessionId)}`, `rootId=${encodeURIComponent(rootId)}`];
	if (path !== undefined) q.push(`path=${encodeURIComponent(path)}`);
	if (includeHidden) q.push("includeHidden=1");
	return `/m/api/session-directories?${q.join("&")}`;
}
function filesUrl({ sessionId, rootId, path }) {
	return `/m/api/session-files?sessionId=${encodeURIComponent(sessionId)}&rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(path)}`;
}
function imageUrl({ sessionId, rootId, path }) {
	return `/m/api/session-image?sessionId=${encodeURIComponent(sessionId)}&rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(path)}`;
}

async function rootsOf(route, sessionId) {
	const res = await call(route, { url: rootsUrl(sessionId) });
	assert.equal(res.status, 200, res.text);
	assert.equal(res.body.ok, true);
	return res.body.roots;
}

test("file-roots：主检出 cwd 发现主根+外部/嵌套/游离/locked 工作树，跳过 prunable", async () => {
	const fx = makeRepoFixture();
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const roots = await rootsOf(harness.route, "s1");
		const byName = Object.fromEntries(roots.map((root) => [root.name, root]));
		assert.equal(roots[0].id, "cwd");
		assert.equal(roots[0].name, "main-repo");
		assert.equal(roots[0].kind, "cwd");
		assert.equal(roots[0].current, true);
		assert.equal(roots[0].branch, "main");
		assert.equal(roots[0].detached, false);
		assert.equal(roots.filter((root) => root.current).length, 1, "恰有一个 current");
		// 主检出本身与 cwd 相同，不重复列出。
		assert.equal(roots.filter((root) => root.name === "main-repo").length, 1);
		assert.deepEqual(Object.keys(byName["linked-wt"]).sort(), ["branch", "current", "detached", "id", "kind", "name"]);
		assert.equal(byName["linked-wt"].kind, "linked");
		assert.equal(byName["linked-wt"].branch, "feat/linked");
		assert.equal(byName["linked-wt"].current, false);
		assert.equal(byName["detached-wt"].detached, true);
		assert.equal(byName["detached-wt"].branch, undefined);
		assert.equal(byName["locked-wt"].branch, "feat/locked");
		assert.equal(byName["nested"].branch, "feat/nested");
		assert.equal(byName["nested"].kind, "linked");
		assert.equal(byName["prunable-wt"], undefined, "prunable/缺失的登记必须跳过");
		for (const root of roots) {
			if (root.id !== "cwd") assert.match(root.id, /^[A-Za-z0-9_-]{43}$/);
		}
		assert.equal(new Set(roots.map((root) => root.id)).size, roots.length, "id 唯一");
		// 不回传任何主机绝对路径/内部字段。
		const serialized = JSON.stringify(roots);
		assert.equal(serialized.includes(fx.base), false, "不得回传主机路径");
		assert.equal(serialized.includes("realPath"), false);
		assert.equal(serialized.includes("dev"), false);
		assert.equal(serialized.includes("gitdir"), false);
		// 顺序：cwd → Git `worktree list` 顺序（main 跳过；其余按 Git 输出顺序原样保留）。
		const gitOrder = git(["worktree", "list", "--porcelain"], fx.repo)
			.split("\n")
			.filter((line) => line.startsWith("worktree "))
			.map((line) => line.slice("worktree ".length).split("/").pop());
		assert.deepEqual(roots.map((root) => root.name), ["main-repo", ...gitOrder.filter((name) => name !== "main-repo" && name !== "prunable-wt")]);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("file-roots：cwd 在外部链接工作树 / 子目录 / 非 Git / 裸仓", async () => {
	const fx = makeRepoFixture();
	const sessions = new Map([
		["s1", sessionFor("s1", fx.repo)],
		["linked", sessionFor("linked", fx.linked)],
		["subdir", sessionFor("subdir", join(fx.repo, "src"))],
		["nongit", sessionFor("nongit", join(fx.base, "plain-dir"))],
		["bare", sessionFor("bare", join(fx.base, "bare.git"))],
	]);
	mkdirSync(join(fx.base, "plain-dir"));
	mkdirSync(join(fx.base, "bare.git"));
	git(["init", "-q", "--bare"], join(fx.base, "bare.git"));
	const harness = createHarness({ sessions });
	try {
		// cwd = 外部链接工作树顶：cwd 根带分支，主检出作为 main 根列出，不重复 cwd。
		const linkedRoots = await rootsOf(harness.route, "linked");
		assert.equal(linkedRoots[0].id, "cwd");
		assert.equal(linkedRoots[0].name, "linked-wt");
		assert.equal(linkedRoots[0].kind, "cwd");
		assert.equal(linkedRoots[0].current, true);
		assert.equal(linkedRoots[0].branch, "feat/linked");
		assert.equal(linkedRoots.filter((root) => root.name === "linked-wt").length, 1);
		const mainRoot = linkedRoots.find((root) => root.name === "main-repo");
		assert.equal(mainRoot.kind, "main");
		assert.equal(mainRoot.branch, "main");
		assert.equal(mainRoot.current, false);
		assert.ok(linkedRoots.some((root) => root.name === "nested"));
		// 主检出根 id 与从主检出 cwd 时不同？id 含 cwd 真实路径，cwd 不同则 id 不同。
		const mainCwdRoots = await rootsOf(harness.route, "s1");
		assert.notEqual(mainRoot.id, mainCwdRoots.find((root) => root.name === "linked-wt").id);

		// cwd 是主检出子目录：cwd 根是子目录本身，主检出 top 作为不同根列出。
		const subRoots = await rootsOf(harness.route, "subdir");
		assert.equal(subRoots[0].id, "cwd");
		assert.equal(subRoots[0].name, "src");
		assert.equal(subRoots[0].branch, "main");
		assert.equal(subRoots[0].current, true);
		assert.ok(subRoots.some((root) => root.name === "main-repo" && root.kind === "main"));

		// 非 Git 目录：只列当前根，不报错、无分支。
		const nongit = await rootsOf(harness.route, "nongit");
		assert.equal(nongit.length, 1);
		assert.equal(nongit[0].id, "cwd");
		assert.equal(nongit[0].name, "plain-dir");
		assert.equal(nongit[0].branch, undefined);
		assert.equal(nongit[0].detached, false);
		assert.equal(nongit[0].kind, "cwd");
		assert.equal(nongit[0].current, true);

		// 裸仓 cwd：rev-parse 失败 → 只列当前根。
		const bare = await rootsOf(harness.route, "bare");
		assert.equal(bare.length, 1);
		assert.equal(bare[0].id, "cwd");
		assert.equal(bare[0].name, "bare.git");
		assert.equal(bare[0].branch, undefined);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("file-roots：仅主检出的仓库、cwd 为子目录时仍列出不同的 top", async () => {
	const base = mkdtempSync(join(tmpdir(), "issue233-solo-"));
	try {
		const repo = join(base, "solo");
		mkdirSync(repo);
		git(["init", "-q", "--initial-branch=main"], repo);
		writeFileSync(join(repo, "a.txt"), "a\n");
		git(["add", "-A"], repo);
		git(["commit", "-qm", "init"], repo);
		mkdirSync(join(repo, "docs"));
		writeFileSync(join(repo, "docs", "x.md"), "x\n");
		const harness = createHarness({ sessions: new Map([
			["atTop", sessionFor("atTop", repo)],
			["inSub", sessionFor("inSub", join(repo, "docs"))],
		]) });
		try {
			const top = await rootsOf(harness.route, "atTop");
			assert.equal(top.length, 1);
			assert.equal(top[0].kind, "cwd");
			const sub = await rootsOf(harness.route, "inSub");
			assert.equal(sub.length, 2);
			assert.equal(sub[0].id, "cwd");
			assert.equal(sub[0].name, "docs");
			assert.equal(sub[0].kind, "cwd");
			assert.equal(sub[0].branch, "main");
			assert.equal(sub[1].name, "solo");
			assert.equal(sub[1].kind, "main");
			assert.equal(sub[1].branch, "main");
			assert.equal(sub[1].current, false);
		} finally {
			harness.clean();
		}
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("file-roots：空格/换行目录名 → 展示名过滤控制字符", async () => {
	const base = mkdtempSync(join(tmpdir(), "issue233-names-"));
	try {
		const repo = join(base, "repo");
		mkdirSync(repo);
		git(["init", "-q", "--initial-branch=main"], repo);
		writeFileSync(join(repo, "a.txt"), "a\n");
		git(["add", "-A"], repo);
		git(["commit", "-qm", "init"], repo);
		const spaced = join(base, "with space", "wt name");
		mkdirSync(join(base, "with space"));
		git(["worktree", "add", "-q", "-b", "feat/space", spaced], repo);
		const newline = join(base, "line\nbreak-wt");
		git(["worktree", "add", "-q", "-b", "feat/newline", newline], repo);
		const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", repo)]]) });
		try {
			const roots = await rootsOf(harness.route, "s1");
			assert.ok(roots.some((root) => root.name === "wt name" && root.branch === "feat/space"));
			assert.ok(roots.some((root) => root.name === "linebreak-wt" && root.branch === "feat/newline"));
			// 含换行的根内目录仍可正常访问（路径段允许换行，NUL 等禁）。
			const dirs = await call(harness.route, {
				url: dirsUrl({ sessionId: "s1", rootId: roots.find((root) => root.name === "linebreak-wt").id, path: "" }),
			});
			assert.equal(dirs.status, 200);
			assert.ok(dirs.body.files.includes("a.txt"));
		} finally {
			harness.clean();
		}
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("file-roots：session 解析（休眠/损坏/读取失败/会话缺失/cwd 不可用）", async () => {
	const fx = makeRepoFixture();
	const sessions = new Map([["missing-cwd", sessionFor("missing-cwd", join(fx.base, "no-such-dir"))]]);
	const snapshot = { session: { cwd: fx.linked }, header: { cwd: fx.linked }, events: [] };
	const harness = createHarness({
		sessions,
		sessionQuery: {
			readSession: async (id) => {
				if (id === "dormant") return snapshot;
				if (id === "corrupt") throw Object.assign(new Error("bad"), { code: "SESSION_QUERY_CORRUPT_SESSION" });
				if (id === "iofail") throw Object.assign(new Error("io"), { code: "SESSION_QUERY_PERSISTENCE_FAILED" });
				throw Object.assign(new Error("nf"), { code: "SESSION_QUERY_SESSION_NOT_FOUND" });
			},
		},
	});
	try {
		const dormant = await call(harness.route, { url: rootsUrl("dormant") });
		assert.equal(dormant.status, 200);
		assert.equal(dormant.body.roots[0].name, "linked-wt");
		assert.equal(dormant.body.roots[0].current, true);

		const unknown = await call(harness.route, { url: rootsUrl("unknown") });
		assert.equal(unknown.status, 404);
		assert.equal(unknown.body.error, "session-not-found");

		const corrupt = await call(harness.route, { url: rootsUrl("corrupt") });
		assert.equal(corrupt.status, 500);
		assert.equal(corrupt.body.error, "session-corrupt");

		const iofail = await call(harness.route, { url: rootsUrl("iofail") });
		assert.equal(iofail.status, 500);
		assert.equal(iofail.body.error, "session-read-failed");

		const missingCwd = await call(harness.route, { url: rootsUrl("missing-cwd") });
		assert.equal(missingCwd.status, 404);
		assert.equal(missingCwd.body.error, "workspace-not-found");

		const missingSessionId = await call(harness.route, { url: "/m/api/file-roots" });
		assert.equal(missingSessionId.status, 400);
		assert.equal(missingSessionId.body.error, "bad-request");

		// 错误体不含主机路径。
		assert.equal(JSON.stringify(missingCwd.body).includes(fx.base), false);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("session-directories：根相对列举、隐藏开关、.git 永不出现、符号链接不列出/不跟随", async () => {
	const fx = makeRepoFixture();
	const outside = join(fx.base, "outside-secret.txt");
	writeFileSync(outside, "top-secret\n");
	// 主检出内放符号链接目录/文件（指向仓库外与仓库内）。
	symlinkSync(fx.base, join(fx.repo, "link-dir"));
	symlinkSync(outside, join(fx.repo, "link-file.txt"));
	mkdirSync(join(fx.repo, "src", "deep"));
	writeFileSync(join(fx.repo, "src", "deep", "leaf.md"), "# leaf\n");
	writeFileSync(join(fx.linked, "linked-dir.txt"), "linked\n");
	const sessions = new Map([
		["s1", sessionFor("s1", fx.repo)],
		["s2", sessionFor("s2", fx.repo)],
	]);
	const harness = createHarness({ sessions });
	try {
		const roots = await rootsOf(harness.route, "s1");
		const linkedRoot = roots.find((root) => root.name === "linked-wt");
		assert.ok(linkedRoot, "需要 linked root");

		const top = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd" }) });
		assert.equal(top.status, 200);
		assert.equal(top.body.ok, true);
		assert.equal(top.body.path, "");
		assert.equal(top.body.parent, null);
		assert.deepEqual(top.body.dirs, ["src"], "目录排序；.git 与符号链接目录不列出");
		assert.ok(top.body.files.includes("hello.txt"));
		assert.ok(!top.body.files.includes(".secret"), "默认隐藏点开头");
		assert.ok(!top.body.files.includes(".git"), ".git 永不出现");
		assert.ok(!top.body.files.includes("link-file.txt"), "符号链接文件不列出");
		assert.ok(!top.body.files.includes("link-dir"));
		const entry = top.body.fileEntries.find((row) => row.name === "hello.txt");
		assert.ok(entry);
		assert.equal(entry.size, Buffer.byteLength("main-hello\n"));
		assert.equal(typeof entry.mtimeMs, "number");
		assert.equal(entry.mime, "text/plain; charset=utf-8");
		assert.equal(JSON.stringify(top.body).includes(fx.base), false, "不得回显主机路径");

		const hidden = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd", includeHidden: true }) });
		assert.equal(hidden.status, 200);
		assert.ok(hidden.body.files.includes(".secret"));
		assert.ok(!hidden.body.files.includes(".git"), "includeHidden=1 也绝不出现 .git");
		assert.ok(!hidden.body.dirs.includes(".git"));

		const nested = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd", path: "src" }) });
		assert.equal(nested.status, 200);
		assert.equal(nested.body.path, "src");
		assert.equal(nested.body.parent, null);
		assert.deepEqual(nested.body.dirs, ["deep"]);
		assert.deepEqual(nested.body.files, ["main.txt"]);

		const deep = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd", path: "src/deep" }) });
		assert.equal(deep.status, 200);
		assert.equal(deep.body.path, "src/deep");
		assert.equal(deep.body.parent, "src");
		assert.deepEqual(deep.body.files, ["leaf.md"]);

		// 非 cwd 根：坐标仍是根相对，文件内容与主检出不同。
		const linkedTop = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: linkedRoot.id }) });
		assert.equal(linkedTop.status, 200);
		assert.ok(linkedTop.body.files.includes("only-linked.txt"));
		assert.equal(JSON.stringify(linkedTop.body).includes(fx.base), false);

		// 缺失/非目录错误。
		const missing = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd", path: "nope" }) });
		assert.equal(missing.status, 404);
		assert.equal(missing.body.error, "directory-not-found");
		const notDir = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd", path: "hello.txt" }) });
		assert.equal(notDir.status, 400);
		assert.equal(notDir.body.error, "not-a-directory");

		// 跨会话 rootId：id 含 sessionId，换会话即失效。
		const crossSession = await call(harness.route, { url: dirsUrl({ sessionId: "s2", rootId: linkedRoot.id }) });
		assert.equal(crossSession.status, 404);
		assert.equal(crossSession.body.error, "file-root-unavailable");

		// 伪造/畸形/缺失 rootId。
		for (const rootId of ["A".repeat(43), "not-a-root-id", "../../etc"]) {
			const forged = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId }) });
			assert.equal(forged.status, 404, rootId);
			assert.equal(forged.body.error, "file-root-unavailable");
		}
		const noRoot = await call(harness.route, { url: `/m/api/session-directories?sessionId=s1` });
		assert.equal(noRoot.status, 400);
		assert.equal(noRoot.body.error, "bad-request");
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("路径守卫：越界/编码/符号链接/.git 全部 403，且不泄露主机路径", async () => {
	const fx = makeRepoFixture();
	const outsideDir = join(fx.base, "outside-dir");
	mkdirSync(outsideDir);
	writeFileSync(join(outsideDir, "secret.txt"), "secret\n");
	symlinkSync(outsideDir, join(fx.repo, "escape-dir"));
	symlinkSync(join(outsideDir, "secret.txt"), join(fx.repo, "escape-file.txt"));
	symlinkSync(join(fx.repo, "hello.txt"), join(fx.repo, "inside-link.txt"));
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const badPaths = [
			".git", ".git/config", "escape-dir", "escape-dir/secret.txt", "escape-file.txt", "inside-link.txt",
			"../outside-dir", "src/../hello.txt", "src/../../etc", "/etc/passwd", "//etc", "\\\\server\\share",
			"a//b", "a/", "./hello.txt", "a/./b", "a:b", "src\\main.txt", "hello.txt\0", ".GIT", ".git.", ".git ",
			".git/config", "src/.git/HEAD", ".git./config",
		];
		for (const bad of badPaths) {
			const res = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd", path: bad }) });
			assert.equal(res.status, 403, `dirs ${JSON.stringify(bad)} → ${res.status} ${res.text}`);
			assert.equal(res.body.error, "path-outside-workspace");
			const file = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: bad }) });
			assert.equal(file.status, 403, `files ${JSON.stringify(bad)} → ${file.status} ${file.text}`);
			assert.equal(file.body.error, "path-outside-workspace");
			assert.equal(res.text.includes(fx.base), false);
		}
		// 双重编码（URL 只解码一次，剩余 %2e/%2f 视为越界）。
		for (const encoded of ["%252e%252e", "%252e%252e%252fetc", "src%252f..%252f..", "%252e%252fsecret.txt", "a%255c..%255cb"]) {
			const res = await call(harness.route, { url: `/m/api/session-files?sessionId=s1&rootId=cwd&path=${encoded}` });
			assert.equal(res.status, 403, `${encoded} → ${res.status} ${res.text}`);
			assert.equal(res.body.error, "path-outside-workspace");
		}
		// 单重编码的遍历/绝对路径被 URLSearchParams 解码后由段校验拦下。
		for (const encoded of ["..%2Foutside-dir", "%2Fetc%2Fpasswd", "src%2F..%2F..%2Fetc", ".git%2FHEAD", "a%5Cb", "a%00b"]) {
			const res = await call(harness.route, { url: `/m/api/session-files?sessionId=s1&rootId=cwd&path=${encoded}` });
			assert.equal(res.status, 403, `${encoded} → ${res.status} ${res.text}`);
			assert.equal(res.body.error, "path-outside-workspace");
		}
		// 直连函数：残余编码与 .git 别名规则。
		assert.equal(validateBrowseRelativePath("a/%2e%2e/b").ok, false);
		assert.equal(validateBrowseRelativePath("%252e%252e").ok, false);
		assert.equal(validateBrowseRelativePath(".Git./x").ok, false);
		assert.equal(validateBrowseRelativePath("a/.git /x").ok, false);
		assert.equal(validateBrowseRelativePath("a/.github/x").ok, true);
		assert.equal(validateBrowseRelativePath("a/b c/d\ne").ok, true);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("根移除后：旧 rootId 统一 404 file-root-unavailable；不回落 cwd", async () => {
	const fx = makeRepoFixture();
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const roots = await rootsOf(harness.route, "s1");
		const linkedRoot = roots.find((root) => root.name === "linked-wt");
		const gone = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: linkedRoot.id }) });
		assert.equal(gone.status, 200);
		renameSync(fx.linked, join(fx.base, "linked-moved-away"));
		const after = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: linkedRoot.id }) });
		assert.equal(after.status, 404);
		assert.equal(after.body.error, "file-root-unavailable");
		const afterFile = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "hello.txt" }) });
		assert.equal(afterFile.status, 404);
		assert.equal(afterFile.body.error, "file-root-unavailable");
		const afterImage = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "a.png" }) });
		assert.equal(afterImage.status, 404);
		assert.equal(afterImage.body.error, "file-root-unavailable");
		// 删除的根从新列表中消失，cwd 仍在。
		const refreshed = await rootsOf(harness.route, "s1");
		assert.equal(refreshed[0].id, "cwd");
		assert.equal(refreshed.some((root) => root.name === "linked-wt"), false);
		assert.notEqual(refreshed.find((root) => root.name === "linked-wt"), linkedRoot);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("session-files：同相对路径按根隔离读取，HEAD/Range/If-Range/ETag/416/304 语义", async () => {
	const fx = makeRepoFixture();
	// 同名文件在不同根内容不同（隔离验证）。
	writeFileSync(join(fx.linked, "same.txt"), "linked-same\n");
	writeFileSync(join(fx.repo, "same.txt"), "main-same\n");
	writeFileSync(join(fx.repo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const roots = await rootsOf(harness.route, "s1");
		const linkedRoot = roots.find((root) => root.name === "linked-wt");
		assert.ok(linkedRoot);

		const mainSame = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "same.txt" }) });
		assert.equal(mainSame.status, 200);
		assert.equal(mainSame.raw.toString("utf8"), "main-same\n");
		const linkedSame = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "same.txt" }) });
		assert.equal(linkedSame.status, 200);
		assert.equal(linkedSame.raw.toString("utf8"), "linked-same\n");

		const etag = mainSame.headers.etag;
		assert.match(String(etag), /^"[0-9a-f.]+-[0-9a-f.]+-[0-9a-f.]+"$/);
		assert.equal(mainSame.headers["accept-ranges"], "bytes");
		assert.equal(mainSame.headers["connection"], "close");
		assert.equal(mainSame.headers["cache-control"], "no-store");
		assert.match(String(mainSame.headers["content-disposition"]), /attachment; filename\*=UTF-8''same\.txt/);
		assert.ok(mainSame.headers["last-modified"]);
		assert.equal(mainSame.headers["content-type"], "text/plain; charset=utf-8");
		assert.equal(mainSame.headers["content-length"], String(Buffer.byteLength("main-same\n")));

		const head = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "same.txt" }), method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.raw.length, 0);
		assert.equal(head.headers.etag, etag);
		assert.equal(head.headers["content-length"], String(Buffer.byteLength("main-same\n")));

		const range = await call(harness.route, {
			url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "same.txt" }),
			headers: { range: "bytes=0-3" },
		});
		assert.equal(range.status, 206);
		assert.equal(range.raw.toString("utf8"), "main");
		assert.equal(range.headers["content-range"], `bytes 0-3/${Buffer.byteLength("main-same\n")}`);
		assert.equal(range.headers.etag, etag);

		const ifRangeMismatch = await call(harness.route, {
			url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "same.txt" }),
			headers: { range: "bytes=0-3", "if-range": '"stale-etag"' },
		});
		assert.equal(ifRangeMismatch.status, 200, "If-Range 不匹配 → 200 完整内容（不拼旧字节）");
		assert.equal(ifRangeMismatch.raw.toString("utf8"), "main-same\n");

		const ifRangeMatch = await call(harness.route, {
			url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "same.txt" }),
			headers: { range: "bytes=5-", "if-range": etag },
		});
		assert.equal(ifRangeMatch.status, 206);
		assert.equal(ifRangeMatch.raw.toString("utf8"), "same\n");

		const notModified = await call(harness.route, {
			url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "same.txt" }),
			headers: { "if-none-match": etag },
		});
		assert.equal(notModified.status, 304);
		assert.equal(notModified.raw.length, 0);

		const invalidRange = await call(harness.route, {
			url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "same.txt" }),
			headers: { range: "bytes=999-" },
		});
		assert.equal(invalidRange.status, 416);
		assert.equal(invalidRange.headers["content-range"], `bytes */${Buffer.byteLength("main-same\n")}`);
		assert.equal(invalidRange.raw.length, 0);

		const binary = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "bin.dat" }) });
		assert.equal(binary.status, 200);
		assert.deepEqual([...binary.raw], [0, 1, 2, 3]);

		// 同名文件不同根 ETag 独立（linked 内容不同 → ETag 不同）。
		assert.notEqual(linkedSame.headers.etag, mainSame.headers.etag);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("session-files：缺失/目录/符号链接/未知参数/方法/consentId 与非 cwd 根可用性", async () => {
	const fx = makeRepoFixture();
	const outside = join(fx.base, "outside.txt");
	writeFileSync(outside, "outside\n");
	symlinkSync(outside, join(fx.repo, "out-link.txt"));
	mkdirSync(join(fx.repo, "emptydir"));
	writeFileSync(join(fx.linked, "linked.txt"), "linked-file\n");
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const roots = await rootsOf(harness.route, "s1");
		const linkedRoot = roots.find((root) => root.name === "linked-wt");

		const missing = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "nope.txt" }) });
		assert.equal(missing.status, 404);
		assert.equal(missing.body.error, "file-not-found");
		assert.equal(missing.text.includes(fx.base), false);

		const dir = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "emptydir" }) });
		assert.equal(dir.status, 400);
		assert.equal(dir.body.error, "not-a-file");

		const link = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "out-link.txt" }) });
		assert.equal(link.status, 403);
		assert.equal(link.body.error, "path-outside-workspace");

		const linkedOk = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "linked.txt" }) });
		assert.equal(linkedOk.status, 200);
		assert.equal(linkedOk.raw.toString("utf8"), "linked-file\n");

		const consentParam = await call(harness.route, {
			url: `${filesUrl({ sessionId: "s1", rootId: "cwd", path: "hello.txt" })}&consentId=abc`,
		});
		assert.equal(consentParam.status, 400);
		assert.equal(consentParam.body.error, "bad-request");

		const dup = await call(harness.route, {
			url: `/m/api/session-files?sessionId=s1&sessionId=s2&rootId=cwd&path=hello.txt`,
		});
		assert.equal(dup.status, 400);
		assert.equal(dup.body.error, "bad-request");

		const unknown = await call(harness.route, {
			url: `/m/api/session-files?sessionId=s1&rootId=cwd&path=hello.txt&absolute=1`,
		});
		assert.equal(unknown.status, 400);
		assert.equal(unknown.body.error, "bad-request");

		const noPath = await call(harness.route, { url: `/m/api/session-files?sessionId=s1&rootId=cwd` });
		assert.equal(noPath.status, 400);
		assert.equal(noPath.body.error, "bad-request");
		const emptyPath = await call(harness.route, { url: `/m/api/session-files?sessionId=s1&rootId=cwd&path=` });
		assert.equal(emptyPath.status, 400);
		assert.equal(emptyPath.body.error, "bad-request");

		for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
			const res = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: "cwd", path: "hello.txt" }), method });
			assert.equal(res.status, 405, method);
			assert.equal(res.body.error, "method-not-allowed");
			const dirs = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd" }), method });
			assert.equal(dirs.status, 405, method);
			const rootList = await call(harness.route, { url: rootsUrl("s1"), method });
			assert.equal(rootList.status, 405, method);
		}

		// 绝对路径 + 旧绝对头/契约头不会绕过新端点。
		const absoluteAttempt = await call(harness.route, {
			url: filesUrl({ sessionId: "s1", rootId: "cwd", path: join(fx.repo, "hello.txt") }),
			headers: { "x-mobile-files-absolute": "1", "x-mobile-files-contract": "session" },
		});
		assert.equal(absoluteAttempt.status, 403);
		assert.equal(absoluteAttempt.body.error, "path-outside-workspace");

		// 非 cwd 根不可读/移除后统一 404 file-root-unavailable（不回落 cwd 绝对路径）。
		renameSync(fx.linked, join(fx.base, "moved-linked"));
		const gone = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "linked.txt" }) });
		assert.equal(gone.status, 404);
		assert.equal(gone.body.error, "file-root-unavailable");
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("session-image：按根读取图片、ETag/304/HEAD、类型/尺寸/像素限制、无 consent 链", async () => {
	const fx = makeRepoFixture();
	writeFileSync(join(fx.repo, "pic.png"), PNG_1X1);
	writeFileSync(join(fx.linked, "pic.png"), PNG_1X1);
	writeFileSync(join(fx.linked, "only-linked.png"), PNG_1X1);
	writeFileSync(join(fx.repo, "notes.txt"), "not an image\n");
	writeFileSync(join(fx.repo, "fake.png"), "not really png\n");
	const outside = join(fx.base, "outside.png");
	writeFileSync(outside, PNG_1X1);
	symlinkSync(outside, join(fx.repo, "out.png"));
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const roots = await rootsOf(harness.route, "s1");
		const linkedRoot = roots.find((root) => root.name === "linked-wt");

		const ok = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "pic.png" }) });
		assert.equal(ok.status, 200);
		assert.equal(ok.headers["content-type"], "image/png");
		assert.equal(ok.headers["cache-control"], "private, max-age=86400");
		assert.equal(ok.headers["x-content-type-options"], "nosniff");
		assert.equal(ok.headers["connection"], "close");
		assert.match(String(ok.headers.etag), /^"[0-9a-f]{32}"$/);
		assert.deepEqual(ok.raw, PNG_1X1);

		const linkedOk = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "only-linked.png" }) });
		assert.equal(linkedOk.status, 200);
		assert.deepEqual(linkedOk.raw, PNG_1X1);
		// 跨根不可见：linked 根不存在的文件在主根可读，反向不行。
		const cross = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "notes.txt" }) });
		assert.equal(cross.status, 415);

		const head = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "pic.png" }), method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.raw.length, 0);
		assert.equal(head.headers["content-length"], String(PNG_1X1.length));

		const notModified = await call(harness.route, {
			url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "pic.png" }),
			headers: { "if-none-match": ok.headers.etag },
		});
		assert.equal(notModified.status, 304);
		assert.equal(notModified.raw.length, 0);

		const unsupportedExt = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "notes.txt" }) });
		assert.equal(unsupportedExt.status, 415);
		assert.equal(unsupportedExt.body.error, "unsupported-image-type");
		const fake = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "fake.png" }) });
		assert.equal(fake.status, 415);
		assert.equal(fake.body.error, "unsupported-image-type");
		const missing = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "nope.png" }) });
		assert.equal(missing.status, 404);
		assert.equal(missing.body.error, "image-not-found");
		const link = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "out.png" }) });
		assert.equal(link.status, 403);
		assert.equal(link.body.error, "path-outside-workspace");
		const gitPath = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "cwd", path: ".git/x.png" }) });
		assert.equal(gitPath.status, 403);
		assert.equal(gitPath.body.error, "path-outside-workspace");

		// 不接受 consentId（也不进入聊天外部图片授权链）。
		const consent = await call(harness.route, {
			url: `${imageUrl({ sessionId: "s1", rootId: "cwd", path: "pic.png" })}&consentId=whatever`,
		});
		assert.equal(consent.status, 400);
		assert.equal(consent.body.error, "bad-request");
		const consent2 = await call(harness.route, {
			url: imageUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "only-linked.png" }),
		});
		assert.equal(consent2.status, 200, "无需 consent 即可读已授权根内图片");
		// 无 sessionId / 伪造 rootId。
		const noSession = await call(harness.route, { url: `/m/api/session-image?rootId=cwd&path=pic.png` });
		assert.equal(noSession.status, 400);
		const forged = await call(harness.route, { url: imageUrl({ sessionId: "s1", rootId: "B".repeat(43), path: "pic.png" }) });
		assert.equal(forged.status, 404);
		assert.equal(forged.body.error, "file-root-unavailable");
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("旧路由不扩权：带 rootId 明拒；旧协议仍可用（回归）", async () => {
	const fx = makeRepoFixture();
	const encoded = encodeURIComponent(fx.repo);
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const dirs = await call(harness.route, { url: `/m/api/directories?path=${encoded}&rootId=cwd` });
		assert.equal(dirs.status, 400);
		assert.equal(dirs.body.error, "bad-request");
		const dirsPost = await call(harness.route, {
			url: "/m/api/directories", method: "POST",
			body: { path: fx.repo, name: "must-not-create", rootId: "cwd" },
		});
		assert.equal(dirsPost.status, 400);
		assert.equal(dirsPost.body.error, "bad-request");
		assert.equal(existsSync(join(fx.repo, "must-not-create")), false, "不得创建目录");

		const files = await call(harness.route, {
			url: `/m/api/files?path=${encodeURIComponent("hello.txt")}&sessionId=s1&rootId=cwd`,
		});
		assert.equal(files.status, 400);
		assert.equal(files.body.error, "bad-request");

		const image = await call(harness.route, {
			url: `/m/api/workspace-image?sessionId=s1&path=${encodeURIComponent("pic.png")}&rootId=cwd`,
		});
		assert.equal(image.status, 400);
		assert.equal(image.body.error, "bad-request");

		const consentQuery = await call(harness.route, {
			url: `/m/api/workspace-image/consent?rootId=cwd`, method: "POST",
			body: { sessionId: "s1", path: "hello.txt", scope: "once" },
		});
		assert.equal(consentQuery.status, 400);
		assert.equal(consentQuery.body.error, "bad-request");
		const consentBody = await call(harness.route, {
			url: `/m/api/workspace-image/consent`, method: "POST",
			body: { sessionId: "s1", path: "hello.txt", scope: "once", rootId: "cwd" },
		});
		assert.equal(consentBody.status, 400);
		assert.equal(consentBody.body.error, "bad-request");

		// 旧协议仍可用：/files 带 sessionId + 相对路径。
		const oldFiles = await call(harness.route, {
			url: `/m/api/files?path=${encodeURIComponent("hello.txt")}&sessionId=s1`,
			headers: { "x-mobile-files-contract": "session" },
		});
		assert.equal(oldFiles.status, 200);
		assert.equal(oldFiles.raw.toString("utf8"), "main-hello\n");

		// 旧 /directories 仍按绝对路径工作。
		const oldDirs = await call(harness.route, { url: `/m/api/directories?path=${encodeURIComponent(fx.repo)}` });
		assert.equal(oldDirs.status, 200);
		assert.equal(oldDirs.body.ok, true);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

test("能力位：SSE hello 与 bootstrap 均含 files.checkoutRoots=1（共用来源）", async () => {
	const harness = createHarness();
	try {
		const req = new FakeRequest("/m/api/events");
		const res = new FakeResponse();
		harness.route(req, res);
		const text = Buffer.concat(res.chunks).toString("utf8");
		const helloLine = text.split("\n\n").find((chunk) => chunk.startsWith("data: "));
		assert.ok(helloLine, "SSE hello 必须存在");
		const hello = JSON.parse(helloLine.slice("data: ".length));
		assert.equal(hello.capabilities.files.version, 1);
		assert.equal(hello.capabilities.files.sessionRelative, true);
		assert.equal(hello.capabilities.files.imagePreview, true);
		assert.equal(hello.capabilities.files.checkoutRoots, 1);
		res.destroy();

		const bootstrap = await call(harness.route, { url: "/m/api/bootstrap" });
		assert.equal(bootstrap.status, 200, bootstrap.text.slice(0, 300));
		assert.equal(bootstrap.body.ok, true);
		assert.equal(bootstrap.body.capabilities.files.checkoutRoots, 1);
		assert.equal(bootstrap.body.capabilities.files.sessionRelative, true);
	} finally {
		harness.clean();
	}
});

test("超时/输出上限：列表退回只列 cwd，显式请求其它根返回 503 file-roots-unavailable", async () => {
	const fx = makeRepoFixture();
	const harness = createHarness({ sessions: new Map([
		["s1", sessionFor("s1", fx.repo)],
		["idle", sessionFor("idle", fx.linked)],
	]) });
	const shimDir = mkdtempSync(join(tmpdir(), "issue233-shim-"));
	const oldPath = process.env.PATH;
	try {
		const roots = await rootsOf(harness.route, "s1");
		const linkedRoot = roots.find((root) => root.name === "linked-wt");
		const makeShim = (body) => {
			const shim = join(shimDir, "git");
			writeFileSync(shim, `#!/bin/sh\n${body}\n`);
			chmodSync(shim, 0o755);
		};
		process.env.PATH = shimDir;
		// 超时：toplevel 探测 2s 超时 → transient。
		makeShim("/bin/sleep 5");
		const listTimeout = await call(harness.route, { url: rootsUrl("s1") });
		assert.equal(listTimeout.status, 200);
		assert.deepEqual(listTimeout.body.roots.map((root) => root.id), ["cwd"]);
		const dirsTimeout = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: linkedRoot.id }) });
		assert.equal(dirsTimeout.status, 503);
		assert.equal(dirsTimeout.body.error, "file-roots-unavailable");
		const filesTimeout = await call(harness.route, { url: filesUrl({ sessionId: "s1", rootId: linkedRoot.id, path: "hello.txt" }) });
		assert.equal(filesTimeout.status, 503);
		assert.equal(filesTimeout.body.error, "file-roots-unavailable");
		// cwd 根读取不需要 Git，超时期间仍可用。
		const cwdDirs = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: "cwd" }) });
		assert.equal(cwdDirs.status, 200);

		// 输出上限：>1MiB → transient。
		makeShim(`exec "${process.execPath}" -e 'process.stdout.write("x".repeat(2*1024*1024))'`);
		const listLimit = await call(harness.route, { url: rootsUrl("s1") });
		assert.equal(listLimit.status, 200);
		assert.deepEqual(listLimit.body.roots.map((root) => root.id), ["cwd"]);
		const dirsLimit = await call(harness.route, { url: dirsUrl({ sessionId: "s1", rootId: linkedRoot.id }) });
		assert.equal(dirsLimit.status, 503);
		assert.equal(dirsLimit.body.error, "file-roots-unavailable");
		// 非 Git（shim 恒失败）→ 列表只列 cwd，显式其它根 404（非临时）。
		makeShim("exit 128");
		const dirsNoGit = await call(harness.route, { url: dirsUrl({ sessionId: "idle", rootId: linkedRoot.id }) });
		assert.equal(dirsNoGit.status, 404);
		assert.equal(dirsNoGit.body.error, "file-root-unavailable");
		const listNoGit = await call(harness.route, { url: rootsUrl("idle") });
		assert.equal(listNoGit.status, 200);
		assert.deepEqual(listNoGit.body.roots.map((root) => root.id), ["cwd"]);
	} finally {
		process.env.PATH = oldPath;
		rmSync(shimDir, { recursive: true, force: true });
		harness.clean();
		cleanup(fx);
	}
});

test("runTrustedGit：清理 Git 覆盖环境、超时/取消终止子进程；porcelain 解析严格拒截断", async () => {
	const base = mkdtempSync(join(tmpdir(), "issue233-git-"));
	const shimDir = join(base, "shim");
	mkdirSync(shimDir);
	const oldPath = process.env.PATH;
	try {
		// 环境清理：GIT_DIR 指向别处也不得改变仓库解析。
		const repo = join(base, "repo");
		mkdirSync(repo);
		git(["init", "-q", "--initial-branch=main"], repo);
		const other = join(base, "other.git");
		mkdirSync(other);
		git(["init", "-q", "--bare"], other);
		const top = await runTrustedGit(["rev-parse", "--show-toplevel"], {
			cwd: repo,
			env: { ...process.env, GIT_DIR: other, GIT_WORK_TREE: other, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: other },
		});
		assert.equal(top.ok, true);
		let realRepo;
		try { realRepo = execFileSync("node", ["-e", "console.log(require('fs').realpathSync(process.argv[1]))", repo], { encoding: "utf8" }).trim(); } catch { realRepo = repo; }
		assert.equal(top.stdout.replace(/\r?\n$/, ""), realRepo);

		// 取消：子进程被终止，Promise 及时返回 aborted（不泄漏到 5s）。
		const shim = join(shimDir, "git");
		writeFileSync(shim, "#!/bin/sh\n/bin/sleep 5\n");
		chmodSync(shim, 0o755);
		const controller = new AbortController();
		const started = Date.now();
		setTimeout(() => controller.abort(), 60);
		const aborted = await runTrustedGit(["rev-parse", "--show-toplevel"], {
			cwd: repo,
			signal: controller.signal,
			env: { ...process.env, PATH: shimDir },
		});
		assert.equal(aborted.ok, false);
		assert.equal(aborted.transient, true);
		assert.equal(aborted.reason, "aborted");
		assert.ok(Date.now() - started < 2000, "取消必须及时终止子进程");
		void oldPath;

		// porcelain 严格解析。
		assert.equal(parseWorktreePorcelainZ("").ok, false);
		assert.equal(parseWorktreePorcelainZ("worktree /a\0").ok, false, "缺记录分隔 NUL → 截断");
		assert.equal(parseWorktreePorcelainZ("worktree /a\0branch refs/heads/main\0\0").ok, true);
		assert.equal(parseWorktreePorcelainZ("worktree /a\0\0garbage").ok, false);
		assert.equal(parseWorktreePorcelainZ("worktree /a\0unknown x\0\0").ok, false, "未知字段拒收");
		assert.equal(parseWorktreePorcelainZ("worktree /a\0branch main\0\0").ok, false, "branch 必须 refs/heads/");
		assert.equal(parseWorktreePorcelainZ("worktree /a\0branch refs/heads/main\0detached\0\0").ok, false, "branch 与 detached 互斥");
		assert.equal(parseWorktreePorcelainZ("worktree /a\0worktree /b\0\0").ok, false, "重复 worktree");
		const parsed = parseWorktreePorcelainZ(
			"worktree /a b\0HEAD 0123\0branch refs/heads/feat/x\0\0worktree /c\0HEAD 0123\0detached\0locked reason here\0\0",
		);
		assert.equal(parsed.ok, true);
		assert.equal(parsed.records.length, 2);
		assert.equal(parsed.records[0].path, "/a b", "只拆首个空格，路径可含空格");
		assert.equal(parsed.records[0].branch, "feat/x");
		assert.equal(parsed.records[0].isMain, true);
		assert.equal(parsed.records[1].detached, true);
		assert.equal(parsed.records[1].locked, true);
		assert.equal(parsed.records[1].isMain, false);
		assert.equal(parseWorktreePorcelainZ("worktree /a\0\0").records[0].isMain, true);
		assert.equal(parseWorktreePorcelainZ("worktree /bad\uFFFD\0\0").ok, false, "替换字符判畸形");
	} finally {
		process.env.PATH = oldPath;
		rmSync(base, { recursive: true, force: true });
	}
});


test("平台 fail-closed：非 Linux/无 procfs 不宣告 checkoutRoots、不开放新协议", () => {
	assert.equal(checkoutRootsSupported(), true, "当前 Linux + procfs 环境应支持");
	assert.equal(checkoutRootsSupported({ platform: "win32" }), false);
	assert.equal(checkoutRootsSupported({ exists: () => false }), false);
	assert.equal(
		checkoutRootsSupported({ fsConstants: { O_NOFOLLOW: undefined, O_DIRECTORY: 1 } }),
		false,
	);
	const base = { version: 1, sessionRelative: true, imagePreview: true };
	assert.equal(filesCapabilityObject(base, { supported: false }).checkoutRoots, undefined);
	assert.equal(filesCapabilityObject(base, { supported: true }).checkoutRoots, 1);
});

test("#278 非 Linux：/session-image 仍 503，checkoutRoots 能力位不宣告", async () => {
	const harness = createHarness();
	const original = Object.getOwnPropertyDescriptor(process, "platform");
	try {
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		assert.equal(checkoutRootsSupported(), false, "checkout roots 仍仅 Linux + procfs");
		assert.equal(
			filesCapabilityObject({ version: 1, sessionRelative: true, imagePreview: true }).checkoutRoots,
			undefined,
			"非 Linux 不宣告 checkoutRoots",
		);
		const res = await call(harness.route, {
			url: imageUrl({ sessionId: "s1", rootId: "cwd", path: "pic.png" }),
		});
		assert.equal(res.status, 503);
		assert.equal(res.body.error, "file-roots-unavailable");
	} finally {
		Object.defineProperty(process, "platform", original);
		harness.clean();
	}
});

test("断连：session-files 流式响应中途销毁不崩、不泄漏文件描述符", async () => {
	const fx = makeRepoFixture();
	const big = Buffer.alloc(1024 * 1024, 0x61);
	writeFileSync(join(fx.repo, "big.txt"), big);
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	try {
		const fdBefore = readdirSync("/proc/self/fd").length;
		const req = new FakeRequest(filesUrl({ sessionId: "s1", rootId: "cwd", path: "big.txt" }));
		const res = new FakeResponse();
		routeCall(harness.route, req, res);
		res.destroy();
		await new Promise((resolve) => setTimeout(resolve, 120));
		const fdAfter = readdirSync("/proc/self/fd").length;
		assert.ok(fdAfter <= fdBefore + 1, `fd 泄漏：before=${fdBefore} after=${fdAfter}`);
	} finally {
		harness.clean();
		cleanup(fx);
	}
});

function routeCall(route, req, res) {
	route(req, res);
}

test("同会话同轮在途根发现合并：两路并发只跑一轮 Git；不缓存已完成结果", async () => {
	const fx = makeRepoFixture();
	const harness = createHarness({ sessions: new Map([["s1", sessionFor("s1", fx.repo)]]) });
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const counter = join(fx.base, "git-calls.log");
	const shimDir = join(fx.base, "shim");
	mkdirSync(shimDir);
	const shim = join(shimDir, "git");
	writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${counter}"\nexec "${realGit}" "$@"\n`);
	chmodSync(shim, 0o755);
	const oldPath = process.env.PATH;
	const countCalls = () => (existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").filter(Boolean).length : 0);
	try {
		process.env.PATH = `${shimDir}:${oldPath}`;
		const baseline = await call(harness.route, { url: rootsUrl("s1") });
		assert.equal(baseline.status, 200);
		const baselineCalls = countCalls();
		assert.ok(baselineCalls >= 3, `基线应实际调用 Git（实际 ${baselineCalls}）`);
		writeFileSync(counter, "");
		const [first, second] = await Promise.all([
			call(harness.route, { url: rootsUrl("s1") }),
			call(harness.route, { url: rootsUrl("s1") }),
		]);
		assert.equal(first.status, 200);
		assert.equal(second.status, 200);
		assert.deepEqual(first.body.roots, second.body.roots);
		assert.equal(countCalls(), baselineCalls, "并发两路应共享同一轮在途发现（不重复启动 Git）");
		// 下一轮请求重新发现（不缓存已完成列表授权）。
		writeFileSync(counter, "");
		const again = await call(harness.route, { url: rootsUrl("s1") });
		assert.equal(again.status, 200);
		assert.equal(countCalls(), baselineCalls, "已完成结果不缓存，下一轮重新探测");
	} finally {
		process.env.PATH = oldPath;
		harness.clean();
		cleanup(fx);
	}
});
